# @sffmc/safety

> **Safety plugin.** One OpenCode v2 plugin bundling four internal features for tool-failure recovery, destructive-op safety nets, and log hygiene.

## What it does

Prevents runaway failure cascades, blocks destructive commands against the actual tool input, emits an escalation instruction when failures compound, and caps log accumulation at configurable thresholds. Each feature is on by default and has its own config. No user-facing tools - everything is hooks. Requires OpenCode 2.4.x.

## Sub-features

| Sub-feature | Purpose | MiMo origin |
|---|---|---|
| [watchdog](src/watchdog/) | 3-failure counter with auto-recovery and model promotion | MiMo origin |
| [rules](src/rules/) | YAML safety gates (denylist, command block, output pattern) | MiMo origin |
| [auto-max](src/auto-max/) | Emits an escalation instruction when failures cascade | SFFMC (inspired by MiMo) |
| [log-whitelist](src/log-whitelist/) | Caps tool-output log accumulation | SFFMC |

## Safety Boundary

- **Rules are fail-closed.** The `ctx.tool.hook("execute.before")` gate evaluates the authoritative actual tool input. The permission hook receives the permission action and resources, not a guaranteed copy of the original tool arguments; when that is not enough context for a restrictive policy, the request is denied.
- **`bash` and `shell` are symmetric for restrictive rules only.** The native v2 `shell` tool carries the same command string as `bash`, so `deny`/`ask` rules written for either name apply to both in the gate and in permission evaluation. `allow` entries keep exact tool-name matching, so a `shell` allow cannot widen (or shadow a restrictive rule for) a `bash` call, or the reverse. Existing custom bash restrictive rules need no migration, and an explicit `shell` restrictive rule protects both tools. Command-conditional `allow` entries remain a legacy `bash`-only capability: a native `shell` command-bearing allow cannot be confirmed and is skipped, so it cannot newly authorize a shell call. The actual command string is inspected in its raw and normalized forms; a missing or non-string required command fails closed for restrictive rules.
- **No global deny ceiling.** Safety cannot guarantee its permission decision survives if another plugin overwrites `permission.effect`; for permission-only actions there is no global guarantee. The authoritative tool-before deny is independent of that overwrite.
- **`/max` is observed, not owned.** Safety watches admitted `session.prompt` text for `/max` and resets its counters. Safety does not register `/max`; host command-dispatch integration remains a separate concern.
- **Auto-max emits an instruction.** Auto-max does not generate Max Mode candidates; it emits an escalation instruction for the next model turn. Actual candidate generation belongs to `@sffmc/cognition` and is not guaranteed.

## Hooks registered

One `Plugin.define({ id: "@sffmc/safety", setup })` entry. `setup` registers four internal features (`registerRules`, `registerWatchdog`, `registerAutoMax`, `registerLogWhitelist`). No `mergeHooks` layer and no v1 `server` export.

| Surface | Registered by | Purpose |
|---|---|---|
| `ctx.tool.hook("execute.before")` | rules | Gate actual tool input |
| `ctx.permission.hook("evaluate")` | rules | Re-evaluate captured actual calls; never loosen an incoming effect |
| `ctx.permission.assert(...)` | rules | Escalate `ask` verdicts to the host permission prompt |
| `ctx.tool.hook("execute.after")` | watchdog, auto-max, log-whitelist | Record success/failure; filter tool-output logging |
| `ctx.event.subscribe` | watchdog, auto-max, log-whitelist | Reset session counters; `session.text.ended` observer for own logging/counting |
| `ctx.session.hook("prompt")` | watchdog, auto-max | Observe admitted prompt text (e.g. `/max`) |
| `ctx.session.hook("context")` | watchdog, auto-max | Inject promotion/escalation instruction |

## Tools

0 tools. Safety is hook-only - no user-facing tool surface.

## Skills

3 skills in `skills/`:

| Skill | Purpose |
|---|---|
| `safety:diagnose-tool-failure` | Diagnose tool-failure patterns and recommend recovery |
| `safety:write-rule` | Author or update YAML safety rules |
| `safety:manage-auto-max` | Tune auto-max thresholds and cost caps; explain `/max` observation |

## Install

Register `packages/safety/src/index.ts` in the OpenCode v2 plugin list. The package exports one `Plugin.define` definition; the four features have no separate entry points.

## Configuration

Each sub-feature keeps its own YAML config at `~/.config/SFFMC/<name>.yaml`. The plugin has no top-level `safety.yaml` - per-feature config namespaces are preserved.

| Config file | Feature |
|---|---|
| `~/.config/SFFMC/watchdog.yaml` | Failure thresholds, promote model, error filter |
| `~/.config/SFFMC/rules.yaml` | Denylist, command block, output patterns |
| `~/.config/SFFMC/auto-max.yaml` | Escalation threshold, cost cap, enabled flag |
| `~/.config/SFFMC/log-whitelist.yaml` | Whitelist/blacklist patterns, max lines, truncation marker |

## Tests

```bash
bun test packages/safety/
```

## License

MIT
