---
name: safety:manage-auto-max
description: "Use when tool failures are cascading or the user asks about /max. Explains when auto-max triggers (consecutive same-tool failures crossing its configured threshold), how safety observes admitted /max prompt text, and the difference between auto-max and a user-requested /max."
hidden: true
---

# Managing Auto-Max and /max

## The Rule

Auto-max is a **safety valve**, not a normal tool. It keeps its own per-session failure counter and triggers when consecutive same-tool/error failures cross its configured threshold. The user does NOT need to invoke it manually; the system does. If repeated failures continue, mention `/max` as a possible host-level recovery, but safety does not provide it.

## Two Modes

| Mode | Trigger | What safety does |
|---|---|---|
| auto-max | Consecutive same-tool/error failures reach the configured threshold | Emits an escalation instruction for the next turn |
| `/max` (manual) | User types `/max` | Resets counters when admitted prompt text contains it |

## How /max Is Observed

Safety watches admitted `session.prompt` text for `/max`. When the text appears, it resets safety's failure counters for that session. This is a "fresh start" mechanism.

Safety does not register `/max`; host command-dispatch integration remains separate. Only admitted prompt text is observed.

## How Auto-Max Triggers

Auto-max consumes the same tool-after stream but keeps its own per-session counters. When consecutive failures for the same tool/error type cross the configured threshold, it emits an escalation instruction for the next model turn. It does not generate candidate responses, call a judge, or replace a failing continuation; actual candidate generation belongs to `@sffmc/cognition` and is not guaranteed. `dryRun` and the per-session cap still apply.

## When to Suggest /max to the User

- Tool failed repeatedly with no recovery
- User explicitly asks "try harder" or "different approach"
- The host provides `/max` and the user wants an escalation path

## When NOT to Suggest /max

- The failure is **deterministic** (e.g., file doesn't exist - retrying won't help)
- The user wants a minimal retry, not an escalation
- The error is **transient** (429 rate limit) - wait, don't escalate

## Examples

Auto-max reads `~/.config/SFFMC/auto-max.yaml`. The enabled flag, `dryRun`, threshold, and per-session cap are per-install; keep the defaults unless you need a different escalation policy.

- Bash fails with "permission denied" 3 times → suggest `/max` (different approach may work)
- Curl 429s 3 times → DON'T suggest `/max`, instead suggest "wait 30s and retry"
- Grep returns no results 3 times → suggest `/max` (search may need different terms)

## Why This Skill Exists

Auto-max is silent and rare. Users don't know it exists. Without this skill, the LLM either escalates to `/max` too eagerly (needless escalation) or never suggests it (user stuck).
