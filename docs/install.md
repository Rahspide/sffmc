# Installing SFFMC

SFFMC is a monorepo of OpenCode **v2** plugins. Installing means two things:
getting the repository on disk, and listing its **plugin directories** in
`opencode.json` under the `plugins` key.

The `sffmc` CLI does both steps of the second part: it detects your
`opencode.json`, backs it up, and appends the missing directory entries.

## Requirements

| Requirement | Version | Check |
|---|---|---|
| OpenCode | v2 (2.4.x) | `opencode --version` |
| Bun | 1.3 or newer | `bun --version` |
| jq | any (config editing) | `jq --version` |

SFFMC targets the v2 plugin SDK (`@opencode/plugin` 2.4.x, a native
`Plugin.define({ id, setup })` default export). The v1 plugin API is not
supported.

## Quick install (one-liner)

The script clones the repository to `~/.sffmc/plugins/sffmc`, runs
`bun install --frozen-lockfile` (the plugins import `valibot`, `yaml`,
`chokidar`, `quickjs-emscripten` and the workspace package `@sffmc/utilities`,
so a clone without `node_modules` cannot load), and then runs `sffmc init`.

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Rahspide/sffmc/main/install.sh | bash
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Rahspide/sffmc/main/install.ps1 | iex
```

### From source

```bash
git clone https://github.com/Rahspide/sffmc.git ~/.sffmc/plugins/sffmc
cd ~/.sffmc/plugins/sffmc
bun install
./install.sh
```

Then restart OpenCode.

## What gets added to `opencode.json`

OpenCode v2 reads `plugins` (v1 used the single-word `plugin`). Each entry is a
**directory**, never a file. The default install adds six directories — four
plugin packages, and cognition three times because it ships three independent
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

That is exactly what `sffmc init` writes. Existing non-SFFMC entries are left
untouched and keep their order.

### Entry rules (OpenCode v2)

- **A directory, not a file.** The loader reads `index.ts` (or `server.ts`)
  from the directory root. A path that points at a file is *skipped* with a
  warning in the OpenCode log — the plugin simply never loads. Pointing at
  `packages/safety/src/index.ts` is therefore a no-op, and `init` rewrites such
  v1 leftovers to the matching directory.
- **`index.ts` must default-export a plugin.** All SFFMC entries do
  (`Plugin.define({ id, setup })`).
- **Absolute paths.** The installer writes absolute paths. A relative `./...`
  entry resolves against the config file's directory; `file://` prefixes are
  accepted too (`file:///abs/path/plugin`), but not required.
- **Object form.** Besides a plain string, an entry may be
  `{"package": "<dir or package>", "options": { ... }}`. `sffmc init` keeps
  such entries intact and counts them as already installed.
- **A package root also works when it declares `exports`.** Every SFFMC
  package now has `"exports": {".": "./src/index.ts"}`, so
  `/path/packages/safety` resolves to that file. The installer still writes the
  `src` directory, because it works with any checkout, old or new. Do not
  point at `packages/cognition` itself: its root is an aggregator with named
  exports only and no default export.

### Installing by package name does not work yet

A bare string that is not an absolute path is treated as an **npm package**:
OpenCode installs it (version ranges like `@scope/pkg@^1` are supported) and
loads the package root. That path is currently closed for SFFMC because the
published tarballs still declare the internal dependency as
`"@sffmc/utilities": "workspace:*"`, which npm refuses to install:

```
npm error code EUNSUPPORTEDPROTOCOL
npm error Unsupported URL Type "workspace:": workspace:*
```

So `plugins: ["@sffmc/safety"]` fails, and `npm install -g @sffmc/safety`
fails for the same reason. Use directory entries until the published manifests
carry real versions. The same constraint is why `@sffmc/cognition`, which has
three plugin ids, could never be a single name-based entry.

## `sffmc` CLI reference

After install, the CLI lives at `~/.sffmc/plugins/sffmc/bin/sffmc` (and
`bin/sffmc.ps1` on Windows). Add it to your `PATH` for convenience:

```bash
export PATH="$HOME/.sffmc/plugins/sffmc/bin:$PATH"
```

| Command | What it does |
|---|---|
| `sffmc init` | Add safety, memory, runtime and the three cognition directories |
| `sffmc init --all` | Same set — every installable plugin package (`utilities` is a library, never an entry) |
| `sffmc init --only p1,p2,...` | Add specific packages by name |
| `sffmc init --yes` | Skip the confirmation prompt |
| `sffmc update` | `git pull --ff-only` + re-run init to sync config |
| `sffmc uninstall` | Remove SFFMC entries from `plugins` |
| `sffmc doctor` | Run the 9-check diagnostic (`bun run scripts/run-health.ts`) |
| `sffmc path` | Print the install directory |
| `sffmc help` | Show usage |

### Idempotency and backups

Every `init` variant is idempotent: only missing directories are appended, and
a run that would change nothing writes nothing and takes no backup. When a
change is made, the previous config is copied to
`opencode.json.bak-sffmc-YYYYmmdd-HHmmss` first, the new document is written
through a temporary file, and the result is parsed with `jq -e` before it
replaces the config.

`init` also reports a leftover v1 `plugin` array without editing it: v2 reads
`plugins`, so a v1 list is inert.

## Configuration path

`sffmc` uses, in order:

1. `$OPENCODE_CONFIG` when set (a path to the JSON file),
2. `$XDG_CONFIG_HOME/opencode/opencode.json`,
3. `~/.config/opencode/opencode.json`.

`SFFMC_INSTALL_DIR` overrides the clone location; `SFFMC_AUTO_YES=1` skips the
confirmation prompt.

## Pinning a specific version

By default the one-liner installs the `main` branch. Pin a version by setting
`SFFMC_VERSION` on the `bash` side of the pipe. `v0.17.0` is the first v2
release; tags up to `v0.16.5` are the v1-compatible line and do not load on
OpenCode v2.

```bash
curl -fsSL https://raw.githubusercontent.com/Rahspide/sffmc/main/install.sh | SFFMC_VERSION=v0.17.0 bash
```

Or override the install directory:

```bash
curl -fsSL https://raw.githubusercontent.com/Rahspide/sffmc/main/install.sh | SFFMC_INSTALL_DIR=/opt/sffmc SFFMC_VERSION=v0.17.0 bash
```

## Verify

Restart OpenCode, then:

```bash
sffmc doctor                     # 9 checks, JSON output
jq -r '.plugins[]' ~/.config/opencode/opencode.json   # what the host will load
```

In a session with `@sffmc/runtime` loaded, the `workflow` tool appears; the
cognition compose/health plugins add `compose_skill` and `sffmc_health`.

## Troubleshooting

### `jq` not found

```bash
# macOS
brew install jq
# Ubuntu / Debian
sudo apt install jq
# Arch
sudo pacman -S jq
```

**Windows**: `winget install jqlang.jq` or `choco install jq`.

### "No opencode.json found"

Create a minimal config first:

```bash
mkdir -p ~/.config/opencode
echo '{}' > ~/.config/opencode/opencode.json
```

Then re-run `sffmc init`.

### A plugin does not load after init

1. Confirm the entry is a directory that contains `index.ts`:
   `ls <entry>/index.ts`.
2. Confirm the key is `plugins`, not `plugin`.
3. Look for `configured plugin path must be a directory` or
   `Plugin entrypoint not found` in the OpenCode log — both mean the entry is
   wrong, not that the plugin is broken.
4. Restart OpenCode. Config is read at startup.

### Permission errors on macOS/Linux

SFFMC installs to `~/.sffmc/plugins/sffmc` by default — no sudo needed. If you
see permission errors, check ownership:

```bash
ls -ld ~/.sffmc ~/.sffmc/plugins
```

## Uninstallation

```bash
sffmc uninstall                  # removes SFFMC entries from plugins
rm -rf ~/.sffmc/plugins/sffmc    # deletes the clone
```

## Contributing (local dev)

If you are contributing to SFFMC, see [CONTRIBUTING.md](../CONTRIBUTING.md).
Point the entries at your working copy instead of `~/.sffmc/plugins/sffmc`; the
host re-reads the plugin files on restart, so edits need a restart, not a
re-install.
