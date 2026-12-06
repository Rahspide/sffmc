# Contributing to SFFMC

SFFMC is a monorepo of standalone OpenCode plugins. Each plugin:
- Lives in its own directory under `packages/`
- Default-exports a native v2 plugin — `Plugin.define({ id, setup })` — from `src/index.ts`
- Has its own README, tests (`src/index.test.ts` or `tests/`), and changelog entry in root `CHANGELOG.md`
- Uses Bun as the runtime (Bun 1.3+, JavaScriptCore engine)
- Targets the OpenCode v2 plugin SDK (`@opencode/plugin` 2.4.x) and tracks upstream changes

## Architecture: composite

Every SFFMC plugin follows the **composite** pattern:
- **Read** existing data freely (other plugins' state, OpenCode state)
- **Write** only to its own slot (config namespace, SQLite table, event bus)
- **No shared state** between plugins - no module-level state shared via re-export
- **Hot-pluggable** - adding/removing a plugin does not affect the others

This means you can `rm -rf packages/foo && bun test` and nothing else should break.

## Adding a new plugin

```bash
mkdir -p packages/my-feature
cd packages/my-feature
cat > package.json <<'EOF'
{
  "name": "@sffmc/my-feature",
  "version": "0.1.0",
  "type": "module",
  "main": "src/index.ts",
  "exports": {
    ".": "./src/index.ts",
    "./package.json": "./package.json"
  },
  "scripts": { "test": "bun test", "build": "tsc --noEmit" },
  "license": "MIT"
}
EOF
mkdir src
```

`src/index.ts` skeleton:
```ts
// SPDX-License-Identifier: MIT
// @sffmc/my-feature - see ../../LICENSE

import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "@sffmc/my-feature",
  async setup(ctx) {
    /* startup work: load files, open DB */
    await ctx.tool.hook("execute.before", (event) => { /* gate */ })
    return () => { /* optional cleanup */ }
  },
})
```

Local plugin paths in `plugins[]` name **directories**, not files: point at the folder that holds `index.ts` (or a `package.json` with `name` + `exports`). Then add tests and a README.

## Local testing

```bash
# Run all plugin tests (SFFMC scope only, ignores dependencies/)
bun test

# Watch mode - re-runs tests on every .ts save (Bun's built-in)
bun run test:watch

# Run one package
cd packages/<name> && bun test

# Type-check (uses bun build --no-bundle, no global tsc needed)
bun run typecheck

# Build all to /tmp/sffmc-build
bun run build

# Audit hook conflicts (must pass before commit)
python3 scripts/audit-load-order.py
```

### Pre-commit hook

The pre-commit hook is already configured in `.git/hooks/pre-commit`.

The hook runs `bun run precommit` automatically before every commit.
`bun run precommit` runs these checks in sequence:
1. `bun run typecheck` (must pass - no type errors across all packages)
2. `bun run test:all` (must pass - every package test file, one run per file)
3. `python3 scripts/audit-load-order.py` (must show 0 hook conflicts)
4. `bun run audit:public` (must pass - no internal or non-public content in user-facing docs)
5. `bun run audit:redos` (must pass - redaction rules stay ReDoS-safe)
6. `bun run check:cleanroom` (must pass - no external plugin refs or internal paths)
7. `bun run scripts/run-health.ts` (must pass - 13 plugin diagnostics)

Bypass with `git commit --no-verify` (use sparingly - CI runs the same chain on pull requests).

## Local development install

End users should follow the one-liner in [`docs/install.md`](docs/install.md).
Contributors who want their in-progress edits loaded should clone manually and
point the `plugins` entries at their working copy:

```bash
git clone https://github.com/Rahspide/sffmc.git ~/dev/sffmc
cd ~/dev/sffmc
bun install
```

Then add the plugin directories to `~/.config/opencode/opencode.json`. OpenCode
v2 entries are **directories** whose `index.ts` default-exports a plugin; a
file path is skipped with a warning, and cognition takes three entries because
it ships three plugin ids:

```jsonc
{
  "plugins": [
    "/home/you/dev/sffmc/packages/safety/src",
    "/home/you/dev/sffmc/packages/memory/src",
    "/home/you/dev/sffmc/packages/runtime/src",
    "/home/you/dev/sffmc/packages/cognition/src/max-mode/src",
    "/home/you/dev/sffmc/packages/cognition/src/compose/src",
    "/home/you/dev/sffmc/packages/cognition/src/health/src"
  ]
}
```

`./bin/sffmc init --yes` writes exactly this for whatever directory you cloned
into. Restart OpenCode to load your TypeScript changes.

## Testing plugin changes locally

1. Edit your plugin files under `packages/<plugin>/src/`
2. Run `bun test` to verify your changes don't break anything
3. Restart your OpenCode instance to pick up the new plugin code
4. Check the OpenCode status/logs for any load errors

## Committing

- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `refactor:`, `docs:`, `chore:`, `test:`
- One commit per logical change; one commit per tag (release commits batch the changelog)
- All commits must have working tests at HEAD
- Tag with `git tag -a v0.x.y` after a release commit

## Adding to root CHANGELOG

```md
## v0.X.Y - Short title (YYYY-MM-DD)

- @sffmc/my-feature - one-line description
- Other change
```

## Plugin SDK quick reference

| Need | v2 API |
|---|---|
| one-time startup work (load files, init DB) | code at the top of `setup(ctx)`; return a cleanup function |
| react to OpenCode events (session.created, etc.) | `ctx.event.subscribe()` with an `AbortController` |
| gate or modify a tool call before it runs | `ctx.tool.hook("execute.before", …)` |
| inspect or modify a tool's output after it runs | `ctx.tool.hook("execute.after", …)` |
| inject into the system prompt / mutate messages | `ctx.session.hook("context", …)` — edit `event.system` / `event.messages` |
| intercept slash commands (e.g. `/max`) | `ctx.command.transform(…)` |
| replace the permission prompt | `ctx.permission.hook("evaluate", …)` |
| register a new LLM-callable tool | `ctx.tool.transform((editor) => editor.add({ name, … }))` |
| per-plugin options | `ctx.options` |
| durable plugin state | `ctx.storage` |

**OpenCode v2 gotcha**: a tool's LLM-visible name is the `name` field passed to `editor.add({...})`; the transform editor rejects a definition without it.

## Release process

See [RELEASE.md](RELEASE.md). v0.16.5 is the current release; future tags may be published per-plugin.
