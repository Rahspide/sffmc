// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Client + namespace tests. Everything runs against real servers: the stdio
// fixture is a child process, the HTTP one is a `Bun.serve` instance. What is
// asserted is behaviour a workflow script actually depends on:
//   - a call returns the tool's JSON payload;
//   - a tool-level failure is a typed error, not a silent value;
//   - a slow server times out instead of hanging the workflow;
//   - a dead server fails fast and does not take its neighbours with it;
//   - two servers may expose the same tool name without a silent collision;
//   - reconnect backoff is observable and bounded.

import { describe, expect, test, afterEach } from "bun:test"
import path from "node:path"

import { McpServerClient, mcpBackoffMs } from "../src/mcp-client.ts"
import { McpRegistry, qualifyToolName } from "../src/mcp-registry.ts"
import { McpTimeoutError, McpToolError, McpToolNotFoundError, McpTransportError } from "../src/mcp-errors.ts"
import type { McpServerSpec } from "../src/mcp-types.ts"

const FIXTURE = path.join(import.meta.dir, "_fixtures", "mcp-stdio-server.ts")

/** Build a stdio spec for one fake server instance. */
function stdioSpec(name: string, env: Record<string, string> = {}, timeoutMs = 3000): McpServerSpec {
  return {
    name,
    transport: {
      type: "stdio",
      command: [process.execPath, FIXTURE],
      environment: { MCP_FAKE_NAME: name, ...env },
    },
    timeoutMs,
  }
}

const closers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  for (const closer of closers.splice(0)) {
    await closer.close().catch(() => undefined)
  }
})

// ===========================================================================
// Client lifecycle
// ===========================================================================

describe("McpServerClient", () => {
  test("handshakes lazily, lists tools, and returns a tool's JSON payload", async () => {
    const client = new McpServerClient({ spec: stdioSpec("alpha") })
    closers.push(client)

    // Nothing is spawned until the first call — the handshake happens here.
    const tools = await client.listTools()
    expect(tools.map((tool) => tool.name)).toContain("echo")

    const result = await client.callTool("echo", { hello: "world" })
    expect(result).toEqual({ hello: "world" })
  })

  test("a tool reporting isError becomes McpToolError with the server's text", async () => {
    const client = new McpServerClient({ spec: stdioSpec("alpha") })
    closers.push(client)

    const error = await client.callTool("boom", {}).catch((e: Error) => e)
    expect(error).toBeInstanceOf(McpToolError)
    expect((error as McpToolError).message).toContain("tool exploded")
    expect((error as McpToolError).toolName).toBe("boom")
  })

  test("a silent server produces McpTimeoutError within its budget", async () => {
    const client = new McpServerClient({ spec: stdioSpec("alpha", {}, 150) })
    closers.push(client)

    const started = Date.now()
    await expect(client.callTool("slow", {})).rejects.toBeInstanceOf(McpTimeoutError)
    // Bounded by the configured timeout, not by the test runner's.
    expect(Date.now() - started).toBeLessThan(3000)
  })

  test("a dead server fails fast with McpTransportError", async () => {
    const client = new McpServerClient({ spec: stdioSpec("dead", { MCP_FAKE_MODE: "die" }) })
    closers.push(client)

    await expect(client.listTools()).rejects.toBeInstanceOf(McpTransportError)
  })

  test("reconnect backoff doubles from 200ms and is bounded", async () => {
    // The server cannot start, so every connect attempt fails. The client must
    // still *wait* between attempts — an error storm would hammer a host.
    const delays: number[] = []
    const client = new McpServerClient({
      spec: stdioSpec("dead", { MCP_FAKE_MODE: "die" }),
      delay: async (ms) => {
        delays.push(ms)
      },
    })
    closers.push(client)

    await client.listTools().catch(() => undefined)
    await client.listTools().catch(() => undefined)
    await client.listTools().catch(() => undefined)

    // First attempt has no wait (nothing to back off from yet), then 200, 400.
    expect(delays).toEqual([200, 400])
    expect(mcpBackoffMs(1)).toBe(200)
    expect(mcpBackoffMs(2)).toBe(400)
    expect(mcpBackoffMs(50)).toBe(5000) // ceiling
  })

  test("a dropped connection is not retried inside the failing call", async () => {
    // `crash` exits mid-call: exactly one attempt must be made, so a
    // non-idempotent tool is never executed twice by the client.
    const client = new McpServerClient({ spec: stdioSpec("alpha") })
    closers.push(client)
    await client.listTools()

    await expect(client.callTool("crash", {})).rejects.toBeInstanceOf(McpTransportError)
    // The client is still usable: the next call re-handshakes.
    const after = await client.callTool("echo", { recovered: true })
    expect(after).toEqual({ recovered: true })
  })

  test("close() is idempotent and rejects later work", async () => {
    const client = new McpServerClient({ spec: stdioSpec("alpha") })
    await client.listTools()
    await client.close()
    await client.close()
    await expect(client.callTool("echo", {})).rejects.toBeInstanceOf(McpTransportError)
  })
})

// ===========================================================================
// Namespaces + registry
// ===========================================================================

describe("McpRegistry namespaces", () => {
  test("two servers exposing the same tool name do not collide", async () => {
    const registry = new McpRegistry({
      servers: [stdioSpec("alpha"), stdioSpec("beta")],
    })
    closers.push(registry)

    const names = await registry.listTools()
    expect(names).toContain(qualifyToolName("alpha", "search"))
    expect(names).toContain(qualifyToolName("beta", "search"))

    // Qualified names reach the right server.
    expect(await registry.call("alpha__search", {})).toEqual({ hits: ["alpha:hit"] })
    expect(await registry.call("beta__search", {})).toEqual({ hits: ["beta:hit"] })
  })

  test("an ambiguous bare name is refused instead of silently picking one", async () => {
    const registry = new McpRegistry({ servers: [stdioSpec("alpha"), stdioSpec("beta")] })
    closers.push(registry)

    const error = await registry.call("search", {}).catch((e: Error) => e)
    expect(error).toBeInstanceOf(McpToolNotFoundError)
    expect((error as McpToolNotFoundError).candidates).toEqual([
      "alpha__search",
      "beta__search",
    ])
  })

  test("an unambiguous bare name resolves", async () => {
    const registry = new McpRegistry({ servers: [stdioSpec("alpha"), stdioSpec("beta")] })
    closers.push(registry)

    expect(await registry.call("only_alpha", {})).toEqual({ from: "alpha" })
  })

  test("an unknown tool lists nothing rather than guessing", async () => {
    const registry = new McpRegistry({ servers: [stdioSpec("alpha")] })
    closers.push(registry)
    await expect(registry.call("nope", {})).rejects.toBeInstanceOf(McpToolNotFoundError)
  })

  test("one dead server does not remove the reachable one's tools", async () => {
    const registry = new McpRegistry({
      servers: [stdioSpec("alpha"), stdioSpec("dead", { MCP_FAKE_MODE: "die" })],
    })
    closers.push(registry)

    const names = await registry.listTools()
    expect(names).toContain("alpha__echo")
    expect(names.some((name) => name.startsWith("dead__"))).toBe(false)

    expect(await registry.call("alpha__echo", { ok: 1 })).toEqual({ ok: 1 })
    // Naming a tool of the downed server names the server, not "unknown tool".
    const error = await registry.call("dead__echo", {}).catch((e: Error) => e)
    expect(error).toBeInstanceOf(McpTransportError)
    expect((error as McpTransportError).message).toContain("dead")
  })

  test("close() releases every connection", async () => {
    const registry = new McpRegistry({ servers: [stdioSpec("alpha"), stdioSpec("beta")] })
    await registry.listTools()
    await registry.close()
    // A second close must not throw.
    await registry.close()
  })
})

// ===========================================================================
// HTTP client (stateless-revision fallback)
// ===========================================================================

describe("McpServerClient over HTTP", () => {
  test("a server that rejects the handshake is retried without one", async () => {
    let listCalls = 0
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        // SAFETY: the POST body is the JSON-RPC frame the client sent.
        const body = (await request.json()) as { id?: number; method?: string }
        const id = body.id ?? 0
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32022, message: "unsupported protocol version" },
          })
        }
        if (body.method === "tools/list") {
          listCalls++
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] },
          })
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "{}" }] },
        })
      },
    })

    const client = new McpServerClient({
      spec: {
        name: "modern",
        transport: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` },
        timeoutMs: 3000,
      },
    })

    try {
      const tools = await client.listTools()
      expect(tools.map((tool) => tool.name)).toEqual(["echo"])
      // Stateless: no handshake result to report.
      expect(client.serverInfo).toBeNull()

      // Cached: a second listing does not hit the server again.
      await client.listTools()
      expect(listCalls).toBe(1)
    } finally {
      await client.close()
      server.stop(true)
    }
  })
})
