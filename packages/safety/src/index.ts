// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Single v2 plugin entry. Each sub-feature exports an internal registration
// function; only this file touches Plugin.define. Rules is registered first
// so its execute.before gate and captured-call map exist before any call.
// Auto-max registers before watchdog so both error classifiers see the
// original tool result: watchdog's recovery prefix mutates it only after
// auto-max has classified it. Log-whitelist runs last.
// One AbortController is shared by the watchdog/auto-max session-created
// loops and the log-whitelist text-ended observer.

import { Plugin } from "@opencode/plugin";
import type { SffmcPlugin } from "@sffmc/utilities";

import { registerRules } from "./rules/index.ts";
import { registerWatchdog } from "./watchdog/index.ts";
import { registerAutoMax } from "./auto-max/index.ts";
import { registerLogWhitelist } from "./log-whitelist/index.ts";

export const id = "@sffmc/safety";

export const plugin = Plugin.define({
  id,
  async setup(ctx) {
    const controller = new AbortController();
    let stopRules: (() => void) | undefined;

    try {
      stopRules = await registerRules(ctx);
      await registerAutoMax(ctx, controller.signal);
      await registerWatchdog(ctx, controller.signal);
      await registerLogWhitelist(ctx, controller.signal);
    } catch (error) {
      // Partial setup: stop the watcher and abort any background loops that
      // already started before rethrowing to the host.
      controller.abort();
      stopRules?.();
      throw error;
    }

    return () => {
      controller.abort();
      stopRules?.();
    };
  },
} satisfies SffmcPlugin);

export default plugin;
