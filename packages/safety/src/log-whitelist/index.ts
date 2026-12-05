import { filterLines } from "./filter";
import { loadConfig, createLogger } from "@sffmc/utilities";
import safeRegex from "safe-regex";
import * as v from "valibot";
import type { SafetyContext } from "../tool-result";

const log = createLogger("log-whitelist");

const SESSION_TEXT_ENDED = "session.text.ended";

interface LogWhitelistConfig {
  whitelist: string[];
  blacklist: string[];
  max_kept_lines: number;
  truncate_marker: string;
  log_filtered_count: boolean;
  suppress_patterns: string[];
}

/** Default cap on kept lines after filtering. Picked to fit comfortably in
 *  an LLM tool result without overflow. */
const DEFAULT_MAX_KEPT_LINES = 50;

const defaultConfig: LogWhitelistConfig = {
  whitelist: [],
  blacklist: [],
  max_kept_lines: DEFAULT_MAX_KEPT_LINES,
  truncate_marker: "... [N more lines]",
  log_filtered_count: true,
  suppress_patterns: [],
};

export function compilePatterns(patterns: string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const pattern of patterns) {
    if (pattern.length === 0) continue;
    // Reject ReDoS-prone patterns before compiling — user YAML may supply
    // catastrophically-backtracking expressions like `^(a+)+$` that would
    // hang every execute.after hook.
    if (!safeRegex(pattern)) {
      log.warn("unsafe regex pattern (rejected to prevent ReDoS):", pattern);
      continue;
    }
    try {
      compiled.push(new RegExp(pattern));
    } catch (e) {
      // Surface the bad pattern — silently swallowing it (via new RegExp(""))
      // made the filter match everything and then drop it, hiding typos.
      log.warn("invalid regex pattern:", pattern, e);
    }
  }
  return compiled;
}

interface PluginState {
  config: LogWhitelistConfig;
  whitelist: RegExp[];
  blacklist: RegExp[];
  suppressPatterns: RegExp[];
  totalFiltered: number;
}

/**
 * Apply whitelist/blacklist filtering to multi-line content.
 * Returns filtered output and dropped count if lines were removed, or null if no changes.
 */
function applyFilter(
  state: PluginState,
  content: string,
): { filtered: string; dropped: number } | null {
  const lines = content.split("\n");
  const { kept, dropped } = filterLines(
    lines,
    state.whitelist,
    state.blacklist,
    state.config.max_kept_lines,
    state.config.truncate_marker,
    state.suppressPatterns,
  );

  if (dropped > 0) {
    state.totalFiltered += dropped;
    if (state.config.log_filtered_count) {
      log.warn(`filtered ${dropped} lines (total: ${state.totalFiltered})`);
    }
    return { filtered: kept.join("\n"), dropped };
  }
  return null;
}

export async function registerLogWhitelist(
  ctx: SafetyContext,
  signal: AbortSignal,
): Promise<void> {
  const config = await loadConfig<LogWhitelistConfig>(
    "log-whitelist",
    defaultConfig,
  );

  const state: PluginState = {
    config,
    whitelist: compilePatterns(config.whitelist),
    blacklist: compilePatterns(config.blacklist),
    suppressPatterns: compilePatterns(config.suppress_patterns),
    totalFiltered: 0,
  };

  // Registered after auto-max and watchdog, so both classify the original
  // result before this rewrite runs. Auto-max runs first because watchdog's
  // recovery prefix would otherwise look like a new completed failure.
  await ctx.tool.hook("execute.after", (event) => {
    if (event.status !== "completed") return;
    if (state.whitelist.length === 0) return;

    const result = event.result;
    let changed = false;
    let nextOutput = result.output;
    let nextContent = result.content;

    // String output (legacy path) and string content can be rewritten.
    if (v.is(v.string(), nextOutput)) {
      const outcome = applyFilter(state, nextOutput);
      if (outcome) {
        nextOutput = outcome.filtered;
        changed = true;
      }
    }
    if (v.is(v.string(), nextContent)) {
      const outcome = applyFilter(state, nextContent);
      if (outcome) {
        nextContent = outcome.filtered;
        changed = true;
      }
    } else if (Array.isArray(nextContent)) {
      // Rewrite text blocks only; file attachments and other blocks pass through.
      let contentChanged = false;
      const mapped = nextContent.map((block) => {
        if (block.type !== "text" || !v.is(v.string(), block.text)) {
          return block;
        }
        const outcome = applyFilter(state, block.text);
        if (!outcome) return block;
        contentChanged = true;
        return { ...block, text: outcome.filtered };
      });
      if (contentChanged) {
        nextContent = mapped;
        changed = true;
      }
    }

    // Replace via spreading the original; structured output is preserved.
    if (changed) {
      event.result = { ...result, output: nextOutput, content: nextContent };
    }
  });

  // Former experimental.text.complete. An event is observer-only: it is the
  // plugin's consumed representation, not the persisted assistant message.
  // Filter/count/log a copy and never claim to edit stored text.
  void observeTextEnded(ctx, signal, state);
}

async function observeTextEnded(
  ctx: SafetyContext,
  signal: AbortSignal,
  state: PluginState,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: [SESSION_TEXT_ENDED] as const,
      signal,
    })) {
      if (event.type !== SESSION_TEXT_ENDED) continue;
      if (state.whitelist.length === 0) continue;
      const text = event.data.text;
      if (!v.is(v.string(), text)) continue;
      // Observer-only: discard the filtered copy; do not mutate the event.
      applyFilter(state, text);
    }
  } catch (error) {
    if (!signal.aborted) {
      log.warn(`session.text.ended subscription ended: ${String(error)}`);
    }
  }
}
