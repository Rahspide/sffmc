import { describe, it, expect, jest, beforeAll, afterAll } from "bun:test";
import * as v from "valibot";
import type { ToolAfterEvent, ToolErrorLike, ToolResultLike } from "./_fake-v2-ctx.ts";
import {
  createSessionState,
  recordFailure,
  recordSuccess,
  shouldTriggerMaxMode,
  markTriggered,
  resetSession,
  type AutoMaxConfig,
} from "../src/auto-max/coordinator.ts";
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";

const defaultConfig: AutoMaxConfig = {
  enabled: true,
  dryRun: false,
  watchdogThreshold: 3,
  maxModeConfig: {
    n: 3,
    judgeModel: "test-model",
  },
  costCapPerSession: 1,
};

describe("coordinator", () => {
  it("createSessionState starts with no failures", () => {
    const s = createSessionState();
    expect(s.maxCallsThisSession).toBe(0);
    expect(s.triggered).toBe(false);
  });

  it("recordFailure increments counter", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    expect(s.failCount.get("bash::ENOENT")).toBe(2);
  });

  it("recordFailure tracks different error types separately", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "EACCES");
    expect(s.failCount.get("bash::ENOENT")).toBe(1);
    expect(s.failCount.get("bash::EACCES")).toBe(1);
  });

  it("recordSuccess clears counters for the tool", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "glob", "ERR");
    recordSuccess(s, "bash");

    expect(s.failCount.has("bash::ENOENT")).toBe(false);
    expect(s.failCount.get("glob::ERR")).toBe(1);
  });

  it("shouldTriggerMaxMode returns false below threshold", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", defaultConfig)).toBe(false);
  });

  it("shouldTriggerMaxMode returns true at threshold", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", defaultConfig)).toBe(true);
  });

  it("shouldTriggerMaxMode returns false when disabled", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    const disabledConfig = { ...defaultConfig, enabled: false };
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", disabledConfig)).toBe(false);
  });

  it("shouldTriggerMaxMode returns false when already triggered", () => {
    const s = createSessionState();
    markTriggered(s);
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", defaultConfig)).toBe(false);
  });

  it("shouldTriggerMaxMode respects cost cap", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    markTriggered(s); // first call used

    resetSession(s); // clear triggered flag but maxCallsThisSession stays
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");

    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", defaultConfig)).toBe(false);
  });

  it("markTriggered sets flags", () => {
    const s = createSessionState();
    markTriggered(s);
    expect(s.triggered).toBe(true);
    expect(s.maxCallsThisSession).toBe(1);
  });

  it("resetSession clears all state", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    markTriggered(s);

    resetSession(s);
    expect(s.failCount.size).toBe(0);
    expect(s.triggered).toBe(false);
  });

  it("cost cap with higher limit allows multiple triggers", () => {
    const multiConfig: AutoMaxConfig = {
      ...defaultConfig,
      costCapPerSession: 3,
    };

    const s = createSessionState();

    // First trigger
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", multiConfig)).toBe(true);
    markTriggered(s);

    // Second trigger (different tool)
    resetSession(s);
    recordFailure(s, "glob", "ERR");
    recordFailure(s, "glob", "ERR");
    recordFailure(s, "glob", "ERR");
    expect(shouldTriggerMaxMode(s, "glob", "ERR", multiConfig)).toBe(true);
    markTriggered(s);

    // Third trigger
    resetSession(s);
    recordFailure(s, "grep", "TIMEOUT");
    recordFailure(s, "grep", "TIMEOUT");
    recordFailure(s, "grep", "TIMEOUT");
    expect(shouldTriggerMaxMode(s, "grep", "TIMEOUT", multiConfig)).toBe(true);
    markTriggered(s);

    // Fourth should be blocked
    resetSession(s);
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", multiConfig)).toBe(false);
  });

  it("shouldTriggerMaxMode with threshold=2 triggers at 2 failures", () => {
    const lowThresholdConfig: AutoMaxConfig = {
      ...defaultConfig,
      watchdogThreshold: 2,
    };

    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", lowThresholdConfig)).toBe(false);
    recordFailure(s, "bash", "ENOENT");
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", lowThresholdConfig)).toBe(true);
  });

  it("different sessions have isolated fail counts", () => {
    const s1 = createSessionState();
    const s2 = createSessionState();

    recordFailure(s1, "bash", "ENOENT");
    recordFailure(s1, "bash", "ENOENT");
    recordFailure(s1, "bash", "ENOENT");

    // s2 is untouched
    expect(s2.failCount.size).toBe(0);
    expect(shouldTriggerMaxMode(s2, "bash", "ENOENT", defaultConfig)).toBe(false);

    // s1 should trigger
    expect(shouldTriggerMaxMode(s1, "bash", "ENOENT", defaultConfig)).toBe(true);
  });

  it("recordFailure with empty error type still increments", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "");
    expect(s.failCount.get("bash::")).toBe(1);
  });

  it("recordSuccess only clears matching tool prefix", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "glob", "ERR");
    recordSuccess(s, "bash");
    expect(s.failCount.has("bash::ENOENT")).toBe(false);
    expect(s.failCount.has("glob::ERR")).toBe(true);
  });

  it("shouldTriggerMaxMode returns false when triggered even with enough failures", () => {
    const s = createSessionState();
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    recordFailure(s, "bash", "ENOENT");
    markTriggered(s);
    // After markTriggered, shouldTriggerMaxMode checks state.triggered first
    expect(shouldTriggerMaxMode(s, "bash", "ENOENT", defaultConfig)).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// Native v2 registration + behavioural contracts
// ---------------------------------------------------------------------------

const nativeConfigDir = resolve(homedir(), ".config/SFFMC");
const nativeConfigPath = resolve(nativeConfigDir, "auto-max.yaml");

function removeAutoMaxConfig(): void {
  if (existsSync(nativeConfigPath)) unlinkSync(nativeConfigPath);
}

async function withAutoMax<T>(
  fn: (fake: import("./_fake-v2-ctx.ts").FakeV2Context) => Promise<T>,
): Promise<T> {
  const { registerAutoMax } = await import("../src/auto-max/index.ts");
  const { createFakeV2Context } = await import("./_fake-v2-ctx.ts");
  const fake = createFakeV2Context({ directory: "/tmp/test-project" });
  await registerAutoMax(fake.ctx, fake.signal);
  try {
    return await fn(fake);
  } finally {
    fake.abort();
  }
}

function completed(result: ToolResultLike, sid: string): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID: sid,
    agent: "build",
    messageID: `${sid}-message`,
    id: `${sid}-call`,
    codemode: false,
    input: { command: "run" },
    status: "completed",
    result,
  };
}

function failed(sid: string, error: ToolErrorLike = { _tag: "Tool.Error", name: "Tool.Error", message: "unknown" }): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID: sid,
    agent: "build",
    messageID: `${sid}-message`,
    id: `${sid}-call`,
    codemode: false,
    input: { command: "run" },
    status: "error",
    error,
  };
}

async function autoMaxContext(fake: import("./_fake-v2-ctx.ts").FakeV2Context, sid: string) {
  const { makeSessionContext } = await import("./_fake-v2-ctx.ts");
  const context = makeSessionContext(sid);
  await fake.runSessionContext(context);
  return context;
}

async function driveFailures(
  fake: import("./_fake-v2-ctx.ts").FakeV2Context,
  sid: string,
  count: number,
  result: ToolResultLike = { output: "ENOENT: no such file" },
) {
  for (let i = 0; i < count; i++) {
    await fake.runToolAfter(completed(result, sid));
  }
}

describe("Native auto-max registration", () => {
  beforeAll(removeAutoMaxConfig);
  afterAll(removeAutoMaxConfig);

  it("registers execute.after, session.context and session.prompt only", async () => {
    await withAutoMax(async (fake) => {
      const names = fake.registeredNames();
      expect(names.tool).toContain("execute.after");
      expect(names.session).toContain("context");
      expect(names.session).toContain("prompt");
      expect(names.tool).not.toContain("command.execute.before");
      expect(names.session).not.toContain("command.execute.before");
      expect(fake.subscribeRecords[0]?.types).toContain("session.created");
    });
  });
});

describe("Native auto-max disabled config", () => {
  beforeAll(() => {
    mkdirSync(nativeConfigDir, { recursive: true });
    writeFileSync(nativeConfigPath, "enabled: false\n");
  });
  afterAll(removeAutoMaxConfig);

  it("is a no-op for errors, resets and context when disabled", async () => {
    await withAutoMax(async (fake) => {
      const { makeSessionPrompt } = await import("./_fake-v2-ctx.ts");
      const sid = "native-disabled";
      await driveFailures(fake, sid, 6);
      await fake.runSessionPrompt(makeSessionPrompt(sid, "/max"));
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(1);
      expect(context.system[0].text).toBe("base system");
    });
  });
});

describe("Native auto-max instruction contract", () => {
  beforeAll(removeAutoMaxConfig);
  afterAll(removeAutoMaxConfig);

  it("adds the escalation instruction exactly once after the threshold", async () => {
    await withAutoMax(async (fake) => {
      const sid = "native-trigger";
      await driveFailures(fake, sid, 3);

      const first = await autoMaxContext(fake, sid);
      expect(first.system).toHaveLength(2);
      expect(first.system[1].text).toContain("AUTO-MAX TRIGGERED");
      expect(first.system[1].text).toContain("bash:ENOENT");

      const second = await autoMaxContext(fake, sid);
      expect(second.system).toHaveLength(1);
    });
  });

  it("counts explicit status:error with an unknown message", async () => {
    await withAutoMax(async (fake) => {
      const sid = "native-explicit";
      for (let i = 0; i < 3; i++) await fake.runToolAfter(failed(sid));
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(2);
      expect(context.system[1].text).toContain("AUTO-MAX TRIGGERED");
    });
  });

  it("recognises metadata error flags and object output codes", async () => {
    await withAutoMax(async (fake) => {
      const metadata = "native-metadata";
      await driveFailures(fake, metadata, 3, { metadata: { error: true } });
      const metadataContext = await autoMaxContext(fake, metadata);
      expect(metadataContext.system).toHaveLength(2);

      const code = "native-code";
      await driveFailures(fake, code, 3, { output: { code: "ERR_TIMEOUT" } });
      const codeContext = await autoMaxContext(fake, code);
      expect(codeContext.system).toHaveLength(2);
      expect(codeContext.system[1].text).toContain("bash:ERR_TIMEOUT");
    });
  });

  it("structured successful output resets the consecutive counter", async () => {
    await withAutoMax(async (fake) => {
      const sid = "native-structured-success";
      await driveFailures(fake, sid, 2);
      await fake.runToolAfter(completed({ output: { result: "all good", status: 0 } }, sid));
      await driveFailures(fake, sid, 2);
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(1);
    });
  });

  it("consumes the instruction even when the context system array starts empty", async () => {
    await withAutoMax(async (fake) => {
      const { makeSessionContext } = await import("./_fake-v2-ctx.ts");
      const sid = "native-empty-system";
      await driveFailures(fake, sid, 3);

      const first = makeSessionContext(sid);
      first.system.length = 0;
      await fake.runSessionContext(first);
      expect(first.system).toHaveLength(1);

      const second = makeSessionContext(sid);
      second.system.length = 0;
      await fake.runSessionContext(second);
      expect(second.system).toHaveLength(0);
    });
  });

  it("success resets the consecutive counter", async () => {
    await withAutoMax(async (fake) => {
      const sid = "native-success-reset";
      await driveFailures(fake, sid, 2);
      await fake.runToolAfter(completed({ output: "ok" }, sid));
      await driveFailures(fake, sid, 2);
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(1);
    });
  });

  it("session.created resets counters so below-threshold errors add no instruction", async () => {
    await withAutoMax(async (fake) => {
      const sid = "native-session-reset";
      await driveFailures(fake, sid, 2);
      await fake.emit({
        id: "e1",
        created: 1,
        type: "session.created",
        durable: { aggregateID: sid, seq: 1, version: 1 },
        data: { sessionID: sid, projectID: "p", location: {}, slug: sid, version: "1" },
      });
      await driveFailures(fake, sid, 2);
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(1);
    });
  });

  it("admits /max through session.prompt, preserves its text and re-arms the trigger", async () => {
    await withAutoMax(async (fake) => {
      const { makeSessionPrompt } = await import("./_fake-v2-ctx.ts");
      const sid = "native-max";
      await driveFailures(fake, sid, 3);
      await autoMaxContext(fake, sid);

      const prompt = makeSessionPrompt(sid, "/max");
      await fake.runSessionPrompt(prompt);
      expect(prompt.prompt.text).toBe("/max");

      await driveFailures(fake, sid, 3);
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(2);
      expect(context.system[1].text).toContain("AUTO-MAX TRIGGERED");
    });
  });

  it("/max reset <sessionID> re-arms a different session", async () => {
    await withAutoMax(async (fake) => {
      const { makeSessionPrompt } = await import("./_fake-v2-ctx.ts");
      const sid = "native-max-target";
      await driveFailures(fake, sid, 3);
      await autoMaxContext(fake, sid);

      await fake.runSessionPrompt(makeSessionPrompt("other-session", `/max reset ${sid}`));

      await driveFailures(fake, sid, 3);
      const context = await autoMaxContext(fake, sid);
      expect(context.system).toHaveLength(2);
    });
  });

  it("cap=1/session suppresses a second instruction until a reset", async () => {
    await withAutoMax(async (fake) => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const sid = "native-cap";
        await driveFailures(fake, sid, 3);
        const first = await autoMaxContext(fake, sid);
        expect(first.system).toHaveLength(2);

        await driveFailures(fake, sid, 6);
        const second = await autoMaxContext(fake, sid);
        expect(second.system).toHaveLength(1);

        const logged = warnSpy.mock.calls
          .flat()
          .filter((value) => v.is(v.string(), value))
          .join(" ");
        expect(logged).toContain("cap reached");
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("dryRun mode", () => {
    beforeAll(() => {
      mkdirSync(nativeConfigDir, { recursive: true });
      writeFileSync(
        nativeConfigPath,
        [
          "dryRun: true",
          "enabled: true",
          "watchdogThreshold: 3",
          "costCapPerSession: 1",
          "maxModeConfig:",
          "  n: 3",
          "  judgeModel: test-model",
        ].join("\n"),
      );
    });
    afterAll(removeAutoMaxConfig);

    it("dryRun=true does not inject an instruction and logs would trigger", async () => {
      await withAutoMax(async (fake) => {
        const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const sid = "native-dry";
          await driveFailures(fake, sid, 3);
          const context = await autoMaxContext(fake, sid);
          expect(context.system).toHaveLength(1);

          const logged = warnSpy.mock.calls
            .flat()
            .filter((value) => v.is(v.string(), value))
            .join(" ");
          expect(logged).toContain("would trigger");
        } finally {
          warnSpy.mockRestore();
        }
      });
    });
  });
});
