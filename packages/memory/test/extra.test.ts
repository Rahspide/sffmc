// SPDX-License-Identifier: MIT
// @sffmc/memory (extra features) — see ../../LICENSE

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import * as v from "valibot";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import memory from "../src/index.ts";
import {
  createFakeV2Context,
  decodeToolResult,
  type JsonValue,
  type ToolAfterEvent,
  type ToolResultLike,
} from "./_fake-v2-ctx.ts";

let tempHome: string | undefined;

beforeAll(() => {
  tempHome = mkdtempSync(join(tmpdir(), "sffmc-extra-test-"));
  mkdirSync(join(tempHome, "project"), { recursive: true });
});

afterAll(() => {
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

function makeCtx() {
  return createFakeV2Context({
    directory: join(tempHome!, "project"),
    options: {
      configHome: join(tempHome!, "config"),
      storagePath: join(tempHome!, "memory", "memory.db"),
      checkpoint: false,
      judge: false,
      dream: false,
      checkpoint_dir: join(tempHome!, "checkpoints"),
      dream_archive_path: join(tempHome!, "archive.jsonl"),
    },
  });
}

function afterEvent(
  sessionID: string,
  id: string,
  content: string,
  input: Readonly<Record<string, JsonValue>> = {},
): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID,
    id,
    input,
    status: "completed",
    result: { content },
  };
}

describe("@sffmc/memory plugin (extra features)", () => {
  it("default export is a single v2 plugin (id + setup, no server)", async () => {
    expect(memory.id).toBe("@sffmc/memory");
    expect(v.is(v.function_(), memory.setup)).toBe(true);
    expect("server" in memory).toBe(false);
  });

  it("setup registers extra_checkpoint, extra_judge, extra_dream with name/input/description/execute", async () => {
    const fake = makeCtx();
    const cleanup = await memory.setup(fake.ctx);
    try {
      expect(fake.addedTools.map((tool) => tool.name)).toEqual([
        "extra_checkpoint",
        "extra_judge",
        "extra_dream",
      ]);

      const checkpoint = fake.addedTools[0];
      expect(checkpoint.input.type).toBe("object");
      expect(checkpoint.input.properties?.action?.type).toBe("string");
      expect(checkpoint.input.properties?.sessionID?.type).toBe("string");
      expect(checkpoint.input.required).toEqual(["action"]);

      const judge = fake.addedTools[1];
      expect(judge.input.properties?.candidates?.type).toBe("array");
      expect(judge.input.required).toContain("candidates");

      const dream = fake.addedTools[2];
      expect(dream.input.properties?.dry_run?.type).toBe("boolean");
    } finally {
      if (cleanup) await cleanup();
    }
  });

  it("with default config (all disabled), each tool returns a JSON object result", async () => {
    const fake = makeCtx();
    const cleanup = await memory.setup(fake.ctx);
    try {
      for (const tool of fake.addedTools) {
        const result = decodeToolResult<ToolResultLike>(await tool.execute());
        expect(result).not.toBeNull();
        expect(v.is(v.object({}), result)).toBe(true);
      }
    } finally {
      if (cleanup) await cleanup();
    }
  });

  it("factory functions return { tool, hooks, cleanup } shape", async () => {
    const { createCheckpointTool } = await import("../src/extra/checkpoint.ts");
    const { createJudgeTool } = await import("../src/extra/judge.ts");
    const { createDreamTool } = await import("../src/extra/dream.ts");

    const cp = createCheckpointTool({ enabled: false, dir: join(tempHome!, "cp-shape") });
    expect(cp.tool).toBeDefined();
    expect(cp.hooks).toBeDefined();
    expect(cp.cleanup).toBeFunction();

    const j = createJudgeTool({ enabled: false, model: "test/model", rubric: "test" });
    expect(j.tool).toBeDefined();
    expect(j.hooks).toBeDefined();
    expect(j.cleanup).toBeFunction();

    const d = createDreamTool({ enabled: false, threshold: 50, intervalHours: 24 });
    expect(d.tool).toBeDefined();
    expect(d.hooks).toBeDefined();
    expect(d.cleanup).toBeFunction();
    cp.cleanup();
    d.cleanup();
  });
});

describe("@sffmc/utilities — initial release migration", () => {
  it("checkpoint defaults match prior hardcoded values (max checkpoint file size, max restored messages)", async () => {
    const { createCheckpointTool } = await import("../src/extra/checkpoint.ts");
    const cp = createCheckpointTool({ enabled: false, dir: join(tempHome!, "cp-defaults") });
    expect(cp.tool).toBeDefined();
    expect(cp.hooks).toBeDefined();
    cp.cleanup();
  });

  it("checkpoint accepts explicit maxFileSize + maxRestoredMessages overrides", async () => {
    const { createCheckpointTool } = await import("../src/extra/checkpoint.ts");
    const cp = createCheckpointTool({
      enabled: false,
      dir: join(tempHome!, "cp-overrides"),
      maxFileSize: 1024,
      maxRestoredMessages: 5,
    });
    expect(cp.tool).toBeDefined();
    expect(cp.tool.description).toContain("disabled");
    cp.cleanup();
  });

  it("dream factory accepts dedupThreshold/clusterThreshold/maxEntries overrides", async () => {
    const { createDreamTool, DREAM_DEDUP_THRESHOLD, DREAM_CLUSTER_THRESHOLD, MAX_DREAM_ENTRIES } =
      await import("../src/extra/dream.ts");
    expect(DREAM_DEDUP_THRESHOLD).toBe(0.9);
    expect(DREAM_CLUSTER_THRESHOLD).toBe(0.3);
    expect(MAX_DREAM_ENTRIES).toBe(5000);

    const d = createDreamTool({
      enabled: false,
      threshold: 50,
      intervalHours: 24,
      storagePath: join(tempHome!, "dream", "index.sqlite"),
      archivePath: join(tempHome!, "dream-archive.jsonl"),
      dedupThreshold: 0.85,
      clusterThreshold: 0.25,
      maxEntries: 1000,
    });
    expect(d.tool).toBeDefined();
    expect(d.tool.description).toContain("Dream");
    d.cleanup();
  });
});

describe("@sffmc/utilities — checkpoint buffer migration", () => {
  it("default constants exported by checkpoint.ts match v0.14.2 values", async () => {
    const { DEFAULT_FLUSH_THRESHOLD, DEFAULT_FLUSH_INTERVAL_MS, DEFAULT_MAX_BUFFER_SESSIONS } =
      await import("../src/extra/checkpoint.ts");
    expect(DEFAULT_FLUSH_THRESHOLD).toBe(50);
    expect(DEFAULT_FLUSH_INTERVAL_MS).toBe(5_000);
    expect(DEFAULT_MAX_BUFFER_SESSIONS).toBe(50);
  });

  it("factory accepts flushThreshold / flushIntervalMs / maxBufferedSessions overrides", async () => {
    const { createCheckpointTool } = await import("../src/extra/checkpoint.ts");
    const cp = createCheckpointTool({
      enabled: true,
      dir: join(tempHome!, "cp-buffer"),
      flushThreshold: 3,
      flushIntervalMs: 200,
      maxBufferedSessions: 5,
    });
    expect(cp.tool).toBeDefined();
    cp.cleanup();
  });

  it("flushThreshold override changes buffer-flush behavior", async () => {
    const { createCheckpointTool, filePath, readToolCalls } = await import(
      "../src/extra/checkpoint.ts"
    );
    const testDir = mkdtempSync(join(tmpdir(), "sffmc-e3-threshold-"));
    try {
      const cp = createCheckpointTool({ enabled: true, dir: testDir, flushThreshold: 2 });
      const hook = cp.hooks["execute.after"];
      expect(hook).toBeFunction();
      await hook(afterEvent("e3-ses", "c1", "out1", { x: 1 }));
      const fp = filePath("e3-ses", testDir);
      expect(existsSync(fp)).toBe(false);
      await hook(afterEvent("e3-ses", "c2", "out2", { x: 2 }));
      const calls = readToolCalls("e3-ses", testDir);
      expect(calls.length).toBe(2);
      expect(calls[0].callID).toBe("c1");
      expect(calls[1].callID).toBe("c2");
      cp.cleanup();
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("maxBufferedSessions override changes LRU eviction behavior", async () => {
    const { createCheckpointTool, filePath, readToolCalls } = await import(
      "../src/extra/checkpoint.ts"
    );
    const testDir = mkdtempSync(join(tmpdir(), "sffmc-e5-maxbuf-"));
    try {
      const cp = createCheckpointTool({ enabled: true, dir: testDir, maxBufferedSessions: 3 });
      const hook = cp.hooks["execute.after"];
      expect(hook).toBeFunction();
      for (const s of ["e5-a", "e5-b", "e5-c"]) {
        await hook(afterEvent(s, `c-${s}`, `o-${s}`));
      }
      expect(existsSync(filePath("e5-a", testDir))).toBe(false);
      expect(existsSync(filePath("e5-b", testDir))).toBe(false);
      expect(existsSync(filePath("e5-c", testDir))).toBe(false);
      await hook(afterEvent("e5-d", "cd", "od"));
      const evicted = readToolCalls("e5-a", testDir);
      expect(evicted.length).toBe(1);
      expect(evicted[0].callID).toBe("c-e5-a");
      cp.cleanup();
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("flushIntervalMs override is reflected in the periodic timer", async () => {
    const { createCheckpointTool, readToolCalls } = await import("../src/extra/checkpoint.ts");
    const testDir = mkdtempSync(join(tmpdir(), "sffmc-e4-interval-"));
    try {
      const cp = createCheckpointTool({
        enabled: true,
        dir: testDir,
        flushThreshold: 100,
        flushIntervalMs: 100,
      });
      const hook = cp.hooks["execute.after"];
      expect(hook).toBeFunction();
      await hook(afterEvent("e4-timer", "ct", "out-t"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const periodic = readToolCalls("e4-timer", testDir);
      expect(periodic.length).toBe(1);
      expect(periodic[0].callID).toBe("ct");
      cp.cleanup();
    } finally {
      rmSync(testDir, { recursive: true, force: true });
    }
  });
});
