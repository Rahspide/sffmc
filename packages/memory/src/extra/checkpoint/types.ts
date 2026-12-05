// SPDX-License-Identifier: MIT
// @sffmc/extra — see ../../LICENSE

// Public types + the typed-error class exported from checkpoint.ts.
// Extracted from checkpoint.ts (M-1 god-object refactor, Task 1.7).
//
// These types were previously declared inline in the god-object module.
// Splitting them into their own file keeps the other modules focused on
// behavior and avoids circular type-imports.
//
// This module also owns the Valibot schemas used to validate on-disk
// checkpoint payloads (`JSONValue`, `ToolCall`, `CheckpointHeader v1/v2`,
// `CheckpointHeader` discriminated union, `CheckpointToolResult`,
// `RestoreActionResult`). All boundary parsing in checkpoint/* uses these
// schemas via `v.parse(...)` so the parsed values carry typed contracts
// instead of `Record<string, unknown>`.

import * as v from "valibot";
import type { SffmcPlugin } from "@sffmc/utilities";

// ---------------------------------------------------------------------------
// Generic JSON-shape schema
// ---------------------------------------------------------------------------

/** Recursive schema for any JSON-compatible value (string/number/boolean/
 *  null/array/object). Used to validate inputs whose exact shape is not
 *  known statically (e.g. tool `output`/`metadata`, chat message bodies
 *  in transform hooks, recursive `sanitizeValue` walker). The lazy
 *  recursion breaks the cycle between `array(JSONValueSchema)` and the
 *  object form `record(v.string(), JSONValueSchema)`. */
export type JSONValue =
  | string
  | number
  | boolean
  | null
  | JSONValue[]
  | { [key: string]: JSONValue };

export const JSONValueSchema: v.GenericSchema<unknown, JSONValue> = v.lazy(() =>
  v.union([
    v.string(),
    v.number(),
    v.boolean(),
    v.null(),
    v.array(JSONValueSchema),
    v.record(v.string(), JSONValueSchema),
  ]),
);

// ---------------------------------------------------------------------------
// SDK-derived v2 hook aliases
//
// The v2 plugin contract is structural. These aliases are derived from the
// installed @opencode/plugin types (same pattern as @sffmc/safety) instead of
// the v1 utilities `PluginContext` / `RichPluginContext`. The session context
// event is the only hook payload carrying both `system` and `messages`; its
// messages hold part arrays, so text is read through `messageText`.
// ---------------------------------------------------------------------------

/** Exact v2 setup context from the SDK contract. */
export type MemoryContext = Parameters<SffmcPlugin["setup"]>[0];

type ToolHookEvent = Parameters<Parameters<MemoryContext["tool"]["hook"]>[1]>[0];

/** Discriminated `execute.after` payload. */
export type ToolAfterEvent = Extract<
  ToolHookEvent,
  { readonly status: "completed" } | { readonly status: "error" }
>;

/** Arbitrary JSON payload accepted by tool hooks (input, output, metadata). */
export type ToolPayload = ToolCall["result"];
/** Error payload carried by a failed `execute.after` event. */
export type ToolErrorPayload = Extract<
  ToolAfterEvent,
  { readonly status: "error" }
>["error"];

/** Closed shape persisted for one tool call's status-bearing result. */
export type CheckpointResultEnvelope = {
  status: "completed" | "error";
  output?: JSONValue;
  content?: JSONValue;
  metadata?: JSONValue;
  error?: JSONValue;
};

export const CheckpointResultEnvelopeSchema = v.object({
  status: v.picklist(["completed", "error"]),
  output: v.optional(JSONValueSchema),
  content: v.optional(JSONValueSchema),
  metadata: v.optional(JSONValueSchema),
  error: v.optional(JSONValueSchema),
});

type SessionHookEvent = Parameters<
  Parameters<MemoryContext["session"]["hook"]>[1]
>[0];

/** Session `context` payload (SessionContext and its request-shaped siblings). */
export type ContextEvent = Extract<
  SessionHookEvent,
  { system: unknown[]; messages: unknown[]; tools: unknown }
>;
export type ContextMessage = ContextEvent["messages"][number];

// ---------------------------------------------------------------------------
// ToolCall — one buffered tool call. Persisted as one JSONL body line.
// ---------------------------------------------------------------------------

export const ToolCallSchema = v.object({
  tool: v.string(),
  args: v.unknown(),
  result: v.unknown(),
  timestamp: v.number(),
  callID: v.string(),
});
/** One buffered tool call. Persisted as one JSONL body line. */
export type ToolCall = v.InferOutput<typeof ToolCallSchema>;

/** v2 on-disk body line: same fields as `ToolCall` plus the per-line
 *  `__crc` (CRC32 of the line without `__crc`). Used by tests to
 *  inspect on-disk shape; production code reads via `ToolCallSchema`
 *  and ignores `__crc` after verifying it. */
export const ToolCallV2BodyLineSchema = v.object({
  tool: v.string(),
  args: v.unknown(),
  result: v.unknown(),
  timestamp: v.number(),
  callID: v.string(),
  __crc: v.number(),
});
export type ToolCallV2BodyLine = v.InferOutput<typeof ToolCallV2BodyLineSchema>;

/** Snapshot of a checkpoint file's metadata + tool-call history.
 *  Returned by future readers; not yet consumed by the public API. */
export interface CheckpointState {
  sessionID: string;
  toolCalls: ToolCall[];
  createdAt: number;
  updatedAt: number;
  version: number;
}

/** Typed error thrown by `readHeader()` and `readToolCalls()` when the
 *  on-disk file exceeds `maxFileSize`. Callers in this package catch
 *  `CheckpointTooLargeError` and convert to the existing
 *  `{ ok: false, error: "..." }` response shape so the public tool API
 *  is unchanged. */
export class CheckpointTooLargeError extends Error {
  readonly sessionID: string;
  readonly fileSize: number;
  readonly maxFileSize: number;
  constructor(sessionID: string, fileSize: number, maxFileSize: number) {
    super(
      `Checkpoint "${sessionID}" file size ${(fileSize / 1024 / 1024).toFixed(1)}MB exceeds limit (${(maxFileSize / 1024 / 1024).toFixed(1)}MB)`,
    );
    this.name = "CheckpointTooLargeError";
    this.sessionID = sessionID;
    this.fileSize = fileSize;
    this.maxFileSize = maxFileSize;
  }
}

// ---------------------------------------------------------------------------
// Checkpoint header schemas (v1 + v2) — discriminated by `version`.
//
// The schemas use `partialCheck` + `looseObject` so they accept
// historically-tolerant payloads:
//   - `sessionID` may be missing on disk (legacy v1 writer bug);
//     migration fills the gap with the parameter `sessionID`.
//   - `createdAt` / `updatedAt` may be missing on disk; migration
//     falls back to `Date.now()`.
//
// Only `__type: "header"` and `version: 1|2` are strict. The
// downstream code re-narrows after parse so the rest of the
// pipeline only sees valid values.
// ---------------------------------------------------------------------------

/** v1 header schema. Pre-`lineOffsets`/`fileCrc32`. Auto-migrated to v2
 *  on first read. */
export const CheckpointHeaderV1Schema = v.looseObject({
  __type: v.literal("header"),
  version: v.literal(1),
});
export type CheckpointHeaderV1 = v.InferOutput<typeof CheckpointHeaderV1Schema>;

/** v2 header schema. Adds `lineOffsets` (byte offset of each body line
 *  from start of file) and `fileCrc32` (CRC32 of all body bytes). */
export const CheckpointHeaderV2Schema = v.looseObject({
  __type: v.literal("header"),
  version: v.literal(2),
});
export type CheckpointHeaderV2 = v.InferOutput<typeof CheckpointHeaderV2Schema>;

/** Discriminated union: any valid on-disk header (v1 or v2). v1 files
 *  are auto-migrated to v2 in `readHeader`; after migration the
 *  downstream code only sees v2. The union is exposed so test fixtures
 *  and the migration probe can speak either shape. */
export const CheckpointHeaderSchema = v.variant("version", [
  CheckpointHeaderV1Schema,
  CheckpointHeaderV2Schema,
]);
export type CheckpointHeader = v.InferOutput<typeof CheckpointHeaderSchema>;

/** Permissive header schema for tests / debug helpers that need to
 *  inspect arbitrary header fields. Only `__type: "header"` is
 *  required; every other field is `unknown` at the type level so
 *  callers must narrow before use. Production code should not use
 *  this — it bypasses the strict v1/v2 schemas above. */
export const CheckpointHeaderRawSchema = v.looseObject({
  __type: v.literal("header"),
});
export type CheckpointHeaderRaw = v.InferOutput<typeof CheckpointHeaderRawSchema>;

// ---------------------------------------------------------------------------
// Checkpoint tool — input + output schemas
// ---------------------------------------------------------------------------

/** Args accepted by the `extra_checkpoint` tool (action + optional
 *  sessionID; restore/list/delete share this shape). */
export const CheckpointToolArgsSchema = v.object({
  action: v.picklist(["list", "delete", "restore"]),
  sessionID: v.optional(v.string()),
});
export type CheckpointToolArgs = v.InferOutput<typeof CheckpointToolArgsSchema>;

/** Discriminated union of all possible tool results: list (sessions[]),
 *  delete (boolean), restore success (RestoreActionResult) / restore
 *  error. */
export const CheckpointToolResultSchema = v.variant("ok", [
  v.object({ ok: v.literal(true), sessions: v.array(v.string()) }),
  v.object({ ok: v.literal(true), deleted: v.boolean() }),
  v.object({
    ok: v.literal(true),
    sessionID: v.string(),
    version: v.number(),
    toolCallCount: v.number(),
    messages: v.array(
      v.object({ role: v.literal("assistant"), content: v.string() }),
    ),
  }),
  v.object({ ok: v.literal(false), error: v.string() }),
]);
export type CheckpointToolResult = v.InferOutput<typeof CheckpointToolResultSchema>;

/** OpenCode v2 tool descriptor for the checkpoint tool. `input` is the JSON
 *  schema key in v2 (v1 called it `parameters`), and `execute` returns the
 *  native `{ content }` result with the domain result JSON-encoded. */
export interface CheckpointTool {
  name: string;
  description: string;
  input: {
    type: "object";
    properties: {
      action: { type: "string"; enum: string[] };
      sessionID: { type: "string" };
    };
    required: string[];
  };
  execute: (args?: CheckpointToolArgs) => Promise<{ content: string }>;
}

/** Lifecycle hooks attached by the factory when the checkpoint is enabled.
 *  Keys match the v2 hook names the root plugin registers. */
export interface CheckpointHooks {
  "execute.after"?: (event: ToolAfterEvent) => Promise<void>;
  context?: (event: ContextEvent) => Promise<void>;
}

/** One chat message as seen by transform hooks. The unknown index
 *  signature mirrors OpenCode's pass-through shape — callers can read
 *  extra fields (e.g. `name`, `parts`) without the schema locking them
 *  out. The values are `JSONValue` so `metadata` is not `unknown`. */
export interface ChatMessage {
  role: string;
  content: string;
  [key: string]: JSONValue;
}

/** Result of a v1 → v2 migration attempt. `ok=false` cases include a
 *  human-readable `error`. `sourceVersion` / `targetVersion` always
 *  reflect the requested transition. */
export interface MigrationResult {
  ok: boolean;
  sourceVersion: 1 | 2;
  targetVersion: 2;
  lines: number;
  error?: string;
}

/** Discriminated union returned by the restore action. Error variants
 *  carry `error: string`; the success variant carries the reconstructed
 *  tool-call messages. */
export type RestoreActionResult =
  | { ok: false; error: string }
  | {
      ok: true;
      sessionID: string;
      version: number;
      toolCallCount: number;
      messages: Array<{ role: "assistant"; content: string }>;
    };

// ---------------------------------------------------------------------------
// Internal types (used across buffer.ts / hooks.ts / factory.ts)
// ---------------------------------------------------------------------------

/** Per-session buffer entry with explicit LRU metadata.
 *
 *  `lastAccessMs` is the value compared for eviction, and
 *  `insertionOrder` is the deterministic tie-breaker when two entries
 *  share the same access time. */
export interface SessionBufferEntry {
  buf: ToolCall[];
  lastAccessMs: number;
  /** Monotonic counter assigned at insertion. Tie-breaker for LRU when
   *  two entries share `lastAccessMs` (e.g. when `Date.now()` does not
   *  advance between inserts). The lower value is older. */
  insertionOrder: number;
}

/** Per-factory-instance state. No shared state between plugins
 *  (each call to `createCheckpointTool` returns a new state). */
export interface CheckpointBufferState {
  sessionBuffers: Map<string, SessionBufferEntry>;
  headersWritten: Set<string>;
  flushTimer: ReturnType<typeof setInterval> | null;
  dir: string;
  /** Buffer flush threshold (tool calls buffered before disk flush). */
  flushThreshold: number;
  /** Periodic flush interval in ms. */
  flushIntervalMs: number;
  /** Max in-memory session buffers (LRU eviction when exceeded). */
  maxBufferedSessions: number;
}