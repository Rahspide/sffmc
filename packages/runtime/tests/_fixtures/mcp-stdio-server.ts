// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// A deliberately small MCP stdio server, used by the client tests as a REAL
// child process: the tests exercise the transport (spawn, framing, shutdown)
// rather than a stubbed stream.
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout, diagnostics on
// stderr only.
//
// Behaviour is selected per tool name so one server covers every scenario:
//   echo      → echoes its arguments back as JSON text
//   search    → constant payload (two instances of this server therefore
//               expose the same tool name, which is the namespace-conflict
//               fixture)
//   boom      → `isError: true` result (tool ran and failed)
//   slow      → never answers (drives the client timeout)
//   crash     → exits 1 mid-call (drives the "connection dropped" path)
//   badframe  → writes a non-JSON line and then never answers
//   only_<name> → unique tool per server instance (MCP_FAKE_NAME)
//
// Env:
//   MCP_FAKE_MODE=die  → exit 1 before reading anything (dead server)
//   MCP_FAKE_NAME      → label used for `serverInfo.name` and the unique tool

import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const mode = process.env.MCP_FAKE_MODE ?? "serve"
const exitLog = process.env.MCP_FAKE_EXIT_LOG ?? ""

/** Append one line to `MCP_FAKE_EXIT_LOG` — the shutdown test asserts the
 *  child really terminated (and how) instead of trusting "close() resolved". */
function noteExit(kind: string): void {
  if (exitLog.length === 0) return
  try {
    appendFileSync(exitLog, `${kind}\n`)
  } catch {
    // the log is best-effort
  }
}

process.on("exit", () => noteExit("exit"))
process.on("SIGTERM", () => {
  noteExit("sigterm")
  process.exit(0)
})
const name = process.env.MCP_FAKE_NAME ?? "fake"

if (mode === "die") {
  // A server that cannot start: the client must surface a transport error,
  // not hang.
  process.exit(1)
}

const tools = [
  { name: "echo", description: "echo arguments", inputSchema: { type: "object" } },
  { name: "search", description: "constant search result", inputSchema: { type: "object" } },
  { name: "boom", description: "always fails", inputSchema: { type: "object" } },
  { name: "slow", description: "never answers", inputSchema: { type: "object" } },
  { name: "crash", description: "exits mid-call", inputSchema: { type: "object" } },
  { name: "badframe", description: "writes a non-JSON line", inputSchema: { type: "object" } },
  { name: `only_${name}`, description: "unique per instance", inputSchema: { type: "object" } },
]

/** Any JSON-serialisable protocol frame this fixture emits. */
type JsonFrame = { [key: string]: JsonFrameValue }
type JsonFrameValue = string | number | boolean | null | JsonFrameValue[] | JsonFrame

function write(message: JsonFrame): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function respond(id: number, result: JsonFrameValue): void {
  write({ jsonrpc: "2.0", id, result })
}

function fail(id: number, code: number, message: string): void {
  write({ jsonrpc: "2.0", id, error: { code, message } })
}

function handleCall(id: number, params: { name?: string; arguments?: object }): void {
  const tool = params.name ?? ""
  const args = params.arguments ?? {}

  if (tool === "echo") {
    respond(id, { content: [{ type: "text", text: JSON.stringify(args) }] })
    return
  }
  if (tool === "search") {
    respond(id, {
      content: [{ type: "text", text: JSON.stringify({ hits: [`${name}:hit`] }) }],
    })
    return
  }
  if (tool === "boom") {
    respond(id, { content: [{ type: "text", text: "tool exploded" }], isError: true })
    return
  }
  if (tool === "slow") {
    return // silence is the point
  }
  if (tool === "crash") {
    process.exit(1)
  }
  if (tool === "badframe") {
    process.stdout.write("this is not json\n")
    return
  }
  if (tool.startsWith("only_")) {
    respond(id, { content: [{ type: "text", text: JSON.stringify({ from: name }) }] })
    return
  }
  fail(id, -32602, `unknown tool: ${tool}`)
}

const lines = createInterface({ input: process.stdin })
// Spec behaviour: a stdio server exits when its stdin reaches EOF.
lines.on("close", () => process.exit(0))
lines.on("line", (line: string) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return

  let message: { id?: number; method?: string; params?: object }
  try {
    message = JSON.parse(trimmed)
  } catch {
    return
  }

  const { id, method, params } = message
  if (method === undefined) return
  if (id === undefined) {
    // Notification (notifications/initialized) — nothing to answer.
    return
  }

  if (method === "initialize") {
    respond(id, {
      protocolVersion: "2025-11-25",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name, version: "1.0.0" },
    })
    return
  }
  if (method === "tools/list") {
    respond(id, { tools })
    return
  }
  if (method === "tools/call") {
    // SAFETY: the request shape is the MCP tools/call params object the client
    // sends; the field reads below are the whole contract this fixture needs.
    handleCall(id, (params ?? {}) as { name?: string; arguments?: object })
    return
  }
  fail(id, -32601, `unknown method: ${method}`)
})
