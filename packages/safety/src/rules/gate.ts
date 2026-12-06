import { resolve as resolvePath } from "node:path";
import * as v from "valibot";
import { compileRules, type CompiledRule, type Rules } from "./rules";
import { normalizeCommand } from "./normalize";
import { anchoredTest } from "./compileRules";

/** Tool-call arguments relevant to the safety gate. Only the keys the
 *  gate actually inspects (command for `bash`/`shell`, file paths for
 *  `path_outside` checks) are typed; other tool-specific fields are
 *  not part of the gate's contract. */
export interface ToolArgs {
  /** Command string of `bash` or the native v2 `shell` alias. */
  command?: string;
  filePath?: string;
  path?: string;
  paths?: string[] | string;
  from?: string;
  to?: string;
  workdir?: string;
}

/**
 * Canonical identity for tool names the gate treats alike. The native v2
 * `shell` tool exposes the same command contract as `bash`, so RESTRICTIVE
 * rules (deny/ask) written for either name apply to both. Allow rules keep
 * exact-name matching to prevent cross-name widening; callers must pair this
 * canonical comparison with the exact-name guard for `allow`. Every other
 * name is returned unchanged — custom tools keep their own identity.
 */
export function canonicalToolName(toolName: string): string {
  return toolName === "shell" ? "bash" : toolName;
}

/**
 * Evaluate a tool call against the rule list. Accepts either:
 *   - a pre-compiled list (`CompiledRule[]`) — the hot path, produced by
 *     `compileRules()` at rule-load time. Regex objects are reused, unsafe
 *     patterns have already been filtered out.
 *   - a raw `Rules` object — auto-compiled on each call (legacy shape, kept
 *     for callers that haven't migrated). The auto-compile step still runs
 *     the ReDoS guard so the legacy path is not a regression.
 *
 * Detect by shape: `Rules` has a top-level `rules: Rule[]` array; a
 * pre-compiled list does not.
 *
 * v0.15.2 hardening:
 *   - For `bash` tool calls, the raw command is normalized (NFKC, null
 *     strip, line-continuation join, ANSI/OSC strip) before matching,
 *     so obfuscations like `ｒｍ`, ANSI-colored payloads, or shell line
 *     continuations cannot bypass detection.
 *   - `command_match` patterns are tested with `anchoredTest` instead
 *     of raw `regex.test`, so a dangerous substring that only appears
 *     inside an argument (`git commit -m "rm -rf /"`) is not mistaken
 *     for a real command.
 *   - Any throw inside the body (catastrophic regex, type error in a
 *     custom rule, etc.) is caught and converted to a `deny` verdict —
 *     fail-closed. The v0.15.2 § 3 acceptance criterion: detection error ⇒
 *     deny, never silently allow.
 */
export function evaluate(
  rulesInput: CompiledRule[] | Rules,
  toolName: string,
  args: ToolArgs | undefined,
  projectRoot: string,
) {
  try {
    // Two-phase matching (v0.15.2 § 1):
    //
    //   raw        — the command exactly as received. Rules flagged
    //                `phase: raw` are obfuscation heuristics: they must
    //                see the ORIGINAL encoding (ANSI vs NUL bytes vs
    //                fullwidth forms) because normalization erases the
    //                difference by design. Raw rules anchor on the raw
    //                string with substitution recursion disabled — the
    //                same shape inside `$(…)` is usually inert data.
    //   normalized — the command after `normalizeCommand()` (NFKC,
    //                null strip, line-continuation join, ANSI/OSC
    //                strip). The default phase: these rules care about
    //                WHAT the shell will execute.
    //
    // Mutating fresh locals (not the caller's object) keeps the API
    // total without side effects on the caller's args.
    // `shell` is the native v2 alias of `bash`: same command contract,
    // same inspection. Every other tool keeps its own identity.
    const canonicalTool = canonicalToolName(toolName);
    const isBash =
      canonicalTool === "bash" && v.is(v.string(), args?.command);
    // SAFETY: `isBash` guard above guarantees `args?.command` is a string; the non-null assertion + cast re-state the documented command-string shape
    const rawCommand = isBash ? (args!.command as string) : null;
    const normalizedArgs = isBash
      ? { ...args, command: normalizeCommand(rawCommand!) }
      : args;

    const compiled: CompiledRule[] = isRules(rulesInput)
      ? compileRules(rulesInput).rules
      : rulesInput;

    for (const rule of compiled) {
      // Deny/ask are symmetric across the `bash`/`shell` alias: a restrictive
      // rule for either name applies to both. Allow entries keep exact-name
      // matching, so a `shell` allow can never widen a `bash` call (or the
      // reverse) and shadow a later restrictive rule.
      if (
        canonicalToolName(rule.match.tool) !== canonicalTool ||
        (rule.action === "allow" && rule.match.tool !== toolName)
      )
        continue;

      // A restrictive rule that failed to compile is kept so it can fail
      // closed here. Dropping it during compile silently allowed the call.
      if (rule.invalid) {
        return {
          action: "deny",
          reason: `malformed rule (${rule.invalid}) — failing closed`,
        };
      }

      if (rule.commandMatch) {
        // Command-conditioned allow is a legacy-bash capability (BASE): it is
        // confirmed only when the incoming tool is literally `bash`. A native
        // `shell` command-bearing allow cannot be confirmed, so it falls
        // through to the skip below and never newly authorizes a shell call.
        // Restrictive deny/ask still inspect the actual shell command.
        const canInspectCommand =
          isBash && (rule.action !== "allow" || toolName === "bash");
        if (canInspectCommand) {
          const phase = rule.commandMatch.phase ?? "normalized";
          if (phase === "raw") {
            if (
              anchoredTest(rawCommand!, rule.commandMatch.regex, {
                excludeSubstitutions: true,
              })
            ) {
              return {
                action: rule.action,
                reason: `command matches "${rule.commandMatch.source}" (raw phase)`,
              };
            }
          } else if (
            // SAFETY: `normalizedArgs` is the documented `args` shape with a string `command` after the `isBash` check on line above; the non-null assertion + cast re-state the documented command-string shape
            anchoredTest(
              normalizedArgs!.command as string,
              rule.commandMatch.regex,
            )
          ) {
            return {
              action: rule.action,
              reason: `command matches "${rule.commandMatch.source}"`,
            };
          }
          continue;
        }
        // The rule matches this tool but its required command cannot be
        // inspected. A restrictive rule must fail closed; an allow rule
        // cannot be confirmed, so keep looking (no bad-input message for an
        // unconfirmed native-shell command-bearing allow).
        if (rule.action === "allow") continue;
        return {
          action: "deny",
          reason: `cannot inspect command for "${toolName}" — failing closed`,
        };
      }

      if (rule.match.path_outside) {
        const scan = extractPaths(normalizedArgs);
        // A supplied relevant path field must be well-formed. This rejects
        // non-strings, arrays containing non-strings, and empty strings for
        // restrictive rules. An allow rule cannot be confirmed, so it is
        // skipped instead of being treated as a match.
        if (scan.malformed) {
          if (rule.action === "allow") continue;
          return {
            action: "deny",
            reason: `malformed path value for "${toolName}" — failing closed`,
          };
        }
        if (scan.paths.length === 0) {
          // `bash`/`shell` have no required path argument (workdir is
          // optional), so an omitted workdir is allowed. Other tools with a
          // restrictive path rule fail closed when the path is absent.
          if (rule.action === "allow" || canonicalTool === "bash") continue;
          return {
            action: "deny",
            reason: `cannot inspect path for "${toolName}" — failing closed`,
          };
        }
        const anyOutside = scan.paths.some((p) => !isInside(projectRoot, p));
        if (anyOutside) {
          return {
            action: rule.action,
            reason: `path outside ${rule.match.path_outside} (${projectRoot})`,
          };
        }
        continue;
      }

      return {
        action: rule.action,
        reason: `tool matches "${toolName}"`,
      };
    }

    return { action: "allow", reason: "no matching rule" };
  } catch (err) {
    // Fail-closed: any throw inside the gate (regex.exec on a
    // pathological pattern, type errors in a custom CompiledRule,
    // JSON.parse in a plugin handler that wraps us, …) becomes a
    // deny. Silently allowing on error would be a security regression.
    const msg = err instanceof Error ? err.message : String(err);
    return {
      action: "deny",
      reason: `gate_failure: ${msg}`,
    };
  }
}

function isRules(input: CompiledRule[] | Rules): input is Rules {
  // `Rules` is `{ version, rules: Rule[] }`; `CompiledRule[]` is a bare
  // array. The discriminator is the presence of the `rules` property.
  return !Array.isArray(input) && v.is(v.object({}), input) && "rules" in input;
}

interface PathScan {
  paths: string[];
  malformed: boolean;
}

function extractPaths(args: ToolArgs | undefined): PathScan {
  const paths: string[] = [];
  if (!args || !v.is(v.object({}), args)) return { paths, malformed: false };

  let malformed = false;
  const pathKeys: (keyof ToolArgs)[] = ["filePath", "path", "paths", "from", "to", "workdir"];
  for (const pathKey of pathKeys) {
    const argValue = args[pathKey];
    if (argValue === undefined) continue;

    // Declared shape: `paths` is string | string[]; every other path field
    // is a single string. Anything else supplied is malformed.
    if (pathKey === "paths" && Array.isArray(argValue)) {
      for (const pathItem of argValue) {
        if (!v.is(v.string(), pathItem) || pathItem.trim().length === 0) {
          malformed = true;
          break;
        }
        paths.push(pathItem);
      }
      continue;
    }

    if (!v.is(v.string(), argValue) || argValue.trim().length === 0) {
      malformed = true;
      continue;
    }
    paths.push(argValue);
  }
  return { paths, malformed };
}

function isInside(root: string, target: string): boolean {
  // Resolve relative paths against root — otherwise "../etc/passwd" is
  // treated as "inside" (line below) and the path_outside check
  // never fires, bypassing the safety gate.
  const resolved = resolvePath(root, target);
  const normalized = resolved.replace(/\\/g, "/");
  const normalizedRoot = root.replace(/\\/g, "/");
  const rootWithSep = normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/";
  return normalized === normalizedRoot || normalized.startsWith(rootWithSep);
}
