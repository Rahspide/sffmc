// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Stateless adapter shared by watchdog, auto-max and log-whitelist.
//
// The v2 execute.after event is discriminated on `status`:
//   - "completed" → `result`
//   - "error"     → `error` (Tool.Error)
// Failure classification must run on the real event payload before the
// log-whitelist rewrite, otherwise a filter can hide a failure.
//
// No module state: every helper is pure and returns a value.

import { extractErrorType, hasMetadataError, isToolError } from "@sffmc/utilities";
import type { SffmcPlugin } from "@sffmc/utilities";
import * as v from "valibot";

/** v2 setup context, derived from the only utilities type alias available
 *  for the native plugin contract. */
export type SafetyContext = Parameters<SffmcPlugin["setup"]>[0];

/** Union of every tool-hook input, derived from the actual SDK hook type. */
type ToolHookInput = Parameters<
  Parameters<SafetyContext["tool"]["hook"]>[1]
>[0];

export type ToolAfterEvent = Extract<
  ToolHookInput,
  { readonly status: "completed" } | { readonly status: "error" }
>;

/** Actual SDK Tool.Result for a completed call. */
export type ToolResult = Extract<
  ToolAfterEvent,
  { readonly status: "completed" }
>["result"];

/** Actual SDK Tool.Error for a failed call. */
export type ToolError = Extract<
  ToolAfterEvent,
  { readonly status: "error" }
>["error"];

/** SDK hook input for a tool call; arbitrary JSON by contract. */
export type ToolInput = ToolAfterEvent["input"];

// Parsed shape of the arbitrary error chain carried by Tool.Error and by
// structured outputs. Diagnostic fields stay unknown in the schema so a
// malformed sibling cannot suppress a valid code/name/message; each field
// is validated independently in classifyErrorRecord.
const ErrorRecordSchema = v.object({
  code: v.optional(v.unknown()),
  name: v.optional(v.unknown()),
  message: v.optional(v.unknown()),
  error: v.optional(v.unknown()),
  cause: v.optional(v.unknown()),
  data: v.optional(v.unknown()),
  metadata: v.optional(v.unknown()),
});

const ErrorMetadataSchema = v.object({ error: v.optional(v.unknown()) });

const ErrorValueSchema = v.union([v.string(), ErrorRecordSchema]);

type ErrorRecord = v.InferOutput<typeof ErrorRecordSchema>;
type ErrorValue = v.InferOutput<typeof ErrorValueSchema>;

const GENERIC_ERROR_NAMES = new Set(["Error", "Tool.Error"]);

/**
 * Extract an error type from a Tool.Error, inspecting the message, a
 * `code`/`name`, and the `error`/`cause`/`data` chain honestly. Returns
 * "UNKNOWN" when nothing identifying is present — callers still treat a
 * `status: "error"` event as a failure regardless of this value.
 */
export function classifyError(error: ToolError): string {
  const parsed = v.safeParse(ErrorValueSchema, error);
  return parsed.success ? classifyErrorValue(parsed.output) : "UNKNOWN";
}

function classifyErrorValue(value: ErrorValue, depth = 0): string {
  if (depth > 3) return "UNKNOWN";
  if (v.is(v.string(), value)) return extractErrorType(value);
  return classifyErrorRecord(value, depth);
}

function classifyErrorRecord(record: ErrorRecord, depth: number): string {
  if (v.is(v.string(), record.code) && record.code.length > 0) {
    return record.code;
  }
  if (
    v.is(v.string(), record.name) &&
    record.name.length > 0 &&
    !GENERIC_ERROR_NAMES.has(record.name)
  ) {
    return record.name;
  }
  if (v.is(v.string(), record.message) && record.message.length > 0) {
    const fromMessage = extractErrorType(record.message);
    if (fromMessage !== "UNKNOWN") return fromMessage;
  }

  for (const nested of [record.error, record.cause, record.data]) {
    const parsed = v.safeParse(ErrorValueSchema, nested);
    if (!parsed.success) continue;
    const fromNested = classifyErrorValue(parsed.output, depth + 1);
    if (fromNested !== "UNKNOWN") return fromNested;
  }

  if (v.is(ErrorMetadataSchema, record.metadata)) {
    const metadataError = record.metadata.error;
    if (metadataError !== undefined) {
      const parsed = v.safeParse(ErrorValueSchema, metadataError);
      if (parsed.success) {
        const fromMetadata = classifyErrorValue(parsed.output, depth + 1);
        if (fromMetadata !== "UNKNOWN") return fromMetadata;
      }
    }
  }

  return "UNKNOWN";
}

/** Text carried by a result: string output, string content, and text blocks.
 *  File attachments and structured output are left alone. */
export function resultText(result: ToolResult): string | null {
  const parts: string[] = [];

  if (v.is(v.string(), result.output)) parts.push(result.output);
  if (v.is(v.string(), result.content)) {
    parts.push(result.content);
  } else if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block.type === "text" && v.is(v.string(), block.text)) {
        parts.push(block.text);
      }
    }
  }

  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Classify a `status: "completed"` result. Returns the error type when the
 * result looks like a failure, or null when it looks successful.
 *
 * Order: explicit `metadata.error`, structured output with a code/name,
 * then output/content text.
 */
export function completedErrorType(result: ToolResult): string | null {
  if (result.metadata && hasMetadataError(result.metadata)) {
    const parsed = v.safeParse(ErrorValueSchema, result.metadata.error);
    return parsed.success ? classifyErrorValue(parsed.output) : "UNKNOWN";
  }

  if (!v.is(v.string(), result.output)) {
    const parsedOutput = v.safeParse(ErrorValueSchema, result.output);
    if (parsedOutput.success) {
      const fromOutput = classifyErrorValue(parsedOutput.output);
      if (fromOutput !== "UNKNOWN") return fromOutput;
    }
  }

  const text = resultText(result);
  if (text !== null && isToolError(text)) {
    return extractErrorType(text);
  }

  return null;
}
