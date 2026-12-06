// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

import { JSON_OBJECT_RE, createLogger } from "@sffmc/utilities"
import type { AgentOptions } from "./types.ts"
import type { InternalRunEntry } from "./internal-run-entry.ts"
import type { GenerateModelRef, PluginContext } from "./runtime.ts"
import type { JsonValue } from "./runs.ts"

const log = createLogger("workflow")

/** Return shape for `callLLM` — the definition's internal contract between
 *  the LLM port and `AgentPrimitive.executeAgentCall()`. Narrowed to what
 *  runtime consumers actually read. */
export interface CallLLMResult {
  content: Array<{ type: string; text?: string; data?: string }>
  info?: { tokens?: { input?: number; output?: number } }
  structured?: unknown
  finalText?: string
}

/** Models already reported as unparsable, so a long workflow logs once. */
const unparsableModels = new Set<string>()

/** Split `agent(..., { model })`'s free-form string into the v2 model
 *  reference. `provider/id` maps onto the structured shape; anything else
 *  (`id` alone, or no model at all) is dropped with a one-time warning so the
 *  host falls back to its default model — `experimental.generate.text`
 *  documents no behaviour for an omitted model, and inventing a provider
 *  would be worse than letting the host decide. */
function parseModelRef(model: string | undefined): GenerateModelRef | undefined {
  if (!model) return undefined
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1) {
    if (!unparsableModels.has(model)) {
      unparsableModels.add(model)
      log.warn(`workflow: model "${model}" is not "provider/id"; using the host default model`)
    }
    return undefined
  }
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
}

/** Pull the first JSON object out of a free-form answer. Used only when a
 *  schema was requested and the host returned no pre-parsed payload. */
function extractJsonObject(text: string): JsonValue | undefined {
  const match = JSON_OBJECT_RE.exec(text)
  if (!match) return undefined
  try {
    return JSON.parse(match[0])
  } catch {
    return undefined
  }
}

/** Dispatch a single LLM call from a workflow step. The result is passed
 *  back to the runtime to update counters / events. No generation port → a
 *  deterministic placeholder result is returned so the workflow can proceed
 *  (downstream code expects a non-null result; the "no LLM" case is logged
 *  in the runtime layer if it matters).
 *
 *  Pure over `ctx` (no `this`). Lifted out of `WorkflowRuntime` per v0.16.0
 *  refactor plan; the runtime class delegates here.
 *
 *  v2: `ctx.generate` is `experimental.generate.text` — one prompt in, text
 *  out, no session and no tools. `opts.tools` (MCP inheritance) therefore
 *  cannot be forwarded here; `resolveInheritedTools()` stays exported for
 *  the wave 2e bridge. */
export async function callLLM(
  ctx: PluginContext,
  _entry: InternalRunEntry,
  prompt: string,
  opts: AgentOptions,
): Promise<CallLLMResult> {
  const systemPrompt = opts.schema
    ? `You are a workflow step. Output valid JSON matching the requested schema.`
    : `You are a workflow step. Output your result directly.`

  const generate = ctx.generate
  if (!generate) {
    return { content: [{ type: "text", text: "workflow: no LLM client available" }] }
  }

  if (opts.tools !== undefined) {
    log.debug("workflow: agent `tools` is not forwarded — v2 generate.text has no tool surface")
  }

  const { text, tokens, structured } = await generate({
    prompt: `${systemPrompt}\n\n${prompt}`,
    model: parseModelRef(opts.model),
  })

  return {
    content: [{ type: "text", text }],
    info: tokens ? { tokens: { input: tokens.input, output: tokens.output } } : undefined,
    finalText: text,
    structured: structured ?? (opts.schema ? extractJsonObject(text) : undefined),
  }
}
