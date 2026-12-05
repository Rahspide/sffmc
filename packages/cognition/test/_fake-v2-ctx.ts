// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Tests-only native-v2 context fake shared by the cognition contract tests.
// It records hook registrations and tool transforms and runs the real
// callbacks against plain event objects. Any domain a plugin touches that the
// fake does not provide throws, so an accidental v1 `ctx.client` access fails
// the test instead of silently resolving to undefined.

import type { SffmcPlugin } from "@sffmc/utilities"

export type NativeContext = Parameters<SffmcPlugin["setup"]>[0]
export type HookCallback = (input: never) => Promise<void> | void

export interface HookRegistration {
  readonly name: string
  readonly callback: HookCallback
  disposed: boolean
}

export interface TextPart {
  readonly type: "text"
  readonly text: string
}

export interface SessionMessage {
  readonly role: "user" | "assistant"
  readonly content: ReadonlyArray<TextPart>
}

export interface PromptEvent {
  readonly sessionID: string
  readonly messageID: string
  readonly prompt: { readonly text: string }
  readonly delivery: string
}

export interface ContextEvent {
  readonly sessionID: string
  system: TextPart[]
  messages: SessionMessage[]
  readonly agent: string
  readonly model: { readonly providerID: string; readonly modelID: string }
  readonly options: Record<string, never>
  readonly tools: Record<string, never>
}

export interface GenerateCall {
  readonly prompt: string
  readonly model?: { readonly providerID: string; readonly id: string }
}

export interface ToolInputField {
  readonly type?: string
  readonly description?: string
}

export interface ToolInputSchema {
  readonly type?: string
  readonly properties?: Readonly<Record<string, ToolInputField>>
  readonly required?: readonly string[]
}

export interface ToolResultLike {
  readonly content?: string | ReadonlyArray<TextPart>
}

export interface AddedTool {
  readonly name: string
  readonly description: string
  readonly input: ToolInputSchema
  readonly execute: (input?: Readonly<Record<string, string>>) => Promise<ToolResultLike>
}

/** Editor surface the fake supports: `add` records, the rest are no-ops so a
 *  real transform callback type-checks. */
export interface EditorLike {
  add(tool: AddedTool): void
  list(): readonly AddedTool[]
  get(id: string): AddedTool | undefined
  namespace(name: string): void
  update(id: string, update: (tool: AddedTool) => void): void
  remove(id: string): void
}

export interface FakeOptions {
  readonly generate?: (input: GenerateCall) => string | Promise<string>
}

export interface FakeCognitionContext {
  readonly ctx: NativeContext
  readonly sessionRegistrations: HookRegistration[]
  readonly toolRegistrations: HookRegistration[]
  readonly addedTools: AddedTool[]
  readonly generateCalls: GenerateCall[]
  readonly disposed: boolean[]
  runPrompt(text: string, sessionID?: string): Promise<PromptEvent>
  runContext(event: ContextEvent): Promise<ContextEvent>
  registeredSessionHooks(): readonly string[]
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

export function makeContextEvent(
  sessionID: string,
  messages: ReadonlyArray<SessionMessage> = [],
): ContextEvent {
  return {
    sessionID,
    system: [{ type: "text", text: "base system" }],
    messages: [...messages],
    agent: "build",
    model: { providerID: "test", modelID: "test" },
    options: {},
    tools: {},
  }
}

export function createFakeCognitionContext(options: FakeOptions = {}): FakeCognitionContext {
  const sessionRegistrations: HookRegistration[] = []
  const toolRegistrations: HookRegistration[] = []
  const addedTools: AddedTool[] = []
  const generateCalls: GenerateCall[] = []
  const disposed: boolean[] = []

  const tool = {
    hook: async (name: string, callback: HookCallback) =>
      register(toolRegistrations, name, callback),
    transform: async (callback: (editor: EditorLike) => void) => {
      callback({
        add: (added: AddedTool) => {
          addedTools.push(added)
        },
        list: () => addedTools,
        get: () => undefined,
        namespace: () => {},
        update: () => {},
        remove: () => {},
      })
      const registration = await register(toolRegistrations, "transform", () => undefined)
      return {
        dispose: async () => {
          disposed.push(true)
          await registration.dispose()
          addedTools.length = 0
        },
      }
    },
  }

  const session = {
    hook: async (name: string, callback: HookCallback) =>
      register(sessionRegistrations, name, callback),
  }

  const generateText = async (input: GenerateCall): Promise<{ text: string }> => {
    generateCalls.push(input)
    const text = await (options.generate ?? (() => "generated"))(input)
    return { text }
  }

  const base = {
    location: {
      directory: "/tmp/sffmc-cognition-test-project",
      project: {
        id: "test-project",
        directory: "/tmp/sffmc-cognition-test-project",
        canonical: "/tmp/sffmc-cognition-test-project",
      },
    },
    options: {},
    tool,
    session,
    experimental: { generate: { text: generateText } },
  }

  const ctx = new Proxy(base, {
    get(target, key) {
      if (!(key in target)) {
        throw new Error(`fake cognition context: unsupported domain "${String(key)}"`)
      }
      return target[key as keyof typeof target]
    },
  }) as NativeContext

  const runAll = async <E>(
    registrations: HookRegistration[],
    event: E,
    name: string,
  ): Promise<E> => {
    let ran = 0
    for (const registration of registrations) {
      if (registration.name !== name) continue
      ran += 1
      await registration.callback(event as never)
    }
    if (ran === 0) throw new Error(`fake: no ${name} hook registered`)
    return event
  }

  return {
    ctx,
    sessionRegistrations,
    toolRegistrations,
    addedTools,
    generateCalls,
    disposed,
    runPrompt: (text, sessionID = "session-1") =>
      runAll<PromptEvent>(
        sessionRegistrations,
        { sessionID, messageID: "message-1", prompt: { text }, delivery: "immediate" },
        "prompt",
      ),
    runContext: (event) => runAll<ContextEvent>(sessionRegistrations, event, "context"),
    registeredSessionHooks: () => sessionRegistrations.map((registration) => registration.name),
  }
}
