// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Transport-level tests against REAL servers:
//   - a stdio server is a child process (`_fixtures/mcp-stdio-server.ts`), so
//     spawn, newline framing and shutdown are exercised for real;
//   - an HTTP server is a `Bun.serve` instance on an ephemeral port, so POST,
//     JSON responses and SSE responses are exercised for real.
//
// No network, no OpenCode host, no mocks of the transport itself.

import { describe, expect, test, afterEach } from "bun:test"
import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { createStdioTransport } from "../src/mcp-stdio-transport.ts"
import { createHttpTransport } from "../src/mcp-http-transport.ts"
import { McpProtocolError, McpRpcError, McpTimeoutError, McpTransportError } from "../src/mcp-errors.ts"

const FIXTURE = path.join(import.meta.dir, "_fixtures", "mcp-stdio-server.ts")

/** Command that runs the fake stdio server under the same runtime as the test.
 *  Per-server behaviour travels in the transport's `environment`. */
function fixtureCommand(): readonly string[] {
  return [process.execPath, FIXTURE]
}

/** Bounded wait — tests may poll, the agent must not. */
async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await Bun.sleep(10)
  }
  return check()
}

const openTransports: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  for (const transport of openTransports.splice(0)) {
    await transport.close().catch(() => undefined)
  }
})

// ===========================================================================
// stdio
// ===========================================================================

describe("stdio transport (real child process)", () => {
  test("performs the initialize handshake and lists tools", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)

    const init = await transport.request({
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { roots: { listChanged: false } },
        clientInfo: { name: "test", version: "0" },
      },
      timeoutMs: 3000,
    })
    expect(init).toMatchObject({
      protocolVersion: "2025-11-25",
      serverInfo: { name: "fake" },
    })

    await transport.notify("notifications/initialized")

    const listed = await transport.request({ method: "tools/list", params: {}, timeoutMs: 3000 })
    // The decode is the transport's job only for the envelope; the payload is
    // passed through verbatim here.
    const tools = (listed as { tools: Array<{ name: string }> }).tools
    expect(tools.map((tool) => tool.name)).toContain("echo")
    expect(tools.map((tool) => tool.name)).toContain("only_fake")
  })

  test("a tool call round-trips its arguments and result", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)
    await transport.request({ method: "initialize", params: {}, timeoutMs: 3000 })

    const result = await transport.request({
      method: "tools/call",
      params: { name: "echo", arguments: { value: 42 } },
      timeoutMs: 3000,
    })
    expect(result).toEqual({ content: [{ type: "text", text: '{"value":42}' }] })
  })

  test("a server that cannot start fails fast with a transport error", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
      environment: { MCP_FAKE_MODE: "die" },
    })
    openTransports.push(transport)

    await expect(
      transport.request({ method: "initialize", params: {}, timeoutMs: 3000 }),
    ).rejects.toBeInstanceOf(McpTransportError)
  })

  test("a server that never answers hits the per-call timeout", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)
    await transport.request({ method: "initialize", params: {}, timeoutMs: 3000 })

    await expect(
      transport.request({
        method: "tools/call",
        params: { name: "slow", arguments: {} },
        timeoutMs: 150,
      }),
    ).rejects.toBeInstanceOf(McpTimeoutError)
  })

  test("a non-JSON line on stdout does not break framing", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)
    await transport.request({ method: "initialize", params: {}, timeoutMs: 3000 })

    // `badframe` writes garbage and then stays silent: we get a timeout, not a
    // protocol crash, and the transport stays usable for the next call.
    await expect(
      transport.request({
        method: "tools/call",
        params: { name: "badframe", arguments: {} },
        timeoutMs: 200,
      }),
    ).rejects.toBeInstanceOf(McpTimeoutError)

    const stillAlive = await transport.request({
      method: "tools/call",
      params: { name: "echo", arguments: { ok: true } },
      timeoutMs: 3000,
    })
    expect(stillAlive).toEqual({ content: [{ type: "text", text: '{"ok":true}' }] })
  })

  test("close() terminates the child process and rejects later calls", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sffmc-mcp-exit-"))
    const exitLog = path.join(dir, "exit.log")

    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
      environment: { MCP_FAKE_EXIT_LOG: exitLog },
    })
    await transport.request({ method: "initialize", params: {}, timeoutMs: 3000 })

    await transport.close()

    // The evidence that shutdown worked is the child's own exit record, not
    // the promise resolving.
    const exited = await waitFor(
      () => existsSync(exitLog) && readFileSync(exitLog, "utf8").includes("exit"),
    )
    expect(exited).toBe(true)

    await expect(
      transport.request({ method: "tools/list", params: {}, timeoutMs: 500 }),
    ).rejects.toBeInstanceOf(McpTransportError)
  })

  test("close() is idempotent", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
    })
    await transport.request({ method: "initialize", params: {}, timeoutMs: 3000 })
    await transport.close()
    await transport.close()
  })

  test("close() before any request spawns nothing and still resolves", async () => {
    const transport = createStdioTransport({
      command: fixtureCommand(),
      protocolVersion: "2025-11-25",
    })
    await transport.close()
  })
})

// ===========================================================================
// HTTP (Bun.serve, ephemeral port)
// ===========================================================================

type HttpMode = "json" | "sse" | "rpc-error" | "unsupported-version"

interface FakeHttpServer {
  readonly url: string
  readonly seen: Array<{ method: string; sessionId: string | null; toolName: string | null }>
  stop(): void
}

/** A fake MCP streamable-HTTP endpoint. `mode` picks the response shape. */
function startFakeHttpServer(mode: HttpMode): FakeHttpServer {
  const seen: FakeHttpServer["seen"] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "DELETE") return new Response(null, { status: 200 })

      // SAFETY: the POST body is the JSON-RPC frame the client sent; the
      // fields read below are the whole contract this fixture needs.
      const body = (await request.json()) as {
        id?: number
        method?: string
        params?: { name?: string; arguments?: object }
      }
      const method = body.method ?? ""
      const id = body.id ?? 0
      const toolName = body.params?.name ?? null
      seen.push({
        method,
        sessionId: request.headers.get("mcp-session-id"),
        toolName: request.headers.get("mcp-name"),
      })

      if (method === "notifications/initialized") {
        return new Response(null, { status: 202 })
      }
      if (method === "initialize" && mode === "unsupported-version") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32022, message: "unsupported protocol version" },
        })
      }
      if (method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "http-fake", version: "1.0.0" },
            },
          },
          { headers: { "mcp-session-id": "session-42" } },
        )
      }
      if (method === "tools/list") {
        const result = {
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              { name: "echo", inputSchema: { type: "object" } },
              { name: "search", inputSchema: { type: "object" } },
            ],
          },
        }
        if (mode !== "sse") return Response.json(result)
        // A conforming server may interleave a notification before the
        // response on the same stream; the client must skip it.
        const frames = [
          "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{\"level\":\"info\"}}\n\n",
          `event: message\ndata: ${JSON.stringify(result)}\n\n`,
        ]
        return sseResponse(frames)
      }
      if (method === "tools/call") {
        if (mode === "rpc-error") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "server exploded" },
          })
        }
        const result = {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ tool: toolName }) }],
          },
        }
        if (mode !== "sse") return Response.json(result)
        return sseResponse([`event: message\ndata: ${JSON.stringify(result)}\n\n`])
      }

      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `unknown method ${method}` },
      })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    seen,
    stop: () => {
      server.stop(true)
    },
  }
}

/** Build an SSE response that closes after the given frames. */
function sseResponse(frames: readonly string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const frame of frames) controller.enqueue(encoder.encode(frame))
      controller.close()
    },
  })
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
  })
}

describe("http transport (real Bun.serve endpoint)", () => {
  const servers: FakeHttpServer[] = []

  afterEach(() => {
    for (const server of servers.splice(0)) server.stop()
  })

  test("handshakes over JSON, echoes the session id, and calls a tool", async () => {
    const fake = startFakeHttpServer("json")
    servers.push(fake)
    const transport = createHttpTransport({ url: fake.url, protocolVersion: "2025-11-25" })
    openTransports.push(transport)

    const init = await transport.request({ method: "initialize", params: {}, timeoutMs: 3000 })
    expect(init).toMatchObject({ serverInfo: { name: "http-fake" } })

    await transport.notify("notifications/initialized")

    const call = await transport.request({
      method: "tools/call",
      params: { name: "echo", arguments: { x: 1 } },
      timeoutMs: 3000,
    })
    expect(call).toMatchObject({ content: [{ type: "text" }] })

    // Session continuity and the stateless-era `Mcp-Name` header, both
    // asserted from the server side.
    const callSeen = fake.seen.find((entry) => entry.method === "tools/call")
    expect(callSeen?.sessionId).toBe("session-42")
    expect(callSeen?.toolName).toBe("echo")
  })

  test("decodes a response delivered as an SSE stream", async () => {
    const fake = startFakeHttpServer("sse")
    servers.push(fake)
    const transport = createHttpTransport({ url: fake.url, protocolVersion: "2025-11-25" })
    openTransports.push(transport)

    const listed = await transport.request({
      method: "tools/list",
      params: {},
      timeoutMs: 3000,
    })
    const tools = (listed as { tools: Array<{ name: string }> }).tools
    expect(tools.map((tool) => tool.name)).toEqual(["echo", "search"])
  })

  test("a JSON-RPC error surfaces as McpRpcError with its code", async () => {
    const fake = startFakeHttpServer("rpc-error")
    servers.push(fake)
    const transport = createHttpTransport({ url: fake.url, protocolVersion: "2025-11-25" })
    openTransports.push(transport)

    const error = await transport
      .request({ method: "tools/call", params: { name: "echo", arguments: {} }, timeoutMs: 3000 })
      .catch((e: Error) => e)
    expect(error).toBeInstanceOf(McpRpcError)
    expect((error as McpRpcError).code).toBe(-32000)
    expect((error as McpRpcError).message).toContain("server exploded")
  })

  test("a dead endpoint is a transport error, not a hang", async () => {
    // Port 1 on localhost: nothing listens there.
    const transport = createHttpTransport({
      url: "http://127.0.0.1:1/mcp",
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)
    await expect(
      transport.request({ method: "tools/list", params: {}, timeoutMs: 1500 }),
    ).rejects.toBeInstanceOf(McpTransportError)
  })

  test("an event stream that never emits times out instead of blocking", async () => {
    // The POST succeeds (headers arrive) and then the server streams nothing.
    // Without a stream deadline this would hang a workflow forever.
    const server = Bun.serve({
      port: 0,
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          start() {
            // deliberately never enqueue and never close
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      },
    })
    const transport = createHttpTransport({
      url: `http://127.0.0.1:${server.port}/mcp`,
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)
    try {
      const started = Date.now()
      await expect(
        transport.request({ method: "tools/list", params: {}, timeoutMs: 200 }),
      ).rejects.toBeInstanceOf(McpTimeoutError)
      expect(Date.now() - started).toBeLessThan(3000)
    } finally {
      server.stop(true)
    }
  })

  test("an empty body on a request is a protocol error", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("", { status: 200 })
      },
    })
    const transport = createHttpTransport({
      url: `http://127.0.0.1:${server.port}/mcp`,
      protocolVersion: "2025-11-25",
    })
    openTransports.push(transport)
    try {
      await expect(
        transport.request({ method: "tools/list", params: {}, timeoutMs: 2000 }),
      ).rejects.toBeInstanceOf(McpProtocolError)
    } finally {
      server.stop(true)
    }
  })
})
