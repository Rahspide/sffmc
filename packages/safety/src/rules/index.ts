import {
  loadRules,
  watchRules,
  parseRules,
  isPanicMode,
  compileRules,
  type Rules,
  type CompiledRule,
} from "./rules";
import { evaluate, canonicalToolName, type ToolArgs } from "./gate";
import { createLogger, configHome } from "@sffmc/utilities";
import { existsSync } from "fs";
import { resolve } from "path";
import * as v from "valibot";
import { DEFAULT_RULES_YAML } from "./default-rules";
import type { SafetyContext, ToolInput } from "../tool-result";

const log = createLogger("rules");

const PANIC_MESSAGE =
  "[Rules] PANIC MODE: all tool calls denied. Fix ~/.config/SFFMC/rules.yaml syntax.";

interface PluginState {
  rules: CompiledRule[];
  watcher: { stop: () => void } | null;
}

/**
 * Register the YAML safety gate.
 *
 * Returns the watcher cleanup: the composite entry calls it on teardown.
 * `tool.execute.before` is authoritative and throws on deny/ask rejection.
 * `permission.evaluate` is a second line of defence that never loosens an
 * incoming effect.
 */
export async function registerRules(ctx: SafetyContext): Promise<() => void> {
  // configHome() already returns ~/.config/SFFMC; do not repeat the namespace.
  const configPath = resolve(configHome(), "rules.yaml");
  const projectRoot = ctx.location.directory;

  const initialRules = loadRulesWithFallback(configPath);

  // Pre-compile regex patterns once (and drop/flag unsafe rules).
  const { rules: compiled } = compileRules(initialRules);

  const state: PluginState = {
    rules: compiled,
    watcher: null,
  };

  // Correlate a tool call with the permission evaluation it causes.
  // Keyed by sessionID+messageID+callID; cleared on execute.after and on
  // cleanup so denied calls do not leak forever.
  const capturedCalls = new Map<
    string,
    { tool: string; input: ToolArgs | undefined }
  >();

  try {
    state.watcher = watchRules(configPath, (newRules: Rules) => {
      const { rules: recompiled } = compileRules(newRules);
      state.rules = recompiled;
    });
  } catch (e) {
    log.warn({ err: e, configPath }, "rules: watcher failed to start — using static rules only")
  }

  try {
    await ctx.tool.hook("execute.before", async (event) => {
      const key = callKey(event.sessionID, event.messageID, event.id);
      const args = toToolArgs(event.input);
      capturedCalls.set(key, { tool: event.tool, input: args });

      if (isPanicMode()) {
        capturedCalls.delete(key);
        throw new Error(PANIC_MESSAGE);
      }

      const result = evaluate(state.rules, event.tool, args, projectRoot);

      if (result.action === "deny") {
        capturedCalls.delete(key);
        throw new Error(`[Rules] DENIED: ${result.reason}`);
      }

      if (result.action === "ask") {
        // The v2 way to require confirmation: evaluate permissions with the
        // actual tool action/resources and the real call source. A rejection
        // propagates and aborts the tool call.
        try {
          await ctx.permission.assert({
            sessionID: event.sessionID,
            agent: event.agent,
            action: event.tool,
            resources: deriveResources(args),
            source: {
              type: "tool",
              messageID: event.messageID,
              id: event.id,
            },
          });
        } catch (error) {
          capturedCalls.delete(key);
          throw error;
        }
      }
    });

    await ctx.tool.hook("execute.after", (event) => {
      capturedCalls.delete(callKey(event.sessionID, event.messageID, event.id));
    });

    await ctx.permission.hook("evaluate", (event) => {
      if (isPanicMode()) {
        event.effect = "deny";
        event.message = PANIC_MESSAGE;
        return;
      }

      if (event.source?.type === "tool") {
        const key = callKey(
          event.sessionID,
          event.source.messageID,
          event.source.id,
        );
        const captured = capturedCalls.get(key);
        if (captured) {
          // The tool call is authoritative: re-evaluate its actual tool and
          // args. A captured-tool allow must not authorize a different
          // incoming action (no resources→command/path guessing). Deny/ask
          // rules are symmetric across the native `shell`/`bash` alias, but
          // allow rules are exact-name, so when the incoming action differs
          // literally while sharing the canonical native command tool,
          // evaluate the rules again under the action name with the same
          // inspected input. Any other differing action stays conservative.
          const verdict = evaluate(
            state.rules,
            captured.tool,
            captured.input,
            projectRoot,
          );
          tighten(event, verdict.action, verdict.reason);
          if (event.action !== captured.tool) {
            if (
              canonicalToolName(event.action) ===
              canonicalToolName(captured.tool)
            ) {
              const aliasedVerdict = evaluate(
                state.rules,
                event.action,
                captured.input,
                projectRoot,
              );
              tighten(event, aliasedVerdict.action, aliasedVerdict.reason);
            } else {
              applyUncorrelated(event, event.action, state.rules);
            }
          }
          return;
        }
      }

      // Uncorrelated permission event: event.action names the action, but
      // event.resources are NOT interpreted as a raw bash command or path.
      // Apply exact action-named tool-only rules. A restrictive command/path
      // predicate cannot be inspected here, so it fails closed; unrelated
      // actions are untouched.
      applyUncorrelated(event, event.action, state.rules);
    });
  } catch (error) {
    state.watcher?.stop();
    capturedCalls.clear();
    throw error;
  }

  return () => {
    state.watcher?.stop();
    capturedCalls.clear();
  };
}

type PermissionEffectEvent = {
  effect: "allow" | "deny" | "ask";
  message?: string;
};

/** Tighten an incoming effect. Never promotes deny/ask to allow. */
function tighten(
  event: PermissionEffectEvent,
  action: "allow" | "deny" | "ask",
  reason: string,
): void {
  if (action === "deny") {
    event.effect = "deny";
    event.message = reason;
    return;
  }
  if (action === "ask" && event.effect === "allow") {
    event.effect = "ask";
    event.message = reason;
  }
  // action === "allow": leave the incoming effect untouched.
}

function applyUncorrelated(
  event: PermissionEffectEvent,
  action: string,
  rules: CompiledRule[],
): void {
  if (action.length === 0) return;

  const canonicalAction = canonicalToolName(action);
  for (const rule of rules) {
    // Restrictive rules are symmetric across `shell`/`bash`; allow rules stay
    // exact-name so an allow for the alias cannot shadow a restrictive rule
    // for the incoming action.
    if (
      canonicalToolName(rule.match.tool) !== canonicalAction ||
      (rule.action === "allow" && rule.match.tool !== action)
    )
      continue;

    if (rule.invalid) {
      event.effect = "deny";
      event.message = `[Rules] malformed rule for "${action}" (${rule.invalid}) — failing closed`;
      return;
    }

    if (rule.commandMatch || rule.match.path_outside) {
      if (rule.action === "allow") continue;
      event.effect = "deny";
      event.message = `[Rules] insufficient context for "${action}": ${rule.commandMatch ? "command" : "path"} cannot be inspected in a permission event — failing closed`;
      return;
    }

    tighten(event, rule.action, `[Rules] ${rule.action}: "${action}"`);
    return;
  }
}

function callKey(sessionID: string, messageID: string, callID: string): string {
  return `${sessionID}::${messageID}::${callID}`;
}

/** Tool input is arbitrary JSON on the SDK contract. The gate only reads
 *  documented keys, so this is a named-domain boundary assertion rather
 *  than a blanket escape hatch. */
function toToolArgs(input: ToolInput): ToolArgs | undefined {
  if (!v.is(v.object({}), input) || Array.isArray(input)) {
    return undefined;
  }
  // SAFETY: the valibot guard above established a plain object; the gate
  // reads only the documented optional keys of ToolArgs.
  return input as ToolArgs;
}

/** Resources handed to permission.assert, derived only from inspected args. */
function deriveResources(args: ToolArgs | undefined): string[] {
  if (!args) return [];
  const resources: string[] = [];
  const keys: (keyof ToolArgs)[] = [
    "command",
    "filePath",
    "path",
    "paths",
    "from",
    "to",
    "workdir",
  ];
  for (const key of keys) {
    const value = args[key];
    if (v.is(v.string(), value)) {
      resources.push(value);
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (v.is(v.string(), item)) resources.push(item);
      }
    }
  }
  return resources;
}

/** Load rules from disk. Built-in defaults are used only when the config file
 *  is missing (a valid, expected state). An existing file that cannot be read
 *  or parsed keeps panic mode set and yields an empty rule set, so the gate
 *  denies everything; a later successful watcher reload clears panic. */
function loadRulesWithFallback(configPath: string): Rules {
  try {
    const fromDisk = loadRules(configPath);
    if (fromDisk.rules.length === 0 && !existsSync(configPath)) {
      return parseRules(DEFAULT_RULES_YAML);
    }
    return fromDisk;
  } catch (e) {
    log.warn(
      { err: e, configPath },
      "rules: existing config invalid/unreadable — panic mode retained, no rules active",
    )
    // Do not parse defaults here: a successful parse would clear panic and
    // turn a broken existing config into fail-open.
    return { version: 1, rules: [] };
  }
}
