// SPDX-License-Identifier: MIT
// @sffmc/cognition — see ../../LICENSE
//
// Max-mode v2 plugin entry: one `Plugin.define`, id `sffmc.cognition.max-mode`.
// The prompt hook and the single context hook live in `max-mode-hooks.ts`;
// this file only loads config, builds the per-instance state and hands both to
// the registration function.

import { Plugin } from "@opencode/plugin";
import type { SffmcPlugin } from "@sffmc/utilities";
import { createLogger, loadConfig } from "@sffmc/utilities";
import { createRestoreState } from "./restore";
import { defaultConfig, type MaxModeConfig, type PluginState } from "./max-mode-config";
import { redactInjectionInWinner } from "./max-mode-winner";
import { registerMaxMode } from "./max-mode-hooks";

const log = createLogger("max-mode");

export { defaultConfig, redactInjectionInWinner };
export { parseModelRef, type ModelRef } from "./model-ref";

export const id = "sffmc.cognition.max-mode";

export const plugin = Plugin.define({
  id,
  async setup(ctx) {
    const config = await loadConfig<MaxModeConfig>("max-mode", defaultConfig);
    const state: PluginState = {
      config,
      restore: createRestoreState(),
      maxUsedSessions: new Set(),
      pendingResults: new Map(),
    };

    if (config.dry_run) {
      log.warn("dry_run=true — Max Mode will only estimate costs");
    }
    if (config.candidate_temperature !== defaultConfig.candidate_temperature) {
      // The v2 endpoint takes no sampling options; keep the YAML key accepted
      // but tell the user it has no effect instead of failing silently.
      log.warn(
        `candidate_temperature=${config.candidate_temperature} has no effect in v2 — experimental.generate.text takes no sampling options`,
      );
    }

    return await registerMaxMode(ctx, state);
  },
} satisfies SffmcPlugin);

export default plugin;
