// SPDX-License-Identifier: MIT
// @sffmc/safety — see ../../LICENSE
//
// Auto-Max: watches tool failures and triggers Max Mode after a configurable
// threshold of consecutive same-tool errors. Mirrors the watchdog pattern but
// auto-resolves to Max Mode generation instead of single-tool retry, and
// re-arms on the /max escape hatch.

import {
  createSessionState,
  recordFailure,
  recordSuccess,
  shouldTriggerMaxMode,
  markTriggered,
  resetSession,
  type AutoMaxConfig,
} from "./coordinator";
import {
  MAX_PATTERN,
  loadConfig,
  createLogger,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_CANDIDATE_COUNT,
  SESSION_CREATED,
} from "@sffmc/utilities";
import {
  classifyError,
  completedErrorType,
  type SafetyContext,
} from "../tool-result";

const log = createLogger("auto-max");

const defaultConfig: AutoMaxConfig = {
  enabled: true,
  dryRun: false,
  watchdogThreshold: DEFAULT_FAILURE_THRESHOLD,
  maxModeConfig: {
    n: DEFAULT_CANDIDATE_COUNT,
    judgeModel: "",
  },
  costCapPerSession: 1,
};

interface AutoMaxTrigger {
  tool: string;
  errorType: string;
  failCount: number;
  sessionID: string;
  maxConfig: AutoMaxConfig["maxModeConfig"];
}

interface PluginState {
  sessions: Map<string, ReturnType<typeof createSessionState>>;
  /** Pending one-shot escalation fragment per session. Consumed (and
   *  deleted) by the session context hook when it fires for that session. */
  pendingTriggers: Map<string, AutoMaxTrigger>;
}

function getOrCreateSession(state: PluginState, sessionID: string) {
  let session = state.sessions.get(sessionID);
  if (!session) {
    session = createSessionState();
    state.sessions.set(sessionID, session);
  }
  return session;
}

export async function registerAutoMax(
  ctx: SafetyContext,
  signal: AbortSignal,
): Promise<void> {
  const config = await loadConfig<AutoMaxConfig>("auto-max", defaultConfig);
  const state: PluginState = {
    sessions: new Map(),
    pendingTriggers: new Map(),
  };

  if (config.enabled) {
    log.warn(
      `loaded, threshold=${config.watchdogThreshold}, cap=${config.costCapPerSession}/session`,
    );
  } else {
    log.warn("loaded, DISABLED via config");
  }

  await ctx.tool.hook("execute.after", (event) => {
    if (!config.enabled) return;

    const { tool, sessionID } = event;

    if (event.status === "error") {
      // A status:error event is a failure even when the message is opaque.
      handleTrigger(state, config, tool, classifyError(event.error), sessionID);
      return;
    }

    const errorType = completedErrorType(event.result);
    if (errorType === null) {
      recordSuccess(getOrCreateSession(state, sessionID), tool);
      return;
    }
    handleTrigger(state, config, tool, errorType, sessionID);
  });

  // Former command.execute.before observed /max but never owned dispatch.
  // Only admitted prompt text is visible here; a /max command that never
  // becomes prompt.text will not reach us, and cognition has the same gap.
  // Reset the targeted session only.
  await ctx.session.hook("prompt", (event) => {
    if (!config.enabled) return;
    const maxMatch = MAX_PATTERN.exec(event.prompt.text.trim());
    if (!maxMatch) return;

    const targetSessionID = maxMatch[2] || String(event.sessionID);
    const session = getOrCreateSession(state, targetSessionID);
    resetSession(session);
    session.maxCallsThisSession = 0;
    state.pendingTriggers.delete(targetSessionID);
    log.warn(`/max observed in admitted prompt: counters reset for session ${targetSessionID}`);
  });

  // Former experimental.chat.system.transform: one-shot escalation fragment.
  await ctx.session.hook("context", (event) => {
    const sessionID = String(event.sessionID);
    const trigger = state.pendingTriggers.get(sessionID);
    if (!trigger) return;

    event.system.push({
      type: "text",
      text: [
        `⚡ AUTO-MAX TRIGGERED: \`${trigger.tool}:${trigger.errorType}\` failed ${trigger.failCount} consecutive times.`,
        `Max Mode escalation is requested: consider generating parallel candidate solutions to break the loop.`,
      ].join("\n"),
    });
    state.pendingTriggers.delete(sessionID);
  });

  // Lifecycle loop runs in the background; a rejection must not escape setup.
  void observeSessionCreated(ctx, signal, state);
}

async function observeSessionCreated(
  ctx: SafetyContext,
  signal: AbortSignal,
  state: PluginState,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: [SESSION_CREATED] as const,
      signal,
    })) {
      if (event.type !== SESSION_CREATED) continue;
      const sessionID = String(event.data.sessionID);
      // Delete + recreate gives a true clean slate per session: fresh
      // failCount, triggered, and maxCallsThisSession (cap re-arms too).
      // Drop any pending escalation too, or a stale trigger could be
      // injected after the session was reset.
      state.sessions.delete(sessionID);
      state.pendingTriggers.delete(sessionID);
      getOrCreateSession(state, sessionID);
    }
  } catch (error) {
    if (!signal.aborted) {
      log.warn(`session.created subscription ended: ${String(error)}`);
    }
  }
}

function handleTrigger(
  state: PluginState,
  config: AutoMaxConfig,
  tool: string,
  errorType: string,
  sessionID: string,
): void {
  const session = getOrCreateSession(state, sessionID);
  recordFailure(session, tool, errorType);
  // Used by both the dryRun and cap-blocked log paths below.
  const toolErrorKey = `${tool}::${errorType}`;
  const failCount = session.failCount.get(toolErrorKey) ?? 0;

  if (shouldTriggerMaxMode(session, tool, errorType, config)) {
    if (config.dryRun) {
      log.warn(
        `dryRun=true: would trigger max-mode for session=${sessionID} (failures=${failCount}, threshold=${config.watchdogThreshold})`,
      );
      return;
    }

    markTriggered(session);

    log.warn(
      `TRIGGERED: ${tool}:${errorType} failed ${config.watchdogThreshold}x in session ${sessionID}\n` +
        `→ Max Mode requested: recommend generating ${config.maxModeConfig.n} candidates`,
    );

    state.pendingTriggers.set(sessionID, {
      tool,
      errorType,
      failCount: config.watchdogThreshold,
      sessionID,
      maxConfig: config.maxModeConfig,
    });
    return;
  }

  // Cap-blocked path: shouldTriggerMaxMode returned false because the
  // session already hit costCapPerSession. Log it explicitly so the cap is
  // observable instead of looking like a silent failure.
  if (session.maxCallsThisSession >= config.costCapPerSession) {
    log.warn(
      `cap reached (${session.maxCallsThisSession}/${config.costCapPerSession}): skipping trigger for ${tool}:${errorType} (failures=${failCount}) in session ${sessionID}`,
    );
  }
}
