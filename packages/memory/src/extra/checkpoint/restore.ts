// SPDX-License-Identifier: MIT
// @sffmc/extra — see ../../LICENSE

// Restore action + message reconstruction + secret redaction.
// Extracted from checkpoint.ts (M-1 god-object refactor, Task 1.7).

import { redactSecrets } from "@sffmc/utilities";
import * as v from "valibot";

import { CURRENT_VERSION } from "./constants";
import { readHeader } from "./header";
import { readToolCallsShim } from "./reader";
import {
  CheckpointTooLargeError,
  CheckpointResultEnvelopeSchema,
  JSONValueSchema,
  type CheckpointResultEnvelope,
  type JSONValue,
  type RestoreActionResult,
  type ToolCall,
  type ToolPayload,
} from "./types";

/** Marker embedded in a user message to trigger auto-restore.
 *  Format: `<!-- EXTRA_RESTORE: <sessionID> -->` (whitespace tolerant). */
export const RESTORE_MARKER = /<!--\s*EXTRA_RESTORE:\s*(\S+)\s*-->/;

/** Reconstruct the chat messages that represent a sequence of tool
 *  calls. One assistant message per tool call.
 *
 *  v2 checkpoint files store a status-bearing envelope
 *  (`{ status, output|content|metadata }` / `{ status:"error", error }`);
 *  legacy files store the bare result. Both render through the same
 *  `formatToolCallResult` so old checkpoints stay restorable. */
export function reconstructMessages(
  calls: ToolCall[],
): Array<{ role: "assistant"; content: string }> {
  return calls.map(
    (tc) => ({
      role: "assistant" as const,
      content: `Tool ${tc.tool}(${JSON.stringify(tc.args)}) → ${formatToolCallResult(tc.result)}`,
    }),
  );
}

function formatToolCallResult(result: ToolPayload): string {
  const parsed = v.safeParse(CheckpointResultEnvelopeSchema, result);
  if (parsed.success) return formatEnvelope(parsed.output);
  return stableStringify(result);
}

function formatEnvelope(envelope: CheckpointResultEnvelope): string {
  if (envelope.status === "error") {
    return `error: ${stableStringify(envelope.error)}`;
  }
  const parts: string[] = [];
  if (envelope.output !== undefined) parts.push(stableStringify(envelope.output));
  if (envelope.content !== undefined) parts.push(stableStringify(envelope.content));
  if (envelope.metadata !== undefined) parts.push(stableStringify(envelope.metadata));
  return parts.length > 0 ? parts.join(" ") : "null";
}

/** `JSON.stringify` returns `undefined` for undefined/function values; map
 *  that to `"null"` so the line stays valid JSON. */
function stableStringify(value: ToolPayload): string {
  return JSON.stringify(value) ?? "null";
}

/** Execute the "restore" action — pure logic, no side effects beyond disk I/O. */
export function executeRestoreAction(
  sessionID: string | undefined,
  dir: string,
  maxFileSize: number,
): RestoreActionResult {
  if (!sessionID) {
    return { ok: false, error: "sessionID is required for restore" };
  }

  let header: ReturnType<typeof readHeader>;
  try {
    header = readHeader(sessionID, dir, maxFileSize);
  } catch (e) {
    // Oversize error: translate the typed error into the existing
    // response shape so the public tool API is unchanged. Callers see
    // { ok: false, error: "<message>" }.
    if (e instanceof CheckpointTooLargeError) {
      return { ok: false, error: e.message };
    }
    throw e;
  }
  if (!header) {
    return { ok: false, error: "checkpoint not found" };
  }

  if (header.version > CURRENT_VERSION) {
    return {
      ok: false,
      error: `unknown checkpoint version: ${header.version} (current: ${CURRENT_VERSION})`,
    };
  }

  let calls: ToolCall[];
  try {
    calls = readToolCallsShim(sessionID, dir, maxFileSize);
  } catch (e) {
    if (e instanceof CheckpointTooLargeError) {
      return { ok: false, error: e.message };
    }
    throw e;
  }
  const messages = reconstructMessages(calls);

  return {
    ok: true,
    sessionID: header.sessionID,
    version: header.version,
    toolCallCount: calls.length,
    messages,
  };
}

/** Recursively walk a JSON-compatible value, redacting any string
 *  leaves via `redactSecrets`. Non-string primitives pass through
 *  unchanged. Arrays and plain objects are walked element-by-element.
 *  Used by the redaction rule for checkpoint writes so secrets
 *  embedded in tool output are replaced with `[REDACTED:<category>]`
 *  markers BEFORE the JSONL line is written.
 *
 *  `value` is typed as `JSONValue` (the `JSONValueSchema` contract)
 *  rather than `unknown` — callers that hold truly unknown data must
 *  parse it through `JSONValueSchema` first. This keeps the walker
 *  honest about its domain. */
export function sanitizeValue(value: JSONValue): JSONValue {
  if (v.is(v.string(), value)) {
    return redactSecrets(value).redacted
  }
  if (Array.isArray(value)) {
    return value.map((v) => sanitizeValue(v))
  }
  if (value && v.is(v.object({}), value)) {
    const out: Record<string, JSONValue> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeValue(v)
    }
    return out
  }
  return value
}

/** Re-export of the schema for callers that need to validate before
 *  calling `sanitizeValue`. */
export { JSONValueSchema };