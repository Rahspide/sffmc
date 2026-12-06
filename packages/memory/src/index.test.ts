// SPDX-License-Identifier: MIT
// @sffmc/memory — see ../../LICENSE

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import memory, { id } from "./index.ts";
import { createFakeV2Context } from "../test/_fake-v2-ctx.ts";

let tmp: string;

function makeCtx() {
  return createFakeV2Context({
    directory: join(tmp, "project"),
    options: {
      configHome: join(tmp, "config"),
      storagePath: join(tmp, "memory", "memory.db"),
      checkpoint: false,
      judge: false,
      dream: false,
      checkpoint_dir: join(tmp, "checkpoints"),
      dream_archive_path: join(tmp, "archive.jsonl"),
    },
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sffmc-memory-plugin-"));
  mkdirSync(join(tmp, "project"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("@sffmc/memory plugin definition", () => {
  test("id is @sffmc/memory and the default export is a v2 plugin", () => {
    expect(id).toBe("@sffmc/memory");
    expect(memory.id).toBe("@sffmc/memory");
    expect(memory.setup).toBeFunction();
    expect("server" in memory).toBe(false);
  });

  test("setup registers three tools, in order, through one transform", async () => {
    const fake = makeCtx();
    const cleanup = await memory.setup(fake.ctx);
    expect(cleanup).toBeFunction();
    expect(fake.addedTools.map((tool) => tool.name)).toEqual([
      "extra_checkpoint",
      "extra_judge",
      "extra_dream",
    ]);
    expect(fake.registeredNames().tool.filter((name) => name === "transform")).toEqual([
      "transform",
    ]);
    expect(fake.registeredNames().session.filter((name) => name === "context")).toEqual([
      "context",
    ]);
    expect(fake.registeredNames().tool.filter((name) => name === "execute.after")).toEqual([
      "execute.after",
    ]);

    for (const tool of fake.addedTools) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.input).toBeDefined();
      expect(tool.execute).toBeFunction();
    }
    if (cleanup) await cleanup();
  });

  test("cleanup disposes registrations and stops the event subscription", async () => {
    const fake = makeCtx();
    const cleanup = await memory.setup(fake.ctx);
    expect(fake.subscribeRecords.length).toBeGreaterThan(0);
    expect(fake.hub.activeSubscriptions).toBeGreaterThan(0);
    if (cleanup) await cleanup();
    expect(fake.hub.activeSubscriptions).toBe(0);
    expect(fake.toolRegistrations.every((registration) => registration.disposed)).toBe(true);
    expect(fake.sessionRegistrations.every((registration) => registration.disposed)).toBe(true);
  });
});
