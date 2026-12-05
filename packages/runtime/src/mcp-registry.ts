// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// The namespace layer: one flat tool namespace over N MCP servers.
//
// Problem: two servers routinely expose a tool with the same name (`search`,
// `read`, `list`). A script that calls `mcp.call("search", …)` must not
// silently hit an arbitrary one.
//
// Scheme (stable, documented, used everywhere in the runtime):
//     <server>__<tool>
// e.g. `fs__read_file`, `github__create_issue`. The separator is a DOUBLE
// underscore, and a server name may not contain `__` (enforced by
// `McpServerSpecSchema`), so a qualified name always splits into exactly
// two parts.
//
// Resolution in `call()`:
//   1. exact qualified name → that tool;
//   2. bare tool name exposed by exactly one server → that tool;
//   3. bare tool name exposed by several servers → `McpToolNotFoundError`
//      listing the qualified names (never a silent pick);
//   4. unknown → `McpToolNotFoundError`.
//
// A server that cannot be reached does not break the others: its tools are
// simply absent from the catalogue, and a call naming one of them reports
// which server is down instead of "unknown tool".

import { createLogger } from "@sffmc/utilities"
import type { JsonValue } from "./runs.ts"
import { McpToolNotFoundError, McpTransportError } from "./mcp-errors.ts"
import { McpServerClient } from "./mcp-client.ts"
import type { McpServerSpec } from "./mcp-types.ts"

const log = createLogger("workflow")

/** Namespace separator between server and tool name. */
export const MCP_TOOL_SEPARATOR = "__"

/** Build the qualified name a script uses for a server tool. */
export function qualifyToolName(server: string, tool: string): string {
  return `${server}${MCP_TOOL_SEPARATOR}${tool}`
}

/** The narrow surface the dispatcher needs — an interface (not the class) so
 *  tests can inject a fake router without spawning anything. */
export interface McpToolRouter {
  /** Qualified names of every tool currently reachable. */
  listTools(): Promise<readonly string[]>
  /** Invoke by qualified name, or by bare name when it is unambiguous. */
  call(name: string, args: JsonValue): Promise<JsonValue>
  /** Close every connection. Idempotent. */
  close(): Promise<void>
}

export interface McpRegistryDeps {
  /** Servers to connect to (already filtered by `resolveMcpServers`). */
  readonly servers: readonly McpServerSpec[]
  /** Sleep hook for the per-client reconnect backoff (tests record it). */
  readonly delay?: (ms: number) => Promise<void>
}

interface ToolRoute {
  readonly client: McpServerClient
  /** Server-local tool name (without the namespace prefix). */
  readonly tool: string
}

export class McpRegistry implements McpToolRouter {
  private readonly clients: McpServerClient[]
  private routes = new Map<string, ToolRoute>()
  private bareRoutes = new Map<string, string[]>()
  /** Servers whose catalogue could not be read on the last index attempt. */
  private unavailable = new Map<string, string>()
  private indexed = false
  private indexing: Promise<void> | null = null

  constructor(deps: McpRegistryDeps) {
    this.clients = deps.servers.map(
      (spec) => new McpServerClient({ spec, delay: deps.delay }),
    )
  }

  /** Qualified names of every reachable tool, sorted for deterministic
   *  output (a workflow script diffing two lists should not see churn). */
  async listTools(): Promise<readonly string[]> {
    await this.ensureIndex()
    return [...this.routes.keys()].sort()
  }

  async call(name: string, args: JsonValue): Promise<JsonValue> {
    await this.ensureIndex()
    const direct = this.routes.get(name)
    if (direct !== undefined) return direct.client.callTool(direct.tool, args)

    const bare = this.bareRoutes.get(name)
    if (bare !== undefined && bare.length === 1) {
      const only = bare[0]
      if (only !== undefined) {
        const route = this.routes.get(only)
        if (route !== undefined) return route.client.callTool(route.tool, args)
      }
    }
    if (bare !== undefined && bare.length > 1) {
      throw new McpToolNotFoundError(name, bare)
    }

    // A miss may mean the catalogue is stale (a server added a tool after the
    // first listing). Refresh once, then decide.
    await this.refresh()
    const retried = this.routes.get(name)
    if (retried !== undefined) return retried.client.callTool(retried.tool, args)
    const retriedBare = this.bareRoutes.get(name)
    if (retriedBare !== undefined && retriedBare.length === 1) {
      const only = retriedBare[0]
      if (only !== undefined) {
        const route = this.routes.get(only)
        if (route !== undefined) return route.client.callTool(route.tool, args)
      }
    }
    if (retriedBare !== undefined && retriedBare.length > 1) {
      throw new McpToolNotFoundError(name, retriedBare)
    }

    // Name a downed server explicitly: "github__search → server github is
    // unreachable" beats "tool not found".
    for (const [server, reason] of this.unavailable) {
      if (name.startsWith(`${server}${MCP_TOOL_SEPARATOR}`)) {
        throw new McpTransportError(`MCP server "${server}" is unreachable: ${reason}`)
      }
    }
    throw new McpToolNotFoundError(name, [])
  }

  async close(): Promise<void> {
    this.routes.clear()
    this.bareRoutes.clear()
    this.unavailable.clear()
    this.indexed = false
    await Promise.allSettled(this.clients.map((client) => client.close()))
  }

  // ── internals ─────────────────────────────────────────────────────────

  private async ensureIndex(): Promise<void> {
    if (this.indexed) return
    if (this.indexing !== null) return this.indexing
    const build = this.buildIndex()
    this.indexing = build
    try {
      await build
    } finally {
      this.indexing = null
    }
  }

  private async refresh(): Promise<void> {
    this.indexed = false
    this.routes = new Map<string, ToolRoute>()
    this.bareRoutes = new Map<string, string[]>()
    this.unavailable = new Map<string, string>()
    await this.ensureIndex()
  }

  private async buildIndex(): Promise<void> {
    const results = await Promise.allSettled(
      this.clients.map(async (client) => ({
        client,
        tools: await client.listTools(),
      })),
    )

    for (const [index, result] of results.entries()) {
      const client = this.clients[index]
      if (client === undefined) continue
      if (result.status === "rejected") {
        const reason =
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        this.unavailable.set(client.name, reason)
        log.warn(`mcp: "${client.name}" is unreachable — ${reason}`)
        continue
      }
      for (const tool of result.value.tools) {
        const qualified = qualifyToolName(client.name, tool.name)
        this.routes.set(qualified, { client, tool: tool.name })
        const bucket = this.bareRoutes.get(tool.name)
        if (bucket === undefined) this.bareRoutes.set(tool.name, [qualified])
        else bucket.push(qualified)
      }
    }
    this.indexed = true
  }
}
