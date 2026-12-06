// SPDX-License-Identifier: MIT
// @sffmc/memory — native v2 setup contracts.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import memory from "../src/index.ts";
import { init, upsert } from "../src/memory.ts";
import { createCheckpointTool, readToolCalls } from "../src/extra/checkpoint.ts";
import {
  createFakeV2Context,
  makeMessage,
  makeSessionContext,
  type FakeV2Context,
  type JsonValue,
  type SessionContextEvent,
  type ToolAfterEvent,
} from "./_fake-v2-ctx.ts";

const JUDGE_TEXT = JSON.stringify({
  scores: [
    { correctness: 9, completeness: 9, conciseness: 9 },
    { correctness: 5, completeness: 5, conciseness: 5 },
  ],
  winner: 0,
  reasoning: "candidate zero wins",
});

let tmp: string;
let checkpoints: string;
let storagePath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sffmc-memory-contract-"));
  mkdirSync(join(tmp, "project"), { recursive: true });
  checkpoints = join(tmp, "checkpoints");
  storagePath = join(tmp, "memory", "memory.db");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function options(overrides: Readonly<Record<string, JsonValue>> = {}) {
  return {
    storagePath,
    checkpoint: true,
    checkpoint_dir: checkpoints,
    dream: false,
    dream_archive_path: join(tmp, "archive.jsonl"),
    judge: true,
    judge_model: "acme/judge-large",
    judge_rubric: "Score the candidates.",
    judge_auto: true,
    ...overrides,
  };
}

function makeFake(overrides: Readonly<Record<string, JsonValue>> = {}): FakeV2Context {
  return createFakeV2Context({
    directory: join(tmp, "project"),
    options: options(overrides),
    generate: () => JUDGE_TEXT,
  });
}

async function seedMemory(): Promise<void> {
  mkdirSync(join(tmp, "memory"), { recursive: true });
  const db = await init(storagePath);
  upsert(db, "memory-bank/notes.md", "notes", "project memory: use bun", 0.9);
  db.db.close();
}

async function seedCheckpoint(sessionID: string): Promise<void> {
  const cp = createCheckpointTool({ enabled: true, dir: checkpoints });
  const hook = cp.hooks["execute.after"];
  if (!hook) throw new Error("expected execute.after hook");
  await hook({
    tool: "bash",
    sessionID,
    id: "restore-call",
    input: { command: "pwd" },
    status: "completed",
    result: { content: "/tmp/project" },
  });
  cp.flushSession(sessionID);
  cp.cleanup();
}

function contextFor(sessionID: string, text: string): SessionContextEvent {
  return makeSessionContext(sessionID, [
    makeMessage("user", text),
    makeMessage(
      "assistant",
      `some result\n<!-- EXTRA_JUDGE_CANDIDATES: ${JSON.stringify(["first", "second"])} -->`,
    ),
  ]);
}

describe("memory v2 public setup contracts", () => {
  it("single context callback injects checkpoint restore, recon, then judge", async () => {
    await seedMemory();
    await seedCheckpoint("order-session");
    const fake = makeFake();
    const cleanup = await memory.setup(fake.ctx);
    try {
      const event = contextFor("order-session", "<!-- EXTRA_RESTORE: order-session -->");
      await fake.runSessionContext(event);

      // The checkpoint restore is visible as a reconstructed assistant message
      // before recon appends its system part.
      expect(
        event.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.text.includes("/tmp/project")),
        ),
      ).toBe(true);

      expect(event.system).toHaveLength(2);
      expect(event.system[1]?.text).toContain("Context Recon 8K");
      const judged = event.messages.at(-1);
      expect(judged?.role).toBe("assistant");
      const verdict = judged?.content[0]?.text ?? "";
      expect(verdict).toContain("Judge Verdict");
      expect(verdict).toContain("Winner: Candidate #0");
    } finally {
      if (cleanup) await cleanup();
    }
  });

  it("recon is injected once per session and reset by session.created", async () => {
    await seedMemory();
    const fake = makeFake({ checkpoint: false, judge: false, judge_auto: false });
    const cleanup = await memory.setup(fake.ctx);
    try {
      const first = contextFor("session-a", "hello");
      await fake.runSessionContext(first);
      expect(first.system.filter((part) => part.text.includes("Context Recon 8K"))).toHaveLength(1);

      const second = contextFor("session-a", "hello again");
      await fake.runSessionContext(second);
      expect(second.system.filter((part) => part.text.includes("Context Recon 8K"))).toHaveLength(0);

      const other = contextFor("session-b", "other session");
      await fake.runSessionContext(other);
      expect(other.system.filter((part) => part.text.includes("Context Recon 8K"))).toHaveLength(1);

      await fake.emit({ type: "session.created", data: { sessionID: "session-a" } });
      const revived = contextFor("session-a", "after restart");
      await fake.runSessionContext(revived);
      expect(revived.system.filter((part) => part.text.includes("Context Recon 8K"))).toHaveLength(1);
    } finally {
      if (cleanup) await cleanup();
    }
  });

  it("execute.after through setup persists the actual input/content/metadata and error status", async () => {
    await seedMemory();
    const fake = makeFake({ judge: false, judge_auto: false, checkpoint_flush_threshold: 1 });
    const cleanup = await memory.setup(fake.ctx);
    try {
      const completed: ToolAfterEvent = {
        tool: "bash",
        sessionID: "persist-session",
        id: "call-ok",
        input: { command: "pwd" },
        status: "completed",
        result: { content: "/tmp", metadata: { exitCode: 0 } },
      };
      await fake.runToolAfter(completed);

      const failed: ToolAfterEvent = {
        tool: "bash",
        sessionID: "persist-session",
        id: "call-fail",
        input: { command: "false" },
        status: "error",
        error: { message: "exit 1" },
      };
      await fake.runToolAfter(failed);

      const calls = readToolCalls("persist-session", checkpoints);
      expect(calls).toHaveLength(2);
      expect(calls[0].args).toEqual({ command: "pwd" });
      expect(calls[0].result).toEqual({
        status: "completed",
        content: "/tmp",
        metadata: { exitCode: 0 },
      });
      expect(calls[1].args).toEqual({ command: "false" });
      expect(calls[1].result).toEqual({ status: "error", error: { message: "exit 1" } });
    } finally {
      if (cleanup) await cleanup();
    }
  });

  it("registers the three extra tools through one transform with v2 descriptors", async () => {
    const fake = makeFake({ checkpoint: true, judge: true, dream: true, judge_auto: false });
    const cleanup = await memory.setup(fake.ctx);
    try {
      expect(fake.addedTools.map((tool) => tool.name)).toEqual([
        "extra_checkpoint",
        "extra_judge",
        "extra_dream",
      ]);
      for (const tool of fake.addedTools) {
        expect(tool.input.type).toBe("object");
        expect(tool.description.length).toBeGreaterThan(0);
      }
      const listed = await fake.addedTools[0].execute({ action: "list" });
      expect(listed.content).toBeTypeOf("string");
    } finally {
      if (cleanup) await cleanup();
    }
  });

  it("failed setup rolls back the event subscription", async () => {
    const failing = createFakeV2Context({
      directory: join(tmp, "project"),
      options: options(),
      failOn: { domain: "session", name: "context" },
    });

    await expect(memory.setup(failing.ctx)).rejects.toThrow();
    // The setup owns its internal AbortController; the host's signal is not
    // this plugin's to abort. What must be gone is every subscription.
    expect(failing.hub.activeSubscriptions).toBe(0);
  });
});
