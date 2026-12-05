// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// stdio transport: one child process, newline-delimited JSON-RPC 2.0.
//
// Wire rules this file honours (MCP spec, stdio binding):
//  - exactly one JSON-RPC message per line on stdout, never a pretty-printed
//    object that spans lines;
//  - stderr is diagnostic output, not protocol — it never fails a call, it is
//    only quoted back when a call fails so the message is actionable;
//  - shutdown is "close stdin, then signal": a well-behaved server exits on
//    EOF, a stuck one gets SIGTERM, and a hostile one gets SIGKILL after the
//    grace window.
//
// The process is spawned lazily on the first request, so a configured but
// unused server costs nothing. `close()` is idempotent and safe to call before
// anything was spawned.

import { spawn } from "node:child_process"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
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

/** How long a server gets to exit after SIGTERM before SIGKILL. */
const SHUTDOWN_GRACE_MS = 2000

/** How much stderr to retain for error messages (characters, tail). */
const STDERR_TAIL_CHARS = 4000

export interface StdioTransportOptions {
  /** `[executable, ...args]`. Validated non-empty at construction. */
  readonly command: readonly string[]
  readonly cwd?: string
  readonly environment?: Record<string, string>
  /** Negotiated protocol version — unused by stdio, kept for a uniform
   *  factory signature (`createTransport`). */
  readonly protocolVersion: string
}

interface PendingCall {
  readonly method: string
  readonly resolve: (result: JsonValue) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/** Newline-delimited JSON-RPC over a child process. */
export function createStdioTransport(options: StdioTransportOptions): McpTransport {
  const executable = options.command[0]
  if (executable === undefined || executable.length === 0) {
    throw new McpTransportError("stdio transport requires a non-empty command")
  }
  const args = options.command.slice(1)

  let child: ChildProcessWithoutNullStreams | null = null
  let stdoutBuffer = ""
  let stderrTail = ""
  let exited = false
  let closed = false
  let nextId = 1
  const pending = new Map<string, PendingCall>()

  /** Fail every in-flight call. Called on exit, spawn error and close. */
  function rejectAll(reason: string): void {
    const tail = stderrTail.trim()
    const suffix = tail.length > 0 ? ` (stderr: ${tail.slice(-500)})` : ""
    for (const [id, call] of pending) {
      clearTimeout(call.timer)
      call.reject(new McpTransportError(`${reason} during ${call.method} [id ${id}]${suffix}`))
    }
    pending.clear()
  }

  function handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return

    let payload: JsonValue
    try {
      // SAFETY: JSON.parse yields the JSON value the server wrote; the
      // envelope check below is what validates it as JSON-RPC.
      payload = JSON.parse(trimmed)
    } catch {
      // Not protocol data. Servers that log to stdout are non-conforming but
      // common enough that hard-failing here would be brittle; keep it as
      // diagnostic text instead.
      stderrTail = `${stderrTail}\nstdout: ${trimmed}`.slice(-STDERR_TAIL_CHARS)
      return
    }

    const envelope = v.safeParse(JsonRpcResponseSchema, payload)
    if (!envelope.success) {
      // A server-initiated notification or request has no numeric id we are
      // waiting on; anything else is a protocol violation we surface to the
      // caller whose call is still pending.
      if (v.is(v.looseObject({ method: v.string() }), payload)) return
      rejectAll("malformed JSON-RPC frame from MCP server")
      return
    }

    const id = envelope.output.id
    if (id === null) {
      rejectAll(`MCP server rejected a request: ${JSON.stringify(envelope.output)}`)
      return
    }
    const call = pending.get(String(id))
    if (call === undefined) return // late/duplicate frame after a timeout
    pending.delete(String(id))
    clearTimeout(call.timer)
    try {
      call.resolve(decodeJsonRpcResponse(payload))
    } catch (e) {
      call.reject(e instanceof Error ? e : new McpProtocolError(String(e)))
    }
  }

  function ensureProcess(): ChildProcessWithoutNullStreams {
    if (closed) throw new McpTransportError("stdio transport is closed")
    if (child !== null) return child
    const spawned = spawn(executable, [...args], {
      env: { ...process.env, ...options.environment },
      stdio: "pipe",
      cwd: options.cwd,
    })

    spawned.on("error", (err) => {
      exited = true
      rejectAll(`MCP server failed to start: ${err.message}`)
    })
    spawned.on("exit", (code, signal) => {
      exited = true
      rejectAll(
        `MCP server exited (code ${code ?? "null"}, signal ${signal ?? "none"})`,
      )
    })
    spawned.stdout.setEncoding("utf8")
    spawned.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk
      let newline = stdoutBuffer.indexOf("\n")
      while (newline !== -1) {
        const line = stdoutBuffer.slice(0, newline)
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        handleLine(line)
        newline = stdoutBuffer.indexOf("\n")
      }
    })
    spawned.stderr.setEncoding("utf8")
    spawned.stderr.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS)
    })

    child = spawned
    return spawned
  }

  function send(message: string): void {
    const proc = ensureProcess()
    if (proc.stdin.destroyed) {
      throw new McpTransportError("MCP server stdin is closed")
    }
    proc.stdin.write(`${message}\n`)
  }

  return {
    kind: "stdio",

    request(req: McpTransportRequest): Promise<JsonValue> {
      return new Promise<JsonValue>((resolve, reject) => {
        const id = nextId++
        const key = String(id)
        const timer = setTimeout(() => {
          pending.delete(key)
          reject(new McpTimeoutError(`${req.method} on MCP server`, req.timeoutMs))
        }, req.timeoutMs)
        pending.set(key, { method: req.method, resolve, reject, timer })

        const frame =
          req.params === undefined
            ? { jsonrpc: "2.0", id, method: req.method }
            : { jsonrpc: "2.0", id, method: req.method, params: req.params }
        try {
          send(JSON.stringify(frame))
        } catch (e) {
          pending.delete(key)
          clearTimeout(timer)
          reject(
            e instanceof McpError
              ? e
              : asTransportError(e, `write to MCP server failed during ${req.method}`),
          )
        }
      })
    },

    notify(method: string): Promise<void> {
      try {
        send(JSON.stringify({ jsonrpc: "2.0", method }))
        return Promise.resolve()
      } catch (e) {
        return Promise.reject(
          e instanceof McpError ? e : asTransportError(e, `notify ${method} failed`),
        )
      }
    },

    close(): Promise<void> {
      if (closed) return Promise.resolve()
      closed = true
      rejectAll("stdio transport closed")
      const proc = child
      if (proc === null) return Promise.resolve()
      child = null

      // EOF first: the spec says a server should exit when stdin closes.
      if (!proc.stdin.destroyed) proc.stdin.end()
      if (exited) return Promise.resolve()

      return new Promise<void>((resolve) => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          clearTimeout(grace)
          resolve()
        }
        const grace = setTimeout(() => {
          // Still alive after the grace window — stop asking nicely.
          try {
            proc.kill("SIGKILL")
          } catch {
            // already gone
          }
          finish()
        }, SHUTDOWN_GRACE_MS)
        proc.once("exit", finish)
        try {
          proc.kill("SIGTERM")
        } catch {
          finish()
        }
      })
    },
  }
}
