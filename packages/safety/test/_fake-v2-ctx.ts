// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// One reusable native-V2 context fake for the safety tests.
//
// It records every hook registration instead of resolving them through the v1
// mergeHooks shim, and it runs the real callbacks against mutable native event
// objects. Events flow through a deterministic per-subscription queue: `emit`
// resolves only after every live subscriber has consumed the event and the
// callbacks it wakes have settled. No sleeps, no polling.
//
// The context is a Proxy: any domain the plugin touches but this fake does not
// model throws, so an accidental v1 `ctx.config` / `ctx.projectRoot` access or
// an unknown V2 domain fails the test instead of silently yielding undefined.

import type { SffmcPlugin } from "@sffmc/utilities"

export type NativeContext = Parameters<SffmcPlugin["setup"]>[0]
export type PluginOptions = NativeContext["options"]
export type PermissionEffect = "allow" | "deny" | "ask"

export type HookCallback = (input: never) => Promise<void> | void

export interface HookRegistration {
  readonly name: string
  readonly callback: HookCallback
  disposed: boolean
}

export interface ToolCallInput {
  command?: string | number | null
  filePath?: string
  path?: string
  paths?: ReadonlyArray<string | number>
  from?: string
  to?: string
  workdir?: string | number
}

export interface ToolErrorLike {
  readonly _tag: "Tool.Error"
  readonly name?: "Tool.Error"
  readonly message: string
  readonly error?: { readonly code?: string; readonly message?: string }
  readonly metadata?: { readonly error?: { readonly code?: string }; readonly code?: string }
}

export interface ToolResultLike {
  readonly output?:
    | string
    | {
        readonly code?: string
        readonly name?: string | number
        readonly message?: string
        readonly result?: string
        readonly status?: number
        readonly structured?: boolean
        readonly metadata?: null
      }
  readonly content?:
    | string
    | ReadonlyArray<{
        readonly type: string
        readonly text?: string
        readonly uri?: string
        readonly mime?: string
        readonly name?: string
      }>
  readonly metadata?:
    | {
        readonly error?: boolean | { readonly code?: string }
        readonly keep?: boolean
      }
    | null
}

export interface ToolCallBase {
  readonly tool: string
  readonly agent: string
  readonly sessionID: string
  readonly messageID: string
  readonly id: string
  readonly codemode: boolean
}

export interface ToolBeforeEvent extends ToolCallBase {
  readonly input: ToolCallInput | null
}

export interface ToolAfterEvent extends ToolCallBase {
  readonly input: ToolCallInput | null
  readonly status: "completed" | "error"
  result?: ToolResultLike
  readonly error?: ToolErrorLike
}

export interface TextPart {
  readonly type: "text"
  readonly text: string
}

export interface SessionContextEvent {
  readonly sessionID: string
  readonly system: TextPart[]
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly modelID: string }
  readonly messages?: ReadonlyArray<object>
  readonly options?: PluginOptions
  readonly tools?: object
}

export interface SessionPromptEvent {
  readonly sessionID: string
  readonly messageID: string
  readonly prompt: { readonly text: string }
  readonly delivery: string
}

export interface PermissionSource {
  readonly type: "tool"
  readonly messageID: string
  readonly id: string
}

export interface PermissionEvaluation {
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  effect: PermissionEffect
  message?: string
  readonly metadata?: { readonly source?: string }
  readonly source?: PermissionSource
}

export interface PermissionAssertInput {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly source: PermissionSource
}

export interface FakeEventData {
  readonly sessionID?: string
  readonly text?: string
  readonly projectID?: string
  readonly location?: object
  readonly slug?: string
  readonly version?: string
  readonly assistantMessageID?: string
  readonly ordinal?: number
}

export interface FakeEvent {
  readonly type: string
  readonly id?: string
  readonly created?: number
  readonly durable?: {
    readonly aggregateID: string
    readonly seq: number
    readonly version: number
  }
  readonly data?: FakeEventData
}

export interface SubscribeRecord {
  readonly types?: readonly string[]
  readonly signal?: AbortSignal
}

export interface RegistrationNames {
  readonly tool: readonly string[]
  readonly session: readonly string[]
  readonly permission: readonly string[]
}

export interface PermissionPipelineResult {
  readonly evaluation: PermissionEvaluation
  readonly evaluations: number
}

export interface FakeV2Context {
  readonly ctx: NativeContext
  readonly hub: EventHub
  readonly signal: AbortSignal
  readonly toolRegistrations: HookRegistration[]
  readonly sessionRegistrations: HookRegistration[]
  readonly permissionRegistrations: HookRegistration[]
  readonly assertInputs: readonly PermissionAssertInput[]
  readonly subscribeRecords: SubscribeRecord[]
  abort(): void
  setPermissionAssert(fn: (input: PermissionAssertInput) => Promise<void>): void
  registeredNames(): RegistrationNames
  runToolBefore(event: ToolBeforeEvent): Promise<ToolBeforeEvent>
  runToolAfter(event: ToolAfterEvent): Promise<ToolAfterEvent>
  runSessionContext(event: SessionContextEvent): Promise<SessionContextEvent>
  runSessionPrompt(event: SessionPromptEvent): Promise<SessionPromptEvent>
  runPermissionEvaluate(event: PermissionEvaluation): Promise<PermissionEvaluation>
  /** Fake host decision: a configured deny short-circuits before any plugin evaluate hook. */
  runPermissionPipeline(
    event: PermissionEvaluation,
    configuredEffect?: PermissionEffect,
  ): Promise<PermissionPipelineResult>
  emit(event: FakeEvent): Promise<void>
}

export interface FakeOptions {
  readonly directory?: string
  readonly options?: PluginOptions
  /** Make one domain method throw, to exercise partial-setup cleanup. */
  readonly failOn?: {
    readonly domain: "tool" | "session" | "permission" | "event"
    readonly name: string
    /** Throw on the (after + 1)th matching call; 0/omitted means the first. */
    readonly after?: number
  }
}

interface Barrier {
  readonly pending: Set<Consumer>
  readonly resolve: () => void
}

type QueueItem = { readonly event: FakeEvent } | { readonly barrier: Barrier }

interface Consumer {
  readonly queue: QueueItem[]
  readonly barriers: Set<Barrier>
  done: boolean
  wake?: () => void
}

class EventHub {
  private readonly consumers = new Set<Consumer>()
  readonly subscribeRecords: SubscribeRecord[] = []

  subscribe(options?: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<FakeEvent> {
    const consumer: Consumer = { queue: [], barriers: new Set(), done: false }
    this.consumers.add(consumer)

    const finish = () => this.finish(consumer)
    options?.signal?.addEventListener("abort", finish, { once: true })
    if (options?.signal?.aborted) finish()

    const types = options?.types
    return {
      [Symbol.asyncIterator]: () => this.iterate(consumer, types),
    }
  }

  get activeSubscriptions(): number {
    let count = 0
    for (const consumer of this.consumers) if (!consumer.done) count += 1
    return count
  }

  recordSubscribe(record: SubscribeRecord): void {
    this.subscribeRecords.push(record)
  }

  async emit(event: FakeEvent): Promise<void> {
    for (const consumer of this.consumers) {
      if (consumer.done) continue
      consumer.queue.push({ event })
      consumer.wake?.()
    }
    await this.flush()
  }

  async flush(): Promise<void> {
    const active = [...this.consumers].filter((consumer) => !consumer.done)
    if (active.length === 0) return
    await new Promise<void>((resolve) => {
      const barrier: Barrier = { pending: new Set(active), resolve }
      for (const consumer of active) {
        consumer.barriers.add(barrier)
        consumer.queue.push({ barrier })
        consumer.wake?.()
      }
    })
  }

  private finish(consumer: Consumer): void {
    if (consumer.done) return
    consumer.done = true
    for (const barrier of consumer.barriers) this.hit(barrier, consumer)
    consumer.barriers.clear()
    consumer.wake?.()
  }

  private hit(barrier: Barrier, consumer: Consumer): void {
    barrier.pending.delete(consumer)
    if (barrier.pending.size === 0) barrier.resolve()
  }

  private async *iterate(
    consumer: Consumer,
    types: readonly string[] | undefined,
  ): AsyncGenerator<FakeEvent> {
    try {
      while (!consumer.done) {
        const item = consumer.queue.shift()
        if (!item) {
          await new Promise<void>((resolve) => {
            consumer.wake = resolve
          })
          consumer.wake = undefined
          continue
        }
        if ("barrier" in item) {
          consumer.barriers.delete(item.barrier)
          this.hit(item.barrier, consumer)
          continue
        }
        if (consumer.done) return
        if (types && !types.includes(item.event.type)) continue
        yield item.event
      }
    } finally {
      this.finish(consumer)
    }
  }
}

/**
 * Stand-in for a `Tool.Error` value. The SDK's Tool.Error is a tagged
 * `Schema.Class` ({ _tag, message, error?, metadata? }); it is not exported
 * through `@opencode/plugin`, so the safety sources duck-type it. This keeps
 * that contract visible.
 */
export function makeToolError(
  message: string,
  extras?: Pick<ToolErrorLike, "error" | "metadata">,
): ToolErrorLike {
  return { _tag: "Tool.Error", name: "Tool.Error", message, ...extras }
}

export function makeSessionContext(sessionID: string): SessionContextEvent {
  return {
    sessionID,
    agent: "build",
    model: { providerID: "test", modelID: "test" },
    system: [{ type: "text", text: "base system" }],
    messages: [],
    options: {},
    tools: {},
  }
}

export function makeSessionPrompt(sessionID: string, text: string): SessionPromptEvent {
  return {
    sessionID,
    messageID: `${sessionID}-message`,
    prompt: { text },
    delivery: "immediate",
  }
}

function register(
  list: HookRegistration[],
  name: string,
  callback: HookCallback,
): Promise<{ dispose: () => Promise<void> }> {
  const registration: HookRegistration = { name, callback, disposed: false }
  list.push(registration)
  return Promise.resolve({
    dispose: async () => {
      registration.disposed = true
    },
  })
}

export function createFakeV2Context(options: FakeOptions = {}): FakeV2Context {
  const directory = options.directory ?? "/tmp/sffmc-safety-test-project"
  const hub = new EventHub()
  const controller = new AbortController()
  const toolRegistrations: HookRegistration[] = []
  const sessionRegistrations: HookRegistration[] = []
  const permissionRegistrations: HookRegistration[] = []
  const assertInputs: PermissionAssertInput[] = []

  let permissionAssert: (input: PermissionAssertInput) => Promise<void> = async () => {}

  const failureCounts = new Map<string, number>()
  const shouldFail = (domain: NonNullable<FakeOptions["failOn"]>["domain"], name: string) => {
    if (options.failOn?.domain !== domain || options.failOn?.name !== name) return false
    const key = `${domain}:${name}`
    const seen = (failureCounts.get(key) ?? 0) + 1
    failureCounts.set(key, seen)
    return seen > (options.failOn.after ?? 0)
  }

  const tool = {
    hook: async (name: string, callback: HookCallback) => {
      if (shouldFail("tool", name)) throw new Error(`fake: tool.hook(${name}) failed`)
      return register(toolRegistrations, name, callback)
    },
  }

  const session = {
    hook: async (name: string, callback: HookCallback) => {
      if (shouldFail("session", name)) throw new Error(`fake: session.hook(${name}) failed`)
      return register(sessionRegistrations, name, callback)
    },
  }

  const permission = {
    hook: async (name: string, callback: HookCallback) => {
      if (shouldFail("permission", name)) throw new Error(`fake: permission.hook(${name}) failed`)
      return register(permissionRegistrations, name, callback)
    },
    assert: async (input: PermissionAssertInput) => {
      assertInputs.push(input)
      await permissionAssert(input)
    },
  }

  const event = {
    subscribe: (subscribeOptions?: { types?: readonly string[]; signal?: AbortSignal }) => {
      if (shouldFail("event", "subscribe")) throw new Error("fake: event.subscribe failed")
      hub.recordSubscribe({
        types: subscribeOptions?.types,
        signal: subscribeOptions?.signal,
      })
      return hub.subscribe(subscribeOptions)
    },
  }

  const location = {
    directory,
    project: { id: "test-project", directory, canonical: directory },
  }

  const domainContext = {
    location,
    options: options.options ?? {},
    tool,
    session,
    permission,
    event,
  }

  const ctx = new Proxy(domainContext, {
    get(target, key) {
      if (!(key in target)) {
        throw new Error(`fake v2 context: unsupported domain "${String(key)}"`)
      }
      // SAFETY: the `key in target` guard above proves this is a known domain key.
      return target[key as keyof typeof target]
    },
  }) as NativeContext

  const runAll = async <E>(
    registrations: HookRegistration[],
    eventInput: E,
    requiredName: string,
  ): Promise<E> => {
    let ran = 0
    for (const registration of registrations) {
      if (registration.name !== requiredName) continue
      ran += 1
      await registration.callback(eventInput as never)
    }
    if (ran === 0) throw new Error(`fake: no ${requiredName} hook registered`)
    return eventInput
  }

  return {
    ctx,
    hub,
    signal: controller.signal,
    toolRegistrations,
    sessionRegistrations,
    permissionRegistrations,
    assertInputs,
    subscribeRecords: hub.subscribeRecords,
    abort: () => controller.abort(),
    setPermissionAssert: (fn) => {
      permissionAssert = fn
    },
    registeredNames: () => ({
      tool: toolRegistrations.map((registration) => registration.name),
      session: sessionRegistrations.map((registration) => registration.name),
      permission: permissionRegistrations.map((registration) => registration.name),
    }),
    runToolBefore: (eventInput) => runAll(toolRegistrations, eventInput, "execute.before"),
    runToolAfter: (eventInput) => runAll(toolRegistrations, eventInput, "execute.after"),
    runSessionContext: (eventInput) => runAll(sessionRegistrations, eventInput, "context"),
    runSessionPrompt: (eventInput) => runAll(sessionRegistrations, eventInput, "prompt"),
    runPermissionEvaluate: (eventInput) => runAll(permissionRegistrations, eventInput, "evaluate"),
    runPermissionPipeline: async (eventInput, configuredEffect) => {
      if (configuredEffect) eventInput.effect = configuredEffect
      if (eventInput.effect === "deny") {
        return { evaluation: eventInput, evaluations: 0 }
      }
      let evaluations = 0
      for (const registration of permissionRegistrations) {
        if (registration.name !== "evaluate") continue
        evaluations += 1
        await registration.callback(eventInput as never)
      }
      return { evaluation: eventInput, evaluations }
    },
    emit: (eventInput) => hub.emit(eventInput),
  }
}
