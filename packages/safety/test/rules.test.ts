import { describe, it, expect, afterEach } from "bun:test";
import { parseRules, loadRules, isPanicMode, resetPanicMode } from "../src/rules/rules.ts";
import { evaluate } from "../src/rules/gate.ts";
import { writeFileSync, unlinkSync } from "fs";

const TEST_RULES_PATH = "/tmp/sffmc-rules-test.yaml";

describe("parseRules", () => {
  it("parses valid YAML", () => {
    const yaml = `version: 1
rules:
  - match: { tool: read }
    action: allow
  - match:
      tool: bash
      command_match: "rm -rf"
    action: ask
`;
    const rules = parseRules(yaml);
    expect(rules.rules.length).toBe(2);
    expect(rules.rules[0].action).toBe("allow");
    expect(rules.rules[1].match.command_match).toBe("rm -rf");
  });

  it("throws on missing rules array", () => {
    expect(() => parseRules("version: 1\n")).toThrow();
  });

  it("throws on invalid action", () => {
    const yaml = `version: 1
rules:
  - match: { tool: read }
    action: maybe
`;
    expect(() => parseRules(yaml)).toThrow();
  });

  it("throws on missing match.tool", () => {
    const yaml = `version: 1
rules:
  - match: {}
    action: allow
`;
    expect(() => parseRules(yaml)).toThrow();
  });

  it("clears panic mode on successful parse", () => {
    const yaml = `version: 1
rules:
  - match: { tool: read }
    action: allow
`;
    parseRules(yaml);
    expect(isPanicMode()).toBe(false);
  });

  afterEach(() => {
    // Clear panic mode after each parseRules test
    try {
      parseRules(
        "version: 1\nrules:\n  - match: { tool: read }\n    action: allow\n",
      );
    } catch {
      /* ok */
    }
  });

  it("sets panic mode on parse error", () => {
    expect(() => parseRules("invalid: [")).toThrow();
    expect(isPanicMode()).toBe(true);
  });
});

describe("evaluate", () => {
  const rules = parseRules(`version: 1
rules:
  - match: { tool: read }
    action: allow
  - match: { tool: glob }
    action: allow
  - match: { tool: grep }
    action: allow
  - match: { tool: write }
    action: allow
  - match: { tool: edit }
    action: allow
  - match:
      tool: bash
      command_match: "rm -rf /|chmod -R 777 /"
    action: deny
  - match:
      tool: bash
      command_match: "rm -rf|sudo "
    action: ask
`);

  it("allows read", () => {
    const result = evaluate(rules, "read", {}, "/project");
    expect(result.action).toBe("allow");
  });

  it("allows common read tools", () => {
    expect(evaluate(rules, "glob", {}, "/p").action).toBe("allow");
    expect(evaluate(rules, "grep", {}, "/p").action).toBe("allow");
  });

  it("allows unknown tools by default", () => {
    const result = evaluate(rules, "unknown_tool", {}, "/project");
    expect(result.action).toBe("allow");
    expect(result.reason).toBe("no matching rule");
  });

  it("asks for rm -rf (not root)", () => {
    const result = evaluate(
      rules,
      "bash",
      { command: "rm -rf node_modules" },
      "/project",
    );
    expect(result.action).toBe("ask");
  });

  it("denies rm -rf /", () => {
    const result = evaluate(
      rules,
      "bash",
      { command: "rm -rf /" },
      "/project",
    );
    expect(result.action).toBe("deny");
  });

  it("allows safe bash commands", () => {
    const result = evaluate(
      rules,
      "bash",
      { command: "ls -la" },
      "/project",
    );
    expect(result.action).toBe("allow");
  });

  it("asks for sudo commands", () => {
    const result = evaluate(
      rules,
      "bash",
      { command: "sudo systemctl restart nginx" },
      "/project",
    );
    expect(result.action).toBe("ask");
  });

  it("denies catastrophic command with anchored match", () => {
    const rules2 = parseRules(`version: 1
rules:
  - match:
      tool: bash
      command_match: "DROP TABLE|mkfs\\\\.|> /dev/sda"
    action: deny
`);
    const result = evaluate(
      rules2,
      "bash",
      { command: "DROP TABLE users" },
      "/project",
    );
    expect(result.action).toBe("deny");
  });
});

describe("evaluate path_outside", () => {
  const rules = parseRules(`version: 1
rules:
  - match:
      tool: write
      path_outside: PROJECT_ROOT
    action: deny
`);

  it("allows write inside project root", () => {
    const result = evaluate(
      rules,
      "write",
      { filePath: "/project/src/file.ts" },
      "/project",
    );
    // write without path_outside condition: first rule match is allow
    // But we have no allow rule for write with path_outside, so it falls through
    // The path_outside rule triggers only when path IS outside
    // Inside path → no match on path_outside → continue → no more rules → allow
    expect(result.action).toBe("allow");
  });

  it("denies write outside project root", () => {
    const result = evaluate(
      rules,
      "write",
      { filePath: "/etc/passwd" },
      "/project",
    );
    expect(result.action).toBe("deny");
  });

  it("allows relative paths (treated as inside)", () => {
    const result = evaluate(
      rules,
      "write",
      { filePath: "src/file.ts" },
      "/project",
    );
    expect(result.action).toBe("allow");
  });
});

describe("loadRules", () => {
  afterEach(() => {
    try { unlinkSync(TEST_RULES_PATH); } catch { /* ok */ }
  });

  it("returns empty rules if file missing", () => {
    const rules = loadRules("/tmp/nonexistent.yaml");
    expect(rules.rules.length).toBe(0);
  });

  it("throws and sets panic mode on an invalid file (missing stays default)", () => {
    writeFileSync(TEST_RULES_PATH, "invalid: [");
    expect(() => loadRules(TEST_RULES_PATH)).toThrow();
    expect(isPanicMode()).toBe(true);
    resetPanicMode();
  });

  it("loads from file", () => {
    writeFileSync(TEST_RULES_PATH, `version: 1
rules:
  - match: { tool: read }
    action: allow
`);
    const rules = loadRules(TEST_RULES_PATH);
    expect(rules.rules.length).toBe(1);
  });
});

describe("Native rules registration", () => {
  it("registerRules installs execute.before + permission.evaluate and returns a cleanup", async () => {
    const { registerRules } = await import("../src/rules/index.ts");
    const { createFakeV2Context } = await import("./_fake-v2-ctx.ts");
    const fake = createFakeV2Context();

    const cleanup = await registerRules(fake.ctx);

    expect(fake.registeredNames().tool).toContain("execute.before");
    expect(fake.registeredNames().permission).toContain("evaluate");
    expect(cleanup).toBeTypeOf("function");
    await cleanup();
  });
});
