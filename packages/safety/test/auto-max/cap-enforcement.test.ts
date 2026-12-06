// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Cap=1/session regression coverage, migrated to the native v2 hooks.
// The cap is observed through the one-shot session.context instruction:
// one trigger per session, no second instruction until /max re-arms it.

import { describe, it, expect, jest, beforeAll, afterAll } from "bun:test"
import * as v from "valibot"
import type { ToolAfterEvent } from "../_fake-v2-ctx.ts"
import { existsSync, mkdirSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"

const configDir = resolve(homedir(), ".config/SFFMC")
const configPath = resolve(configDir, "auto-max.yaml")

function removeConfig(): void {
  if (existsSync(configPath)) unlinkSync(configPath)
}

async function boot() {
  const { registerAutoMax } = await import("../../src/auto-max/index.ts")
  const { createFakeV2Context, makeSessionContext, makeSessionPrompt } = await import("../_fake-v2-ctx.ts")
  const fake = createFakeV2Context({ directory: "/tmp/test-project" })
  await registerAutoMax(fake.ctx, fake.signal)
  return { fake, makeSessionContext, makeSessionPrompt }
}

function completed(sid: string): ToolAfterEvent {
  return {
    tool: "bash",
    sessionID: sid,
    agent: "build",
    messageID: `${sid}-message`,
    id: `${sid}-call`,
    codemode: false,
    input: { command: "run" },
    status: "completed",
    result: { output: "ENOENT: no such file" },
  }
}

async function drive(fake: Awaited<ReturnType<typeof boot>>["fake"], sid: string, count: number) {
  for (let i = 0; i < count; i++) await fake.runToolAfter(completed(sid))
}

describe("Native auto-max cap=1/session", () => {
  beforeAll(() => {
    mkdirSync(configDir, { recursive: true })
    removeConfig()
  })
  afterAll(removeConfig)

  it("fires exactly one instruction with cap=1 and logs every suppressed attempt", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const { fake, makeSessionContext } = await boot()
      const sid = "bug2-cap-test"

      await drive(fake, sid, 3)
      const first = makeSessionContext(sid)
      await fake.runSessionContext(first)
      expect(first.system).toHaveLength(2)
      expect(first.system[1].text).toContain("AUTO-MAX TRIGGERED")

      await drive(fake, sid, 13)
      const second = makeSessionContext(sid)
      await fake.runSessionContext(second)
      expect(second.system).toHaveLength(1)

      const logged = warnSpy.mock.calls
        .flat()
        .filter((value) => v.is(v.string(), value))
        .join(" ")
      expect(logged).toContain("cap reached")
      expect(logged).toContain("1/1")
      expect(logged).toContain(sid)
      fake.abort()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("/max reset re-arms the cap for the same session", async () => {
    const { fake, makeSessionContext, makeSessionPrompt } = await boot()
    const sid = "bug2-cap-reset"

    await drive(fake, sid, 3)
    const first = makeSessionContext(sid)
    await fake.runSessionContext(first)
    expect(first.system).toHaveLength(2)

    await fake.runSessionPrompt(makeSessionPrompt("different-session", `/max reset ${sid}`))

    await drive(fake, sid, 3)
    const second = makeSessionContext(sid)
    await fake.runSessionContext(second)
    expect(second.system).toHaveLength(2)
    expect(second.system[1].text).toContain("AUTO-MAX TRIGGERED")

    fake.abort()
  })
})
