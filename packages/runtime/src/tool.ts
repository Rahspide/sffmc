// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

import * as v from "valibot"
import type { WorkflowRuntime } from "./runtime.ts"
import type { WorkflowOutcome } from "./types.ts"
import { WORKFLOW_SEARCH_DIRS } from "./constants.ts"

// ---------------------------------------------------------------------------
// Discriminated union type for compile-time validation
// ---------------------------------------------------------------------------

type WorkflowToolArgs =
  | { operation: "run"; name?: string; script?: string; args?: unknown; workspace?: string }
  | { operation: "status"; run_id: string }
  | { operation: "wait"; run_id: string; timeout_ms?: number }
  | { operation: "cancel"; run_id: string }
  | { operation: "resume"; run_id: string; agent_timeout_ms?: number }

// ---------------------------------------------------------------------------
// Tool factory — creates a tool object closed over the runtime instance
// ---------------------------------------------------------------------------

/** Valibot primitive schemas used at the I/O boundary to discriminate
 *  workflow-tool args without `typeof` runtime checks. */
const ToolInputObjectSchema = v.object({ operation: v.string() })

/** v2 tool-call context subset the workflow tool reads. Reading `signal`
 *  opts the tool into the host's cooperative stop: a session stop aborts the
 *  signal and the blocking `wait` returns its stop result instead of running
 *  to the workflow's own timeout. */
export type WorkflowToolContext = { readonly signal?: AbortSignal }

type WaitOutcome =
  | { readonly kind: "outcome"; readonly outcome: WorkflowOutcome }
  | { readonly kind: "aborted" }

/** `runtime.wait()` raced against the tool-call stop signal. The run itself
 *  keeps running — stopping the session is not cancelling the workflow. */
async function waitWithStop(
  runtime: WorkflowRuntime,
  runID: string,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<WaitOutcome> {
  const work = runtime.wait({ runID, timeoutMs })
  if (!signal) return { kind: "outcome", outcome: await work }
  if (signal.aborted) return { kind: "aborted" }

  let onAbort: (() => void) | undefined
  const stopped = new Promise<WaitOutcome>((resolve) => {
    onAbort = () => resolve({ kind: "aborted" })
    signal.addEventListener("abort", onAbort, { once: true })
  })

  try {
    return await Promise.race([
      work.then((outcome): WaitOutcome => ({ kind: "outcome", outcome })),
      stopped,
    ])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

export function createWorkflowTool(runtime: WorkflowRuntime) {
  return {
    name: "workflow",
    description: `Run, monitor, and resume multi-step orchestrated workflows. Use this for tasks with 5+ sequential steps or any fan-out (parallel) work that needs to be durable across the LLM session.

5 operations:
- run: start a new workflow. Provide either a saved name (from one of: ${WORKFLOW_SEARCH_DIRS.map((d) => `\`${d}/\``).join(", ")}), inline script (with export const meta), or file path to a .ts script.
- status: poll progress. Returns steps completed, last output, elapsed time.
- wait: block until completion (or timeout). Use when you want to wait for the workflow before continuing.
- cancel: stop a running workflow.
- resume: resume a crashed/cancelled workflow from last checkpoint.

NEVER use this for single-step tasks — direct agent calls are faster and cheaper.

If script is provided, it MUST start with: \`export const meta = { name, description, whenToUse, phases: [...] }\`

Examples:
  workflow({ operation: "run", name: "deep-research", args: { question: "..." } })
  workflow({ operation: "status", run_id: "wf_abc123" })
  workflow({ operation: "wait", run_id: "wf_abc123", timeout_ms: 60000 })
`,

    // Schema for LLM tool registration (JSON Schema format, carried over
    // unchanged from the v1 `parameters` field).
    input: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: ["run", "status", "wait", "cancel", "resume"],
          description: "Which operation to perform",
        },
        name: {
          type: "string",
          description: "Name of a built-in or saved workflow to run (EITHER name OR script, not both)",
        },
        script: {
          type: "string",
          description: "Inline JS workflow script (EITHER name OR script, not both)",
        },
        args: {
          description: "JSON value exposed to the script as `args`",
        },
        workspace: {
          type: "string",
          description: "Absolute dir the script's file primitives are jailed to",
        },
        run_id: {
          type: "string",
          description: "Workflow run ID (wf_...) for status/wait/cancel/resume",
        },
        timeout_ms: {
          type: "number",
          description: "Max milliseconds to wait before returning",
        },
        agent_timeout_ms: {
          type: "number",
          description: "Per-agent timeout for resumed run (ms)",
        },
      },
      required: ["operation"],
    },

    execute: async (
      args: WorkflowToolArgs,
      context?: WorkflowToolContext,
    ): Promise<{ content: string }> => {
      // Quick runtime guard — LLM may send malformed args despite schema.
      // Valibot's v.object({ operation: v.string() }) replaces the
      // historical `typeof === "object" && !== null && operation typeof
      // === "string"` ladder: the schema's v.is rejects null, arrays,
      // and primitives in one call, and the nested v.string() schema
      // narrows operation to a string at the boundary.
      if (!v.is(ToolInputObjectSchema, args)) {
        return { content: "Error: workflow tool requires 'operation' field (run|status|wait|cancel|resume)" }
      }

      try {
        switch (args.operation) {
          case "run": {
            if (!args.name && !args.script) {
              return { content: "Error: workflow run: provide either `name` or `script`" }
            }
            if (args.name && args.script) {
              return { content: "Error: workflow run: provide either `name` or `script`, not both" }
            }
            // SAFETY: object literal is cast to runtime.start's first parameter type via Parameters<>; field names match StartInput and tool args are validated upstream
            const startInput = {
              name: args.name,
              script: args.script,
              args: args.args,
              workspace: args.workspace,
              sessionID: "tool-call",
              // SAFETY: object literal is cast to runtime.start's first parameter type via Parameters<>; field names match StartInput and tool args are validated upstream
            } as Parameters<typeof runtime.start>[0]
            return { content: JSON.stringify(await runtime.start(startInput)) }
          }
          case "status": {
            if (!args.run_id) {
              return { content: "Error: workflow status: `run_id` is required" }
            }
            return { content: JSON.stringify(await runtime.status({ runID: args.run_id })) }
          }
          case "wait": {
            if (!args.run_id) {
              return { content: "Error: workflow wait: `run_id` is required" }
            }
            const waited = await waitWithStop(runtime, args.run_id, args.timeout_ms, context?.signal)
            if (waited.kind === "aborted") {
              return { content: `Error: workflow wait aborted (call stopped) — run ${args.run_id} is still running` }
            }
            return { content: JSON.stringify(waited.outcome) }
          }
          case "cancel": {
            if (!args.run_id) {
              return { content: "Error: workflow cancel: `run_id` is required" }
            }
            await runtime.cancel({ runID: args.run_id })
            return { content: JSON.stringify({ cancelled: args.run_id }) }
          }
          case "resume": {
            if (!args.run_id) {
              return { content: "Error: workflow resume: `run_id` is required" }
            }
            return { content: JSON.stringify(await runtime.resume({ runID: args.run_id, agentTimeoutMs: args.agent_timeout_ms })) }
          }
          default:
            // SAFETY: default branch runs after the validated switch cases; the cast mirrors the v.is check above (args is narrowed to object with string .operation)
            return { content: `Error: unknown operation "${(args as { operation: unknown }).operation}". Valid: run, status, wait, cancel, resume` }
        }
      } catch (e) {
        return { content: `Error: ${e instanceof Error ? e.message : String(e)}` }
      }
    },
  } as const
}
