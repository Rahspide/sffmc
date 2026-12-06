// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Behavioural contracts for the native v2 rules/permission split.
//
// v1 had two independent hooks: tool.execute.before (authoritative deny) and
// permission.ask (veto a pending request). v2 exposes them as
// ctx.tool.hook("execute.before") and ctx.permission.hook("evaluate"), where
// evaluate mutates the permission effect. These tests execute the registered
// callbacks against real native event shapes.

import { describe, it, expect, beforeAll, afterAll, jest } from "bun:test"
import * as v from "valibot"
import type {
  PermissionEvaluation,
  ToolBeforeEvent,
  ToolCallInput,
} from "./_fake-v2-ctx.ts"
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { DEFAULT_RULES_YAML } from "../src/rules/default-rules.ts"
import { isPanicMode, resetPanicMode } from "../src/rules/rules.ts"

const rulesDir = resolve(homedir(), ".config/SFFMC")
const rulesPath = resolve(rulesDir, "rules.yaml")

let previousRules: string | null = null

function restoreRules(): void {
  if (previousRules === null) {
    if (existsSync(rulesPath)) unlinkSync(rulesPath)
  } else {
    writeFileSync(rulesPath, previousRules)
  }
}

async function bootRules() {
  const { registerRules } = await import("../src/rules/index.ts")
  const { createFakeV2Context } = await import("./_fake-v2-ctx.ts")
  const fake = createFakeV2Context({ directory: "/tmp/sffmc-safety-contract" })
  const cleanup = await registerRules(fake.ctx)
  return { fake, cleanup }
}

function beforeEvent(
  input: ToolCallInput | null,
  ids = { sessionID: "s1", messageID: "m1", id: "c1" },
  tool = "bash",
): ToolBeforeEvent {
  return {
    tool,
    agent: "build",
    codemode: false,
    ...ids,
    input,
  }
}

function evaluation(
  overrides: Partial<PermissionEvaluation> = {},
): PermissionEvaluation {
  return {
    sessionID: "s1",
    action: "bash",
    resources: [],
    effect: "allow",
    ...overrides,
  }
}

describe("Native rules/permission contracts", () => {
  beforeAll(() => {
    mkdirSync(rulesDir, { recursive: true })
    previousRules = existsSync(rulesPath) ? readFileSync(rulesPath, "utf8") : null
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
  })
  afterAll(restoreRules)

  it("a later foreign permission allow does not rescue an unsafe tool.before call", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const unsafe = beforeEvent({ command: "rm -rf /" })
      const permit = evaluation({ effect: "deny" })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")

      // A real subsequent permission hook loosens the final effect.
      await fake.ctx.permission.hook("evaluate", (event) => {
        event.effect = "allow"
      })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("allow")

      // The authoritative execute.before gate still rejects the actual call.
      await expect(fake.runToolBefore(unsafe)).rejects.toThrow(/DENIED|deny|denied/i)
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("captured safe input mutated unsafe before evaluate is denied by the correlated path", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const input = { command: "ls -la" }
      const captured = beforeEvent(input)
      await fake.runToolBefore(captured)

      // Same mutable input object the gate captured by session/message/call id.
      input.command = "rm -rf /"

      const permit = evaluation({
        source: { type: "tool", messageID: "m1", id: "c1" },
      })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("a rejected unsafe before call deletes its capture, so permission falls back to uncorrelated deny", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const unsafe = beforeEvent({ command: "rm -rf /" })
      await expect(fake.runToolBefore(unsafe)).rejects.toThrow()

      const permit = evaluation({
        source: { type: "tool", messageID: "m1", id: "c1" },
      })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
      expect(permit.message).toMatch(/insufficient context|deny/i)
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("never promotes an existing deny", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const permit = evaluation({ action: "read", effect: "deny" })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("a fake-host configured deny bypasses plugin evaluate entirely", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const permit = evaluation({ action: "read", effect: "allow" })
      // Fake-only host decision: no claim about OpenCode host behaviour.
      const result = await fake.runPermissionPipeline(permit, "deny")
      expect(result.evaluation.effect).toBe("deny")
      expect(result.evaluations).toBe(0)
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("fail-closes an uncorrelated action-named restrictive rule", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const permit = evaluation({ action: "bash", resources: ["some-resource"] })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("allows unrelated calls without inferred context", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const permit = evaluation({ action: "read", resources: [] })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("allow")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("preserves incoming allow/ask for a safe correlated call", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const safe = beforeEvent({ command: "ls -la" })
      await fake.runToolBefore(safe)

      const source = { type: "tool", messageID: "m1", id: "c1" }
      const allow = evaluation({ source, effect: "allow" })
      await fake.runPermissionEvaluate(allow)
      expect(allow.effect).toBe("allow")

      const ask = evaluation({ source, effect: "ask" })
      await fake.runPermissionEvaluate(ask)
      expect(ask.effect).toBe("ask")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("does not infer a bash command from permission resources", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      const safe = beforeEvent({ command: "echo hello" })
      await fake.runToolBefore(safe)

      const permit = evaluation({
        source: { type: "tool", messageID: "m1", id: "c1" },
        resources: ["rm -rf /", "chmod -R 777 /"],
        effect: "allow",
      })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("allow")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("tool.before awaits ctx.permission.assert for an ask rule and propagates rejection", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      let calls = 0
      fake.setPermissionAssert(async () => {
        calls += 1
        throw new Error("denied by user")
      })

      const ask = beforeEvent({ command: "chmod 777 /etc" })
      await expect(fake.runToolBefore(ask)).rejects.toThrow("denied by user")
      expect(calls).toBe(1)
      expect(fake.assertInputs).toHaveLength(1)
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("a malformed rules.yaml keeps panic: permission allow becomes deny and safe tool.before throws", async () => {
    writeFileSync(rulesPath, "invalid: [")
    resetPanicMode()

    const { fake, cleanup } = await bootRules()
    try {
      expect(isPanicMode()).toBe(true)

      const permit = evaluation({ action: "read", resources: [] })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")

      await expect(fake.runToolBefore(beforeEvent({ command: "ls -la" }))).rejects.toThrow(/PANIC/i)
    } finally {
      await cleanup()
      fake.abort()
      resetPanicMode()
      writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    }
  })

  it("a missing rules.yaml uses defaults, not panic", async () => {
    unlinkSync(rulesPath)
    resetPanicMode()

    const { fake, cleanup } = await bootRules()
    try {
      expect(isPanicMode()).toBe(false)

      const permit = evaluation({ action: "read", resources: [] })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("allow")

      await expect(fake.runToolBefore(beforeEvent({ command: "ls -la" }))).resolves.toBeDefined()
    } finally {
      await cleanup()
      fake.abort()
      resetPanicMode()
      writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    }
  })

  it("captured custom-tool input does not authorize a distinct native permission action", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      // A custom tool with no restrictive rule is captured safely.
      const custom = {
        tool: "wrapper",
        agent: "build",
        codemode: false,
        sessionID: "s1",
        messageID: "m1",
        id: "c1",
        input: {},
      }
      await fake.runToolBefore(custom)

      // The native permission action is different; the captured wrapper input
      // cannot satisfy a conditional bash policy.
      const permit = evaluation({
        action: "bash",
        source: { type: "tool", messageID: "m1", id: "c1" },
        resources: [],
        effect: "allow",
      })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("tool.before fail-closes malformed restrictive input", async () => {
    const { fake, cleanup } = await bootRules()
    try {
      await expect(fake.runToolBefore(beforeEvent(null))).rejects.toThrow()
      await expect(fake.runToolBefore(beforeEvent({ command: 42 }))).rejects.toThrow()
    } finally {
      await cleanup()
      fake.abort()
    }
  })
})

// ---------------------------------------------------------------------------
// Composite ordering: recovery prefix must not be re-counted as an auto-max
// error. AUTO-MAX must classify the original result before WATCHDOG rewrites
// it with the recovery verdict.
// ---------------------------------------------------------------------------

const watchdogPath = resolve(rulesDir, "watchdog.yaml")
const autoMaxPath = resolve(rulesDir, "auto-max.yaml")

describe("Native composite recovery ordering", () => {
  let watchdogBackup: string | null = null
  let autoMaxBackup: string | null = null

  beforeAll(() => {
    watchdogBackup = existsSync(watchdogPath) ? readFileSync(watchdogPath, "utf8") : null
    autoMaxBackup = existsSync(autoMaxPath) ? readFileSync(autoMaxPath, "utf8") : null
    mkdirSync(rulesDir, { recursive: true })
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    writeFileSync(
      watchdogPath,
      [
        "threshold: 1",
        "rolling_window: 10",
        "promote_model: null",
        "error_class_filter: []",
        "log_failures: true",
        "recentFailuresLimit: 5",
      ].join("\n"),
    )
    writeFileSync(
      autoMaxPath,
      [
        "enabled: true",
        "dryRun: false",
        "watchdogThreshold: 2",
        "costCapPerSession: 1",
        "maxModeConfig:",
        "  n: 3",
        "  judgeModel: test-model",
      ].join("\n"),
    )
    resetPanicMode()
  })

  afterAll(() => {
    if (watchdogBackup === null) {
      if (existsSync(watchdogPath)) unlinkSync(watchdogPath)
    } else {
      writeFileSync(watchdogPath, watchdogBackup)
    }
    if (autoMaxBackup === null) {
      if (existsSync(autoMaxPath)) unlinkSync(autoMaxPath)
    } else {
      writeFileSync(autoMaxPath, autoMaxBackup)
    }
    restoreRules()
    resetPanicMode()
  })

  it("does not count the recovery prefix as another auto-max error", async () => {
    const { default: plugin } = await import("../src/index.ts")
    const { createFakeV2Context, makeSessionContext } = await import("./_fake-v2-ctx.ts")
    const fake = createFakeV2Context({ directory: "/tmp/sffmc-safety-contract" })
    const cleanup = await plugin.setup(fake.ctx)
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const sid = "recovery-ordering"
      const event = (status: "completed", output: string) => ({
        tool: "bash",
        sessionID: sid,
        agent: "build",
        messageID: `${sid}-message`,
        id: `${sid}-call`,
        codemode: false,
        input: { command: "run" },
        status,
        result: { output },
      })

      await fake.runToolAfter(event("completed", "ENOENT: no such file"))
      const success = event("completed", "OK")
      await fake.runToolAfter(success)

      const recovered = String(success.result.output)
      expect(recovered).toContain("✓ Recovered")
      expect(recovered).toContain("OK")

      await fake.runToolAfter(event("completed", "OK"))

      const context = makeSessionContext(sid)
      await fake.runSessionContext(context)
      const text = context.system
        .map((part: { text: string }) => part.text)
        .join("\n")
      expect(text).not.toContain("AUTO-MAX TRIGGERED")

      const logged = warnSpy.mock.calls
        .flat()
        .filter((value) => v.is(v.string(), value))
        .join(" ")
      expect(logged).not.toContain("TRIGGERED:")
    } finally {
      warnSpy.mockRestore()
      await cleanup()
      fake.abort()
    }
  })
})

// ---------------------------------------------------------------------------
// Restrictive path_outside rules: omitted optional fields stay allowed,
// malformed supplied fields fail closed, unrelated tools are untouched.
// ---------------------------------------------------------------------------

describe("Native path_outside input validation", () => {
  afterAll(() => {
    restoreRules()
    resetPanicMode()
  })

  const restrictiveRules = `version: 1
rules:
  - match:
      tool: bash
      path_outside: /tmp/sffmc-safety-contract
    action: deny
`

  it("allows omitted workdir/path, denies malformed supplied fields", async () => {
    writeFileSync(rulesPath, restrictiveRules)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const ids = (n: number) => ({ sessionID: "s1", messageID: "m1", id: `p${n}` })

      await expect(fake.runToolBefore(beforeEvent({}, ids(1)))).resolves.toBeDefined()
      await expect(fake.runToolBefore(beforeEvent({ workdir: 123 }, ids(2)))).rejects.toThrow()
      await expect(
        fake.runToolBefore(beforeEvent({ paths: ["/tmp/sffmc-safety-contract/safe", 123] }, ids(3))),
      ).rejects.toThrow()
    } finally {
      await cleanup()
      fake.abort()
      writeFileSync(rulesPath, DEFAULT_RULES_YAML)
      resetPanicMode()
    }
  })

  it("does not globally reject malformed fields for a tool with no restrictive rule", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const custom = {
        tool: "custom_tool",
        agent: "build",
        codemode: false,
        sessionID: "s1",
        messageID: "m1",
        id: "c1",
        input: { workdir: 123, paths: ["safe", 123] },
      }
      await expect(fake.runToolBefore(custom)).resolves.toBeDefined()
    } finally {
      await cleanup()
      fake.abort()
    }
  })
})

// ---------------------------------------------------------------------------
// Native v2 `shell` is the same command tool as `bash`: canonical identity in
// the tool-before gate and permission evaluation, actual name in diagnostics.
// ---------------------------------------------------------------------------

describe("Native shell alias", () => {
  let shellBackup: string | null = null

  beforeAll(() => {
    mkdirSync(rulesDir, { recursive: true })
    shellBackup = existsSync(rulesPath) ? readFileSync(rulesPath, "utf8") : null
  })

  afterAll(() => {
    if (shellBackup === null) {
      if (existsSync(rulesPath)) unlinkSync(rulesPath)
    } else {
      writeFileSync(rulesPath, shellBackup)
    }
    resetPanicMode()
  })

  it("denies shell eval and allows a safe shell through the registered gate", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      await expect(
        fake.runToolBefore(beforeEvent({ command: "eval echo hi" }, undefined, "shell")),
      ).rejects.toThrow(/DENIED/)
      await expect(
        fake.runToolBefore(beforeEvent({ command: "echo hi" }, undefined, "shell")),
      ).resolves.toBeDefined()
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("denies an uncorrelated shell action under the default restrictive rules", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const permit = evaluation({ action: "shell", resources: ["some-resource"] })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
      expect(permit.message).toMatch(/insufficient context/)
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("an explicit tool:shell rule protects an uncorrelated bash action", async () => {
    writeFileSync(
      rulesPath,
      `version: 1
rules:
  - match:
      tool: shell
      command_match: "^echo"
    action: deny
`,
    )
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const permit = evaluation({ action: "bash", resources: [] })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
      expect(permit.message).toMatch(/insufficient context/)
    } finally {
      await cleanup()
      fake.abort()
      writeFileSync(rulesPath, DEFAULT_RULES_YAML)
      resetPanicMode()
    }
  })

  it("correlates shell and bash in both directions without an uncorrelated deny", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const shellIds = { sessionID: "s1", messageID: "m1", id: "c1" }
      await fake.runToolBefore(beforeEvent({ command: "ls -la" }, shellIds, "shell"))
      const source = { type: "tool" as const, messageID: "m1", id: "c1" }

      const allow = evaluation({ action: "bash", source, effect: "allow" })
      await fake.runPermissionEvaluate(allow)
      expect(allow.effect).toBe("allow")

      const ask = evaluation({ action: "bash", source, effect: "ask" })
      await fake.runPermissionEvaluate(ask)
      expect(ask.effect).toBe("ask")

      const deny = evaluation({ action: "bash", source, effect: "deny" })
      await fake.runPermissionEvaluate(deny)
      expect(deny.effect).toBe("deny")

      const bashIds = { sessionID: "s1", messageID: "m1", id: "c2" }
      await fake.runToolBefore(beforeEvent({ command: "ls -la" }, bashIds, "bash"))
      const reverseSource = { type: "tool" as const, messageID: "m1", id: "c2" }
      const reverse = evaluation({ action: "shell", source: reverseSource, effect: "allow" })
      await fake.runPermissionEvaluate(reverse)
      expect(reverse.effect).toBe("allow")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("a captured distinct wrapper cannot satisfy an uncorrelated shell action", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const custom = {
        tool: "wrapper",
        agent: "build",
        codemode: false,
        sessionID: "s1",
        messageID: "m1",
        id: "c1",
        input: {},
      }
      await fake.runToolBefore(custom)

      const permit = evaluation({
        action: "shell",
        source: { type: "tool", messageID: "m1", id: "c1" },
        resources: [],
        effect: "allow",
      })
      await fake.runPermissionEvaluate(permit)
      expect(permit.effect).toBe("deny")
      expect(permit.message).toMatch(/insufficient context/)
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("shell ask asserts with the actual action and command and propagates rejection", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      fake.setPermissionAssert(async () => {
        throw new Error("denied by user")
      })

      const ask = beforeEvent(
        { command: "chmod 777 /etc" },
        { sessionID: "s1", messageID: "m1", id: "c1" },
        "shell",
      )
      await expect(fake.runToolBefore(ask)).rejects.toThrow("denied by user")
      expect(fake.assertInputs).toHaveLength(1)
      expect(fake.assertInputs[0].action).toBe("shell")
      expect(fake.assertInputs[0].resources).toContain("chmod 777 /etc")
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("rejects malformed native shell inputs through the registered gate", async () => {
    writeFileSync(rulesPath, DEFAULT_RULES_YAML)
    resetPanicMode()
    const { fake, cleanup } = await bootRules()
    try {
      const malformed = [
        {},
        { command: 42 },
        { command: null },
        null,
        ["echo hi"],
        42,
      ]
      for (const input of malformed) {
        await expect(
          fake.runToolBefore(
            beforeEvent(input as never, undefined, "shell"),
          ),
        ).rejects.toThrow(/DENIED|denied|failing closed/i)
      }
    } finally {
      await cleanup()
      fake.abort()
    }
  })

  it("mixed-name uncorrelated allows cannot shadow a restrictive counterpart", async () => {
    const configs = [
      { allow: "shell", deny: "bash" },
      { allow: "bash", deny: "shell" },
    ] as const
    for (const { allow, deny } of configs) {
      writeFileSync(
        rulesPath,
        `version: 1
rules:
  - match:
      tool: ${allow}
    action: allow
  - match:
      tool: ${deny}
      command_match: "^eval"
    action: deny
`,
      )
      resetPanicMode()
      const { fake, cleanup } = await bootRules()
      try {
        const permit = evaluation({ action: deny, resources: [] })
        await fake.runPermissionEvaluate(permit)
        expect(permit.effect).toBe("deny")
        expect(permit.message).toMatch(/insufficient context/)
      } finally {
        await cleanup()
        fake.abort()
      }
    }
  })

  it("a correlated allow for one alias name cannot authorize a restrictive action for the other", async () => {
    const configs = [
      { captured: "shell", action: "bash", allow: "shell", deny: "bash" },
      { captured: "bash", action: "shell", allow: "bash", deny: "shell" },
    ] as const
    for (const config of configs) {
      writeFileSync(
        rulesPath,
        `version: 1
rules:
  - match:
      tool: ${config.allow}
    action: allow
  - match:
      tool: ${config.deny}
      command_match: "^eval"
    action: deny
`,
      )
      resetPanicMode()
      const { fake, cleanup } = await bootRules()
      try {
        const ids = { sessionID: "s1", messageID: "m1", id: "c1" }
        await fake.runToolBefore(
          beforeEvent({ command: "eval echo hi" }, ids, config.captured),
        )
        const permit = evaluation({
          action: config.action,
          source: { type: "tool", messageID: "m1", id: "c1" },
          effect: "allow",
        })
        await fake.runPermissionEvaluate(permit)
        expect(permit.effect).toBe("deny")
      } finally {
        await cleanup()
        fake.abort()
      }
    }
  })
})
