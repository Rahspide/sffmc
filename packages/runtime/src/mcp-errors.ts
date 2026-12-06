// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Typed failures for the runtime-owned MCP client.
//
// Why dedicated classes: `mcp.call()` failures reach workflow scripts, and a
// script branches on the kind of failure (retry a dead server, fix the tool
// name, give up on a server-side tool error). A single `Error` with a message
// prefix forces string matching, which drifts.
//
// Every class extends `McpError`, so callers that only care "is this an MCP
// failure" check one base type.

import { toErrorMessage } from "./errors.ts"

// oxlint-disable-next-line no-unknown-type-aliases
/** Alias for "anything `throw` may emit" — same pattern as `errors.ts`. */
type ThrownValue = unknown

/** Base class for every failure raised by the runtime's MCP client. */
export class McpError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpError"
  }
}

/** The connection to the server could not be established, dropped mid-call,
 *  or the host refused the HTTP request. Retryable in principle. */
export class McpTransportError extends McpError {
  constructor(message: string) {
    super(message)
    this.name = "McpTransportError"
  }
}

/** The peer answered, but the payload does not match the MCP/JSON-RPC
 *  contract. Never retried: the server is speaking something else. */
export class McpProtocolError extends McpError {
  constructor(message: string) {
    super(message)
    this.name = "McpProtocolError"
  }
}

/** A JSON-RPC error object returned by the server (code + message).
 *  `-32602` (invalid params) and `-32601` (unknown method) end up here. */
export class McpRpcError extends McpError {
  readonly code: number

  constructor(code: number, message: string) {
    super(`MCP server error ${code}: ${message}`)
    this.name = "McpRpcError"
    this.code = code
  }
}

/** A single call exceeded its budget (or the connection handshake did). */
export class McpTimeoutError extends McpError {
  readonly timeoutMs: number

  constructor(operation: string, timeoutMs: number) {
    super(`${operation} timed out after ${timeoutMs}ms`)
    this.name = "McpTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

/** `tools/call` came back with `isError: true` — the server ran the tool and
 *  the tool itself failed. This is NOT a transport problem: retrying the same
 *  call usually fails the same way. */
export class McpToolError extends McpError {
  readonly toolName: string

  constructor(toolName: string, detail: string) {
    super(`MCP tool "${toolName}" failed: ${detail}`)
    this.name = "McpToolError"
    this.toolName = toolName
  }
}

/** Wrap an arbitrary thrown value from a transport (a `fetch` failure, a
 *  spawn error, a stream that closed) into `McpTransportError`, keeping an
 *  already-typed MCP error intact. Callers branch on the type, so a raw
 *  `TypeError` escaping the transport would break that contract. */
export function asTransportError(e: ThrownValue, context: string): McpTransportError {
  if (e instanceof McpTransportError) return e
  return new McpTransportError(`${context}: ${toErrorMessage(e)}`)
}

/** The requested tool does not exist, or a bare tool name matches tools on
 *  more than one server. `candidates` lists the qualified names to use. */
export class McpToolNotFoundError extends McpError {
  readonly candidates: readonly string[]

  constructor(name: string, candidates: readonly string[]) {
    const hint =
      candidates.length === 0
        ? "no matching tool on any configured MCP server"
        : `ambiguous or unknown — did you mean one of: ${candidates.join(", ")}`
    super(`MCP tool "${name}" not found (${hint})`)
    this.name = "McpToolNotFoundError"
    this.candidates = candidates
  }
}
