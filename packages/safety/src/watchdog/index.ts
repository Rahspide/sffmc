import { FailureCounter } from "./counter";
import { buildPromotionFragment } from "./promote";
import { buildRecoveryVerdict } from "./verdict";
import {
  MAX_PATTERN,
  createLogger,
  loadConfig,
  SESSION_CREATED,
} from "@sffmc/utilities";
import {
  classifyError,
  completedErrorType,
  type SafetyContext,
} from "../tool-result";
import * as v from "valibot";

const log = createLogger("watchdog");

interface WatchdogConfig {
  threshold: number;
  rolling_window: number;
  promote_model: string | null;
  error_class_filter: string[];
  log_failures: boolean;
  /** How many recent failures to include in the promotion fragment injected
   *  into the session context when a tool gets stuck. Defaults to 5. */
  recentFailuresLimit: number;
}

export const defaultConfig: WatchdogConfig = {
  threshold: 3,
  rolling_window: 10,
  promote_model: null,
  error_class_filter: ["fetch_429", "playwright_timeout", "EAGAIN"],
  log_failures: true,
  recentFailuresLimit: 5,
};

interface PluginState {
  counter: FailureCounter;
  promotedSessions: Set<string>;
  recoveringTools: Map<string, { errorType: string; attempts: number }>;
}

function isFiltered(errorType: string, filter: string[]): boolean {
  return filter.some((f) => errorType.toLowerCase().includes(f.toLowerCase()));
}

function recoveryKey(sessionID: string, tool: string): string {
  return `${sessionID}::${tool}`;
}

/** Drop recovery state for one session only; other sessions keep theirs. */
function clearRecoveringToolsForSession(
  recoveringTools: Map<string, { errorType: string; attempts: number }>,
  sessionID: string,
): void {
  const prefix = `${sessionID}::`;
  for (const key of recoveringTools.keys()) {
    if (key.startsWith(prefix)) recoveringTools.delete(key);
  }
}

export async function registerWatchdog(
  ctx: SafetyContext,
  signal: AbortSignal,
): Promise<void> {
  const config = await loadConfig<WatchdogConfig>("watchdog", defaultConfig);
  const state: PluginState = {
    counter: new FailureCounter(config.threshold, config.rolling_window),
    promotedSessions: new Set(),
    recoveringTools: new Map(),
  };

  // 3-tier fallback: explicit watchdog.yaml override → plugin options →
  // visible "(default)" marker so an unset chain is not logged as empty.
  const model =
    config.promote_model || String(ctx.options?.model ?? "") || "(default)";

  if (config.log_failures) {
    log.warn(`loaded, threshold=${config.threshold}, model=${model}`);
  }

  await ctx.tool.hook("execute.after", (event) => {
    const { tool, sessionID } = event;

    if (event.status === "error") {
      // A status:error event is a failure even when the message is opaque.
      const errorType = classifyError(event.error);
      if (isFiltered(errorType, config.error_class_filter)) return;
      handlePromotion(
        sessionID,
        tool,
        errorType,
        state.counter,
        state.promotedSessions,
        state.recoveringTools,
        config.threshold,
        config.log_failures,
      );
      return;
    }

    const errorType = completedErrorType(event.result);

    if (errorType === null) {
      const recovery = state.recoveringTools.get(
        recoveryKey(sessionID, tool),
      );
      if (recovery) {
        const verdict = buildRecoveryVerdict(
          tool,
          recovery.errorType,
          recovery.attempts,
        );
        const result = event.result;
        if (v.is(v.string(), result.output)) {
          event.result = { ...result, output: `${verdict}\n${result.output}` };
        } else if (v.is(v.string(), result.content)) {
          event.result = { ...result, content: `${verdict}\n${result.content}` };
        } else if (Array.isArray(result.content)) {
          let injected = false;
          const content = result.content.map((block) => {
            if (!injected && block.type === "text" && v.is(v.string(), block.text)) {
              injected = true;
              return { ...block, text: `${verdict}\n${block.text}` };
            }
            return block;
          });
          if (injected) event.result = { ...result, content };
        }
        state.recoveringTools.delete(recoveryKey(sessionID, tool));
      }
      state.counter.recordSuccess(tool, sessionID);
      return;
    }

    if (isFiltered(errorType, config.error_class_filter)) return;

    handlePromotion(
      sessionID,
      tool,
      errorType,
      state.counter,
      state.promotedSessions,
      state.recoveringTools,
      config.threshold,
      config.log_failures,
    );
  });

  // Former experimental.chat.system.transform: append the one-shot promotion
  // fragment to the session context.
  await ctx.session.hook("context", (event) => {
    const sid = String(event.sessionID);
    if (!state.promotedSessions.has(sid)) return;

    const recent = state.counter.getRecentFailures(
      sid,
      config.recentFailuresLimit,
    );
    if (recent.length === 0) return;

    const last = recent[recent.length - 1];
    event.system.push({
      type: "text",
      text: buildPromotionFragment(
        last.tool,
        last.errorType,
        config.threshold,
        model,
      ),
    });
    state.promotedSessions.delete(sid);
  });

  // Former command.execute.before observed /max but never owned it. OpenCode
  // owns command dispatch; this hook only sees admitted prompt text, so a
  // /max command that never becomes prompt.text will not reach us. Neither
  // this composite nor @sffmc/cognition registers /max: both only observed
  // the v1 command.before, and the v2 command→prompt dispatch path is
  // unverified across packages.
  await ctx.session.hook("prompt", (event) => {
    if (!MAX_PATTERN.test(event.prompt.text.trim())) return;
    const sid = String(event.sessionID);
    state.counter.resetSession(sid);
    state.promotedSessions.delete(sid);
    clearRecoveringToolsForSession(state.recoveringTools, sid);
    if (config.log_failures) {
      log.warn(`/max observed in admitted prompt: counters reset for session ${sid}`);
    }
  });

  // Lifecycle loop runs in the background; a rejection must not escape setup.
  void observeSessionCreated(ctx, signal, state, config);
}

async function observeSessionCreated(
  ctx: SafetyContext,
  signal: AbortSignal,
  state: PluginState,
  config: WatchdogConfig,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: [SESSION_CREATED] as const,
      signal,
    })) {
      if (event.type !== SESSION_CREATED) continue;
      const sid = String(event.data.sessionID);
      state.counter.resetSession(sid);
      state.promotedSessions.delete(sid);
      clearRecoveringToolsForSession(state.recoveringTools, sid);
      if (config.log_failures) log.warn(`session created: counters reset for ${sid}`);
    }
  } catch (error) {
    if (!signal.aborted) {
      log.warn(`session.created subscription ended: ${String(error)}`);
    }
  }
}

function handlePromotion(
  sessionID: string,
  tool: string,
  errorType: string,
  counter: FailureCounter,
  promotedSessions: Set<string>,
  recoveringTools: Map<string, { errorType: string; attempts: number }>,
  threshold: number,
  logFailures: boolean,
): void {
  counter.recordFailure(tool, errorType, sessionID);
  if (logFailures) {
    log.warn(`failure: ${tool}:${errorType} (session ${sessionID})`);
  }
  if (counter.shouldPromote(tool, errorType, sessionID)) {
    promotedSessions.add(sessionID);
    recoveringTools.set(recoveryKey(sessionID, tool), {
      errorType,
      attempts: threshold,
    });
  }
}
