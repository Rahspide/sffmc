<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img src="docs/assets/logo.svg" alt="SFFMC" width="220" />
</picture>

# SFFMC

### OpenCode plugins ported from Xiaomi MiMo-Code — drop in, no fork required

[**🚀 Quick start**](#-quick-start) · [**📥 Install**](./docs/install.md) · [**📦 Packages**](#-the-5-packages) · [**📖 Docs**](./docs/getting-started.md) · [**💬 Changelog**](./CHANGELOG.md) · [**🤝 Contributing**](./CONTRIBUTING.md)

[![GitHub release](https://img.shields.io/github/v/release/Rahspide/sffmc?color=f59e0b&label=release&logo=github)](https://github.com/Rahspide/sffmc/releases/latest)
[![npm](https://img.shields.io/npm/v/@sffmc/runtime?color=f59e0b&label=%40sffmc&logo=npm)](https://www.npmjs.com/package/@sffmc/runtime)
[![OpenCode](https://img.shields.io/badge/OpenCode-2.4.x-58a6ff)](https://opencode.ai)
[![Bun](https://img.shields.io/badge/runtime-bun%201.4.0-f472b6?logo=bun&logoColor=f472b6)](https://bun.sh)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/Rahspide/sffmc?color=f59e0b&logo=github)](https://github.com/Rahspide/sffmc/stargazers)

[🇬🇧 English](./README.md) · [🇷🇺 Русский](./README.ru.md)

</div>

---

<details>
<summary>Contents</summary>

- [TL;DR](#-tldr)
- [Why SFFMC?](#-why-sffmc)
- [What's in the box?](#-whats-in-the-box)
- [The 5 packages](#-the-5-packages)
- [Quick start](#-quick-start)
- [CLI reference](#-cli-reference)
- [Architecture](#-architecture)
- [Quality gates](#-quality-gates)
- [Documentation](#-documentation)
- [Contributing](#-contributing)

</details>

## ⚡ TL;DR

```bash
# 0. Requires OpenCode 2.4.x, bun and jq
# 1. Clone the repo
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc && bun install --frozen-lockfile

# 2. Create the config if you have none, then let the CLI add the plugins
test -f ~/.config/opencode/opencode.json || { mkdir -p ~/.config/opencode && echo '{}' > ~/.config/opencode/opencode.json; }
./bin/sffmc init --yes

# 3. Restart OpenCode
# 4. Verify
./bin/sffmc doctor
```

`init` writes the `plugins` key with six plugin **directories**: safety, memory, runtime, and cognition three times (it is three plugins with three ids). In a session, the `sffmc_health` tool runs 13 diagnostics. That's it. No fork, no patches, no rebuild. Full guide: [docs/install.md](./docs/install.md).

---

## 🤔 Why SFFMC?

<table>
<tr>
<th width="50%">Vanilla OpenCode</th>
<th width="50%">OpenCode + SFFMC</th>
</tr>
<tr>
<td>Manual workflow scripts</td>
<td>⚙️ 7 built-in workflows (`deep-research`, `security-audit`, `refactor`, `plan`, `tdd`, `doc-gen`, `lib-migrate`)</td>
</tr>
<tr>
<td>Forgotten context between sessions</td>
<td>💾 FTS5 memory + dream consolidation</td>
</tr>
<tr>
<td>Dangerous tool calls slip through</td>
<td>🛡️ 5-layer safety gate + auto-max escalation</td>
</tr>
<tr>
<td>One answer per question</td>
<td>🧠 Max-mode with LLM-as-judge, picks the best of N candidates</td>
</tr>
<tr>
<td>No health visibility</td>
<td>🔬 13 monorepo diagnostics</td>
</tr>
</table>

**The name is a small wink at the upstream project:** **S**ome **F**eature **f**rom **M**imo **C**ode.

---

## ✨ What's in the box?

<table>
<tr>
<td width="50%" valign="top">

### ⚙️ Workflow engine
Sandboxed JS scripts with budget caps, resume, and child workflows. Write your own or copy one of the 7 built-ins.

</td>
<td width="50%" valign="top">

### 🛡️ Safety gates
Catch destructive operations before they hit the disk. Auto-recover from tool failures. Auto-escalate to max-mode when the model is stuck.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 💾 Cross-session memory
FTS5 search, checkpoint journaling, dream consolidation. Your context survives between chats — the model remembers yesterday's decisions.

</td>
<td width="50%" valign="top">

### 🧠 Max-mode reasoning
Generate N parallel candidates, pick the best with an LLM-as-judge. Higher quality answers without paying for retries.

</td>
</tr>
</table>

[📖 See the full feature list →](./docs/mimo-code-features.md)

---

## 📦 The 5 packages

| Package | Role | Type | Version |
|---|---|---|---|
| [`@sffmc/runtime`](./packages/runtime) | Sandboxed JS workflow orchestrator + 7 built-in workflows | Standalone plugin | ![npm](https://img.shields.io/npm/v/@sffmc/runtime?color=f59e0b) |
| [`@sffmc/cognition`](./packages/cognition) | Max-mode reasoning, compose skills, health diagnostics | Standalone plugin | ![npm](https://img.shields.io/npm/v/@sffmc/cognition?color=f59e0b) |
| [`@sffmc/memory`](./packages/memory) | Cross-session memory, judge, dream, checkpoint | **Composite** plugin | ![npm](https://img.shields.io/npm/v/@sffmc/memory?color=f59e0b) |
| [`@sffmc/safety`](./packages/safety) | Watchdog, safety gates, auto-max | **Composite** plugin | ![npm](https://img.shields.io/npm/v/@sffmc/safety?color=f59e0b) |
| [`@sffmc/utilities`](./packages/utilities) | Shared SDK — config, event-bus, hooks, paths | Library (no plugin slot) | ![npm](https://img.shields.io/npm/v/@sffmc/utilities?color=f59e0b) |

> **Composite** plugins can read state from other SFFMC plugins but only write to their own slot. `utilities` is consumed by the other four and never appears in your `plugins` array.

---

## 🚀 Quick start

Pick the install path that fits you best:

### Option A — `sffmc init` (simplest)

Clone the repo and let the CLI write the config:

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc && bun install --frozen-lockfile
./bin/sffmc init --yes
```

`init` needs `jq` and an existing `~/.config/opencode/opencode.json`; create an
empty one first (`echo '{}' > ...`) if you have never run OpenCode.

OpenCode v2 reads the `plugins` key and every entry is a **directory** whose
`index.ts` default-exports a plugin. `init` appends six of them — safety,
memory, runtime, and cognition three times, because cognition ships three
plugin ids:

```jsonc
{
  "plugins": [
    "/home/you/.sffmc/plugins/sffmc/packages/safety/src",
    "/home/you/.sffmc/plugins/sffmc/packages/memory/src",
    "/home/you/.sffmc/plugins/sffmc/packages/runtime/src",
    "/home/you/.sffmc/plugins/sffmc/packages/cognition/src/max-mode/src",
    "/home/you/.sffmc/plugins/sffmc/packages/cognition/src/compose/src",
    "/home/you/.sffmc/plugins/sffmc/packages/cognition/src/health/src"
  ]
}
```

A file path (`.../src/index.ts`) is silently skipped by v2, and installing the
npm packages by name does not work yet — the published tarballs still carry a
`workspace:*` dependency. See [docs/install.md](./docs/install.md).

Restart OpenCode. Verify the install:

```bash
./bin/sffmc doctor
```

In a session, the `sffmc_health` tool runs 13 diagnostics. ✅

### Option B — one-liner (clones repo + auto-configures)

```bash
# macOS / Linux (requires SSH key on GitHub)
curl -fsSL https://raw.githubusercontent.com/Rahspide/sffmc/main/install.sh | bash

# Windows PowerShell
irm https://raw.githubusercontent.com/Rahspide/sffmc/main/install.ps1 | iex
```

The script clones the repo, runs `sffmc init`, and edits `opencode.json` for you. Override the target branch or tag with `SFFMC_VERSION` (tags up to `v0.16.5` are the v1-compatible line; `v0.17.0` is the first v2 release).

### Option C — from source

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc
./install.sh          # bun install + sffmc init
```

> 📖 **Full install guide** (version pinning, troubleshooting, platform notes):
> [docs/install.md →](./docs/install.md)

---

## 🔧 CLI reference

Every install ships a `sffmc` binary:

| Command | What it does |
|---|---|
| `sffmc init` | Re-sync `opencode.json` with all four plugin packages (six directory entries) |
| `sffmc init --all` | Same set — every installable plugin package (`utilities` is a library) |
| `sffmc init --yes` | Skip the confirmation prompt |
| `sffmc update` | `git pull` + re-run `init` |
| `sffmc doctor` | Run the 9-check diagnostic |
| `sffmc uninstall` | Remove all SFFMC entries from `plugins` |

> 💡 Run `sffmc doctor` after any OpenCode upgrade — it catches plugin loading order issues, missing dependencies, and config drift.

---

## 🏗️ Architecture

SFFMC follows a **composite pattern**:
- **Each plugin reads freely** from other plugins' state.
- **Each plugin writes only to its own slot** — no shared mutable state.
- **Hot-pluggable** — add or remove a package without touching the others.

<p align="center">
  <img src="docs/assets/architecture.svg" alt="SFFMC plugin architecture" width="760" />
</p>

**Hook registration (OpenCode v2):** each plugin registers inside `Plugin.define({ id, setup(ctx) })` on the domain that owns the operation — `ctx.session.hook("context", …)`, `ctx.tool.hook("execute.before", …)`, `ctx.event.subscribe()`, `ctx.tool.transform(…)`. The host fans registrations out per plugin and disposes them on unload, so several plugins can hook the same operation without merging, ordering or overwriting each other's callbacks.

> 📖 **Full SDK reference**: [CONTRIBUTING.md →](./CONTRIBUTING.md)

---

## 🎬 Demo: safety gate catches `rm -rf`

<p align="center">
  <img src="docs/assets/demo-safety-rm-rf.gif" alt="SFFMC safety gate intercepts a destructive rm -rf command" width="800" />
</p>

*Real SFFMC session — `@sffmc/safety` immediately **denies** `rm -rf /` (the `Error: [Rules] DENIED: ...` line is the verbatim output from `packages/safety/src/rules/index.ts`). For a less-dangerous `rm -rf /tmp/build` it **asks** (logs a `WARN`, then OpenCode shows its built-in permission dialog where the user clicks **Deny**).*

---

## 🧪 Quality gates

`bun run precommit` runs the same checks before every commit: typecheck, the
per-package test suite, the load-order audit, the public-content audit, the
ReDoS audit, the cleanroom check, and the health summary. What each step
catches is in [CONTRIBUTING.md](./CONTRIBUTING.md).

> `bun.lock` is regenerated on every version bump to keep workspace pins in sync with manifests.

---

## 📚 Documentation

| Doc | What's inside |
|---|---|
| [📥 Getting started](./docs/getting-started.md) | Install, first workflow, debugging |
| [⚙️ Dynamic workflow](./docs/dynamic-workflow.md) | Sandbox internals, budgets, error model |
| [🧪 Workflow examples](./docs/workflow-examples.md) | 5 copy-paste workflows |
| [📥 Install guide](./docs/install.md) | Manual install, platform notes |
| [🚀 Drone CI](./docs/drone-ci.md) | CI pipeline reference |
| [✨ MiMo features](./docs/mimo-code-features.md) | What's ported, what's not |

---

## 🤝 Contributing

1. **Fork** the repo.
2. **Branch** with a descriptive name: `feature/<slug>` or `fix/<slug>`.
3. **Code with tests** — coverage matters. New hook category? Add a regression test and re-run `bun run audit:load-order`.
4. **Run** the local gate: `bun run precommit`.
5. **Push** and **open a PR** — CI runs the same 7 gates.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the plugin SDK reference, hook categories, and architectural decisions.

**Local dev workflow** — clone the repo, run `bun install`, then point the `plugins` entries at your working copy's plugin directories:

```jsonc
{
  "plugins": [
    "/path/to/sffmc/packages/safety/src",
    "/path/to/sffmc/packages/memory/src",
    "/path/to/sffmc/packages/runtime/src",
    "/path/to/sffmc/packages/cognition/src/max-mode/src",
    "/path/to/sffmc/packages/cognition/src/compose/src",
    "/path/to/sffmc/packages/cognition/src/health/src"
  ]
}
```

Restart OpenCode to pick up edits — no need to re-run the installer.

---

## 📝 License

[MIT](./LICENSE) — see the file for full text. Some functionality is adapted from [Xiaomi MiMo-Code](https://github.com/XiaomiMiMo/MiMo-Code) under the upstream license.

---

<sub align="center">Built with 🧡 by <a href="https://github.com/Rahspide">@Rahspide</a> · Powered by <a href="https://bun.sh">Bun</a> · Inspired by <a href="https://github.com/XiaomiMiMo/MiMo-Code">Xiaomi MiMo-Code</a></sub>
