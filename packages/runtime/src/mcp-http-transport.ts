// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Streamable-HTTP transport: one POST endpoint per server, JSON or SSE back.
//
// Wire rules this file honours (MCP spec, streamable-HTTP binding):
//  - a request is POSTed as a single JSON-RPC object with
//    `Accept: application/json, text/event-stream`; the server decides per
//    response whether it answers with one JSON object or an event stream;
//  - `MCP-Protocol-Version` is sent on every request. `Mcp-Method` and
//    `Mcp-Name` are sent too: the stateless revision requires them, and
//    servers on earlier revisions ignore unknown headers;
//  - a session id handed out by a legacy server (`Mcp-Session-Id` on the
//    initialize response) is echoed on every later request, and the session is
//    deleted on close when the server created one;
//  - a notification is answered with `202 Accepted` and no body.
//
// SSE framing is parsed leniently: only `data:` lines matter, the `event:`
// name is ignored (the spec does not fix it), and the stream ends for us as
// soon as the frame carrying our request id arrives.

import * as v from "valibot"
import type { JsonValue } from "./runs.ts"
import {
  McpError,
  McpProtocolError,
  McpTimeoutError,
  McpTransportError,
  asTransportError,
} from "./mcp-errors.ts"
import { JsonRpcResponseSchema, decodeJsonRpcResponse } from "./mcp-protocol.ts"
import type { McpTransport, McpTransportRequest } from "./mcp-transport.ts"

export interface HttpTransportOptions {
  readonly url: string
  readonly headers?: Record<string, string>
  /** Negotiated protocol version, stamped as `MCP-Protocol-Version`. */
  readonly protocolVersion: string
}

/** Session id a legacy server may hand out on the initialize response. */
const SESSION_HEADER = "mcp-session-id"

/** One raw MCP transport over HTTP. */
export function createHttpTransport(options: HttpTransportOptions): McpTransport {
  let sessionId: string | null = null
  let closed = false
  let nextId = 1

  function baseHeaders(method: string, toolName: string | null): Headers {
    const headers = new Headers(options.headers ?? {})
    headers.set("content-type", "application/json")
    headers.set("accept", "application/json, text/event-stream")
    headers.set("mcp-protocol-version", options.protocolVersion)
    headers.set("mcp-method", method)
    if (toolName !== null) headers.set("mcp-name", toolName)
    if (sessionId !== null) headers.set(SESSION_HEADER, sessionId)
    return headers
  }

  /** POST one JSON-RPC frame and return the raw response. */
  async function post(
    body: JsonValue,
    method: string,
    toolName: string | null,
    timeoutMs: number,
  ): Promise<Response> {
    if (closed) throw new McpTransportError("http transport is closed")
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(options.url, {
        method: "POST",
        headers: baseHeaders(method, toolName),
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const issued = response.headers.get(SESSION_HEADER)
      if (issued !== null && issued.length > 0) sessionId = issued
      if (!response.ok) {
        const text = (await response.text()).slice(0, 500)
        throw new McpTransportError(
          `MCP server ${options.url} answered ${response.status} ${response.statusText}: ${text}`,
        )
      }
      return response
    } catch (e) {
      if (controller.signal.aborted) {
        throw new McpTimeoutError(`${method} on MCP server`, timeoutMs)
      }
      if (e instanceof McpError) throw e
      throw asTransportError(e, `POST ${options.url} failed`)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    kind: "http",

    async request(req: McpTransportRequest): Promise<JsonValue> {
      const id = nextId++
      const frame: JsonValue =
        req.params === undefined
          ? { jsonrpc: "2.0", id, method: req.method }
          : { jsonrpc: "2.0", id, method: req.method, params: req.params }
      const toolName = toolNameOf(req.params)
      const response = await post(frame, req.method, toolName, req.timeoutMs)

      const contentType = response.headers.get("content-type") ?? ""
      if (contentType.includes("text/event-stream")) {
        return readSseResponse(response, id, req.method, req.timeoutMs)
      }

      const text = await response.text()
      if (text.trim().length === 0) {
        throw new McpProtocolError(
          `${req.method}: server returned ${response.status} with an empty body`,
        )
      }
      return decodeJsonRpcResponse(parseJson(text, req.method))
    },

    async notify(method: string): Promise<void> {
      // A notification has no id and the server answers 202 with no body; the
      // response envelope is irrelevant, only the status matters.
      await post({ jsonrpc: "2.0", method }, method, null, 10_000)
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      if (sessionId === null) return
      const id = sessionId
      sessionId = null
      // Best effort: a server may answer 405 (no sessions) — nothing to do
      // about it, and close() must not throw.
      try {
        const headers = new Headers(options.headers ?? {})
        headers.set("mcp-protocol-version", options.protocolVersion)
        headers.set(SESSION_HEADER, id)
        await fetch(options.url, { method: "DELETE", headers })
      } catch {
        // ignore: the session is going away regardless
      }
    },
  }
}

/** `tools/call` carries the tool name in params; the stateless revision wants
 *  it repeated in `Mcp-Name`. Anything else has no name. */
function toolNameOf(params: JsonValue | undefined): string | null {
  if (params === undefined) return null
  const parsed = v.safeParse(v.looseObject({ name: v.string() }), params)
  return parsed.success ? parsed.output.name : null
}

/** Parse a JSON body, naming the method in the failure. */
function parseJson(text: string, method: string): JsonValue {
  try {
    // SAFETY: JSON.parse returns the value described by the response body; the
    // JSON-RPC envelope is validated by decodeJsonRpcResponse at the call site.
    return JSON.parse(text)
  } catch {
    throw new McpProtocolError(
      `${method}: response body is not JSON: ${text.slice(0, 200)}`,
    )
  }
}

/** Read an SSE response until the frame carrying `id` arrives.
 *
 *  Returns the decoded JSON-RPC `result`. A stream that ends without our
 *  response is a protocol error, not a transport error: the connection worked
 *  and the server simply never answered. */
async function readSseResponse(
  response: Response,
  id: number,
  method: string,
  timeoutMs: number,
): Promise<JsonValue> {
  const body = response.body
  if (body === null) {
    throw new McpProtocolError(`${method}: event-stream response has no body`)
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""

  // The POST timer is gone by now (the headers arrived), so the stream needs
  // its own deadline: a server that opens the event stream and then says
  // nothing must not hold a workflow open forever.
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new McpTimeoutError(`${method} on MCP server (event stream)`, timeoutMs)),
      timeoutMs,
    )
  })

  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline])
      if (chunk.done) {
        throw new McpProtocolError(
          `${method}: event stream ended without a response for id ${id}`,
        )
      }
      buffer += decoder.decode(chunk.value, { stream: true })
      buffer = buffer.replaceAll("\r\n", "\n")

      let boundary = buffer.indexOf("\n\n")
      while (boundary !== -1) {
        const event = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const payload = ssePayload(event)
        if (payload !== null) {
          const frame = v.safeParse(JsonRpcResponseSchema, payload)
          if (frame.success && sameId(frame.output.id, id)) {
            return decodeJsonRpcResponse(payload)
          }
        }
        boundary = buffer.indexOf("\n\n")
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    // Closing our side is what stops the server from streaming further, and
    // what settles a read() still pending when the deadline won the race.
    await reader.cancel().catch(() => undefined)
  }
}

/** Extract the JSON payload of one SSE event (`data:` lines joined by \n).
 *  Returns null for comment-only or empty events. */
function ssePayload(event: string): JsonValue | null {
  const dataLines: string[] = []
  for (const line of event.split("\n")) {
    if (!line.startsWith("data:")) continue
    dataLines.push(line.slice(5).trimStart())
  }
  if (dataLines.length === 0) return null
  const joined = dataLines.join("\n")
  if (joined.trim().length === 0) return null
  try {
    // SAFETY: JSON.parse returns the value described by the event payload; the
    // JSON-RPC envelope is validated by the caller.
    return JSON.parse(joined)
  } catch {
    return null
  }
}

/** Compare a response frame id with the request id we are waiting for.
 *  JSON-RPC allows string ids; servers sometimes echo numbers as strings. */
function sameId(frameId: string | number | null, requestId: number): boolean {
  if (frameId === null) return false
  return String(frameId) === String(requestId)
}
