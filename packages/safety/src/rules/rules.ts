import { parse as parseYaml, Schema } from "yaml";
import { readFileSync, existsSync, statSync } from "fs";
import safeRegex from "safe-regex";
import * as v from "valibot";
import { createLogger, SAFE_REPETITION_LIMIT } from "@sffmc/utilities";

const log = createLogger("rules");

/** Valibot schema for a single rule entry as it appears in the
 *  parsed YAML body. The shape is `match` (with `tool` + optional
 *  `command_match` / `path_outside` / `phase`) and `action`. */
const RuleSchema = v.object({
  match: v.object({
    tool: v.string(),
    command_match: v.optional(v.string()),
    path_outside: v.optional(v.string()),
    phase: v.optional(v.picklist(["raw", "normalized"])),
  }),
  action: v.picklist(["allow", "deny", "ask"]),
});

/** Valibot schema for the parsed YAML body — the safety rules
 *  manifest. */
const ParsedRulesSchema = v.object({
  version: v.optional(v.number()),
  rules: v.array(RuleSchema),
});

export type Action = "allow" | "deny" | "ask";

// ReDoS guard for `command_match` patterns. Mirrors the redact-secrets
// approach (star-height ≤ 1, repetition limit 25 — sourced from
// `@sffmc/utilities/SAFE_REPETITION_LIMIT` for a single source of truth).
// A `false` return from `safe-regex` means the pattern is potentially
// catastrophic and must not be compiled (or evaluated against
// attacker-controlled bash input).

export interface RuleMatch {
  tool: string;
  command_match?: string;
  path_outside?: string;
  /**
   * Which form of the bash command this rule is tested against.
   *
   * - `normalized` (default): the command after `normalizeCommand()` —
   *   NFKC-folded, ANSI/null/line-continuation stripped. Use this when
   *   the rule cares about WHAT the shell will execute.
   * - `raw`: the command exactly as received. Use this when the rule
   *   cares about HOW the payload was encoded — e.g. distinguishing an
   *   ANSI-obfuscated `printf` (deny) from a NUL-obfuscated one (ask),
   *   which normalization erases by design.
   *
   * Raw-phase rules are still anchored (`anchoredTest`) on the raw
   * string, so obfuscation hidden in an argument does not fire them.
   */
  phase?: "raw" | "normalized";
}

export interface Rule {
  match: RuleMatch;
  action: Action;
}

export interface Rules {
  version: number;
  rules: Rule[];
}

/**
 * Rule with its regex pre-compiled. Built once at rule-load time by
 * `compileRules()` and reused on every tool-call evaluation — avoids the
 * per-call cost of `new RegExp(...)` and, more importantly, ensures unsafe
 * patterns never reach `regex.test()` (which would allow ReDoS via user YAML).
 */
export interface CompiledRule {
  match: RuleMatch;
  action: Action;
  commandMatch?: {
    /** Original pattern string from YAML — used in the `reason` message. */
    source: string;
    regex: RegExp;
    /** Matching phase — mirrored from `RuleMatch.phase` (default normalized). */
    phase?: "raw" | "normalized";
  };
  /** Set when a restrictive rule could not be compiled safely. The gate
   *  denies it instead of silently dropping it (fail closed). */
  invalid?: string;
}

/**
 * Pre-compile all rules. Patterns flagged as ReDoS-unsafe by `safe-regex`
 * (which also rejects patterns that fail to compile — its analyzer runs
 * `new RegExp` internally) are reported. Restrictive rules (deny/ask) are
 * kept with `invalid` set so the gate can fail closed; dropping them would
 * silently allow the call they were meant to block. Returns the compiled
 * subset plus the list of skipped entries so callers can surface them in
 * logs / health checks.
 */
export function compileRules(rawRules: Rules) {
  const rules: CompiledRule[] = [];
  const errors: string[] = [];
  for (const rule of rawRules.rules) {
    if (!rule.match.command_match) {
      rules.push({ match: rule.match, action: rule.action });
      continue;
    }
    const patternSource = rule.match.command_match;
    if (!safeRegex(patternSource, { limit: SAFE_REPETITION_LIMIT })) {
      const msg = `unsafe command_match (ReDoS) — rule skipped: /${patternSource}/`;
      log.warn(msg);
      errors.push(msg);
      if (rule.action !== "allow") {
        rules.push({
          match: rule.match,
          action: rule.action,
          invalid: "unsafe command_match",
        });
      }
      continue;
    }
    try {
      rules.push({
        match: rule.match,
        action: rule.action,
        commandMatch: {
          source: patternSource,
          regex: new RegExp(patternSource),
          phase: rule.match.phase === "raw" ? "raw" : "normalized",
        },
      });
    } catch (e) {
      const msg = `invalid command_match — rule skipped: /${patternSource}/ (${String(e)})`;
      log.warn(msg);
      errors.push(msg);
      if (rule.action !== "allow") {
        rules.push({
          match: rule.match,
          action: rule.action,
          invalid: "invalid command_match",
        });
      }
    }
  }
  return { rules, errors };
}

/** Shared mutable state — violates DLC "no shared state" contract.
 *  Consider refactoring to a RulesManager class in a future PR. */
let panicMode = false;

export function isPanicMode(): boolean {
  return panicMode;
}

/** Reset panic mode. Useful for tests and after manual rules reload. */
export function resetPanicMode(): void {
  panicMode = false;
}

export function loadRules(path: string): Rules {
  if (!existsSync(path)) {
    return { version: 1, rules: [] };
  }
  try {
    const raw = readFileSync(path, "utf-8");
    return parseRules(raw);
  } catch (e) {
    log.warn({ err: e, path }, "rules: loadRules failed — entering panic mode")
    panicMode = true;
    // Rethrow so the watcher can keep the last good rules instead of
    // replacing them with an empty list.
    throw e;
  }
}

export function watchRules(
  path: string,
  onChange: (rules: Rules) => void,
) {
  let lastMtime = existsSync(path) ? statSync(path).mtimeMs : 0;

  const interval = setInterval(() => {
    // Full stat/read/recompile transaction in one catch: a file replacement
    // between existsSync and statSync can throw, and a failed recompile must
    // retain the last good rules with panic set.
    try {
      if (!existsSync(path)) return;
      const mtime = statSync(path).mtimeMs;
      if (mtime <= lastMtime) return;
      lastMtime = mtime;
      const rules = loadRules(path);
      // Successful parse clears panic inside parseRules() and replaces
      // the active rule set.
      onChange(rules);
    } catch (e) {
      panicMode = true;
      log.warn({ err: e, path }, "rules: watchRules reload failed — retaining last good rules")
    }
  }, 1000);

  return { stop: () => clearInterval(interval) };
}

export function parseRules(yaml: string): Rules {
  try {
    // SAFETY: validated by Valibot ParsedRulesSchema on the next line
    const parsed = v.parse(
      ParsedRulesSchema,
      parseYaml(yaml, { schema: Schema.JSON }),
    );
    if (parsed.rules.length === 0 && !Array.isArray(parsed.rules)) {
      throw new Error('Invalid rules format: missing "rules" array');
    }

    for (const rule of parsed.rules) {
      // Valibot schemas (RuleSchema / ParsedRulesSchema) already enforce
      // `match.tool: string` and `action: picklist(allow|deny|ask)` at
      // parse time, so the previous typeof / VALID_ACTIONS.has guards are
      // unreachable post-parse.
      void rule;
    }

    panicMode = false;
    return parsed;
  } catch (err) {
    panicMode = true;
    throw err;
  }
}
