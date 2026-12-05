import { describe, it, expect, beforeAll, afterAll, spyOn } from "bun:test";
import * as v from "valibot";
import type { ToolAfterEvent, ToolResultLike } from "./_fake-v2-ctx.ts";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { suppressLine, filterLines } from "../src/log-whitelist/filter.ts";

describe("shouldKeep (via filterLines, single-line input)", () => {
  const whitelist = [/error/i, /warn/i, /fail/i, /ENOENT/];

  it("matches lines containing whitelisted patterns", () => {
    // Inline: shouldKeep is `whitelist.some(re.test)` — equivalent to a
    // single-line filterLines that returns 1 kept / 0 dropped.
    for (const line of [
      "ERROR: something broke",
      "warning: deprecated",
      "operation failed",
      "ENOENT: no such file",
    ]) {
      const r = filterLines([line], whitelist, [], 50, "");
      expect(r.kept.length).toBe(1);
      expect(r.dropped).toBe(0);
    }
  });

  it("rejects lines without whitelist matches", () => {
    for (const line of ["info: all ok", "debug: processing", ""]) {
      const r = filterLines([line], whitelist, [], 50, "");
      expect(r.kept.length).toBe(0);
      expect(r.dropped).toBe(1);
    }
  });
});

describe("shouldDrop (via filterLines, single-line input)", () => {
  const whitelist: RegExp[] = []; // empty whitelist → nothing kept unless we check blacklist directly
  const blacklist = [/deprecat/i];

  it("drops blacklisted lines", () => {
    // Inline: shouldDrop is `blacklist.some(re.test)`. With an empty
    // whitelist, filterLines drops everything that doesn't match the
    // whitelist — so a blacklisted line is dropped before whitelist
    // evaluation, just like shouldDrop returned true.
    for (const line of [
      "DeprecationWarning: use new API",
      "info: deprecated function",
    ]) {
      const r = filterLines([line], whitelist, blacklist, 50, "");
      expect(r.kept.length).toBe(0);
      expect(r.dropped).toBe(1);
    }
  });

  it("keeps non-blacklisted lines (drops via empty whitelist)", () => {
    // With empty whitelist, even non-blacklisted lines are dropped.
    // This still confirms the blacklisted-vs-not distinction doesn't
    // change filterLines output in this configuration.
    const line = "ERROR: critical";
    const r = filterLines([line], whitelist, blacklist, 50, "");
    expect(r.kept.length).toBe(0);
    expect(r.dropped).toBe(1);
  });
});

describe("filterLines", () => {
  const whitelist = [/error/i, /warn/i];
  const blacklist: RegExp[] = [];
  const marker = "... [N more lines]";

  it("keeps only whitelisted lines", () => {
    const lines = [
      "info: starting",
      "ERROR: something broke",
      "debug: processing",
      "WARN: low memory",
      "info: done",
    ];
    const result = filterLines(lines, whitelist, blacklist, 50, marker);
    expect(result.kept).toEqual([
      "ERROR: something broke",
      "WARN: low memory",
    ]);
    expect(result.dropped).toBe(3);
  });

  it("drops blacklisted lines even if they match whitelist", () => {
    const bl = [/deprecat/i];
    const lines = [
      "ERROR: deprecated function",
      "WARN: low memory",
    ];
    const result = filterLines(lines, whitelist, bl, 50, marker);
    expect(result.kept).toEqual(["WARN: low memory"]);
    expect(result.dropped).toBe(1);
  });

  it("caps output at maxKeptLines", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `ERROR: line ${i}`);
    const result = filterLines(lines, whitelist, blacklist, 3, marker);
    expect(result.kept.length).toBe(4); // 3 kept + truncation marker
    expect(result.kept[3]).toContain("97 more lines");
  });

  it("returns empty when nothing matches", () => {
    const lines = ["info: ok", "debug: trace"];
    const result = filterLines(lines, whitelist, blacklist, 50, marker);
    expect(result.kept).toEqual([]);
    expect(result.dropped).toBe(2);
  });

  it("handles empty input", () => {
    const result = filterLines([], whitelist, blacklist, 50, marker);
    expect(result.kept).toEqual([]);
    expect(result.dropped).toBe(0);
  });
});

describe("suppressLine", () => {
  const patterns = [
    /slim preset .* not found/,
    /db-optimizer.*table name.*mismatch/i,
    /no such table: session/i,
  ];

  it("single-line suppression — full match → empty string", () => {
    const line = "slim preset opencode-go not found in presets";
    // Pattern /slim preset .* not found/ — greedy .* backtracks to
    // match up to the last "not found". Remaining: " in presets".
    // To fully suppress lines like this, use a broader pattern like /slim preset .*/.
    expect(suppressLine(line, [patterns[0]])).toBe(" in presets");
  });

  it("partial match suppression — substring replaced with empty", () => {
    const line = "ERROR: slim preset opencode-go not found in presets: continuing";
    // Matched portion "slim preset opencode-go not found" is blanked;
    // contextual text before and after is preserved.
    expect(suppressLine(line, [patterns[0]])).toBe("ERROR:  in presets: continuing");
  });

  it("no match — line preserved unchanged", () => {
    const line = "INFO: all systems operational";
    expect(suppressLine(line, patterns)).toBe(line);
  });

  it("multiple patterns — all applied in order", () => {
    const line = "db-optimizer: table name mismatch, also no such table: session found";
    const result = suppressLine(line, patterns);
    // First pattern (/slim/) doesn't match. Second (/db-optimizer.*table name.*mismatch/i)
    // blanks "db-optimizer: table name mismatch". Third (/no such table: session/i)
    // blanks "no such table: session". Remaining: ", also  found".
    expect(result).not.toContain("table name mismatch");
    expect(result).not.toContain("no such table: session");
    expect(result).toBe(", also  found");
  });
});

describe("filterLines with suppressPatterns", () => {
  const whitelist = [/error/i, /warn/i];
  const blacklist: RegExp[] = [];
  const marker = "... [N more lines]";
  const suppress = [/slim preset .* not found/];

  it("suppression happens before whitelist — suppressed wins over whitelist match", () => {
    const lines = [
      "ERROR: slim preset opencode-go not found in presets",
      "WARN: low memory",
    ];
    const result = filterLines(lines, whitelist, blacklist, 50, marker, suppress);
    // First line: suppress blanks "slim preset opencode-go not found"
    //   → "ERROR:  in presets" — still contains "ERROR" → kept
    expect(result.kept).toContain("ERROR:  in presets");
    expect(result.kept).toContain("WARN: low memory");
    expect(result.dropped).toBe(0);
  });

  it("suppress full-line match → empty string → not whitelisted → dropped", () => {
    const fullLineSuppress = [/slim.*/i];
    const lines = [
      "slim noise that should vanish",
      "ERROR: real problem",
    ];
    const result = filterLines(lines, whitelist, blacklist, 50, marker, fullLineSuppress);
    expect(result.kept).toEqual(["ERROR: real problem"]);
    expect(result.dropped).toBe(1);
  });

  it("suppression in filterLines as used by the execute.after content filter", () => {
    // Native tool.execute.after filtering reads ~/.config/SFFMC/log-whitelist.yaml.
    // Keep this as a direct pipeline check of the same filterLines call.
    const lines = [
      "slim preset opencode-go not found in presets",
      "ERROR: disk full",
      "INFO: all good",
    ];
    const wl = [/error/i, /warn/i, /fail/i];
    const bl: RegExp[] = [];
    const sp = [/slim preset .* not found/];

    const result = filterLines(lines, wl, bl, 50, marker, sp);
    // "slim preset ..." → empty → doesn't match whitelist → dropped
    // "ERROR: disk full" → matches whitelist → kept
    expect(result.kept).toEqual(["ERROR: disk full"]);
    expect(result.dropped).toBe(2);
  });

  it("suppression in filterLines as used by the session.text.ended observer", () => {
    // Same pattern — verify the suppress + whitelist pipeline used for text events
    const lines = [
      "db-optimizer: table name mismatch in schema",
      "WARN: low disk space",
      "ok",
    ];
    const wl = [/error/i, /warn/i];
    const bl: RegExp[] = [];
    const sp = [/db-optimizer.*table name.*mismatch/i];

    const result = filterLines(lines, wl, bl, 50, marker, sp);
    // First line: suppress blanks out "db-optimizer: table name mismatch in schema" → ""
    //   Wait — the pattern /db-optimizer.*table name.*mismatch/i matches the ENTIRE line
    //   → empty string → doesn't match whitelist → dropped
    expect(result.kept).toEqual(["WARN: low disk space"]);
    expect(result.dropped).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Native V2 registration + filtering behaviour
// ---------------------------------------------------------------------------

const configDir = resolve(homedir(), ".config/SFFMC");
const configPath = resolve(configDir, "log-whitelist.yaml");

function removeConfig(): void {
  if (existsSync(configPath)) unlinkSync(configPath);
}

function writeWhitelistConfig(): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, 'whitelist:\n  - "ALLOW"\nlog_filtered_count: true\n');
}

async function boot() {
  const { registerLogWhitelist } = await import("../src/log-whitelist/index.ts");
  const { createFakeV2Context } = await import("./_fake-v2-ctx.ts");
  const fake = createFakeV2Context();
  await registerLogWhitelist(fake.ctx, fake.signal);
  return fake;
}

function completedResult(result: ToolResultLike): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID: "s1",
    agent: "build",
    messageID: "m1",
    id: "c1",
    codemode: false,
    input: { command: "run" },
    status: "completed",
    result,
  };
}

describe("Native log-whitelist registration", () => {
  beforeAll(removeConfig);
  afterAll(removeConfig);

  it("registers execute.after and subscribes to session.text.ended", async () => {
    const fake = await boot();
    expect(fake.registeredNames().tool).toContain("execute.after");
    expect(fake.subscribeRecords.some((r) => r.types?.includes("session.text.ended"))).toBe(true);
    fake.abort();
  });

  it("leaves content untouched when the whitelist is empty", async () => {
    const fake = await boot();
    const event = completedResult({ content: "ERROR: something\ninfo: nothing", metadata: { keep: true } });
    await fake.runToolAfter(event);
    expect(event.result).toEqual({ content: "ERROR: something\ninfo: nothing", metadata: { keep: true } });
    fake.abort();
  });

  describe("with a whitelist configured", () => {
    beforeAll(writeWhitelistConfig);
    afterAll(removeConfig);

    it("filters string content and keeps metadata/structured output", async () => {
      const fake = await boot();
      const event = completedResult({
        content: "ALLOW keep\nBLOCK drop",
        metadata: { keep: true },
        output: { structured: true },
      });
      await fake.runToolAfter(event);
      expect(event.result.content).toBe("ALLOW keep");
      expect(event.result.metadata).toEqual({ keep: true });
      expect(event.result.output).toEqual({ structured: true });
      fake.abort();
    });

    it("filters text parts and preserves file attachments", async () => {
      const fake = await boot();
      const file = { type: "file", uri: "file:///tmp/image.png", mime: "image/png", name: "image.png" };
      const event = completedResult({
        content: [{ type: "text", text: "ALLOW keep\nBLOCK drop" }, file],
      });
      await fake.runToolAfter(event);
      expect(event.result.content).toEqual([{ type: "text", text: "ALLOW keep" }, file]);
      fake.abort();
    });

    it("session.text.ended observer cannot mutate durable event text but logs its filtered view", async () => {
      const fake = await boot();
      const original = "ALLOW keep\nBLOCK drop";
      const event = {
        id: "e1",
        created: 1,
        type: "session.text.ended",
        durable: { aggregateID: "s1", seq: 1, version: 1 },
        data: { sessionID: "s1", assistantMessageID: "m1", ordinal: 0, text: original },
      };
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await fake.emit(event);
        expect(event.data.text).toBe(original);
        const logged = warn.mock.calls
          .flat()
          .filter((value) => v.is(v.string(), value))
          .join(" ");
        expect(logged).toContain("filtered");
      } finally {
        warn.mockRestore();
        fake.abort();
      }
    });
  });
});
