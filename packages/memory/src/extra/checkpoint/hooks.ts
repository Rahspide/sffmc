// SPDX-License-Identifier: MIT
// @sffmc/extra — see ../../LICENSE

// Lifecycle hook creators.
// Extracted from checkpoint.ts (M-1 god-object refactor, Task 1.7).

import { createLogger } from "@sffmc/utilities";
import * as v from "valibot";

import { messageText, isTextPart, type MessageContent } from "../../recon.ts";
import { CURRENT_VERSION } from "./constants";
import { getOrCreateBuffer, flushSession } from "./buffer";
import { readHeader } from "./header";
import { readToolCallsShim } from "./reader";
import { RESTORE_MARKER, reconstructMessages, sanitizeValue } from "./restore";
import {
  CheckpointTooLargeError,
  JSONValueSchema,
  type CheckpointBufferState,
  type CheckpointHooks,
  type CheckpointResultEnvelope,
  type ContextEvent,
  type JSONValue,
  type ToolAfterEvent,
  type ToolCall,
  type ToolErrorPayload,
  type ToolPayload,
} from "./types";

const log = createLogger("extra-checkpoint");

/** Create the `execute.after` hook that buffers tool calls and triggers a
 *  synchronous flush when the buffer reaches `state.flushThreshold`.
 *
 *  v2 persists the real call payload: `event.input` (not `metadata.args`),
 *  plus a status-bearing result envelope that keeps content/output/metadata
 *  on success and the actual error on failure, so a restore never reclassifies
 *  a failed call as a successful one. */
export function createToolExecuteAfterHook(
  state: CheckpointBufferState,
): NonNullable<CheckpointHooks["execute.after"]> {
  return async (event) => {
    const call: ToolCall = {
      tool: event.tool,
      args: jsonValue(event.input) ?? {},
      result: resultEnvelope(event),
      timestamp: Date.now(),
      callID: event.id,
    };

    const buf = getOrCreateBuffer(state, event.sessionID);
    buf.push(call);

    if (buf.length >= state.flushThreshold) {
      flushSession(state, event.sessionID);
    }
  };
}

/** `result.title` is absent in v2, so nothing here reads it. */
function resultEnvelope(event: ToolAfterEvent): JSONValue {
  if (event.status === "error") {
    return sanitizeValue({ status: "error", error: errorValue(event.error) });
  }

  const result: CheckpointResultEnvelope = { status: "completed" };
  const output = jsonValue(event.result.output);
  if (output !== undefined) result.output = output;
  const content = jsonValue(event.result.content);
  if (content !== undefined) result.content = content;
  // Empty metadata carries nothing; keep it out so the on-disk envelope
  // stays minimal. Non-empty metadata is persisted because tool arguments
  // and diagnostics live there.
  const metadata = jsonValue(event.result.metadata);
  if (metadata !== undefined && hasContent(metadata)) {
    result.metadata = metadata;
  }
  return sanitizeValue(result);
}

function hasContent(value: JSONValue): boolean {
  if (v.is(v.null(), value)) return false;
  if (v.is(v.array(v.unknown()), value)) return value.length > 0;
  if (v.is(v.object({}), value)) return Object.keys(value).length > 0;
  if (v.is(v.string(), value)) return value.length > 0;
  return true;
}

function jsonValue(value: ToolPayload): JSONValue | undefined {
  const parsed = v.safeParse(JSONValueSchema, value);
  return parsed.success ? parsed.output : undefined;
}

function errorValue(error: ToolErrorPayload): JSONValue {
  // Keep the error's shape (code/name/data included) instead of flattening it
  // to a message string: a restore must not lose the failure definition.
  if (v.is(v.string(), error)) return { message: error };
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  const json = jsonValue(error);
  if (json !== undefined) return json;
  return { message: String(error) };
}

/** Create the `context` hook for auto-restore. Scans each message's text
 *  parts for an `EXTRA_RESTORE` marker; when found, edits the marker out of
 *  the text parts (leaving multimodal parts in place) and inserts assistant
 *  messages whose content is a single text part reconstructed from the
 *  checkpoint. Oversize errors degrade gracefully (marker stripped, nothing
 *  injected). */
export function createAutoRestoreHook(
  dir: string,
  maxFileSize: number,
  maxRestoredMessages: number,
): NonNullable<CheckpointHooks["context"]> {
  return async (event: ContextEvent) => {
    const messages = event.messages;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const match = messageText(msg.content).match(RESTORE_MARKER);
      if (!match) continue;

      const sessionID = match[1];
      log.info(`[extra] checkpoint auto-restore: loading session ${sessionID}`);

      // Oversize error: catch the typed error and degrade gracefully — the
      // auto-restore hook is best-effort and must not break the chat pipeline.
      let header: ReturnType<typeof readHeader>;
      try {
        header = readHeader(sessionID, dir, maxFileSize);
      } catch (e) {
        if (e instanceof CheckpointTooLargeError) {
          log.warn(
            `[extra] checkpoint auto-restore: session ${sessionID} is oversize — skipping (${e.message})`,
          );
          stripRestoreMarker(msg);
          continue;
        }
        throw e;
      }
      if (!header) {
        log.warn(
          `[extra] checkpoint auto-restore: session ${sessionID} not found`,
        );
        stripRestoreMarker(msg);
        continue;
      }

      if (header.version > CURRENT_VERSION) {
        log.warn(
          `[extra] checkpoint auto-restore: session ${sessionID} has future version ${header.version} (current: ${CURRENT_VERSION})`,
        );
        stripRestoreMarker(msg);
        continue;
      }

      let calls: ToolCall[];
      try {
        calls = readToolCallsShim(sessionID, dir, maxFileSize);
      } catch (e) {
        if (e instanceof CheckpointTooLargeError) {
          log.warn(
            `[extra] checkpoint auto-restore: session ${sessionID} tool calls oversize — skipping`,
          );
          stripRestoreMarker(msg);
          continue;
        }
        throw e;
      }

      const restored = reconstructMessages(calls)
        .slice(0, maxRestoredMessages)
        .map((m) => ({
          role: "assistant" as const,
          content: [{ type: "text" as const, text: m.content }],
        }));

      const emptied = stripRestoreMarker(msg);
      if (emptied) {
        messages.splice(i, 1, ...restored);
      } else {
        messages.splice(i + 1, 0, ...restored);
      }
      break;
    }
  };
}

/** Remove every RESTORE_MARKER occurrence from the message's text parts and
 *  report whether the message has no content left. Non-text parts count as
 *  content and are never dropped. */
function stripRestoreMarker(msg: { content: MessageContent }): boolean {
  const content = msg.content;
  if (v.is(v.string(), content)) {
    const next = content.replace(RESTORE_MARKER, "").trim();
    msg.content = next;
    return next === "";
  }
  if (!Array.isArray(content)) return true;

  let hasBody = false;
  for (const part of content) {
    if (isTextPart(part)) {
      const next = part.text.replace(RESTORE_MARKER, "").trim();
      part.text = next;
      if (next !== "") hasBody = true;
    } else {
      hasBody = true;
    }
  }
  return !hasBody;
}
