// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE
//
// Contract tests for the v2 plugin entry (`src/index.ts`).
//
// These pin what the host actually gets from `Plugin.define`:
//   - one tool registration, named `workflow`, carrying the JSON schema
//   - `execute` returning the v2 `{ content }` envelope
//   - orphaned-run recovery running from `setup` (the v1 `config` hook)
//   - teardown disposing the registration and closing the runtime
//   - MCP dispatch failing closed when no host tool-call surface exists
//
// The fake context models only the domains the entry touches; anything else
// is absent, so an accidental extra SDK dependency fails loudly.

import { describe, test, expect, afterAll } from "bun:test"
import { tmpdir } from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import type { JsonValue } from "../src/runs.ts"

// Isolate persistence to a temp dir before anything constructs it.
const tmpDir = mkdtempSync(path.join(tmpdir(), "sffmc-workflow-entry-"))
process.env.XDG_DATA_HOME = tmpDir

const { default: plugin } = await import("../src/index.ts")
const { WorkflowPersistence, computeScriptSha } = await import("../src/persistence.ts")
const { McpDispatcher } = await import("../src/mcp-dispatcher.ts")

// Same default data dir the entry's runtime uses (XDG_DATA_HOME is the temp
// dir above), so recovery sees the rows this file seeds.
const p = new WorkflowPersistence()

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Fake v2 setup context
// ---------------------------------------------------------------------------

interface AddedTool {
  readonly name: string
  readonly description: string
  readonly input: {
    readonly properties: { readonly operation: { readonly enum: string[] } }
    readonly required: string[]
  }
  readonly execute: (input: never, context: never) => Promise<{ content: string }>
}

interface FakeEntry {
  readonly tools: AddedTool[]
  readonly disposeCalls: number
}

interface FakeHarness {
  readonly ctx: unknown
  readonly entry: FakeEntry
}

function makeFakeContext(): FakeHarness {
  const tools: AddedTool[] = []
  const state = { disposeCalls: 0 }

  const editor = {
    list: () => tools,
    get: (id: string) => tools.find((tool) => tool.name === id),
    namespace: () => {},
    add: (tool: AddedTool) => {
      tools.push(tool)
    },
    update: () => {},
    remove: () => {},
  }

  const ctx = {
    location: {
      directory: tmpDir,
      project: { id: "test-project", directory: tmpDir, canonical: tmpDir },
    },
    options: {},
    tool: {
      transform: async (callback: (input: typeof editor) => void) => {
        callback(editor)
        return {
          dispose: async () => {
            state.disposeCalls++
          },
        }
      },
      list: async () => [{ id: "read", name: "read", description: "read a file", input: {} }],
      hook: async () => ({ dispose: async () => {} }),
    },
    experimental: {
      generate: {
        text: async () => ({ text: "fake generation" }),
      },
    },
  }

  return { ctx, entry: { tools, get disposeCalls() { return state.disposeCalls } } }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("v2 plugin entry", () => {
  test("registers exactly one tool named `workflow` with the workflow schema", async () => {
    const { ctx, entry } = makeFakeContext()
    const cleanup = await plugin.setup(ctx as never)

    expect(entry.tools).toHaveLength(1)
    const tool = entry.tools[0]!
    expect(tool.name).toBe("workflow")
    expect(tool.input.required).toEqual(["operation"])
    expect(tool.input.properties.operation.enum).toEqual([
      "run", "status", "wait", "cancel", "resume",
    ])
    expect(tool.description).toContain("run")

    // execute returns the v2 envelope, not a bare string.
    const result = await tool.execute({ operation: "status", run_id: "wf_missing" } as never, {} as never)
    expect(Object.keys(result)).toEqual(["content"])
    expect(result.content).toContain("wf_missing")

    await cleanup?.()
    expect(entry.disposeCalls).toBe(1)
  })

  test("setup recovers runs orphaned by a restart (v1 `config` hook replacement)", async () => {
    // Seed a row left in `running` by a previous process. Recovery runs with
    // the default 5-minute grace, so a fresh row becomes resumable (`paused`).
    const runID = p.createRun("orphan.ts", "orphan", computeScriptSha("orphan"))
    expect(p.loadRun(runID)?.status).toBe("running")

    const { ctx } = makeFakeContext()
    const cleanup = await plugin.setup(ctx as never)
    await cleanup?.()

    expect(p.loadRun(runID)?.status).toBe("paused")
  })

  test("teardown closes the runtime without throwing", async () => {
    const { ctx } = makeFakeContext()
    const cleanup = await plugin.setup(ctx as never)
    expect(cleanup).toBeTypeOf("function")
    await expect(cleanup?.()).resolves.toBeUndefined()
  })
})

describe("MCP dispatch with no configured server", () => {
  test("fails with a typed not-found error and records the attempt", async () => {
    const recorded: string[] = []
    const bridge = {
      checkBudget: (): string | null => null,
      enterDispatch: () => true,
      leaveDispatch: () => {},
      recordCall: () => {},
      recordError: (_n: string, _a: JsonValue, reason: string) => {
        recorded.push(reason)
      },
      recordRejected: () => {},
    }
    const dispatcher = new McpDispatcher({
      getCtx: () => ({}),
      getServers: () => [],
    })
    const entry = { runID: "wf_entry", mcpBridge: bridge }

    await expect(dispatcher.call(entry as never, "some_tool", null)).rejects.toThrow(
      /not found/,
    )
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toContain("some_tool")
  })
})
