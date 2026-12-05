// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Native V2 contract for the composite entry: default + named `plugin` are the
// same `Plugin.define` definition, `setup` registers the four features through
// native hook domains (no v1 hook-key object, no `server`), and the returned
// cleanup aborts the feature subscriptions.

import { describe, test, expect, jest } from "bun:test"
import plugin, { plugin as namedPlugin } from "./index.ts"
import { createFakeV2Context } from "../test/_fake-v2-ctx.ts"

describe("@sffmc/safety native plugin", () => {
  test("default and named plugin are one Plugin.define with id @sffmc/safety", () => {
    expect(plugin.id).toBe("@sffmc/safety")
    expect(namedPlugin).toBe(plugin)
    expect(plugin.setup).toBeTypeOf("function")
  })

  test("setup registers native tool/session/permission hooks and event subscriptions", async () => {
    const fake = createFakeV2Context()
    const setIntervalSpy = jest.spyOn(globalThis, "setInterval")
    const clearIntervalSpy = jest.spyOn(globalThis, "clearInterval")
    const cleanup = await plugin.setup(fake.ctx)

    expect(cleanup).toBeTypeOf("function")
    expect(setIntervalSpy).toHaveBeenCalled()

    const names = fake.registeredNames()
    expect(names.tool).toContain("execute.before")
    expect(names.tool).toContain("execute.after")
    expect(names.session).toContain("context")
    expect(names.session).toContain("prompt")
    expect(names.permission).toContain("evaluate")
    expect(fake.hub.activeSubscriptions).toBeGreaterThan(0)
    expect(fake.subscribeRecords[0]?.types).toContain("session.created")

    await cleanup?.()
    expect(clearIntervalSpy).toHaveBeenCalled()
    setIntervalSpy.mockRestore()
    clearIntervalSpy.mockRestore()
    expect(fake.hub.activeSubscriptions).toBe(0)
    expect(fake.subscribeRecords.every((record) => record.signal?.aborted)).toBe(true)
  })

  test("partial setup failure aborts the subscriptions started before the failure", async () => {
    const fake = createFakeV2Context({
      // Rules, watchdog and auto-max register execute.after first; the
      // log-whitelist registration (4th) fails after two subscriptions exist.
      failOn: { domain: "tool", name: "execute.after", after: 3 },
    })
    const clearIntervalSpy = jest.spyOn(globalThis, "clearInterval")

    await expect(plugin.setup(fake.ctx)).rejects.toThrow("tool.hook(execute.after)")

    expect(clearIntervalSpy).toHaveBeenCalled()
    clearIntervalSpy.mockRestore()
    expect(fake.subscribeRecords.length).toBeGreaterThanOrEqual(2)
    expect(fake.hub.activeSubscriptions).toBe(0)
    expect(fake.subscribeRecords.every((record) => record.signal?.aborted)).toBe(true)
  })
})
