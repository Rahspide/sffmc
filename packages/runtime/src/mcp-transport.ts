// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Transport contract shared by the stdio and streamable-HTTP implementations.
//
// The split is deliberate: a transport moves JSON-RPC frames and nothing else.
// Protocol semantics (handshake, tool listing, result decoding) live in
// `mcp-client.ts`. That keeps the two transports small and lets the tests
// exercise each one against a real fake server without a full MCP stack.

import type { JsonValue } from "./runs.ts"
import type { McpServerTransport } from "./mcp-types.ts"
import { createStdioTransport } from "./mcp-stdio-transport.ts"
import { createHttpTransport } from "./mcp-http-transport.ts"

/** One JSON-RPC request, priced in milliseconds. Every transport enforces
 *  `timeoutMs` itself: a server that accepts a request and then says nothing
 *  must not hold a workflow open. */
export interface McpTransportRequest {
  readonly method: string
  readonly params?: JsonValue
  readonly timeoutMs: number
}

/** A live connection to one MCP server. */
export interface McpTransport {
  /** Echo of the configured transport kind (observability + errors). */
  readonly kind: "stdio" | "http"
  /** Send a request and resolve with its `result`. Rejects with
   *  `McpTransportError` / `McpRpcError` / `McpTimeoutError` /
   *  `McpProtocolError`. */
  request(req: McpTransportRequest): Promise<JsonValue>
  /** Send a JSON-RPC notification (no id, no response expected). */
  notify(method: string): Promise<void>
  /** Terminate the connection. Idempotent. */
  close(): Promise<void>
}

/** Build the transport a server spec asks for.
 *
 *  `protocolVersion` is passed through so the HTTP transport can stamp
 *  `MCP-Protocol-Version`; the stdio transport ignores it (version travels in
 *  the handshake body). */
export function createTransport(
  spec: McpServerTransport,
  protocolVersion: string,
): McpTransport {
  if (spec.type === "stdio") {
    return createStdioTransport({
      command: spec.command,
      protocolVersion,
      cwd: spec.cwd,
      environment: spec.environment,
    })
  }
  return createHttpTransport({
    url: spec.url,
    protocolVersion,
    headers: spec.headers,
  })
}
