// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Contract tests for the max-mode v2 entry:
//   - one `Plugin.define` with a unique id
//   - `/max` is dispatched from the admitted-prompt hook (not command.transform)
//   - `system.transform` + `messages.transform` are ONE `context` callback that
//     injects the winner once, into `system`
//   - every LLM call goes through `experimental.generate.text`
//   - `/max execute` re-arms only its own session
//
// Behaviour is exercised through `registerMaxMode()` with an explicit state, so
// no test reads or writes the user's `~/.config/SFFMC/max-mode.yaml`
// (`os.homedir()` is cached at process start, so a test cannot repoint it).

import { describe, expect, test } from "bun:test";
import maxMode, { id } from "../../src/max-mode/src/index.ts";
import { registerMaxMode } from "../../src/max-mode/src/max-mode-hooks.ts";
import { defaultConfig, type MaxModeConfig, type PluginState } from "../../src/max-mode/src/max-mode-config.ts";
import { createRestoreState } from "../../src/max-mode/src/restore.ts";
import {
  createFakeCognitionContext,
  makeContextEvent,
  type GenerateCall,
} from "../_fake-v2-ctx.ts";

const VERDICT = JSON.stringify({ winner: 0, reasoning: "best", confidence: 0.9 });

function stateWith(overrides: Partial<MaxModeConfig> = {}): PluginState {
  return {
    config: { ...defaultConfig, ...overrides },
    restore: createRestoreState(),
    maxUsedSessions: new Set(),
    pendingResults: new Map(),
  };
}

async function registered(overrides: Partial<MaxModeConfig> = {}) {
  const fake = createFakeCognitionContext({
    generate: (call: GenerateCall) =>
      call.prompt.includes("You are a judge") ? VERDICT : "draft answer",
  });
  const cleanup = await registerMaxMode(fake.ctx, stateWith(overrides));
  return { fake, cleanup };
}

describe("sffmc.cognition.max-mode plugin contract", () => {
  test("id is unique and the default export is the definition", () => {
    expect(id).toBe("sffmc.cognition.max-mode");
    expect(maxMode.id).toBe(id);
    expect(maxMode.setup).toBeFunction();
  });

  test("setup registers exactly one prompt hook and one context hook, no tool hooks", async () => {
    const fake = createFakeCognitionContext();
    await maxMode.setup(fake.ctx);
    expect([...fake.registeredSessionHooks()].sort()).toEqual(["context", "prompt"]);
    expect(fake.toolRegistrations).toHaveLength(0);
  });

  test("a non-/max prompt is ignored", async () => {
    const { fake } = await registered();
    await fake.runPrompt("please fix the build");
    expect(fake.generateCalls).toHaveLength(0);
  });

  test("/max runs n_candidates + 1 judge calls through experimental.generate.text", async () => {
    const { fake } = await registered();
    await fake.runPrompt("/max fix the flaky test");

    // default n_candidates = 3, plus one judge call
    expect(fake.generateCalls).toHaveLength(4);
    expect(fake.generateCalls[0]?.prompt).toContain("Candidate #1 of 3");
    expect(fake.generateCalls[0]?.prompt).toContain("fix the flaky test");
    expect(fake.generateCalls[3]?.prompt).toContain("You are a judge selecting the best");
  });

  test("candidate_models and judge_model map to provider/id model refs", async () => {
    const { fake } = await registered({
      candidate_models: ["acme/cand"],
      judge_model: "acme/judge",
    });
    await fake.runPrompt("/max anything");

    expect(fake.generateCalls[0]?.model).toEqual({ providerID: "acme", id: "cand" });
    expect(fake.generateCalls[3]?.model).toEqual({ providerID: "acme", id: "judge" });
  });

  test("the single context callback injects the winner into system exactly once", async () => {
    const { fake } = await registered();
    await fake.runPrompt("/max solve it");

    const first = makeContextEvent("session-1", [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);
    await fake.runContext(first);
    expect(first.system).toHaveLength(2);
    expect(first.system[1]?.text).toContain("MAX MODE VERDICT");
    // messages are not rewritten — the winner is a system part only
    expect(first.messages).toHaveLength(1);

    const second = makeContextEvent("session-1");
    await fake.runContext(second);
    expect(second.system).toHaveLength(1);
  });

  test("/max execute re-arms only its own session", async () => {
    const { fake } = await registered();

    await fake.runPrompt("/max first", "session-a");
    expect(fake.generateCalls).toHaveLength(4);
    // re-entry is suppressed for the same session
    await fake.runPrompt("/max again", "session-a");
    expect(fake.generateCalls).toHaveLength(4);
    // a second session is not suppressed by the first one
    await fake.runPrompt("/max other", "session-b");
    expect(fake.generateCalls).toHaveLength(8);

    await fake.runPrompt("/max execute", "session-a");
    expect(fake.generateCalls).toHaveLength(8);
    await fake.runPrompt("/max resumed", "session-a");
    expect(fake.generateCalls).toHaveLength(12);
  });

  test("dry_run skips generation", async () => {
    const { fake } = await registered({ dry_run: true });
    await fake.runPrompt("/max anything");
    expect(fake.generateCalls).toHaveLength(0);
  });

  test("teardown disposes both registrations", async () => {
    const { fake, cleanup } = await registered();
    await cleanup();
    expect(fake.sessionRegistrations.every((registration) => registration.disposed)).toBe(true);
  });
});
