// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Bug 3b regression coverage, migrated to native v2 events.
//
// The old test inspected state.sessions.size through a test-only inspector.
// That inspector is gone with the v1 hook object, so the leak fix is covered
// behaviourally instead: session.created must reset failCount, pending triggers
// and the per-session cap, and distinct sessions must stay independent.

import { describe, it, expect, beforeAll, afterAll } from "bun:test"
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

function completed(sid: string) {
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

function created(sid: string) {
  return {
    id: `event-${sid}`,
    created: 1,
    type: "session.created",
    durable: { aggregateID: sid, seq: 1, version: 1 },
    data: { sessionID: sid, projectID: "p", location: {}, slug: sid, version: "1" },
  }
}

async function drive(fake: Awaited<ReturnType<typeof boot>>["fake"], sid: string, count: number) {
  for (let i = 0; i < count; i++) await fake.runToolAfter(completed(sid))
}

describe("Native auto-max session lifecycle", () => {
  beforeAll(() => {
    mkdirSync(configDir, { recursive: true })
    removeConfig()
  })
  afterAll(removeConfig)

  it("repeated session.created for the same id starts from a clean counter", async () => {
    const { fake, makeSessionContext } = await boot()
    const sid = "bug3b-reuse"

    await fake.emit(created(sid))
    await fake.emit(created(sid))
    await fake.emit(created(sid))

    await drive(fake, sid, 2)
    const below = makeSessionContext(sid)
    await fake.runSessionContext(below)
    expect(below.system).toHaveLength(1)

    await drive(fake, sid, 1)
    const at = makeSessionContext(sid)
    await fake.runSessionContext(at)
    expect(at.system).toHaveLength(2)
    expect(at.system[1].text).toContain("AUTO-MAX TRIGGERED")

    fake.abort()
  })

  it("session.created clears a pending trigger", async () => {
    const { fake, makeSessionContext } = await boot()
    const sid = "bug3b-pending"

    await drive(fake, sid, 3)
    await fake.emit(created(sid))

    const context = makeSessionContext(sid)
    await fake.runSessionContext(context)
    expect(context.system).toHaveLength(1)

    fake.abort()
  })

  it("an admitted /max reset before context drops the pending escalation", async () => {
    const { fake, makeSessionContext, makeSessionPrompt } = await boot()
    const sid = "bug3b-max-pending"

    await drive(fake, sid, 3)
    await fake.runSessionPrompt(makeSessionPrompt(sid, "/max"))

    const context = makeSessionContext(sid)
    await fake.runSessionContext(context)
    expect(context.system).toHaveLength(1)
    expect(context.system.map((part: { text: string }) => part.text).join("\n")).not.toContain(
      "AUTO-MAX TRIGGERED",
    )

    fake.abort()
  })

  it("session.created re-arms the cap for a reused id", async () => {
    const { fake, makeSessionContext } = await boot()
    const sid = "bug3b-cap-rearm"

    await drive(fake, sid, 3)
    const first = makeSessionContext(sid)
    await fake.runSessionContext(first)
    expect(first.system).toHaveLength(2)

    await fake.emit(created(sid))

    await drive(fake, sid, 3)
    const second = makeSessionContext(sid)
    await fake.runSessionContext(second)
    expect(second.system).toHaveLength(2)

    fake.abort()
  })

  it("distinct sessions are independent", async () => {
    const { fake, makeSessionContext } = await boot()

    await drive(fake, "alpha", 3)
    const alpha = makeSessionContext("alpha")
    await fake.runSessionContext(alpha)
    expect(alpha.system).toHaveLength(2)

    await drive(fake, "beta", 2)
    const beta = makeSessionContext("beta")
    await fake.runSessionContext(beta)
    expect(beta.system).toHaveLength(1)

    fake.abort()
  })
})
