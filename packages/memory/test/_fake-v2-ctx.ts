// SPDX-License-Identifier: MIT
// @sffmc/memory — see ../../LICENSE
//
// Tests-only native-V2 context fake. It records hook registrations and
// tool transforms instead of going through the v1 mergeHooks shim, and it
// runs the real callbacks against mutable native event objects. The event
// hub is deterministic: `emit` resolves after every live subscriber has
// consumed the event. No module mocks, no sleeps, no polling.

import type { SffmcPlugin } from "@sffmc/utilities";
import * as v from "valibot";

export type NativeContext = Parameters<SffmcPlugin["setup"]>[0];
export type PluginOptions = NativeContext["options"];

export type HookCallback = (input: never) => Promise<void> | void;

export interface HookRegistration {
  readonly name: string;
  readonly callback: HookCallback;
  disposed: boolean;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface TextPart {
  readonly type: "text";
  readonly text: string;
}

export interface SessionMessage {
  readonly role: "user" | "assistant";
  readonly content: ReadonlyArray<TextPart>;
}

export interface SessionContextEvent {
  readonly sessionID: string;
  readonly system: TextPart[];
  readonly messages: SessionMessage[];
  readonly agent: string;
  readonly model: { readonly providerID: string; readonly modelID: string };
  readonly options: Readonly<Record<string, JsonValue>>;
  readonly tools: Readonly<Record<string, JsonValue>>;
}

export interface ToolResultLike {
  readonly output?: JsonValue;
  readonly content?: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly metadata?: JsonValue;
}

export interface ToolAfterEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly id: string;
  readonly input: JsonValue;
  readonly status: "completed" | "error";
  result?: ToolResultLike;
  readonly error?: { readonly message: string; readonly _tag?: string };
}

export interface JsonSchemaField {
  readonly type?: string;
  readonly enum?: readonly string[];
  readonly items?: { readonly type?: string };
  readonly minItems?: number;
  readonly maxItems?: number;
}

export interface JsonSchemaInput {
  readonly type?: string;
  readonly properties?: Readonly<Record<string, JsonSchemaField>>;
  readonly required?: readonly string[];
}

export interface AddedTool {
  readonly name: string;
  readonly input: JsonSchemaInput;
  readonly description: string;
  readonly execute: (input?: Readonly<Record<string, JsonValue>>) => Promise<ToolResultLike>;
}

export interface GenerateTextInput {
  readonly prompt: string;
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string };
}

export interface GenerateCall {
  readonly prompt: string;
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string };
}

export interface FakeEventData {
  readonly sessionID?: string;
  readonly title?: string;
}

export interface FakeEvent {
  readonly type: string;
  readonly data?: FakeEventData;
}

export interface SubscribeRecord {
  readonly types?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface FakeOptions {
  readonly directory?: string;
  readonly options?: PluginOptions;
  readonly generate?: (input: GenerateTextInput) => string | Promise<string>;
  readonly failOn?: {
    readonly domain: "tool" | "session" | "event";
    readonly name: string;
    readonly after?: number;
  };
}

export interface FakeV2Context {
  readonly ctx: NativeContext;
  readonly hub: EventHub;
  readonly signal: AbortSignal;
  readonly toolRegistrations: HookRegistration[];
  readonly sessionRegistrations: HookRegistration[];
  readonly subscribeRecords: SubscribeRecord[];
  readonly addedTools: AddedTool[];
  readonly generateCalls: GenerateCall[];
  abort(): void;
  registeredNames(): { readonly tool: readonly string[]; readonly session: readonly string[] };
  runToolAfter(event: ToolAfterEvent): Promise<ToolAfterEvent>;
  runSessionContext(event: SessionContextEvent): Promise<SessionContextEvent>;
  emit(event: FakeEvent): Promise<void>;
}

interface Barrier {
  readonly pending: Set<Consumer>;
  readonly resolve: () => void;
}

type QueueItem = { readonly event: FakeEvent } | { readonly barrier: Barrier };

interface Consumer {
  readonly queue: QueueItem[];
  readonly barriers: Set<Barrier>;
  done: boolean;
  wake?: () => void;
}

export class EventHub {
  private readonly consumers = new Set<Consumer>();
  readonly subscribeRecords: SubscribeRecord[] = [];

  subscribe(options?: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<FakeEvent> {
    const consumer: Consumer = { queue: [], barriers: new Set(), done: false };
    this.consumers.add(consumer);

    const finish = () => this.finish(consumer);
    options?.signal?.addEventListener("abort", finish, { once: true });
    if (options?.signal?.aborted) finish();

    const types = options?.types;
    return {
      [Symbol.asyncIterator]: () => this.iterate(consumer, types),
    };
  }

  get activeSubscriptions(): number {
    let count = 0;
    for (const consumer of this.consumers) if (!consumer.done) count += 1;
    return count;
  }

  recordSubscribe(record: SubscribeRecord): void {
    this.subscribeRecords.push(record);
  }

  async emit(event: FakeEvent): Promise<void> {
    for (const consumer of this.consumers) {
      if (consumer.done) continue;
      consumer.queue.push({ event });
      consumer.wake?.();
    }
    await this.flush();
  }

  async flush(): Promise<void> {
    const active = [...this.consumers].filter((consumer) => !consumer.done);
    if (active.length === 0) return;
    await new Promise<void>((resolve) => {
      const barrier: Barrier = { pending: new Set(active), resolve };
      for (const consumer of active) {
        consumer.barriers.add(barrier);
        consumer.queue.push({ barrier });
        consumer.wake?.();
      }
    });
  }

  private finish(consumer: Consumer): void {
    if (consumer.done) return;
    consumer.done = true;
    for (const barrier of consumer.barriers) this.hit(barrier, consumer);
    consumer.barriers.clear();
    consumer.wake?.();
  }

  private hit(barrier: Barrier, consumer: Consumer): void {
    barrier.pending.delete(consumer);
    if (barrier.pending.size === 0) barrier.resolve();
  }

  private async *iterate(
    consumer: Consumer,
    types: readonly string[] | undefined,
  ): AsyncGenerator<FakeEvent> {
    try {
      while (!consumer.done) {
        const item = consumer.queue.shift();
        if (!item) {
          await new Promise<void>((resolve) => {
            consumer.wake = resolve;
          });
          consumer.wake = undefined;
          continue;
        }
        if ("barrier" in item) {
          consumer.barriers.delete(item.barrier);
          this.hit(item.barrier, consumer);
          continue;
        }
        if (consumer.done) return;
        if (types && !types.includes(item.event.type)) continue;
        yield item.event;
      }
    } finally {
      this.finish(consumer);
    }
  }
}

function register(
  list: HookRegistration[],
  name: string,
  callback: HookCallback,
): Promise<{ dispose: () => Promise<void> }> {
  const registration: HookRegistration = { name, callback, disposed: false };
  list.push(registration);
  return Promise.resolve({
    dispose: async () => {
      registration.disposed = true;
    },
  });
}

export function makeSessionContext(
  sessionID: string,
  messages: ReadonlyArray<SessionMessage> = [],
): SessionContextEvent {
  return {
    sessionID,
    system: [{ type: "text", text: "base system" }],
    messages: [...messages],
    agent: "build",
    model: { providerID: "test", modelID: "test" },
    options: {},
    tools: {},
  };
}

export function makeMessage(role: "user" | "assistant", text: string): SessionMessage {
  return { role, content: [{ type: "text", text }] };
}

export function createFakeV2Context(options: FakeOptions = {}): FakeV2Context {
  const directory = options.directory ?? "/tmp/sffmc-memory-test-project";
  const hub = new EventHub();
  const controller = new AbortController();
  const toolRegistrations: HookRegistration[] = [];
  const sessionRegistrations: HookRegistration[] = [];
  const addedTools: AddedTool[] = [];
  const generateCalls: GenerateCall[] = [];

  const failureCounts = new Map<string, number>();
  const shouldFail = (domain: NonNullable<FakeOptions["failOn"]>["domain"], name: string) => {
    if (options.failOn?.domain !== domain || options.failOn?.name !== name) return false;
    const key = `${domain}:${name}`;
    const seen = (failureCounts.get(key) ?? 0) + 1;
    failureCounts.set(key, seen);
    return seen > (options.failOn?.after ?? 0);
  };

  const tool = {
    hook: async (name: string, callback: HookCallback) => {
      if (shouldFail("tool", name)) throw new Error(`fake: tool.hook(${name}) failed`);
      return register(toolRegistrations, name, callback);
    },
    transform: async (callback: (editor: { add: (added: AddedTool) => void }) => void) => {
      if (shouldFail("tool", "transform")) throw new Error("fake: tool.transform failed");
      callback({
        add: (added) => {
          addedTools.push(added);
        },
      });
      const registration = await register(toolRegistrations, "transform", () => undefined);
      return {
        dispose: async () => {
          await registration.dispose();
          addedTools.length = 0;
        },
      };
    },
  };

  const session = {
    hook: async (name: string, callback: HookCallback) => {
      if (shouldFail("session", name)) throw new Error(`fake: session.hook(${name}) failed`);
      return register(sessionRegistrations, name, callback);
    },
  };

  const event = {
    subscribe: (subscribeOptions?: { types?: readonly string[]; signal?: AbortSignal }) => {
      if (shouldFail("event", "subscribe")) throw new Error("fake: event.subscribe failed");
      hub.recordSubscribe({
        types: subscribeOptions?.types,
        signal: subscribeOptions?.signal,
      });
      return hub.subscribe(subscribeOptions);
    },
  };

  const generateText = async (input: GenerateTextInput): Promise<{ text: string }> => {
    generateCalls.push(input);
    const text = await (options.generate ?? (() => '{"scores":[],"winner":0,"reasoning":"stub"}'))(input);
    return { text };
  };

  const location = {
    directory,
    project: { id: "test-project", directory, canonical: directory },
  };

  const domainContext = {
    location,
    options: options.options ?? {},
    tool,
    session,
    event,
    experimental: {
      generate: { text: generateText },
    },
  };

  const ctx = new Proxy(domainContext, {
    get(target, key) {
      if (!(key in target)) {
        throw new Error(`fake v2 context: unsupported domain "${String(key)}"`);
      }
      return target[key as keyof typeof target];
    },
  }) as NativeContext;

  const runAll = async <E>(
    registrations: HookRegistration[],
    eventInput: E,
    requiredName: string,
  ): Promise<E> => {
    let ran = 0;
    for (const registration of registrations) {
      if (registration.name !== requiredName) continue;
      ran += 1;
      await registration.callback(eventInput as never);
    }
    if (ran === 0) throw new Error(`fake: no ${requiredName} hook registered`);
    return eventInput;
  };

  return {
    ctx,
    hub,
    signal: controller.signal,
    toolRegistrations,
    sessionRegistrations,
    subscribeRecords: hub.subscribeRecords,
    addedTools,
    generateCalls,
    abort: () => controller.abort(),
    registeredNames: () => ({
      tool: toolRegistrations.map((registration) => registration.name),
      session: sessionRegistrations.map((registration) => registration.name),
    }),
    runToolAfter: (eventInput) => runAll(toolRegistrations, eventInput, "execute.after"),
    runSessionContext: (eventInput) => runAll(sessionRegistrations, eventInput, "context"),
    emit: (eventInput) => hub.emit(eventInput),
  };
}

/** Decode the v2 tool envelope `{ content: JSON.stringify(result) }`. */
export function decodeToolResult<T>(result: ToolResultLike): T {
  if (!v.is(v.string(), result.content)) {
    throw new Error("tool result has no string content");
  }
  return JSON.parse(result.content) as T;
}

export async function executeTool<T>(
  tool: Pick<AddedTool, "execute">,
  input?: Readonly<Record<string, JsonValue>>,
): Promise<T> {
  return decodeToolResult<T>(await tool.execute(input));
}
