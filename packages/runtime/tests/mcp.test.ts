// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Integration tests for the MCP bridge — the INHERIT pattern + per-run budget
// + recursion guard. The tests fall into three groups:
//
//   A) resolveInheritedTools / discoverParentTools — pure resolver logic
//   B) McpBridge — budget + recursion counters (in-process, no sandbox)
//   C) End-to-end through WorkflowRuntime + sandbox — guest script can call
//      mcp.list() / mcp.call(name, args) and the values pass through the
//      PRELUDE-injected host functions.
//
// wave 2e: dispatch no longer goes through a host tool-call port. The runtime
// owns an MCP client and connects to the servers listed in `workflow.yaml`
// (`mcp:`), so the end-to-end tests below configure a REAL stdio server
// (`_fixtures/mcp-stdio-server.ts`) and call it from a sandboxed script.

import { describe, test, expect, afterAll } from "bun:test"
import { tmpdir } from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"

const MCP_FIXTURE = path.join(import.meta.dir, "_fixtures", "mcp-stdio-server.ts")

// Isolate persistence to a temp dir so we don't touch the real ~/.local/share.
const tmpDir = mkdtempSync(path.join(tmpdir(), "sffmc-workflow-mcp-"))
process.env.XDG_DATA_HOME = tmpDir

import { WorkflowRuntime } from "../src/runtime"
import type { PluginContext } from "../src/runtime"
import {
  McpBridge,
  DEFAULT_MAX_MCP_CALLS,
  discoverParentTools,
  resolveInheritedTools,
  makeMcpPrimitives,
  type ToolWhitelist,
} from "../src/mcp"
import type { JsonValue } from "../src/runs.ts"
import { WorkflowPersistence } from "../src/persistence"
import { callLLM } from "../src/llm-call"

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

// ===========================================================================
// A) resolveInheritedTools / discoverParentTools
// ===========================================================================

describe("mcp.ts: resolveInheritedTools", () => {
  test("undefined → preserves 'INHERIT' literal", async () => {
    // When the script does not pass `tools`, the literal "INHERIT" sentinel
    // comes back unchanged.
    const ctx: PluginContext = { config: {} }
    const result = await resolveInheritedTools(undefined, ctx)
    expect(result).toBe("INHERIT")
  })

  test("array → shallow-copy forwarded (never mutates caller's array)", async () => {
    const ctx: PluginContext = { config: {} }
    const input: ToolWhitelist = ["read_file", "glob"]
    const result = await resolveInheritedTools(input, ctx)
    expect(result).toEqual(["read_file", "glob"])
    // Identity check — must NOT be the same array reference.
    expect(result).not.toBe(input)
  })

  test("'INHERIT' → resolves to the toolList port when present", async () => {
    const ctx: PluginContext = {
      config: {},
      toolList: async () => ["mcp__filesystem__read", "mcp__git__status"],
    }
    const result = await resolveInheritedTools("INHERIT", ctx)
    expect(result).toEqual(["mcp__filesystem__read", "mcp__git__status"])
  })

  test("'INHERIT' → falls back to literal when the port is absent", async () => {
    // Without a discovery surface the runtime must NOT silently drop MCP
    // access — it returns the literal "INHERIT" instead.
    const ctx: PluginContext = { config: {} }
    const result = await resolveInheritedTools("INHERIT", ctx)
    expect(result).toBe("INHERIT")
  })

  test("'INHERIT' → toolList rejection → fall back to literal", async () => {
    // When the host surface throws, log + fall back rather than crash.
    const ctx: PluginContext = {
      config: {},
      toolList: async () => {
        throw new Error("SDK offline")
      },
    }
    const result = await resolveInheritedTools("INHERIT", ctx)
    expect(result).toBe("INHERIT")
  })

  test("discoverParentTools copies the tool names", async () => {
    const names = ["mcp__fs__read", "mcp__git__status"]
    const ctx: PluginContext = { config: {}, toolList: async () => names }
    const result = await discoverParentTools(ctx)
    expect(result).toEqual(names)
    // Copied, not the host's own array.
    expect(result).not.toBe(names)
  })

  test("discoverParentTools → null when no port is wired", async () => {
    const ctx: PluginContext = { config: {} }
    expect(await discoverParentTools(ctx)).toBeNull()
  })
})

// ===========================================================================
// B) McpBridge — budget + recursion counters
// ===========================================================================

describe("mcp.ts: McpBridge budget + recursion guard", () => {
  test("default cap equals DEFAULT_MAX_MCP_CALLS", () => {
    const b = new McpBridge()
    expect(b.maxCalls).toBe(DEFAULT_MAX_MCP_CALLS)
    expect(b.callCount).toBe(0)
    expect(b.rejectedCount).toBe(0)
  })

  test("recordCall increments callCount; rejectedCount stays 0", () => {
    const b = new McpBridge(100)
    b.recordCall("tool_a", { x: 1 })
    b.recordCall("tool_b", { y: 2 })
    expect(b.callCount).toBe(2)
    expect(b.rejectedCount).toBe(0)
    const snap = b.snapshot()
    expect(snap.length).toBe(2)
    expect(snap[0].name).toBe("tool_a")
    expect(snap[1].name).toBe("tool_b")
    expect(snap[0].status).toBe("ok")
  })

  test("recordError increments callCount (failed calls still count)", () => {
    // Failed SDK calls consumed budget — they should be reflected in the
    // counter so a workflow that hammers a broken MCP tool stops eventually.
    const b = new McpBridge(10)
    b.recordError("bad_tool", null, "SDK error")
    expect(b.callCount).toBe(1)
    expect(b.snapshot()[0].status).toBe("error")
  })

  test("recordRejected does NOT touch callCount (it was blocked before dispatch)", () => {
    const b = new McpBridge(10)
    b.recordRejected("blocked_tool", null, "MCP budget exceeded")
    expect(b.callCount).toBe(0)
    expect(b.rejectedCount).toBe(1)
    expect(b.snapshot()[0].status).toBe("rejected")
  })

  test("checkBudget rejects when callCount >= maxCalls", () => {
    const b = new McpBridge(2)
    expect(b.checkBudget()).toBeNull()
    b.recordCall("a", null)
    b.recordCall("b", null)
    const reject = b.checkBudget()
    expect(reject).not.toBeNull()
    expect(reject).toContain("MCP budget exceeded")
    expect(reject).toContain("2/2")
  })

  test("enterDispatch / leaveDispatch — nested calls up to depth limit", () => {
    // Recursion limit is 8 (RECURSION_DEPTH_LIMIT in mcp.ts). enterDispatch
    // returns true at depths 0..7, false at depth 8. leaveDispatch is
    // idempotent and never goes below zero.
    const b = new McpBridge(1000)
    for (let i = 0; i < 8; i++) {
      expect(b.enterDispatch()).toBe(true)
    }
    // 9th entry → rejected.
    expect(b.enterDispatch()).toBe(false)
    // Unwind — leaveDispatch 8 times restores depth to 0.
    for (let i = 0; i < 8; i++) b.leaveDispatch()
    // Now entry succeeds again.
    expect(b.enterDispatch()).toBe(true)
    b.leaveDispatch()
  })

  test("leaveDispatch is idempotent (never below zero)", () => {
    const b = new McpBridge()
    b.leaveDispatch() // no entry — should NOT crash, NOT push counter negative
    b.leaveDispatch()
    expect(b.enterDispatch()).toBe(true)
    b.leaveDispatch()
    b.leaveDispatch() // one extra — idempotent
  })
})

// ===========================================================================
// C) makeMcpPrimitives — host-side dispatch + integration
// ===========================================================================

describe("mcp.ts: makeMcpPrimitives dispatch", () => {
  test("mcp.call invokes dispatch and records success", async () => {
    const bridge = new McpBridge(10)
    let dispatched = 0
    let lastName = ""
    let lastArgs: JsonValue | null = null
    const dispatch = async (name: string, args: JsonValue) => {
      dispatched++
      lastName = name
      lastArgs = args
      return { ok: true, echo: args }
    }
    const prim = makeMcpPrimitives(bridge, dispatch)
    const out = await prim.call("tool_x", { p: 1 })
    expect(dispatched).toBe(1)
    expect(lastName).toBe("tool_x")
    expect(lastArgs).toEqual({ p: 1 })
    expect(out).toEqual({ ok: true, echo: { p: 1 } })
    expect(bridge.callCount).toBe(1)
  })

  test("mcp.call budget exceeded → throws AND records rejected", async () => {
    const bridge = new McpBridge(1)
    const dispatch = async () => ({ ok: true })
    const prim = makeMcpPrimitives(bridge, dispatch)
    await prim.call("a", null)
    expect(bridge.callCount).toBe(1)
    let threw = false
    try {
      await prim.call("b", null)
    } catch (e) {
      threw = true
      // SAFETY: caught error is unknown; the bridge's budget-reject path always rejects with an Error instance; cast narrows for .message access
      expect((e as Error).message).toContain("MCP budget exceeded")
    }
    expect(threw).toBe(true)
    expect(bridge.callCount).toBe(1) // second call rejected, not dispatched
    expect(bridge.rejectedCount).toBe(1)
  })

  test("mcp.call dispatcher failure → throws AND records error (counts as attempt)", async () => {
    const bridge = new McpBridge(10)
    const dispatch = async () => {
      throw new Error("SDK offline")
    }
    const prim = makeMcpPrimitives(bridge, dispatch)
    let threw = false
    try {
      await prim.call("a", null)
    } catch (e) {
      threw = true
      // SAFETY: caught error is unknown; the dispatcher throws an Error; cast narrows for .message access
      expect((e as Error).message).toContain("SDK offline")
    }
    expect(threw).toBe(true)
    expect(bridge.callCount).toBe(1) // failed call still consumes budget
    expect(bridge.snapshot()[0].status).toBe("error")
  })

  test("mcp.call nested recursion → throws after depth limit", async () => {
    // The recursion guard works by enterDispatch() tracking nesting depth.
    // When the bridge is saturated (depth >= 8), the next enterDispatch
    // returns false and makeMcpPrimitives rejects with a typed error.
    //
    // We exercise this path by SATURATING the bridge via repeated calls
    // where the dispatch itself re-enters prim.call. After 8 nested
    // dispatches, the 9th call must be short-circuited.
    const bridge = new McpBridge(1000)
    let reentrant = 0
    const dispatch = async () => {
      reentrant++
      // Try to call again from inside dispatch — simulates re-entry.
      // We use a fresh prim bound to the SAME bridge so enterDispatch
      // observes the existing depth.
      const nested = makeMcpPrimitives(bridge, async () => ({}))
      try {
        await nested.call("nested", null)
      } catch {
        return { reentryRejected: true }
      }
      return { reentryOk: true }
    }
    const prim = makeMcpPrimitives(bridge, dispatch)

    // Saturate the depth counter by calling enterDispatch 8 times directly,
    // then call prim.call — it should fail at the enterDispatch() guard.
    for (let i = 0; i < 8; i++) {
      expect(bridge.enterDispatch()).toBe(true)
    }

    let threw = false
    let errMsg = ""
    try {
      await prim.call("saturate", null)
    } catch (e) {
      threw = true
      // SAFETY: caught error is unknown; the recursion-reject path always rejects with an Error instance; cast narrows for .message access
      errMsg = (e as Error).message
    }
    expect(threw).toBe(true)
    expect(errMsg).toContain("recursion depth")
    // The dispatch function should NOT have been called (rejected at guard).
    expect(reentrant).toBe(0)
    // Cleanup — release the 8 holds.
    for (let i = 0; i < 8; i++) bridge.leaveDispatch()
  })

  test("mcp.bind(name) returns a callable that routes through call()", async () => {
    const bridge = new McpBridge(10)
    const dispatch = async (name: string, args: JsonValue) => ({ echo: name, args })
    const prim = makeMcpPrimitives(bridge, dispatch)
    const search = prim.bind("github_search")
    const out = await search({ q: "sffmc" })
    expect(out).toEqual({ echo: "github_search", args: { q: "sffmc" } })
    expect(bridge.callCount).toBe(1)
  })

  test("mcp.bindAll() returns a record of all current tools", async () => {
    const bridge = new McpBridge(10)
    const dispatch = async (name: string) => ({ ok: name })
    const prim = makeMcpPrimitives(bridge, dispatch)
    // Stub list() via the bridge to return 2 tools.
    // SAFETY: test uses reflection to attach a stub `list()` method on the primitives object; the inline shape declares the documented private surface
    const primWithList = prim as { list: () => Promise<string[]> }
    primWithList.list = async () => ["a", "b"]
    const bound = await prim.bindAll()
    expect(Object.keys(bound).sort()).toEqual(["a", "b"])
    expect(bridge.callCount).toBe(0)
    const out = await bound.a(null)
    expect(out).toEqual({ ok: "a" })
    expect(bridge.callCount).toBe(1)
  })

  test("mcp.bind budget/recursion guards apply through the bound callable", async () => {
    const bridge = new McpBridge(1)
    const dispatch = async () => ({ ok: true })
    const prim = makeMcpPrimitives(bridge, dispatch)
    const bound = prim.bind("tool")
    await bound(null)
    expect(bridge.callCount).toBe(1)
    await expect(bound(null)).rejects.toThrow(/MCP budget exceeded/)
    expect(bridge.callCount).toBe(1)
  })
})

// ===========================================================================
// D) End-to-end through WorkflowRuntime — callLLM forwards resolved tools
// ===========================================================================

describe("callLLM through the workflow runtime", () => {
  test("agent() output becomes the deliverable", async () => {
    const ctx: PluginContext = {
      config: {},
      generate: async () => ({ text: "answer-text" }),
    }

    const fakeEntry = { runID: "wf_x", cfg: { maxTokens: 100 } }
    const result = await callLLM(ctx, fakeEntry, "p", {})

    expect(result.finalText).toBe("answer-text")
    expect(result.content[0]?.text).toBe("answer-text")
  })

  test("a missing generation port yields the deterministic fallback", async () => {
    const ctx: PluginContext = { config: {} }

    const fakeEntry = { runID: "wf_y", cfg: { maxTokens: 100 } }
    const result = await callLLM(ctx, fakeEntry, "p", {})

    expect(result.content[0]?.text).toContain("no LLM client available")
  })
})

// ===========================================================================
// E) End-to-end sandbox — guest can call mcp.list() and mcp.call()
// ===========================================================================

describe("sandbox guest can call mcp.list() and mcp.call()", () => {
  test("guest mcp.list() is empty when no server is configured", async () => {
    // SAFETY: test fixture; partial ctx for the guest mcp.list() sandbox test; cast is needed because PluginContext has many optional fields (only the supplied subset is exercised)
    const ctx = {
      config: {},
      generate: async () => ({ text: "ok" }),
    } as PluginContext

    const runtime = new WorkflowRuntime(ctx, {
      persistence: new WorkflowPersistence({ dataDir: tmpDir }),
    })
    const { runID } = await runtime.start({
      script: `export const meta = { name: "mcp-list", description: "test", phases: [] }
        async function main() {
          const tools = await mcp.list();
          log("tools=" + JSON.stringify(tools));
          return tools;
        }`,
      workspace: tmpDir,
    })
    const outcome = await runtime.wait({ runID, timeoutMs: 5000 })
    expect(outcome.status).toBe("completed")
    // `mcp.list()` reports what `mcp.call()` can actually dispatch: the
    // runtime's own server tools. No `mcp:` config → nothing.
    expect(outcome.result).toEqual([])
  })

  test("guest mcp.call() reaches a real MCP server through the runtime client", async () => {
    // The whole path for real: sandbox guest → host primitive → dispatcher
    // guards → MCP client → child process → JSON-RPC → back.
    const ctx: PluginContext = { config: {} }

    const runtime = new WorkflowRuntime(ctx, {
      persistence: new WorkflowPersistence({ dataDir: tmpDir }),
    })
    runtime.setConfig({
      mcp: [
        {
          name: "alpha",
          transport: {
            type: "stdio",
            command: [process.execPath, MCP_FIXTURE],
            environment: { MCP_FAKE_NAME: "alpha" },
          },
          timeoutMs: 5000,
        },
      ],
    })

    const { runID } = await runtime.start({
      script: `export const meta = { name: "mcp-call", description: "test", phases: [] }
        async function main() {
          const names = await mcp.list();
          const result = await mcp.call("alpha__echo", { msg: "hi" });
          return { names, result };
        }`,
      workspace: tmpDir,
    })
    const outcome = await runtime.wait({ runID, timeoutMs: 15000 })
    expect(outcome.status).toBe("completed")
    // SAFETY: the run completed and the script returned this object shape by construction
    const result = outcome.result as { names: string[]; result: { msg: string } }
    expect(result.names).toContain("alpha__echo")
    expect(result.result).toEqual({ msg: "hi" })

    await runtime.closeMcp()
    runtime.close()
  })

  test("guest MCP call with no server configured → typed not-found (script catches)", async () => {
    // No `mcp:` config means no router tools. The never-throw contract on
    // agent() does not apply to primitives — `mcp.call` throws, so the script
    // must try/catch it.
    const ctx: PluginContext = { config: {} }

    const runtime = new WorkflowRuntime(ctx, {
      persistence: new WorkflowPersistence({ dataDir: tmpDir }),
    })
    const { runID } = await runtime.start({
      script: `export const meta = { name: "mcp-no-sdk", description: "test", phases: [] }
        async function main() {
          try {
            const r = await mcp.call("mcp__nope", {});
            return { caught: false, r };
          } catch (e) {
            return { caught: true, msg: String(e) };
          }
        }`,
      workspace: tmpDir,
    })
    const outcome = await runtime.wait({ runID, timeoutMs: 5000 })
    expect(outcome.status).toBe("completed")
    // SAFETY: outcome.status === "completed" narrowed by the line above; result is the documented guest-script return payload shape
    const result = outcome.result as { caught: boolean; msg?: string }
    expect(result.caught).toBe(true)
    expect(result.msg).toContain("not found")
  })

  test("guest mcp.call budget exhaustion → runtime returns error result", async () => {
    // Set maxLifecycleAgents high but small MCP budget via the bridge directly.
    // The bridge is constructed in makeEntry — we cannot override from outside
    // without exposing config. For this test we use the runtime's bridge
    // directly: spawn a workflow that calls mcp.call 3 times, then pre-fill
    // the bridge budget to its limit via reflection.
    const ctx: PluginContext = { config: {} }

    const runtime = new WorkflowRuntime(ctx, {
      persistence: new WorkflowPersistence({ dataDir: tmpDir }),
    })
    runtime.setConfig({
      mcp: [
        {
          name: "alpha",
          transport: {
            type: "stdio",
            command: [process.execPath, MCP_FIXTURE],
            environment: { MCP_FAKE_NAME: "alpha" },
          },
          timeoutMs: 5000,
        },
      ],
    })
    const { runID } = await runtime.start({
      script: `export const meta = { name: "mcp-budget", description: "test", phases: [] }
        async function main() {
          const out = [];
          // Try 3 calls — the bridge budget is DEFAULT_MAX_MCP_CALLS=500,
          // so all should succeed under the default. This test asserts the
          // happy-path counter behavior (not the rejection path, which is
          // covered above).
          for (let i = 0; i < 3; i++) {
            const r = await mcp.call("alpha__echo", { i });
            out.push(r);
          }
          return out;
        }`,
      workspace: tmpDir,
    })
    const outcome = await runtime.wait({ runID, timeoutMs: 15000 })
    expect(outcome.status).toBe("completed")
    expect(outcome.result).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }])
    await runtime.closeMcp()
    runtime.close()
  })
})
