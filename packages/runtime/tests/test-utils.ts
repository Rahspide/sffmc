// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Shared helpers for the coverage test suite. Existing files (resume.test.ts,
// runtime-coverage.test.ts, journal-race.test.ts) each set up their own
// tmpDir + persistence; this module is for new tests that need mock
// PluginContexts or pre-canned journal seeds.

import type { GenerateArgs, GenerateResult, PluginContext } from "../src/runtime.ts"

/** Mock PluginContext with NO generation port. Used by callLLM fallback tests
 *  (`callLLM` returns the "no LLM client available" message). */
export function makeNoClientCtx(): PluginContext {
  return {
    config: {},
    // deliberately no `generate` field — `ctx.generate` is undefined
  }
}

export interface GenerateCall {
  readonly prompt: string
  readonly model?: GenerateArgs["model"]
}

/** Build a PluginContext whose `generate` is a spy that records every call.
 *  Used to assert how `callLLM` composes the prompt and parses the model. */
export function makeGenerateSpyCtx(): PluginContext & { calls: GenerateCall[] } {
  const calls: GenerateCall[] = []
  return {
    config: {},
    calls,
    generate: async (args: GenerateArgs): Promise<GenerateResult> => {
      calls.push({ prompt: args.prompt, model: args.model })
      return { text: "spy" }
    },
  }
}
