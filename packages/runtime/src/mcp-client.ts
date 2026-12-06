// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// One MCP connection: handshake, tool catalogue, calls, reconnect policy.
//
// Lifecycle
//   idle ──first call──▶ connecting ──handshake ok──▶ ready
//                            │                         │
//                            └──failure──▶ idle ◀──────┘ (transport dropped)
//   any state ──close()──▶ closed (terminal)
//
// Why lazy: a workflow may be configured with six servers and call one of
// them. Nothing is spawned or dialled until a call needs it.
//
// Reconnect: after a failed connect the client waits an exponential backoff
// (`200ms, 400ms, 800ms, …, 5s`) before the next attempt. The wait happens
// inside `ensureReady`, so the caller sees a slow call rather than an
// immediate error storm. A call that fails on a *live* connection is NOT
// retried — an MCP tool is not idempotent in general, and silently repeating
// `write_file` is worse than surfacing the failure. The connection is marked
// degraded so the next call re-handshakes.
//
// Two protocol eras. The client speaks the legacy `initialize` handshake. A
// server that answers `-32022 UnsupportedProtocolVersion` is on the stateless
// revision, where the handshake no longer exists; the client then reconnects
// without one (the HTTP transport stamps the modern version header and
// `Mcp-Method`/`Mcp-Name` on every request either way).

import * as v from "valibot"
import type { JsonValue } from "./runs.ts"
import {
  McpProtocolError,
  McpRpcError,
  McpTimeoutError,
  McpTransportError,
} from "./mcp-errors.ts"
import type { McpServerSpec, McpServerTransport } from "./mcp-types.ts"
import {
  InitializeResultSchema,
  MCP_CLIENT_INFO,
  MCP_LEGACY_PROTOCOL_VERSION,
  MCP_MAX_TOOL_PAGES,
  MCP_STATELESS_PROTOCOL_VERSION,
  MCP_UNSUPPORTED_PROTOCOL_CODE,
  ToolsListResultSchema,
  decodeToolCallResult,
  type InitializeResult,
  type McpToolDescriptor,
} from "./mcp-protocol.ts"
import { createTransport } from "./mcp-transport.ts"
import type { McpTransport } from "./mcp-transport.ts"

/** First reconnect delay; doubles per consecutive failure. */
export const MCP_BACKOFF_BASE_MS = 200

/** Reconnect delay ceiling — a dead server should not stall a workflow for
 *  minutes on every call. */
export const MCP_BACKOFF_MAX_MS = 5_000

/** Default per-call timeout. Matches the workflow's default per-step timeout
 *  so an MCP call cannot outlive the agent that made it. */
export const MCP_DEFAULT_CALL_TIMEOUT_MS = 30_000

/** Default handshake timeout. A `npx`-launched stdio server can take a while
 *  to boot, but not forever. */
export const MCP_DEFAULT_CONNECT_TIMEOUT_MS = 15_000

export interface McpClientDeps {
  readonly spec: McpServerSpec
  /** Sleep hook. Tests inject a recorder so the backoff schedule is asserted
   *  instead of waited out. */
  readonly delay?: (ms: number) => Promise<void>
}

/** Backoff delay for the n-th consecutive failure (1-based). */
export function mcpBackoffMs(failureCount: number): number {
  if (failureCount <= 0) return 0
  const exponential = MCP_BACKOFF_BASE_MS * 2 ** (failureCount - 1)
  return Math.min(exponential, MCP_BACKOFF_MAX_MS)
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

// oxlint-disable-next-line no-unknown-type-aliases
/** Alias for "anything `throw` may emit" — same pattern as `errors.ts`. */
type ThrownValue = unknown

type ClientState = "idle" | "ready" | "closed"

export class McpServerClient {
  readonly name: string
  private readonly spec: McpServerSpec
  private readonly delay: (ms: number) => Promise<void>
  private state: ClientState = "idle"
  private transport: McpTransport | null = null
  private connecting: Promise<void> | null = null
  private consecutiveFailures = 0
  private tools: readonly McpToolDescriptor[] = []
  private listed = false
  private handshake: InitializeResult | null = null
  private stateless = false

  constructor(deps: McpClientDeps) {
    this.spec = deps.spec
    this.name = deps.spec.name
    this.delay = deps.delay ?? sleep
  }

  /** Server info from the handshake, or null before the first connect. */
  get serverInfo(): InitializeResult | null {
    return this.handshake
  }

  /** Tools the server advertised on the last successful listing. */
  get cachedTools(): readonly McpToolDescriptor[] {
    return this.tools
  }

  /** List the server's tools. Cached after the first successful listing;
   *  `refresh` re-lists (used when a call misses the cached catalogue). */
  async listTools(refresh = false): Promise<readonly McpToolDescriptor[]> {
    if (!refresh && this.listed) return this.tools
    await this.ensureReady()

    const collected: McpToolDescriptor[] = []
    let cursor: string | undefined
    for (let page = 0; page < MCP_MAX_TOOL_PAGES; page++) {
      const params: JsonValue = cursor === undefined ? {} : { cursor }
      const result = await this.request("tools/list", params, this.callTimeoutMs())
      const parsed = v.safeParse(ToolsListResultSchema, result)
      if (!parsed.success) {
        throw new McpProtocolError(
          `tools/list from "${this.name}" is not a ListToolsResult: ${JSON.stringify(result).slice(0, 200)}`,
        )
      }
      collected.push(...parsed.output.tools)
      // An empty-string cursor is a valid page token; only an absent one ends
      // the listing.
      if (parsed.output.nextCursor === undefined || parsed.output.nextCursor.length === 0) {
        this.tools = collected
        this.listed = true
        return this.tools
      }
      cursor = parsed.output.nextCursor
    }
    throw new McpProtocolError(
      `tools/list from "${this.name}" exceeded ${MCP_MAX_TOOL_PAGES} pages`,
    )
  }

  /** Call one tool. `name` is the server-local tool name (no namespace). */
  async callTool(toolName: string, args: JsonValue): Promise<JsonValue> {
    await this.ensureReady()
    const result = await this.request(
      "tools/call",
      { name: toolName, arguments: args },
      this.callTimeoutMs(),
    )
    return decodeToolCallResult(toolName, result)
  }

  /** Close the connection. Idempotent; the client is unusable afterwards. */
  async close(): Promise<void> {
    if (this.state === "closed") return
    this.state = "closed"
    const transport = this.transport
    this.transport = null
    this.tools = []
    this.listed = false
    if (transport !== null) await transport.close()
  }

  // ── internals ─────────────────────────────────────────────────────────

  private callTimeoutMs(): number {
    return this.spec.timeoutMs ?? MCP_DEFAULT_CALL_TIMEOUT_MS
  }

  private connectTimeoutMs(): number {
    return this.spec.timeoutMs ?? MCP_DEFAULT_CONNECT_TIMEOUT_MS
  }

  /** Ensure a live, handshaken connection, waiting out the backoff first. */
  private async ensureReady(): Promise<void> {
    if (this.state === "closed") {
      throw new McpTransportError(`MCP server "${this.name}" client is closed`)
    }
    if (this.state === "ready") return
    if (this.connecting !== null) return this.connecting

    const attempt = this.connectWithBackoff()
    this.connecting = attempt
    try {
      await attempt
    } finally {
      this.connecting = null
    }
  }

  private async connectWithBackoff(): Promise<void> {
    if (this.consecutiveFailures > 0) {
      await this.delay(mcpBackoffMs(this.consecutiveFailures))
    }
    try {
      await this.connect()
    } catch (e) {
      this.consecutiveFailures++
      throw e
    }
  }

  private async connect(): Promise<void> {
    const transport = createTransport(this.currentTransportSpec(), MCP_LEGACY_PROTOCOL_VERSION)
    try {
      if (this.stateless) {
        // Stateless revision: no handshake, no initialized notification.
        this.adopt(transport, null)
        return
      }

      const raw = await transport.request({
        method: "initialize",
        params: {
          protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
          capabilities: { roots: { listChanged: false }, sampling: {} },
          clientInfo: { name: MCP_CLIENT_INFO.name, version: MCP_CLIENT_INFO.version },
        },
        timeoutMs: this.connectTimeoutMs(),
      })
      const parsed = v.safeParse(InitializeResultSchema, raw)
      if (!parsed.success) {
        throw new McpProtocolError(
          `initialize from "${this.name}" is not an InitializeResult: ${JSON.stringify(raw).slice(0, 200)}`,
        )
      }
      await transport.notify("notifications/initialized")
      this.adopt(transport, parsed.output)
    } catch (e) {
      await transport.close().catch(() => undefined)
      if (this.isUnsupportedVersion(e) && !this.stateless) {
        // The server speaks the stateless revision; retry once without the
        // handshake it removed.
        this.stateless = true
        this.connectStateless()
        return
      }
      throw e
    }
  }

  /** Stateless reconnect, synchronous: no roundtrip is needed to be "ready". */
  private connectStateless(): void {
    const transport = createTransport(
      this.currentTransportSpec(),
      MCP_STATELESS_PROTOCOL_VERSION,
    )
    this.adopt(transport, null)
  }

  private adopt(transport: McpTransport, handshake: InitializeResult | null): void {
    this.transport = transport
    this.handshake = handshake
    this.state = "ready"
    this.consecutiveFailures = 0
  }

  private currentTransportSpec(): McpServerTransport {
    return this.spec.transport
  }

  private isUnsupportedVersion(e: ThrownValue): boolean {
    return e instanceof McpRpcError && e.code === MCP_UNSUPPORTED_PROTOCOL_CODE
  }

  /** One request on the live transport, with the degraded-state handling that
   *  makes the next call reconnect. */
  private async request(
    method: string,
    params: JsonValue,
    timeoutMs: number,
  ): Promise<JsonValue> {
    const transport = this.transport
    if (transport === null) {
      throw new McpTransportError(`MCP server "${this.name}" is not connected`)
    }
    try {
      return await transport.request({ method, params, timeoutMs })
    } catch (e) {
      // A server-side rejection means the connection is fine; only transport
      // and timeout failures poison it.
      if (e instanceof McpRpcError || e instanceof McpProtocolError) throw e
      const dropped = e instanceof McpTransportError || e instanceof McpTimeoutError
      if (dropped) {
        this.state = "idle"
        this.transport = null
        void transport.close().catch(() => undefined)
      }
      throw e
    }
  }
}
