// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Contract tests for the v2 plugin entry in `./index.ts`: the default export
// is a native `Plugin.define` definition whose `setup` registers exactly one
// `sffmc_health` tool, replays the same transform synchronously, and scans the
// directory from `ctx.location.directory` (never the tool input or project
// metadata).

import { describe, expect, test } from "bun:test"
import * as v from "valibot"
import plugin, { id } from "./index.ts"
import type { HealthResult } from "./check-factory.ts"

// Native SDK types derived from the definition itself; no handwritten copies.
type Context = Parameters<typeof plugin.setup>[0]
type TransformCallback = Parameters<Context["tool"]["transform"]>[0]
type Editor = Parameters<TransformCallback>[0]
type AddedTool = Parameters<Editor["add"]>[0]
type ToolContext = Parameters<AddedTool["execute"]>[1]

const REPO_ROOT = "/nonexistent/sffmc-health-wave1a-root"
const DECOY_ROOT = "/nonexistent/sffmc-health-wave1a-input"

const EXPECTED_DESCRIPTION = `Run 13 diagnostic checks on the SFFMC monorepo to verify plugin health.

Checks performed (one per file in packages/cognition/src/health/src/checks/):
1. hook_conflicts — invokes scripts/audit-load-order.py, reports hook conflicts between plugins
2. test_presence — verifies every package has at least one *.test.ts file
3. readme_presence — verifies every package has a README.md
4. type_check — runs bun build --no-bundle per package
5. tool_registration — scans for 'name' field bug in tool definitions (fix-17 regression, 6 tool files)
6. version_consistency — compares root package.json version against all plugin versions
7. license — verifies LICENSE exists and is referenced from all READMEs
8. sdk_compliance — verifies packages import from @sffmc/utilities (2 known exceptions: max-mode, workflow)
9. tsconfig_presence — verifies each package has tsconfig.json (migration-progress check)
10. changelog_currency — verifies CHANGELOG.md version matches root package.json (and bilingual CHANGELOG.ru.md sync)
11. extra_opt_in — reports @sffmc/utilities opt-in status (informational; 3 opt-in features off by default)
12. category_split — counts mimo-port + sffmc-original + composites = total packages
13. composite_structure — verifies safety/memory composites have role + composes fields + a v2 Plugin.define()/setup() entry (no v1 server()) + listed features

Returns JSON with ok (boolean), checks[] (per-check status), and summary (string).
Use this before releases or after plugin changes to catch regressions early.`

const EXPECTED_INPUT = {
  type: "object",
  properties: {
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Optional project roots (informational; the tool uses the plugin context's projectRoot for the actual scan)",
    },
  },
  required: [],
}

/**
 * Minimal v2 context. Only the two domains `setup` may touch are provided;
 * every other domain throws instead of silently resolving to undefined.
 */
function fixtureContext(directory: string, callbacks: TransformCallback[]): Context {
  const tool: Pick<Context["tool"], "transform"> = {
    transform: async (callback) => {
      callbacks.push(callback)
      return { dispose: async () => {} }
    },
  }
  const base = {
    location: { directory, project: { id: "test", directory: DECOY_ROOT, canonical: DECOY_ROOT } },
    tool,
  }
  return new Proxy(base, {
    get(target, key) {
      if (key === "location") return target.location
      if (key === "tool") return target.tool
      throw new Error(`unsupported context domain: ${String(key)}`)
    },
  }) as Context
}

/** Replay a recorded transform against a fresh editor; returns what it added. */
function replay(callback: TransformCallback): AddedTool[] {
  const added: AddedTool[] = []
  const editor: Editor = {
    add: (tool) => {
      added.push(tool)
    },
    list: () => [],
    get: () => undefined,
    namespace: () => {},
    update: () => {},
    remove: () => {},
  }
  expect(callback(editor)).toBeUndefined()
  return added
}

async function registered(): Promise<{ tool: AddedTool; callback: TransformCallback }> {
  const callbacks: TransformCallback[] = []
  await plugin.setup(fixtureContext(REPO_ROOT, callbacks))
  expect(callbacks).toHaveLength(1)
  const added = replay(callbacks[0])
  expect(added).toHaveLength(1)
  return { tool: added[0], callback: callbacks[0] }
}

describe("sffmc.cognition.health plugin contract", () => {
  test("default export is a native v2 definition with a stable unique id", () => {
    expect(plugin.id).toBe("sffmc.cognition.health")
    expect(id).toBe(plugin.id)
    expect(plugin.setup).toBeFunction()
  })

  test("setup registers exactly one sffmc_health tool with the existing schema", async () => {
    const { tool } = await registered()
    expect(tool.name).toBe("sffmc_health")
    expect(tool.description).toBe(EXPECTED_DESCRIPTION)
    expect(tool.input).toEqual(EXPECTED_INPUT)
    expect(tool.execute).toBeFunction()
  })

  test("recorded transform is synchronous and idempotent", async () => {
    const { tool: first, callback } = await registered()
    const second = replay(callback)
    expect(second).toHaveLength(1)
    expect(second[0]?.name).toBe(first.name)
    expect(second[0]?.description).toBe(first.description)
    expect(second[0]?.input).toEqual(first.input)
  })

  test("execute serializes all 13 checks for ctx.location.directory", async () => {
    const { tool } = await registered()
    // The SDK context is branded and cannot be built literally; execute ignores it.
    const context = {} as ToolContext
    const result = await tool.execute({ paths: [DECOY_ROOT] }, context)
    const content = v.parse(v.string(), result.content)
    const health: HealthResult = JSON.parse(content)
    expect(health.checks).toHaveLength(13)
    const hookConflicts = health.checks.find((check) => check.name === "hook_conflicts")
    expect(hookConflicts?.status).toBe("fail")
    expect(hookConflicts?.detail).toBe(`Audit script not found: ${REPO_ROOT}/scripts/audit-load-order.py`)
  })
})
