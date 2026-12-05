// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Dispatcher tests: the two guards that must not weaken, and the discovery
// hand-off to the router. The MCP client itself is covered by
// `mcp-client.test.ts` against real servers; here the router is a fake so the
// guard behaviour is observed in isolation.

import { describe, it, expect, beforeEach } from "bun:test"
import { McpDispatcher } from "../src/mcp-dispatcher.ts"
import type { InternalRunEntry } from "../src/internal-run-entry.ts"
import type { PluginContext } from "../src/runtime.ts"
import type { McpServerSpec } from "../src/mcp-types.ts"
import type { McpToolRouter } from "../src/mcp-registry.ts"
import type { JsonValue } from "../src/runs.ts"

/** Typed JSON value alias for fixture args — matches the JsonValue the
 *  McpDispatcher/McpBridge contract uses so the fake bridge signatures
 *  mirror the production ones. */
type Args = JsonValue

// Fake bridge that captures bookkeeping calls.
function makeFakeBridge() {
  const calls: Array<{ method: string; name?: string; args?: Args; reason?: string }> = []
  const bridge = {
    checkBudget: (): string | null => {
      if (bridge._budgetReject !== null) {
        return bridge._budgetReject
      }
      return null
    },
    recordRejected: (name: string, args: Args, reason: string) => {
      calls.push({ method: "recordRejected", name, args, reason })
    },
    recordError: (name: string, args: Args, reason: string) => {
      calls.push({ method: "recordError", name, args, reason })
    },
    recordCall: (name: string, args: Args) => {
      calls.push({ method: "recordCall", name, args })
    },
    enterDispatch: (): boolean => {
      if (bridge._rejectEnter) return false
      bridge._entered = true
      return true
    },
    leaveDispatch: () => {
      bridge._entered = false
    },
    // SAFETY: test fixture; `as string | null` is the documented escape hatch for the sentinel fields on the fake bridge
    _budgetReject: null as string | null,
    _rejectEnter: false,
    _entered: false,
    _calls: calls,
  }
  return bridge
}

function makeEntry(bridge: ReturnType<typeof makeFakeBridge>): InternalRunEntry {
  // SAFETY: test fixture; the fake entry exposes only the `runID` + `mcpBridge` fields used by McpDispatcher; remaining fields are populated by McpDispatcher's internal defaults
  return {
    runID: "run_test",
    mcpBridge: bridge,
  } as InternalRunEntry
}

/** Fake router: records calls, returns a canned payload, and can be told to
 *  fail so the error path is asserted without a server. */
function makeFakeRouter(tools: readonly string[] = ["alpha__echo", "beta__echo"]) {
  const calls: Array<{ name: string; args: Args }> = []
  const router = {
    listTools: async (): Promise<readonly string[]> => tools,
    call: async (name: string, args: Args): Promise<JsonValue> => {
      if (router._failWith !== null) throw new Error(router._failWith)
      calls.push({ name, args })
      return { echoed: args }
    },
    close: async (): Promise<void> => {
      router._closed = true
    },
    _calls: calls,
    _failWith: null as string | null,
    _closed: false,
  }
  return router
}

function makeDispatcher(
  router: ReturnType<typeof makeFakeRouter>,
  opts: {
    ctx?: PluginContext
    servers?: McpServerSpec[]
    onServers?: (servers: readonly McpServerSpec[]) => void
  } = {},
): McpDispatcher {
  return new McpDispatcher({
    getCtx: () => opts.ctx ?? {},
    getServers: () => opts.servers ?? [],
    createRouter: async ({ servers }) => {
      opts.onServers?.(servers)
      // The fake router only needs the two methods the dispatcher calls.
      return router satisfies McpToolRouter
    },
  })
}

const STDIO_SPEC: McpServerSpec = {
  name: "alpha",
  transport: { type: "stdio", command: ["true"] },
}

describe("McpDispatcher", () => {
  let entry: InternalRunEntry
  let bridge: ReturnType<typeof makeFakeBridge>

  beforeEach(() => {
    bridge = makeFakeBridge()
    entry = makeEntry(bridge)
  })

  // ── call() ───────────────────────────────────────────────────────────

  describe("call", () => {
    it("dispatches through the router and records success", async () => {
      const router = makeFakeRouter()
      const dispatcher = makeDispatcher(router)
      const result = await dispatcher.call(entry, "alpha__echo", { foo: 1 })
      expect(result).toEqual({ echoed: { foo: 1 } })
      expect(router._calls).toEqual([{ name: "alpha__echo", args: { foo: 1 } }])
      expect(bridge._calls).toEqual([
        { method: "recordCall", name: "alpha__echo", args: { foo: 1 } },
      ])
    })

    it("rejects when the budget is exhausted and never touches the router", async () => {
      const router = makeFakeRouter()
      const dispatcher = makeDispatcher(router)
      bridge._budgetReject = "MCP budget exceeded: 100 calls"

      await expect(dispatcher.call(entry, "alpha__echo", { foo: 1 })).rejects.toThrow(
        /budget exceeded/,
      )
      expect(router._calls).toHaveLength(0)
      expect(bridge._calls[0]?.method).toBe("recordRejected")
      expect(bridge._calls[0]?.reason).toBe("MCP budget exceeded: 100 calls")
    })

    it("rejects on recursion depth and never touches the router", async () => {
      const router = makeFakeRouter()
      const dispatcher = makeDispatcher(router)
      bridge._rejectEnter = true

      await expect(dispatcher.call(entry, "alpha__echo", { foo: 1 })).rejects.toThrow(
        /recursion depth limit exceeded/,
      )
      expect(router._calls).toHaveLength(0)
      expect(bridge._calls[0]?.method).toBe("recordRejected")
      expect(bridge._calls[0]?.reason).toBe("MCP recursion depth exceeded")
    })

    it("records an error and propagates when the router fails", async () => {
      const router = makeFakeRouter()
      router._failWith = "server boom"
      const dispatcher = makeDispatcher(router)

      await expect(dispatcher.call(entry, "alpha__echo", {})).rejects.toThrow(/server boom/)
      expect(bridge._calls).toEqual([
        { method: "recordError", name: "alpha__echo", args: {}, reason: "server boom" },
      ])
    })

    it("leaveDispatch runs on success and on failure", async () => {
      const okRouter = makeFakeRouter()
      await makeDispatcher(okRouter).call(entry, "alpha__echo", {})
      expect(bridge._entered).toBe(false)

      const failing = makeFakeRouter()
      failing._failWith = "boom"
      await makeDispatcher(failing).call(entry, "alpha__echo", {}).catch(() => undefined)
      expect(bridge._entered).toBe(false)
    })

    it("budget rejection happens before enterDispatch", async () => {
      const dispatcher = makeDispatcher(makeFakeRouter())
      bridge._budgetReject = "MCP budget exceeded: 1 calls"
      await dispatcher.call(entry, "alpha__echo", {}).catch(() => undefined)
      expect(bridge._entered).toBe(false)
    })
  })

  // ── list() ───────────────────────────────────────────────────────────

  describe("list", () => {
    it("returns the router's qualified names", async () => {
      const dispatcher = makeDispatcher(makeFakeRouter(["a__echo", "b__search"]))
      expect(await dispatcher.list(entry)).toEqual(["a__echo", "b__search"])
    })

    it("returns an empty list when router construction fails", async () => {
      const dispatcher = new McpDispatcher({
        getCtx: () => ({}),
        getServers: () => [],
        createRouter: async () => {
          throw new Error("cannot connect")
        },
      })
      // `list()` is a discovery read: a broken server must not throw into the
      // sandbox, it must report "nothing callable".
      expect(await dispatcher.list(entry)).toEqual([])
    })
  })

  // ── discovery hand-off ───────────────────────────────────────────────

  describe("discovery", () => {
    it("passes the configured servers to the router", async () => {
      let seen: readonly McpServerSpec[] = []
      const dispatcher = makeDispatcher(makeFakeRouter(), {
        servers: [STDIO_SPEC],
        onServers: (servers) => {
          seen = servers
        },
      })
      await dispatcher.list(entry)
      expect(seen).toEqual([STDIO_SPEC])
    })

    it("drops a server the host reports as disabled", async () => {
      let seen: readonly McpServerSpec[] = []
      const dispatcher = makeDispatcher(makeFakeRouter(), {
        servers: [STDIO_SPEC],
        ctx: { listHostMcp: async () => [{ name: "alpha", status: { status: "disabled" } }] },
        onServers: (servers) => {
          seen = servers
        },
      })
      expect(await dispatcher.list(entry)).toEqual(["alpha__echo", "beta__echo"])
      // The fake router returns its fixed catalogue regardless; what matters
      // here is that discovery handed it NO servers.
      expect(seen).toEqual([])
    })

    it("keeps servers the host reports as failed (workflow.yaml wins)", async () => {
      let seen: readonly McpServerSpec[] = []
      const dispatcher = makeDispatcher(makeFakeRouter(), {
        servers: [STDIO_SPEC],
        ctx: { listHostMcp: async () => [{ name: "alpha", status: { status: "failed" } }] },
        onServers: (servers) => {
          seen = servers
        },
      })
      await dispatcher.list(entry)
      expect(seen).toEqual([STDIO_SPEC])
    })

    it("treats a failing ctx.mcp.list() as 'no opinion'", async () => {
      let seen: readonly McpServerSpec[] = []
      const dispatcher = makeDispatcher(makeFakeRouter(), {
        servers: [STDIO_SPEC],
        ctx: {
          listHostMcp: async () => {
            throw new Error("host mcp offline")
          },
        },
        onServers: (servers) => {
          seen = servers
        },
      })
      await dispatcher.list(entry)
      expect(seen).toEqual([STDIO_SPEC])
    })
  })

  // ── close() ──────────────────────────────────────────────────────────

  describe("close", () => {
    it("closes the router and forgets it", async () => {
      const router = makeFakeRouter()
      const dispatcher = makeDispatcher(router)
      await dispatcher.list(entry)
      await dispatcher.close()
      expect(router._closed).toBe(true)

      // A close before any router exists is a no-op, and a second close too.
      const untouched = makeDispatcher(makeFakeRouter())
      await untouched.close()
      await untouched.close()
    })
  })
})
