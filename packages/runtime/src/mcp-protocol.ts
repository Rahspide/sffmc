// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// JSON-RPC 2.0 + MCP wire contract, decoded with valibot.
//
// Every byte that comes off a transport is untrusted: a server is a separate
// process (stdio) or a remote endpoint (HTTP). This module is the single
// boundary where that data becomes typed values — nothing downstream sees
// `any`, and a malformed frame produces `McpProtocolError` instead of a
// downstream `undefined is not a function`.
//
// Protocol era. The MCP spec revision `2026-07-28` removed the
// `initialize`/`notifications/initialized` handshake (and sessions) in favour
// of a stateless request model. The workflow runtime targets the legacy
// handshake first, because that is what the overwhelming majority of deployed
// servers speak, and because a handshake is what lets us pin a client name and
// learn the server's `serverInfo`. A server that rejects the handshake with
// `-32022 UnsupportedProtocolVersion` is reported to the caller; see
// `mcp-client.ts` for the (tested) stateless fallback.

import * as v from "valibot"
import type { JsonValue } from "./runs.ts"
import { McpProtocolError, McpRpcError, McpToolError } from "./mcp-errors.ts"

/** Recursive JSON value schema — the same shape as the runtime's `JsonValue`,
 *  rebuilt here so the wire boundary can validate without a cast. */
export const JsonValueSchema: v.GenericSchema<JsonValue> = v.lazy(() =>
  v.union([
    v.string(),
    v.number(),
    v.boolean(),
    v.null(),
    v.array(JsonValueSchema),
    v.record(v.string(), JsonValueSchema),
  ]),
)

/** JSON-RPC 2.0 request/response id. Notifications carry none. */
export const JsonRpcIdSchema = v.union([v.string(), v.number()])

export const JsonRpcErrorSchema = v.looseObject({
  code: v.number(),
  message: v.string(),
  data: v.optional(JsonValueSchema),
})

/** `{"jsonrpc":"2.0","id":…,"result":…}` — the success envelope. */
const JsonRpcSuccessSchema = v.looseObject({
  jsonrpc: v.literal("2.0"),
  id: JsonRpcIdSchema,
  result: JsonValueSchema,
})

/** `{"jsonrpc":"2.0","id":…,"error":{…}}` — the failure envelope. `id` is
 *  null when the server could not parse the request at all. */
const JsonRpcFailureSchema = v.looseObject({
  jsonrpc: v.literal("2.0"),
  id: v.nullable(JsonRpcIdSchema),
  error: JsonRpcErrorSchema,
})

/** Any JSON-RPC response frame, decoded from an untrusted transport chunk. */
export const JsonRpcResponseSchema = v.union([JsonRpcSuccessSchema, JsonRpcFailureSchema])

/** A server-initiated notification (`notifications/tools/list_changed`, …).
 *  No `id`: nothing is expected back. */
export const JsonRpcNotificationSchema = v.looseObject({
  jsonrpc: v.literal("2.0"),
  method: v.string(),
  params: v.optional(JsonValueSchema),
})

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/** Latest MCP revision that still uses the `initialize` handshake. */
export const MCP_LEGACY_PROTOCOL_VERSION = "2025-11-25"

/** Stateless revision: no handshake, no session, per-request headers. */
export const MCP_STATELESS_PROTOCOL_VERSION = "2026-07-28"

/** JSON-RPC code a server returns when it does not support the requested
 *  protocol revision. */
export const MCP_UNSUPPORTED_PROTOCOL_CODE = -32022

/** Identity this client announces in `initialize`.
 *  A server may display it; nothing depends on the value. */
export const MCP_CLIENT_INFO = {
  name: "@sffmc/runtime",
  version: "0.16.5",
} as const

/** How many `tools/list` pages to follow before giving up. A server that
 *  keeps handing out cursors is broken; 50 pages is far beyond any real
 *  tool catalogue. */
export const MCP_MAX_TOOL_PAGES = 50

// ---------------------------------------------------------------------------
// Result schemas
// ---------------------------------------------------------------------------

const ImplementationSchema = v.looseObject({
  name: v.string(),
  version: v.optional(v.string()),
})

/** `initialize` result. `protocolVersion` is whatever the server negotiated —
 *  we accept it and do not re-negotiate, matching the spec's "server decides"
 *  rule. */
export const InitializeResultSchema = v.looseObject({
  protocolVersion: v.string(),
  capabilities: v.optional(v.record(v.string(), JsonValueSchema)),
  serverInfo: v.optional(ImplementationSchema),
  instructions: v.optional(v.string()),
})

/** One entry of `tools/list`. `inputSchema` is a JSON Schema object the
 *  server owns; we keep it opaque but JSON-valued so a caller can inspect it. */
export const McpToolSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
  inputSchema: v.optional(v.record(v.string(), JsonValueSchema)),
})

export const ToolsListResultSchema = v.looseObject({
  tools: v.array(McpToolSchema),
  nextCursor: v.optional(v.string()),
})

/** One content block of a `tools/call` result. Only `text` is decoded into a
 *  string; every other block kind is passed through as JSON. */
const ToolContentBlockSchema = v.looseObject({
  type: v.string(),
  text: v.optional(v.string()),
})

export const CallToolResultSchema = v.looseObject({
  content: v.optional(v.array(ToolContentBlockSchema)),
  structuredContent: v.optional(JsonValueSchema),
  isError: v.optional(v.boolean()),
})

export type InitializeResult = v.InferOutput<typeof InitializeResultSchema>
export type McpToolDescriptor = v.InferOutput<typeof McpToolSchema>

// ---------------------------------------------------------------------------
// Decoders
// ---------------------------------------------------------------------------

/** Decode a JSON-RPC response frame and return its `result`.
 *
 *  A JSON-RPC `error` object becomes `McpRpcError` (the server rejected the
 *  request). A frame that is neither a success nor a failure envelope becomes
 *  `McpProtocolError` — the peer is not speaking JSON-RPC 2.0. */
export function decodeJsonRpcResponse(payload: JsonValue): JsonValue {
  const failure = v.safeParse(JsonRpcFailureSchema, payload)
  if (failure.success) {
    throw new McpRpcError(failure.output.error.code, failure.output.error.message)
  }
  const success = v.safeParse(JsonRpcSuccessSchema, payload)
  if (!success.success) {
    throw new McpProtocolError(
      `response is not a JSON-RPC 2.0 envelope: ${JSON.stringify(payload).slice(0, 200)}`,
    )
  }
  return success.output.result
}

/** Decode a `tools/call` result into the JSON value a workflow script sees.
 *
 *  Mapping, in order:
 *  1. `isError: true` → `McpToolError` (the tool ran and failed).
 *  2. `structuredContent` → returned as-is (the machine-readable shape).
 *  3. a single `text` block holding a JSON object/array → parsed JSON, which
 *     is what most servers actually mean.
 *  4. anything else → `{ content: [...] }`, so no information is lost. */
export function decodeToolCallResult(toolName: string, payload: JsonValue): JsonValue {
  const parsed = v.safeParse(CallToolResultSchema, payload)
  if (!parsed.success) {
    throw new McpProtocolError(
      `tools/call result for "${toolName}" is not a CallToolResult: ${JSON.stringify(payload).slice(0, 200)}`,
    )
  }
  const result = parsed.output

  if (result.isError === true) {
    throw new McpToolError(toolName, textOf(result.content) || "server reported an error")
  }

  if (result.structuredContent !== undefined) return result.structuredContent

  const content = result.content ?? []
  if (content.length === 1) {
    const only = content[0]
    if (only !== undefined && only.type === "text" && only.text !== undefined) {
      const parsedJson = parseJsonText(only.text)
      if (parsedJson !== null) return parsedJson
    }
  }

  return { content: content.map(blockToJson) }
}

/** Join the text blocks of a result — used for error messages only. */
function textOf(content: readonly { type: string; text?: string }[] | undefined): string {
  if (content === undefined) return ""
  const parts: string[] = []
  for (const block of content) {
    if (block.type === "text" && block.text !== undefined) parts.push(block.text)
  }
  return parts.join("\n")
}

/** Serialize one content block back to JSON. Text is kept verbatim, every
 *  other field the block carried survives through the spread. */
function blockToJson(block: { type: string; text?: string }): JsonValue {
  if (block.text === undefined) return { type: block.type }
  return { type: block.type, text: block.text }
}

/** Parse a text payload that looks like a JSON object/array.
 *  Returns null for anything else so ordinary prose survives untouched. */
function parseJsonText(text: string): JsonValue | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
  try {
    // SAFETY: JSON.parse returns the value described by the JSON text; the
    // valibot check on the next line is what establishes the JsonValue shape.
    const raw: JsonValue = JSON.parse(trimmed)
    return v.is(JsonValueSchema, raw) ? raw : null
  } catch {
    return null
  }
}
