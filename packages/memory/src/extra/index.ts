// SPDX-License-Identifier: MIT
// @sffmc/extra — see ../../LICENSE
//
// Houses the three opt-in sub-features: checkpoint, judge, dream.
//
// v2 migration: there is no standalone server or merged hook map here. The
// root @sffmc/memory plugin calls `loadExtraConfig` once and then registers
// the features as internal functions; it owns the single `context` and
// `execute.after` callbacks so ordering is deterministic inside one plugin.

import { loadConfig, createLogger } from "@sffmc/utilities";
import { homedir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { createCheckpointTool } from "./checkpoint";
import { createJudgeTool, DEFAULT_RUBRIC } from "./judge";
import { createDreamTool } from "./dream";
import type { MemoryContext } from "./checkpoint/types.ts";

const log = createLogger("extra");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface ExtraConfig {
  checkpoint: boolean;
  judge: boolean;
  dream: boolean;
  dream_threshold: number;
  dream_interval_hours: number;
  judge_model: string;
  judge_rubric: string;
  judge_auto: boolean;
  checkpoint_dir: string;
    /** max checkpoint file size — max checkpoint file size in bytes (default 10 MiB). */
  checkpoint_max_file_size: number;
  /** max restored messages — max messages restored from a single checkpoint (default 50). */
  checkpoint_max_restored_messages: number;
    // the v0.14.x hardcode migration plan (file not in git; see CHANGELOG.md v0.14.5) §2.3
  /** buffer flush threshold — buffer flush threshold (tool calls buffered before disk flush). */
  checkpoint_flush_threshold: number;
  /** periodic flush interval — periodic flush interval in ms. */
  checkpoint_flush_interval_ms: number;
  /** max in-memory session buffers — max in-memory session buffers (LRU eviction when exceeded). */
  checkpoint_max_buffered_sessions: number;
  /** Jaccard dedup threshold — Jaccard dedup threshold for dream (default 0.9). */
  dream_dedup_threshold: number;
  /** Jaccard cluster threshold — Jaccard cluster threshold for dream (default 0.3). */
  dream_cluster_threshold: number;
  /** dream max entries — max entries processed per dream cycle (default 5000). */
  dream_max_entries: number;
  /** dream archive path — JSONL path for archived dream entries. Empty string means
   *  "use the homedir default" (`~/.local/share/sffmc/extra/dream-archive.jsonl`). */
  dream_archive_path: string;
  /** dream snippet length — max characters per entry in the concatenated dream summary
   *  (also used by `nameClusterViaLLM`). Recommended range: 20 ≤ x ≤ 1000. */
  dream_snippet_length: number;
  /** dream LLM snippet length — max characters per entry in the LLM summarization prompt.
   *  Recommended range: 50 ≤ x ≤ 4000. */
  dream_llm_snippet_length: number;
  /** judge prompt — max candidates per judge call. Validated to the 2-20 range. */
  judge_max_candidates: number;
}

const defaultConfig: ExtraConfig = {
  checkpoint: false,
  judge: false,
  dream: false,
  dream_threshold: 50,
  dream_interval_hours: 24,
  judge_model: "",
  judge_rubric: DEFAULT_RUBRIC,
  judge_auto: false,
  checkpoint_dir: "", // resolved at registration time if empty
  // Defaults match the prior hardcoded values — behavior unchanged.
  checkpoint_max_file_size: 10 * 1024 * 1024, // max checkpoint file size: 10 MiB
  checkpoint_max_restored_messages: 50,        // max restored messages
  checkpoint_flush_threshold: 50,              // buffer flush threshold
  checkpoint_flush_interval_ms: 5_000,         // periodic flush interval
  checkpoint_max_buffered_sessions: 50,        // max in-memory session buffers
  dream_dedup_threshold: 0.9,                  // Jaccard dedup threshold
  dream_cluster_threshold: 0.3,                // Jaccard cluster threshold
  dream_max_entries: 5000,                     // dream max entries
  dream_archive_path: "",                      // dream archive path: empty → DEFAULT_ARCHIVE_PATH
  dream_snippet_length: 100,                   // dream snippet length
  dream_llm_snippet_length: 200,               // dream LLM snippet length
  judge_max_candidates: 8,                     // judge prompt
};

const DEFAULT_CHECKPOINT_DIR = join(
  homedir(),
  ".local",
  "share",
  "sffmc",
  "extra",
  "checkpoints",
);

/** Load the extra-feature config and apply safe plugin-option overrides.
 *
 *  Fresh per plugin instance: there is no module-level config cache, so two
 *  instances with different `ctx.options` cannot leak knobs into each other.
 *  Only explicitly listed keys are accepted, decoded with valibot. */
export async function loadExtraConfig(ctx: MemoryContext): Promise<ExtraConfig> {
  const options = ctx.options;
  const parsedConfigHome = v.safeParse(v.string(), options.configHome);
  const config = await loadConfig<ExtraConfig>(
    "extra",
    defaultConfig,
    parsedConfigHome.success ? { configHome: parsedConfigHome.output } : undefined,
  );

  return { ...config, ...applyExtraOverrides(options) };
}

const EXTRA_BOOLEAN_KEYS = [
  "checkpoint",
  "judge",
  "dream",
  "judge_auto",
] as const satisfies ReadonlyArray<keyof ExtraConfig>;
const EXTRA_STRING_KEYS = [
  "judge_model",
  "judge_rubric",
  "checkpoint_dir",
  "dream_archive_path",
] as const satisfies ReadonlyArray<keyof ExtraConfig>;
const EXTRA_NUMBER_KEYS = [
  "dream_threshold",
  "dream_interval_hours",
  "checkpoint_max_file_size",
  "checkpoint_max_restored_messages",
  "checkpoint_flush_threshold",
  "checkpoint_flush_interval_ms",
  "checkpoint_max_buffered_sessions",
  "dream_dedup_threshold",
  "dream_cluster_threshold",
  "dream_max_entries",
  "dream_snippet_length",
  "dream_llm_snippet_length",
  "judge_max_candidates",
] as const satisfies ReadonlyArray<keyof ExtraConfig>;

function applyExtraOverrides(
  options: MemoryContext["options"],
): Partial<ExtraConfig> {
  const overrides: Partial<ExtraConfig> = {};

  for (const key of EXTRA_BOOLEAN_KEYS) {
    const parsed = v.safeParse(v.boolean(), options[key]);
    if (parsed.success) overrides[key] = parsed.output;
  }
  for (const key of EXTRA_STRING_KEYS) {
    const parsed = v.safeParse(v.string(), options[key]);
    if (parsed.success) overrides[key] = parsed.output;
  }
  for (const key of EXTRA_NUMBER_KEYS) {
    const parsed = v.safeParse(v.number(), options[key]);
    if (parsed.success) overrides[key] = parsed.output;
  }

  return overrides;
}

// ---------------------------------------------------------------------------
// Internal registrations (owned by @sffmc/memory's single v2 setup)
// ---------------------------------------------------------------------------

export function registerCheckpoint(config: ExtraConfig) {
  const resolvedCheckpointDir = config.checkpoint_dir || DEFAULT_CHECKPOINT_DIR;
  log.info(
    `checkpoint: ${config.checkpoint ? "enabled" : "disabled"}`,
  );
  // Forward YAML-configurable limits to the checkpoint factory. Defaults
  // match the previous hardcoded values, so behavior is unchanged when no
  // YAML is present.
  return createCheckpointTool({
    enabled: config.checkpoint,
    dir: resolvedCheckpointDir,
    maxFileSize: config.checkpoint_max_file_size,
    maxRestoredMessages: config.checkpoint_max_restored_messages,
    flushThreshold: config.checkpoint_flush_threshold,
    flushIntervalMs: config.checkpoint_flush_interval_ms,
    maxBufferedSessions: config.checkpoint_max_buffered_sessions,
  });
}

export function registerJudge(ctx: MemoryContext, config: ExtraConfig) {
  log.info(
    `judge: ${config.judge ? "enabled" : "disabled"}`,
  );
  return createJudgeTool({
    enabled: config.judge,
    model: config.judge_model,
    rubric: config.judge_rubric,
    judge_auto: config.judge_auto,
    ctx,
    // The factory clamps to 2-20, so an out-of-range YAML will not crash.
    maxCandidates: config.judge_max_candidates,
  });
}

export function registerDream(ctx: MemoryContext, config: ExtraConfig) {
  log.info(
    `dream: ${config.dream ? "enabled" : "disabled"}`,
  );
  // Forward YAML-configurable thresholds/caps/paths/sizes to the dream
  // factory. Defaults match the previous hardcoded values, so behavior is
  // unchanged when no YAML is present. The factory falls back to
  // `DEFAULT_ARCHIVE_PATH` when `archivePath` is empty, and to the documented
  // constants (`DREAM_SNIPPET_LENGTH` = 100, `DREAM_LLM_SNIPPET_LENGTH` = 200)
  // when the snippet-length fields are omitted.
  return createDreamTool({
    enabled: config.dream,
    threshold: config.dream_threshold,
    intervalHours: config.dream_interval_hours,
    ctx,
    dedupThreshold: config.dream_dedup_threshold,
    clusterThreshold: config.dream_cluster_threshold,
    maxEntries: config.dream_max_entries,
    archivePath: config.dream_archive_path,
    snippetLength: config.dream_snippet_length,
    llmSnippetLength: config.dream_llm_snippet_length,
  });
}
