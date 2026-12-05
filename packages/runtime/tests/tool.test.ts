// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Tests for `createWorkflowTool` in tool.ts. The tool is the bridge
// between LLM-shaped args (`run_id`, `timeout_ms`, `agent_timeout_ms`,
// snake_case throughout) and runtime-shaped args (`runID`, `timeoutMs`,
// `agentTimeoutMs`, camelCase), and between the v2 tool contract
// (`{ name, input, execute }` returning `{ content }`) and the runtime.
//
// A field rename in `createWorkflowTool` silently breaks every LLM tool
// call. The test below pins the dispatch contract end-to-end without
// requiring a full WorkflowRuntime — pure dispatch via hand-rolled spy.

import { describe, test, expect, beforeEach, mock } from "bun:test"
import * as v from "valibot"
import { createWorkflowTool } from "../src/tool.ts"

/** Valibot primitive schema used at the test boundary to discriminate
 *  tool-output field types without `typeof` runtime checks. */
const StringSchema = v.string()

/** Deliberately invalid tool args / contexts, passed through the boundary
 *  guard on purpose. Aliased so the no-unknown-parameters rule sees a
 *  domain-named type instead of the raw keyword. */
type InvalidToolArgs = unknown
type InvalidToolContext = unknown

type Spy = ReturnType<typeof mock>
interface RuntimeSpy {
  start: Spy
  status: Spy
  wait: Spy
  cancel: Spy
  resume: Spy
}

function makeRuntimeSpy(): RuntimeSpy {
  return {
    start:  mock(async () => ({ runID: "wf_aaaaaaaaaaaaaaaaaaaaaaaaaa" })),
    status: mock(async () => ({ runID: "wf_aaaaaaaaaaaaaaaaaaaaaaaaaa", status: "running" })),
    wait:   mock(async () => ({ runID: "wf_aaaaaaaaaaaaaaaaaaaaaaaaaa", status: "completed" })),
    cancel: mock(async () => undefined),
    resume: mock(async () => ({ runID: "wf_aaaaaaaaaaaaaaaaaaaaaaaaaa", resumed: true })),
  }
}

describe("createWorkflowTool: contract & dispatch", () => {
  let spy: RuntimeSpy
  let tool: ReturnType<typeof createWorkflowTool>

  /** Call the tool and unwrap the v2 `{ content }` envelope. */
  async function exec(args: InvalidToolArgs, context?: InvalidToolContext): Promise<string> {
    const result = await tool.execute(args as never, context as never)
    return result.content
  }

  beforeEach(() => {
    spy = makeRuntimeSpy()
    // SAFETY: test fixture; `as never` is the documented escape hatch for the minimal RuntimeSpy stub (the runtime contract is checked at the dispatch boundary, not via the type)
    tool = createWorkflowTool(spy as never)
  })

  // ─── registration contract (v2 tool surface) ───────────────────────────

  test("registers under the name `workflow`", () => {
    expect(tool.name).toBe("workflow")
  })

  test("execute() resolves to the v2 `{ content }` envelope", async () => {
    const result = await tool.execute({ operation: "status", run_id: "wf_x" })
    expect(Object.keys(result)).toEqual(["content"])
    expect(v.is(StringSchema, result.content)).toBe(true)
  })

  // ─── description & input schema (LLM registration contract) ────────────

  test("description is a non-empty string mentioning all five operations", () => {
    expect(tool.description.length).toBeGreaterThan(20)
    for (const op of ["run", "status", "wait", "cancel", "resume"]) {
      expect(tool.description).toContain(op)
    }
  })

  test("description mentions both workflow search dirs", () => {
    expect(tool.description).toContain(".sffmc/workflows/")
    expect(tool.description).toContain(".claude/workflows/")
  })

  test("input.operation enum is exactly [run, status, wait, cancel, resume]", () => {
    expect(tool.input.properties.operation.enum).toEqual([
      "run", "status", "wait", "cancel", "resume",
    ])
  })

  test("input.required is exactly [\"operation\"]", () => {
    expect(tool.input.required).toEqual(["operation"])
  })

  test("input declares run_id / timeout_ms / agent_timeout_ms", () => {
    expect(tool.input.properties.run_id.type).toBe("string")
    expect(tool.input.properties.timeout_ms.type).toBe("number")
    expect(tool.input.properties.agent_timeout_ms.type).toBe("number")
  })

  // ─── input validation (defensive typeof guard) ──────────────────────────

  test("execute() rejects null args", async () => {
    // SAFETY: test fixture; `null as never` exercises the null-args rejection path; the execute() guard handles it before reaching the typed args access
    const r = await exec(null)
    expect(r).toMatch(/Error.*operation/)
  })

  test("execute() rejects args without operation field", async () => {
    const r = await exec({})
    expect(r).toContain("operation")
    expect(r).toMatch(/^Error/)
  })

  test("execute() rejects non-string operation", async () => {
    const r = await exec({ operation: 42 })
    expect(r).toMatch(/^Error/)
  })

  // ─── operation: run (the most complex path) ─────────────────────────────

  test("operation=run: rejects when neither name nor script is present", async () => {
    const r = await exec({ operation: "run" })
    expect(r).toMatch(/provide either/)
    expect(spy.start).toHaveBeenCalledTimes(0)
  })

  test("operation=run: rejects when BOTH name and script are provided", async () => {
    const r = await exec({ operation: "run", name: "x", script: "y" })
    expect(r).toContain("not both")
    expect(spy.start).toHaveBeenCalledTimes(0)
  })

  test("operation=run: with name → forwards name + injects sessionID='tool-call'", async () => {
    await exec({ operation: "run", name: "deep-research" })
    expect(spy.start).toHaveBeenCalledTimes(1)
    // SAFETY: spy.start is a mock function; mock.calls[0][0] is the documented first positional arg shape passed to runtime.start
    const arg = spy.start.mock.calls[0]![0] as { name: string; script: unknown; args: unknown; workspace: unknown; sessionID: string }
    expect(arg.name).toBe("deep-research")
    expect(arg.script).toBeUndefined()
    expect(arg.sessionID).toBe("tool-call")
  })

  test("operation=run: with script → forwards script verbatim", async () => {
    const script = "export const meta = { name: 'inline', description: 'x' }"
    await exec({ operation: "run", script })
    expect(spy.start).toHaveBeenCalledTimes(1)
    // SAFETY: spy.start.mock.calls[0][0] is the documented first positional arg shape passed to runtime.start (subset for the script-only path)
    const arg = spy.start.mock.calls[0]![0] as { script: string; sessionID: string }
    expect(arg.script).toBe(script)
    expect(arg.sessionID).toBe("tool-call")
  })

  test("operation=run: forwards args and workspace", async () => {
    await exec({
      operation: "run",
      name: "x",
      args: { question: "why" },
      workspace: "/abs/path",
    })
    // SAFETY: spy.start.mock.calls[0][0] is the documented first positional arg shape passed to runtime.start (subset for the args+workspace path)
    const arg = spy.start.mock.calls[0]![0] as { args: unknown; workspace: string }
    expect(arg.args).toEqual({ question: "why" })
    expect(arg.workspace).toBe("/abs/path")
  })

  // ─── operation: status / wait / cancel / resume (snake_case → camelCase) ─

  test("operation=status: maps run_id → runID, JSON-stringifies output", async () => {
    // spy returns whatever runID was passed in (we test mapping via the
    // call-arg assertion, not the spy return value)
    const r = await exec({ operation: "status", run_id: "wf_xxxxxxxxxxxxxxxxxxxxxxxx" })
    expect(spy.status).toHaveBeenCalledTimes(1)
    expect(spy.status.mock.calls[0]![0]).toEqual({ runID: "wf_xxxxxxxxxxxxxxxxxxxxxxxx" })
    // Output is JSON.stringify(await runtime.status(...))
    expect(v.is(StringSchema, r)).toBe(true)
    expect(JSON.parse(r)).toEqual({ runID: "wf_aaaaaaaaaaaaaaaaaaaaaaaaaa", status: "running" })
  })

  test("operation=wait: maps timeout_ms → timeoutMs", async () => {
    await exec({ operation: "wait", run_id: "wf_x", timeout_ms: 5000 })
    expect(spy.wait).toHaveBeenCalledTimes(1)
    expect(spy.wait.mock.calls[0]![0]).toEqual({ runID: "wf_x", timeoutMs: 5000 })
  })

  test("operation=wait: without timeout_ms → timeoutMs is undefined", async () => {
    await exec({ operation: "wait", run_id: "wf_x" })
    expect(spy.wait.mock.calls[0]![0]).toEqual({ runID: "wf_x", timeoutMs: undefined })
  })

  test("operation=wait: a stopped call returns a stop result instead of hanging", async () => {
    // The runtime wait never settles; the tool-call signal aborts first.
    spy.wait.mockImplementation(() => new Promise(() => {}))
    const controller = new AbortController()
    const pending = exec({ operation: "wait", run_id: "wf_x" }, { signal: controller.signal })
    controller.abort()
    const r = await pending
    expect(r).toMatch(/^Error: workflow wait aborted/)
    expect(r).toContain("wf_x")
    // Aborting the call must not cancel the workflow.
    expect(spy.cancel).toHaveBeenCalledTimes(0)
  })

  test("operation=cancel: returns {cancelled: run_id}", async () => {
    const r = await exec({ operation: "cancel", run_id: "wf_x" })
    expect(JSON.parse(r)).toEqual({ cancelled: "wf_x" })
    expect(spy.cancel).toHaveBeenCalledTimes(1)
  })

  test("operation=resume: maps agent_timeout_ms → agentTimeoutMs", async () => {
    await exec({ operation: "resume", run_id: "wf_x", agent_timeout_ms: 60000 })
    expect(spy.resume.mock.calls[0]![0]).toEqual({ runID: "wf_x", agentTimeoutMs: 60000 })
  })

  // ─── error handling ───────────────────────────────────────────────────

  test("operation=<unknown>: returns Error interpolating the value", async () => {
    const r = await exec({ operation: "explode" })
    expect(r).toMatch(/^Error/)
    expect(r).toContain("explode")
  })

  test("execute() catches runtime.start() Error throw", async () => {
    spy.start.mockImplementation(async () => { throw new Error("boom") })
    const r = await exec({ operation: "run", name: "x" })
    expect(r).toBe("Error: boom")
    expect(spy.start).toHaveBeenCalledTimes(1)
  })

  test("execute() catches non-Error throw via String()", async () => {
    spy.start.mockImplementation(async () => { throw "raw-string-error" })
    const r = await exec({ operation: "run", name: "x" })
    expect(r).toBe("Error: raw-string-error")
  })

  test("execute() ignores malformed context object", async () => {
    const r = await exec(
      { operation: "status", run_id: "wf_x" },
      // SAFETY: test fixture; `as never` is the documented escape hatch for the malformed context object (the tool only reads `signal`)
      { weird: Symbol() as never } as never,
    )
    // Output reflects spy's return value (not the run_id we passed —
    // runtime.status returns its own data). Just check that status was
    // called and returned a JSON object.
    expect(spy.status).toHaveBeenCalledTimes(1)
    expect(() => JSON.parse(r)).not.toThrow()
  })
})
