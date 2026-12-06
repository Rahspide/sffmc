<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img src="docs/assets/logo.svg" alt="SFFMC" width="140" />
</picture>

# SFFMC

OpenCode plugins for workflows, memory and safer tool use.

</div>

## Start here

| I want to | Read |
|---|---|
| Install SFFMC | [Install guide](./docs/install.md) |
| Set up my first workflow | [Getting started](./docs/getting-started.md) |
| Write or debug a workflow | [Workflow and MCP reference](./docs/dynamic-workflow.md) |
| Understand the package layout | [packages/](./packages) |
| See what changed | [Changelog](./CHANGELOG.md) |

## Install

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc
bun install --frozen-lockfile
./bin/sffmc init --yes
```

Restart OpenCode, then run `./bin/sffmc doctor`.

## Packages

| Package | Role |
|---|---|
| [runtime](./packages/runtime) | Workflow engine |
| [memory](./packages/memory) | Cross-session context |
| [safety](./packages/safety) | Safety gates |
| [cognition](./packages/cognition) | Max mode, compose skills, health |
| [utilities](./packages/utilities) | Shared library, not a plugin |

Cognition is three plugin directories: `max-mode`, `compose`, `health`.

## Requirements

OpenCode 2.4.x, Bun 1.4.x, `jq` for `sffmc init`. npm publishing is pending; install from a clone for now.

<div align="center"><sub>v0.17.0 · <a href="./LICENSE">MIT</a> · <a href="./README.ru.md">Русский</a></sub></div>
