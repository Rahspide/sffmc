// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// MCP tool dispatch, extracted from WorkflowRuntime per the v0.16.0
// refactor plan (ora-7, Phase 4). The runtime holds a reference to
// an `McpDispatcher` instance and delegates `dispatchMcpList` /
// `dispatchMcpCall` to it, preserving the call-site shape while
// moving the implementation into a focused module.
//
// Why a class (not free functions): the two methods share a single
// dependency (the router) and form a small bounded operation surface
// (list tools, call a tool). Bundling them makes the dependency
// graph explicit and unit-testable in isolation.
//
// wave 2e: dispatch no longer goes through the host SDK. The v2 plugin
// context exposes no host tool-call surface, so the runtime owns an MCP
// client (`mcp-client.ts` + `mcp-registry.ts`) and connects to the servers
// listed in `workflow.yaml`. The guards below are unchanged: budget,
// recursion depth, and the attempt/error record on the bridge.

import { createLogger } from "@sffmc/utilities"
import { resolveMcpServers } from "./mcp-discovery.ts"
import { McpRegistry } from "./mcp-registry.ts"
import type { McpToolRouter } from "./mcp-registry.ts"
import type { IMcpDispatcher } from "./runtime-services.ts"
import type { PluginContext } from "./runtime.ts"
import type { InternalRunEntry } from "./internal-run-entry.ts"
import type { HostMcpServer, McpServerSpec } from "./mcp-types.ts"
import type { JsonValue } from "./runs.ts"
import { toErrorMessage } from "./errors.ts"

const log = createLogger("workflow")

export interface McpDispatcherDeps {
  /** Lazy getter for the plugin context port. Lazy because the host may be
   *  swapped after construction; reading it at call time is correct.
   *  Only `listHostMcp` is read here — the transport comes from config. */
  getCtx: () => PluginContext
  /** Resolved `workflow.yaml` `mcp:` entries. Read lazily: the runtime loads
   *  its config on `start()`, which is before any script can call a tool. */
  getServers: () => readonly McpServerSpec[]
  /** Test seam: replace the real registry with a fake router. Production
   *  callers omit it and get `McpRegistry` over the configured servers. */
  createRouter?: (deps: { servers: readonly McpServerSpec[] }) => Promise<McpToolRouter>
}

export class McpDispatcher implements IMcpDispatcher {
  private router: McpToolRouter | null = null
  private routerPromise: Promise<McpToolRouter> | null = null

  constructor(private readonly deps: McpDispatcherDeps) {}

  /** List the qualified MCP tool names a workflow script can call.
   *
   *  Returns the runtime's own server tools (`server__tool`), not the host
   *  tool inventory: `mcp.call()` can only dispatch the former under v2, and
   *  a list of uncallable names is worse than a short list. Host tool names
   *  stay available to `agent({ tools: "INHERIT" })` through
   *  `mcp-resolver.ts`. */
  async list(_entry: InternalRunEntry): Promise<string[]> {
    try {
      const router = await this.resolveRouter()
      return [...(await router.listTools())]
    } catch (e) {
      log.debug("mcp.list() failed; returning no tools:", e)
      return []
    }
  }

  /** Dispatch a single MCP tool call through the runtime's own client.
   *  Enforces two guards before the dispatch:
   *  1. **Budget gate** — per-run cap on MCP calls (bridge.checkBudget)
   *  2. **Recursion guard** — short-circuit if a misbehaving MCP tool
   *     triggers another workflow/MCP call before the roundtrip
   *     (bridge.enterDispatch)
   *  Records the attempt on the happy path and on failure (so the
   *  budget reflects real MCP load, not just successes). */
  async call(
    entry: InternalRunEntry,
    name: string,
    args: JsonValue,
  ): Promise<JsonValue> {
    const bridge = entry.mcpBridge

    // Budget gate (lifecycle cap of MCP calls per run).
    const budgetReject = bridge.checkBudget()
    if (budgetReject !== null) {
      bridge.recordRejected(name, args, budgetReject)
      throw new Error(`[workflow:mcp] ${budgetReject}`)
    }

    // Recursion guard — a misbehaving MCP tool that triggers another
    // workflow agent (or another MCP call) is short-circuited before the
    // dispatch rather than after.
    if (!bridge.enterDispatch()) {
      bridge.recordRejected(name, args, "MCP recursion depth exceeded")
      throw new Error(`[workflow:mcp] recursion depth limit exceeded`)
    }

    try {
      const router = await this.resolveRouter()
      const result = await router.call(name, args)
      bridge.recordCall(name, args)
      return result
    } catch (e) {
      // The happy path already counted the call; a failed dispatch is still
      // an attempt, so the budget reflects real MCP load.
      bridge.recordError(name, args, toErrorMessage(e))
      throw e
    } finally {
      bridge.leaveDispatch()
    }
  }

  /** Close every MCP connection. Called from the plugin's teardown. */
  async close(): Promise<void> {
    const router = this.router
    this.router = null
    this.routerPromise = null
    if (router !== null) await router.close()
  }

  // ── internals ─────────────────────────────────────────────────────────

  private async resolveRouter(): Promise<McpToolRouter> {
    if (this.router !== null) return this.router
    if (this.routerPromise !== null) return this.routerPromise

    const build = this.buildRouter()
    this.routerPromise = build
    try {
      const router = await build
      this.router = router
      return router
    } finally {
      this.routerPromise = null
    }
  }

  private async buildRouter(): Promise<McpToolRouter> {
    const host = await this.listHostServers()
    const { servers, skipped } = resolveMcpServers({
      configured: this.deps.getServers(),
      host,
    })
    for (const entry of skipped) {
      log.warn(`mcp: skipping "${entry.name}" — ${entry.reason}`)
    }

    if (this.deps.createRouter !== undefined) {
      return this.deps.createRouter({ servers })
    }
    return new McpRegistry({ servers })
  }

  /** `ctx.mcp.list()` narrowed to name+status. Failures are swallowed into
   *  null ("no opinion"), never into "no servers". */
  private async listHostServers(): Promise<readonly HostMcpServer[] | null> {
    try {
      const discovered = await this.deps.getCtx().listHostMcp?.()
      return discovered ?? null
    } catch (e) {
      log.debug("ctx.mcp.list() failed; ignoring host server statuses:", e)
      return null
    }
  }
}
