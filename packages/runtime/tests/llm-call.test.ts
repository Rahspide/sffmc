// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

import { describe, it, expect } from "bun:test"
import { callLLM } from "../src/llm-call.ts"
import type { AgentOptions } from "../src/types.ts"
import type { InternalRunEntry } from "../src/internal-run-entry.ts"
import type { GenerateArgs, PluginContext } from "../src/runtime.ts"

// Minimal stand-ins. We do NOT want to construct a full InternalRunEntry —
// the function under test only needs it to exist (callLLM does not read
// fields from entry).
// SAFETY: test fixture; fake entry intentionally exposes no fields (callLLM does not read from entry); `as InternalRunEntry` is the documented escape hatch for empty fixtures
const fakeEntry: InternalRunEntry = {} as InternalRunEntry

const baseOpts = (overrides: Partial<AgentOptions> = {}): AgentOptions => {
  // SAFETY: object spread of `{ task: "test" }` satisfies AgentOptions structurally; cast removes the inferred literal type for return-type compatibility
  const opts = {
    task: "test",
    ...overrides,
  } as AgentOptions
  return opts
}

/** Holder for the last `generate` port call. */
interface GenerateCapture {
  last?: GenerateArgs
}

/** Capture the `generate` port calls. */
function makeCtx(capture: GenerateCapture = {}): PluginContext {
  return {
    generate: async (args) => {
      capture.last = args
      return { text: "ok" }
    },
  }
}

describe("callLLM", () => {
  it("uses JSON schema system prompt when opts.schema is set", async () => {
    const capture: GenerateCapture = {}
    const ctx = makeCtx(capture)
    await callLLM(ctx, fakeEntry, "do the thing", baseOpts({ schema: { type: "object" } }))
    expect(capture.last?.prompt).toContain("valid JSON")
  })

  it("uses plain system prompt when opts.schema is absent", async () => {
    const capture: GenerateCapture = {}
    const ctx = makeCtx(capture)
    await callLLM(ctx, fakeEntry, "do the thing", baseOpts())
    expect(capture.last?.prompt).toContain("directly")
    expect(capture.last?.prompt).not.toContain("JSON")
  })

  it("appends the user message after the system prompt", async () => {
    const capture: GenerateCapture = {}
    const ctx = makeCtx(capture)
    await callLLM(ctx, fakeEntry, "the prompt", baseOpts())
    expect(capture.last?.prompt.endsWith("the prompt")).toBe(true)
    const [system, user] = (capture.last?.prompt ?? "").split("\n\n")
    expect(system).toContain("You are a workflow step")
    expect(user).toBe("the prompt")
  })

  it("forwards opts.model as a parsed provider/id reference", async () => {
    const capture: GenerateCapture = {}
    const ctx = makeCtx(capture)
    await callLLM(ctx, fakeEntry, "x", baseOpts({ model: "gpt-4o-mini" }))
    // A bare id carries no provider, so it is dropped (host default model).
    expect(capture.last?.model).toBeUndefined()
    await callLLM(ctx, fakeEntry, "x", baseOpts({ model: "openai/gpt-4o-mini" }))
    expect(capture.last?.model).toEqual({ providerID: "openai", id: "gpt-4o-mini" })
  })

  it("returns finalText from the generated text", async () => {
    const ctx: PluginContext = { generate: async () => ({ text: "answer" }) }
    const r = await callLLM(ctx, fakeEntry, "x", baseOpts())
    expect(r.finalText).toBe("answer")
    expect(r.content).toEqual([{ type: "text", text: "answer" }])
    // No usage reported by the host → no info field.
    expect(r.info).toBeUndefined()
  })

  it("maps reported tokens into info", async () => {
    const ctx: PluginContext = {
      generate: async () => ({ text: "a", tokens: { input: 7, output: 3 } }),
    }
    const r = await callLLM(ctx, fakeEntry, "x", baseOpts())
    expect(r.info).toEqual({ tokens: { input: 7, output: 3 } })
  })

  it("extracts a JSON object for schema calls when the host returns plain text", async () => {
    const ctx: PluginContext = {
      generate: async () => ({ text: 'here you go: {"ok": 1}' }),
    }
    const r = await callLLM(ctx, fakeEntry, "x", baseOpts({ schema: { type: "object" } }))
    expect(r.structured).toEqual({ ok: 1 })
  })

  it("leaves structured undefined for non-schema calls", async () => {
    const ctx: PluginContext = { generate: async () => ({ text: '{"ok": 1}' }) }
    const r = await callLLM(ctx, fakeEntry, "x", baseOpts())
    expect(r.structured).toBeUndefined()
  })

  it("returns the fallback result when the generate port is missing", async () => {
    // SAFETY: test fixture; empty object cast as PluginContext to exercise the missing-port fallback path
    const ctx: PluginContext = {} as PluginContext
    const r = await callLLM(ctx, fakeEntry, "x", baseOpts())
    expect(r.content).toHaveLength(1)
    expect(r.content[0]?.text).toContain("no LLM client available")
    expect(r.finalText).toBeUndefined()
  })
})
