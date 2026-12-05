// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../../../LICENSE
//
// Tests for `checkCompositeStructure` (../composite-structure.ts). Validates
// the composite layout after the v2 port:
//   1. Every expected composite (currently "safety", "memory") has a dir.
//   2. Its package.json has a matching `role` field.
//   3. Its src/index.ts is a native v2 entry: `Plugin.define()` + `setup()`,
//      with no leftover v1 `server()`.
//   4. It imports @sffmc/utilities (warning only).
//   5. (Inverse) No module package claims a role it shouldn't have.

import { describe, test, expect } from "bun:test"
import { resolve } from "node:path"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkCompositeStructure } from "../composite-structure.ts"

const REPO_ROOT = resolve(import.meta.dir, "../../../../../../../")

const V2_ENTRY = [
  "import { Plugin } from '@opencode/plugin'",
  "import type { SffmcPlugin } from '@sffmc/utilities'",
  "export const plugin = Plugin.define({ id: 'x', async setup(ctx) {} } satisfies SffmcPlugin)",
  "export default plugin",
].join("\n")

function writeComposite(tmp: string, name: string, index: string): void {
  const dir = join(tmp, "packages", name)
  mkdirSync(join(dir, "src"), { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", role: name }))
  writeFileSync(join(dir, "src", "index.ts"), index)
}

describe("check_composite_structure", () => {
  test("returns CheckResult with correct name", async () => {
    const result = await checkCompositeStructure(REPO_ROOT)
    expect(result.name).toBe("composite_structure")
    expect(["ok", "warn", "fail"]).toContain(result.status)
  })

  test("returns ok against the real SFFMC repo (safety + memory are v2 entries)", async () => {
    const result = await checkCompositeStructure(REPO_ROOT)
    expect(result.status).toBe("ok")
    expect(result.detail).toMatch(/2 composites valid.*safety.*memory|safety \+ memory/)
  })

  test("fails when an expected composite directory is missing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sffmc-comp-missing-"))
    try {
      mkdirSync(join(tmp, "packages"), { recursive: true })
      const result = await checkCompositeStructure(tmp)
      expect(result.status).toBe("fail")
      expect(result.detail).toMatch(/Composite directory missing.*safety/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("fails when a composite src/index.ts is not a v2 plugin entry", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sffmc-comp-nov2-"))
    try {
      writeComposite(tmp, "safety", V2_ENTRY)
      // memory kept the v1 aggregation shape without Plugin.define
      writeComposite(
        tmp,
        "memory",
        "import { createLogger } from '@sffmc/utilities'\nexport const log = createLogger('memory')\n",
      )

      const result = await checkCompositeStructure(tmp)
      expect(result.status).toBe("fail")
      expect(result.detail).toMatch(/memory.*not a v2 plugin entry \(no Plugin\.define\(\)\)/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("fails when a v1 server() entry is reintroduced next to Plugin.define", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sffmc-comp-server-"))
    try {
      writeComposite(tmp, "safety", V2_ENTRY)
      writeComposite(
        tmp,
        "memory",
        [
          "import { Plugin } from '@opencode/plugin'",
          "import { createLogger } from '@sffmc/utilities'",
          "export const plugin = Plugin.define({ id: 'memory', async setup(ctx) {} })",
          "export const server = async (ctx: unknown) => ({ log: createLogger('memory') })",
        ].join("\n"),
      )

      const result = await checkCompositeStructure(tmp)
      expect(result.status).toBe("fail")
      expect(result.detail).toMatch(/memory.*still defines a v1 server\(\) entry/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("warns (not fails) when a composite omits the @sffmc/utilities import", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "sffmc-comp-noimport-"))
    try {
      writeComposite(
        tmp,
        "safety",
        "import { Plugin } from '@opencode/plugin'\nexport const plugin = Plugin.define({ id: 'safety', async setup(ctx) {} })\n",
      )
      writeComposite(tmp, "memory", V2_ENTRY)

      const result = await checkCompositeStructure(tmp)
      expect(result.status).toBe("warn")
      expect(result.detail).toMatch(/safety.*does not import from @sffmc\/utilities/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
