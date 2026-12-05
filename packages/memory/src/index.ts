// SPDX-License-Identifier: MIT
// @sffmc/memory — see ../../LICENSE
//
// Single v2 plugin entry for the memory composite: Memory + Context Recon,
// plus the opt-in checkpoint / judge / dream extras.
//
// v2: one `Plugin.define`, one id, no merged hook map. Each sub-feature
// exports an internal registration function. The root owns one `context`
// callback and one `execute.after` callback so the required ordering is
// explicit rather than dependent on the host:
//   context:       checkpoint restore → memory recon → judge
//   execute.after: checkpoint buffer → dream trigger
// One `tool.transform` callback adds extra_checkpoint, extra_judge, extra_dream
// in that order. All hook/transform registrations are awaited and their
// `Registration`s disposed before resources close on teardown.

import { Plugin } from "@opencode/plugin";
import type { SffmcPlugin } from "@sffmc/utilities";
import { loadConfig } from "@sffmc/utilities";

import {
  loadMemoryConfig,
  registerMemory,
  defaultConfig as memoryDefaultConfig,
  type MemoryConfig,
  type MemoryRegistration,
} from "./plugin.ts";
import {
  loadExtraConfig,
  registerCheckpoint,
  registerJudge,
  registerDream,
} from "./extra/index.ts";

export const id = "@sffmc/memory";

type Registration = { dispose: () => Promise<void> };

export const plugin = Plugin.define({
  id,
  async setup(ctx) {
    const controller = new AbortController();
    const registrations: Registration[] = [];

    let memory: MemoryRegistration | undefined;
    let checkpoint: ReturnType<typeof registerCheckpoint> | undefined;
    let judge: ReturnType<typeof registerJudge> | undefined;
    let dream: ReturnType<typeof registerDream> | undefined;

    async function cleanup(): Promise<void> {
      // Hooks/transform first: no event should arrive while resources close.
      for (let i = registrations.length - 1; i >= 0; i--) {
        try {
          await registrations[i].dispose();
        } catch {
          // Disposal is best-effort; continue with the rest.
        }
      }
      registrations.length = 0;

      // Resource cleanup is best-effort and ordered: flush checkpoints while
      // the store is open, then stop the watcher/DB, then dream.
      try {
        await checkpoint?.cleanup();
      } catch {
        // continue
      }
      try {
        await memory?.cleanup();
      } catch {
        // continue
      }
      try {
        await dream?.cleanup();
      } catch {
        // continue
      }
    }

    try {
      const [memoryConfig, extraConfig] = await Promise.all([
        loadMemoryConfig(ctx),
        loadExtraConfig(ctx),
      ]);

      // Registration order is the feature order. Factories are created here;
      // the single context/after callbacks below invoke them explicitly.
      checkpoint = registerCheckpoint(extraConfig);
      memory = await registerMemory(ctx, memoryConfig, controller.signal);
      dream = registerDream(ctx, extraConfig);
      judge = registerJudge(ctx, extraConfig);

      const checkpointHandlers = checkpoint.hooks;
      const dreamHandlers = dream.hooks;
      const judgeHandlers = judge.hooks;

      registrations.push(
        await ctx.session.hook("context", async (event) => {
          // Checkpoint restore must run before recon reads the tail, and the
          // judge must see the same final message list.
          await checkpointHandlers.context?.(event);
          await memory?.context(event);
          await judgeHandlers.context?.(event);
        }),
      );

      registrations.push(
        await ctx.tool.hook("execute.after", async (event) => {
          await checkpointHandlers["execute.after"]?.(event);
          await dreamHandlers["execute.after"]?.(event);
        }),
      );

      registrations.push(
        await ctx.tool.transform((editor) => {
          if (checkpoint) {
            editor.add({ name: "extra_checkpoint", ...checkpoint.tool });
          }
          if (judge) {
            editor.add({ name: "extra_judge", ...judge.tool });
          }
          if (dream) {
            editor.add({ name: "extra_dream", ...dream.tool });
          }
        }),
      );
    } catch (error) {
      // Partial setup: stop background loops and release whatever already
      // started before rethrowing to the host.
      controller.abort();
      await cleanup();
      throw error;
    }

    return async () => {
      controller.abort();
      await cleanup();
    };
  },
} satisfies SffmcPlugin);

// ---------------------------------------------------------------------------
// Exported so callers (other plugins, tests, tooling) can read the active
// value without bootstrapping a full plugin instance. Internally the plugin
// loads the same config into state.config during setup.
// ---------------------------------------------------------------------------

/** Lazy config cache so repeated getter calls don't re-read the YAML. */
let _memoryConfigPromise: Promise<MemoryConfig> | null = null;

function ensureMemoryConfig(configHome?: string): Promise<MemoryConfig> {
  if (!_memoryConfigPromise) {
    _memoryConfigPromise = loadConfig<MemoryConfig>(
      "memory",
      memoryDefaultConfig,
      configHome ? { configHome } : undefined,
    );
  }
  return _memoryConfigPromise;
}

/** schema journal validation — max memories to include in recon injection (default 20). */
export async function getMemoryReconTopN(configHome?: string): Promise<number> {
  const cfg = await ensureMemoryConfig(configHome);
  return cfg.reconTopN;
}

/** chokidar awaitWriteFinish.stabilityThreshold — chokidar awaitWriteFinish.stabilityThreshold in ms (default 300). */
export async function getWatchStabilityMs(configHome?: string): Promise<number> {
  const cfg = await ensureMemoryConfig(configHome);
  return cfg.watchStabilityMs;
}

/** chokidar awaitWriteFinish.pollInterval — chokidar awaitWriteFinish.pollInterval in ms (default 100). */
export async function getWatchPollIntervalMs(configHome?: string): Promise<number> {
  const cfg = await ensureMemoryConfig(configHome);
  return cfg.watchPollIntervalMs;
}

/** Test helper — reset the lazy cache so the next getter call reloads the
 *  YAML. Not part of the public API; tests reach it via the Symbol registry
 *  in `@sffmc/memory.__resetMemoryConfig`. */
export function __resetMemoryConfig(): void {
  _memoryConfigPromise = null;
}

export default plugin;
