// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Single v2 plugin entry. The workflow engine (`WorkflowRuntime`) is
// SDK-agnostic: it talks to the `PluginContext` port in `runtime.ts`, and
// this file is the only adapter between that port and the OpenCode SDK.
//   - `ctx.experimental.generate.text`   → port `generate`
//   - `ctx.tool.list()`                  → port `toolList`
//   - port `toolCall` stays unset        → MCP dispatch fails closed (wave 2e)
//   - v1 `config` hook                   → `recoverOrphanedWorkflows()` in setup
//   - v1 `tool: { workflow }`            → one `ctx.tool.transform` registration
// Teardown disposes the tool registration, then closes the runtime (aborts
// live runs, clears flush timers, closes the persistence DB).

import { Plugin } from "@opencode/plugin"
import type { SffmcPlugin } from "@sffmc/utilities"
import { createLogger, loadConfig } from "@sffmc/utilities"
import * as v from "valibot"

import { WorkflowRuntime } from "./runtime.ts"
import type { PluginContext as RuntimeContext } from "./runtime.ts"
import { createWorkflowTool } from "./tool.ts"
import type { WorkflowAgentFailedEvent, WorkflowFinishedEvent } from "./events.ts"
import { DEFAULT_WORKFLOW_CONFIG, type WorkflowConfig } from "./types.ts"

const log = createLogger("workflow")

/** v2 setup context — the exact SDK type, so the adapter below cannot drift. */
type NativeContext = Parameters<SffmcPlugin["setup"]>[0]

// Re-export types for consumers
export type {
  WorkflowStatus,
  WorkflowRun,
  WorkflowStep,
  JournalEvent,
  RunEntry,
  WorkflowConfig,
  SandboxConstraints,
  AgentOptions,
  AgentResult,
  AgentFailureReason,
  WorkflowStartInput,
  WorkflowStatusOutput,
  WorkflowOutcome,
  WorkflowError,
} from "./types.ts"

export { DEFAULT_WORKFLOW_CONFIG } from "./types.ts"
export { DEFAULT_GRACE_PERIOD_MS, DEFAULT_SANDBOX_CONSTRAINTS, MAX_GRACE_PERIOD_MS } from "./constants.ts"
export { WorkflowPersistence } from "./persistence.ts"
export { parseMeta } from "./meta.ts"
export { resolveWorkflow, isInlineScript } from "./resolve.ts"
export { registerBuiltin, getBuiltin, loadBuiltin, listBuiltins } from "./builtin-registry.ts"
export { createEventBus, WorkflowEventEmitter } from "./events.ts"
export { createWorkflowTool } from "./tool.ts"
export { WorkflowRuntime, type RuntimeOpts } from "./runtime.ts"
export { startWorkflowWatcher, type WorkflowFileChangedEvent } from "./workflow-watcher.ts"

// ---------------------------------------------------------------------------
// Options → engine config
// ---------------------------------------------------------------------------

/** Workflow-config keys that may also arrive through the v2 plugin options
 *  bag. They are the fallback behind `workflow.yaml` in
 *  `RuntimeConfig.resolve()`; `gracePeriodMs` is not here because the
 *  runtime owns it explicitly (`setGracePeriodMs`). */
const WORKFLOW_LIMIT_KEYS = [
  "maxSteps",
  "maxTokens",
  "maxWallClockMs",
  "perStepTimeoutMs",
] as const satisfies ReadonlyArray<keyof WorkflowConfig>

/** Narrow the open `ctx.options` bag to the numeric workflow limits. A typo
 *  or a non-numeric value is ignored rather than replacing a limit. */
function configFromOptions(
  options: NativeContext["options"],
): Partial<WorkflowConfig> | undefined {
  const overrides: Partial<WorkflowConfig> = {}
  let hasOverride = false
  for (const key of WORKFLOW_LIMIT_KEYS) {
    const parsed = v.safeParse(v.number(), options[key])
    if (!parsed.success) continue
    overrides[key] = parsed.output
    hasOverride = true
  }
  return hasOverride ? overrides : undefined
}

/** Build the engine-facing port from the v2 setup context. */
function runtimeContext(ctx: NativeContext): RuntimeContext {
  const port: RuntimeContext = {
    generate: ({ prompt, model }) =>
      ctx.experimental.generate.text({ prompt, model: model ?? null }),
    toolList: async () => {
      const tools = await ctx.tool.list()
      return tools.map((tool) => tool.name)
    },
    // `toolCall` is intentionally absent: the v2 plugin context has no host
    // tool-call surface, so `McpDispatcher` fails closed until wave 2e.
  }
  const config = configFromOptions(ctx.options)
  if (config) port.config = config
  return port
}

export const id = "@sffmc/runtime"

export const plugin = Plugin.define({
  id,
  async setup(ctx) {
    // workflow recovery grace period — load user YAML config (gracePeriodMs +
    // other workflow limits) once at startup. The runtime reads
    // `this.gracePeriodMs` directly so `recoverOrphanedWorkflows()` can run
    // without hitting disk.
    const cfg = await loadConfig<typeof DEFAULT_WORKFLOW_CONFIG>(
      "workflow",
      DEFAULT_WORKFLOW_CONFIG,
    )

    const runtime = new WorkflowRuntime(runtimeContext(ctx))
    try {
      runtime.setGracePeriodMs(cfg.gracePeriodMs)
    } catch (err) {
      log.warn(
        `workflow: invalid gracePeriodMs=${cfg.gracePeriodMs} — using default ${DEFAULT_WORKFLOW_CONFIG.gracePeriodMs}:`,
        err,
      )
    }

    // Register observability listeners on the runtime's event bus
    runtime.events.on("workflow:agent_failed", (e) => {
      // SAFETY: event emitter is typed as `unknown`; WorkflowAgentFailedEvent is the documented payload shape for "workflow:agent_failed"
      const ev = e as WorkflowAgentFailedEvent
      log.warn(`agent ${ev.agentKey} in ${ev.runID} failed: ${ev.reason}`)
    })

    runtime.events.on("workflow:finished", (e) => {
      // SAFETY: event emitter is typed as `unknown`; WorkflowFinishedEvent is the documented payload shape for "workflow:finished"
      const ev = e as WorkflowFinishedEvent
      if (ev.status !== "completed") {
        log.warn(`${ev.runID} finished: ${ev.status}${ev.error ? ` — ${ev.error}` : ""}`)
      }
    })

    const tool = createWorkflowTool(runtime)

    // Replaces the v1 `config` hook: recover runs orphaned by a restart once,
    // before the tool can be called. A recovery failure is logged, not fatal —
    // a corrupt row must not leave the session without the workflow tool.
    try {
      await runtime.recoverOrphanedWorkflows()
    } catch (err) {
      log.warn("workflow: orphaned-run recovery failed; continuing without it:", err)
    }

    const registration = await ctx.tool.transform((editor) => {
      editor.add(tool)
    })

    return async () => {
      await registration.dispose()
      runtime.close()
    }
  },
} satisfies SffmcPlugin)

export default plugin
