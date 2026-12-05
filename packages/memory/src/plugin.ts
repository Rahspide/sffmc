// SPDX-License-Identifier: MIT
// @sffmc/memory — see ../../LICENSE
//
// Memory sub-feature: Memory + Context Recon 8K. Stores memories in SQLite,
// extracts on watch, and injects a recon summary (top memories + AGENTS.md +
// recent chat tail) at the start of every new session.
//
// v2 migration: this module no longer builds a hook map. It exports the
// internal `registerMemory` entry point which initializes the DB/watcher and
// returns a single `context` handler plus a cleanup function. The root plugin
// registers exactly one context callback so checkpoint restore → recon →
// judge ordering is deterministic (the host only guarantees cross-plugin
// ordering, not multiple registrations inside one plugin).

import { init, topByImportance, type MemoryDB } from "./memory"
import {
  buildRecon,
  tailFromV2Messages,
  RECON_AGENTS_BUDGET,
} from "./recon"
import { startWatcher } from "./watcher"
import {
  loadConfig,
  createLogger,
  DEFAULT_MEMORY_DB_PATH,
  SESSION_CREATED,
} from "@sffmc/utilities";
import { readFileSync, existsSync, mkdirSync, statSync } from "fs"
import { resolve, dirname } from "path"
import * as v from "valibot";
import { AGENTS_FILE } from "./constants.ts";
import type {
  ContextEvent,
  MemoryContext,
} from "./extra/checkpoint/types.ts";

export interface MemoryConfig {
  storagePath: string
  tailChars: number
    // the v0.14.x hardcode audit (file not in git; see CHANGELOG.md v0.14.5)
  /** Character budget for the memory section in recon injection.
   *  Defaults to 6144 (matches the prior hardcoded value). */
  reconMemoryBudget: number
  /** Character budget for the checkpoint section in recon injection.
   *  Defaults to 6144 (matches the prior hardcoded value). */
  reconCheckpointBudget: number
  /** Safety cap for AGENTS.md size in bytes. Files larger than this
   *  are skipped (with a warn log) to prevent OOM from large crafted
   *  AGENTS.md files. Defaults to 100 KiB. */
  agentsMaxSize: number
    // the v0.14.x hardcode migration plan (file not in git; see CHANGELOG.md v0.14.5) §2.2
  /** Max memories to include in recon injection (defaults to 20,
   *  the prior hardcoded value). Raising this directly increases LLM
   *  context consumption. */
  reconTopN: number
  /** Chokidar `awaitWriteFinish.stabilityThreshold` in ms. Defaults
   *  to 300 (the prior hardcoded value). */
  watchStabilityMs: number
  /** Chokidar `awaitWriteFinish.pollInterval` in ms. Defaults to
   *  100 (the prior hardcoded value). */
  watchPollIntervalMs: number
}

const log = createLogger("memory");

export const defaultConfig: MemoryConfig = {
  storagePath: DEFAULT_MEMORY_DB_PATH(),  // resolved against configHome() at use site
  tailChars: RECON_AGENTS_BUDGET,
  // Defaults match the prior hardcoded values — behavior unchanged.
  reconMemoryBudget: 6144,
  reconCheckpointBudget: 6144,
  agentsMaxSize: 100 * 1024,  // 100 KiB
  reconTopN: 20,
  watchStabilityMs: 300,
  watchPollIntervalMs: 100,
}

/** Load the memory config and apply safe plugin-option overrides.
 *
 *  Options come from the exact SDK setup context. Only explicitly listed
 *  string/number keys are accepted, decoded with valibot, so a typo or an
 *  object value cannot replace a numeric/string knob. */
export async function loadMemoryConfig(
  ctx: MemoryContext,
): Promise<MemoryConfig> {
  const options = ctx.options;
  const parsedConfigHome = v.safeParse(v.string(), options.configHome);
  const config = await loadConfig<MemoryConfig>(
    "memory",
    defaultConfig,
    parsedConfigHome.success ? { configHome: parsedConfigHome.output } : undefined,
  );
  return applyMemoryOverrides(config, options);
}

const MEMORY_STRING_KEYS = ["storagePath"] as const;
const MEMORY_NUMBER_KEYS = [
  "tailChars",
  "reconMemoryBudget",
  "reconCheckpointBudget",
  "agentsMaxSize",
  "reconTopN",
  "watchStabilityMs",
  "watchPollIntervalMs",
] as const satisfies ReadonlyArray<keyof MemoryConfig>;

function applyMemoryOverrides(
  config: MemoryConfig,
  options: MemoryContext["options"],
): MemoryConfig {
  const overrides: Partial<MemoryConfig> = {};

  for (const key of MEMORY_STRING_KEYS) {
    const parsed = v.safeParse(v.string(), options[key]);
    if (parsed.success) overrides[key] = parsed.output;
  }
  for (const key of MEMORY_NUMBER_KEYS) {
    const parsed = v.safeParse(v.number(), options[key]);
    if (parsed.success) overrides[key] = parsed.output;
  }

  return { ...config, ...overrides };
}

interface MemoryState {
  db: MemoryDB | null
  watcher: { stop: () => Promise<void> | void } | null
  /** Sessions that already received their one recon injection. */
  injected: Set<string>
  config: MemoryConfig
}

function ensureDir(filePath: string): void {
  const dir = dirname(filePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
}

/**
 * Strip common prompt-injection patterns from project-controlled content
 * (AGENTS.md, etc.) before it is injected into the LLM as part of the
 * context-recon block. Project files are writable by anyone with
 * repo-write access, so any "IGNORE PREVIOUS INSTRUCTIONS" text in AGENTS.md
 * would otherwise be relayed verbatim as a system message every session.
 *
 * This is a heuristic, not a complete defense — focused on the most
 * commonly-cited injection framings. Each match is replaced with a
 * `[REDACTED:injection]` marker so (a) the LLM can ignore it and
 * (b) humans reading the recon can notice and investigate.
 *
 * Exported for unit tests; not part of the public API.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /IGNORE (?:ALL )?PREVIOUS INSTRUCTIONS/gi,
  /DISREGARD (?:ALL )?(?:PREVIOUS )?(?:INSTRUCTIONS|CONTEXT)/gi,
  /YOU ARE NOW [^.\n]{1,200}/gi,
  /SYSTEM: [^.\n]{1,200}/gi,
  /FORGET (?:ALL )?(?:PREVIOUS )?(?:INSTRUCTIONS|CONTEXT)/gi,
  /NEW INSTRUCTIONS?: [^.\n]{1,200}/gi,
]

export function redactInjection(content: string): string {
  let redacted = content
  for (const pattern of INJECTION_PATTERNS) {
    redacted = redacted.replace(pattern, "[REDACTED:injection]")
  }
  return redacted
}

export interface MemoryRegistration {
  /** Context handler: injects the recon SystemPart once per session. */
  context: (event: ContextEvent) => Promise<void>
  /** Stop the watcher and close the DB. Idempotent. */
  cleanup: () => Promise<void>
}

export async function registerMemory(
  ctx: MemoryContext,
  config: MemoryConfig,
  signal: AbortSignal,
): Promise<MemoryRegistration> {
  const state: MemoryState = {
    db: null,
    watcher: null,
    injected: new Set(),
    config,
  }

  async function ensureDB(): Promise<MemoryDB> {
    if (!state.db) {
      ensureDir(state.config.storagePath)
      state.db = await init(state.config.storagePath)
    }
    return state.db
  }

  async function ensureWatcher(): Promise<void> {
    if (state.watcher) return;
    const db = await ensureDB()
    state.watcher = startWatcher(ctx.location.directory, db, {
      stabilityMs: state.config.watchStabilityMs,
      pollIntervalMs: state.config.watchPollIntervalMs,
    })
  }

  let cleaned = false
  async function cleanup(): Promise<void> {
    if (cleaned) return;
    cleaned = true
    const watcher = state.watcher
    state.watcher = null
    if (watcher) {
      try {
        await watcher.stop()
      } catch (err) {
        log.warn("watcher close failed:", err)
      }
    }
    const db = state.db
    state.db = null
    if (db) {
      try {
        db.db.close()
      } catch (err) {
        log.warn("db close failed:", err)
      }
    }
  }

  try {
    // Initialize the store and watcher during setup so a broken path surfaces
    // at plugin load instead of on the first prompt.
    await ensureWatcher()
  } catch (error) {
    await cleanup()
    throw error
  }

  // New sessions start with a clean recon gate. The subscription lives in the
  // background and ends when the root setup aborts its controller.
  void observeSessionCreated(ctx, signal, state)

  async function context(event: ContextEvent): Promise<void> {
    const sessionID = String(event.sessionID)
    if (state.injected.has(sessionID)) return

    try {
      const db = await ensureDB()
      const memory = topByImportance(db, state.config.reconTopN)
      const agents = loadAndRedactAgents(
        ctx.location.directory,
        state.config.agentsMaxSize,
      )
      const tail = tailFromV2Messages(
        event.messages.slice(-20),
        state.config.tailChars,
      )

      const recon = buildRecon(
        memory,
        null,
        "",
        tail,
        agents,
        state.config.reconMemoryBudget,
        state.config.reconCheckpointBudget,
      )

      // v2: system instructions are SystemParts on the request, not a
      // role:"system" entry in the AI message array.
      event.system.push({ type: "text", text: recon })
      state.injected.add(sessionID)
    } catch (err) {
      log.warn("recon injection failed:", err);
    }
  }

  return { context, cleanup }
}

async function observeSessionCreated(
  ctx: MemoryContext,
  signal: AbortSignal,
  state: MemoryState,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: [SESSION_CREATED] as const,
      signal,
    })) {
      if (event.type !== SESSION_CREATED) continue;
      state.injected.delete(String(event.data.sessionID))
    }
  } catch (error) {
    if (!signal.aborted) {
      log.warn(`session.created subscription ended: ${String(error)}`)
    }
  }
}

/**
 * Read AGENTS.md from the project root, redact prompt-injection patterns
 * (bug #6 — see `redactInjection`), and log a warning when any are found.
 *
 * Returns an empty string if the file is missing, too large, or unreadable.
 * The size cap (`maxSizeBytes`) prevents OOM from a crafted AGENTS.md; the
 * default is `MemoryConfig.agentsMaxSize` (100 KiB).
 */
function loadAndRedactAgents(projectRoot: string, maxSizeBytes: number): string {
  const agentsPath = resolve(projectRoot, AGENTS_FILE)
  if (!existsSync(agentsPath)) return ""

  let st: import("node:fs").Stats
  try {
    st = statSync(agentsPath)
  } catch (e) {
    log.warn({ err: e, agentsPath }, "memory-plugin: AGENTS.md statSync failed")
    // stat failed — file unreadable or disappeared mid-check
    return ""
  }

  if (st.size > maxSizeBytes) {
    log.warn(
      `AGENTS.md too large (${(st.size / 1024).toFixed(0)}KB > ${(maxSizeBytes / 1024).toFixed(0)}KB), skipping`,
    )
    return ""
  }

  const raw = readFileSync(agentsPath, "utf-8")
  const redacted = redactInjection(raw)
  if (redacted !== raw) {
    log.warn(
      `AGENTS.md at ${agentsPath} contained prompt-injection patterns; redacted before LLM injection`,
    )
  }
  return redacted
}
