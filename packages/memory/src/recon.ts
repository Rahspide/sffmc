import type { MemoryEntry } from "./memory";
import { isSensitiveSourcePath } from "@sffmc/utilities";
import * as v from "valibot";
import { RECON_AGENTS_BUDGET, RECON_TASKTREE_BUDGET } from "./constants.ts";
import type { JSONValue } from "./extra/checkpoint/types.ts";

export { RECON_AGENTS_BUDGET, RECON_TASKTREE_BUDGET };

/** One chat message seen by the tail extractor. The open `[key: string]:
 *  JSONValue` indexer gives the field bag a concrete value contract —
 *  callers can still read any extra OpenCode field, but each is a parsed
 *  JSONValue, not raw `unknown`. `content`/`role` are typed as required
 *  so the extractor only walks messages that already have a string body
 *  to render. */
export interface TailMessage {
  content: string;
  role: string;
  [key: string]: JSONValue;
}

// the v0.14.x hardcode audit (file not in git; see CHANGELOG.md v0.14.5).
//
// `memory` and `checkpoint` were hardcoded at 6144 chars each. They are
// now configurable via `MemoryConfig.reconMemoryBudget` and
// `reconCheckpointBudget` (defaults preserve the prior values). The
// existing `RECON_AGENTS_BUDGET` / `RECON_TASKTREE_BUDGET` constants are
// left untouched (not flagged HIGH — they're the more reasonable 8K/4K
// already; left for a future polish pass).
const DEFAULT_RECON_MEMORY_BUDGET = 6144;
const DEFAULT_RECON_CHECKPOINT_BUDGET = 6144;

export function buildRecon(
  memory: MemoryEntry[],
  checkpoint: string | null,
  taskTree: string,
  tail: string,
  agents: string,
  /** Character budget for the memory section. Defaults to 6144. */
  reconMemoryBudget: number = DEFAULT_RECON_MEMORY_BUDGET,
  /** Character budget for the checkpoint section. Defaults to 6144. */
  reconCheckpointBudget: number = DEFAULT_RECON_CHECKPOINT_BUDGET,
): string {
  const sections: string[] = [];

  const memoryText = memory
    .flatMap((e) =>
      isSensitiveSourcePath(e.source_path)
        ? []
        : [`[${e.source_path}${e.section ? ` > ${e.section}` : ""}]\n${e.content}`],
    )
    .join("\n\n");
  sections.push(
    `## Memory (${reconMemoryBudget} chars)\n${truncate(memoryText, reconMemoryBudget)}`,
  );

  if (checkpoint) {
    sections.push(
      `## Checkpoint (${reconCheckpointBudget} chars)\n${truncate(checkpoint, reconCheckpointBudget)}`,
    );
  }

  const taskTreeText = taskTree || "(empty)";
  sections.push(
    `## Task Tree (${RECON_TASKTREE_BUDGET} chars)\n${truncate(taskTreeText, RECON_TASKTREE_BUDGET)}`,
  );

  sections.push(`## Recent Context (${tail.length} chars)\n${tail}`);

  sections.push(
    `## AGENTS.md (${RECON_AGENTS_BUDGET} chars)\n${truncate(agents, RECON_AGENTS_BUDGET)}`,
  );

  return `[Context Recon 8K — injected by Memory]\n\n${sections.join("\n\n")}`;
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const truncated = text.slice(0, maxChars);
  const lastNewline = truncated.lastIndexOf("\n");
  if (lastNewline > maxChars * 0.8) {
    return truncated.slice(0, lastNewline) + "\n[...truncated]";
  }
  return truncated + "\n[...truncated]";
}

export function tailFromMessages(
  messages: ReadonlyArray<{ content: string; role: string }>,
  maxChars: number,
): string {
  const lines: string[] = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0 && chars < maxChars; i--) {
    const msg = messages[i];
    if (!msg || !msg.content) continue;
    lines.unshift(msg.content);
    chars += msg.content.length;
  }
  return truncate(lines.join("\n"), maxChars);
}

/** One v2 message content part as far as text extraction is concerned.
 *  Other fields are intentionally ignored; `type`/`text` stay optional so
 *  non-text parts remain structurally assignable. */
export interface ContentPart {
  type?: string;
  text?: string;
}

/** v2 message content: a text-part array, with the legacy string form kept
 *  for library callers and existing tests. */
export type MessageContent = string | ReadonlyArray<ContentPart>;

/** Read plain text from v2 content while still accepting the legacy string
 *  form. Non-text parts (images, files, tool blocks) are ignored here. */
export function messageText(content: MessageContent): string {
  if (v.is(v.string(), content)) return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isTextPart(part)) parts.push(part.text);
  }
  return parts.join("\n");
}

/** v2 adapter for `tailFromMessages`: joins the text parts of the newest
 *  messages before delegating to the string-based helper, so string-message
 *  callers keep the exact previous behavior. */
export function tailFromV2Messages(
  messages: ReadonlyArray<{ role?: string; content: MessageContent }>,
  maxChars: number,
): string {
  const adapted = messages.map((msg) => ({
    role: msg.role ?? "user",
    content: messageText(msg.content),
  }));
  return tailFromMessages(adapted, maxChars);
}

/** Narrow a content part to a text part. */
export function isTextPart(
  part: ContentPart,
): part is { type: "text"; text: string } {
  return part.type === "text" && v.is(v.string(), part.text);
}
