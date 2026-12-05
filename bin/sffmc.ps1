# sffmc.ps1 — SFFMC plugin CLI for Windows PowerShell
# Subcommands: init, update, uninstall, doctor, path, help
#
# Resolves SFFMC_DIR from the script's own location.
# Safe to run from anywhere; no admin required.

param(
    [Parameter(Position = 0)]
    [string]$Command,

    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Args
)

$ErrorActionPreference = "Stop"

# --- resolve SFFMC_DIR ------------------------------------------------
$ScriptPath = Split-Path $MyInvocation.MyCommand.Path -Parent
$SFFMC_DIR = Split-Path $ScriptPath -Parent

# --- helpers ----------------------------------------------------------
function Write-Info  { Write-Host "[sffmc] $args" -ForegroundColor Cyan }
function Write-Ok    { Write-Host "[sffmc] $args" -ForegroundColor Green }
function Write-Warn  { Write-Host "[sffmc] $args" -ForegroundColor Yellow }
function Write-Err   { Write-Host "[sffmc] $args" -ForegroundColor Red }

# --- usage ------------------------------------------------------------
function Show-Usage {
@"
Usage: sffmc <command> [options]

Commands:
  init [--minimal|--all|--only <pkg,...>|--yes]
                              Add SFFMC plugin directories to opencode.json
                              (OpenCode v2: the "plugins" key).
                              --minimal (default): safety, memory, runtime, cognition
                              --all:            every installable plugin package
                              --only p1,p2,...: specific packages
                              --yes:            skip confirmation prompt
  update                      git pull + re-init
  uninstall                   Remove all SFFMC entries from opencode.json
  doctor                      Run 9-check diagnostic
  path                        Print install directory
  help                        Show this help

Notes:
  OpenCode v2 loads plugin DIRECTORIES: each entry names a directory whose
  index.ts default-exports a plugin. Cognition ships three ids, so it takes
  three entries. "utilities" is a shared library, not a plugin entry.

Examples:
  sffmc init                  # Default: safety, memory, runtime, cognition
  sffmc init --all            # Every installable plugin package
  sffmc init --only runtime,cognition  # Specific packages
  sffmc update                # Pull latest + re-sync config
  sffmc doctor                # Full diagnostic
  sffmc uninstall             # Remove all entries

Environment:
  OPENCODE_CONFIG             Use this opencode.json instead of auto-detection
"@
}

# --- detect opencode config path --------------------------------------
function Get-ConfigPath {
    if ($env:OPENCODE_CONFIG) { return $env:OPENCODE_CONFIG }
    $xdg = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME ".config" }
    $config = Join-Path $xdg "opencode\opencode.json"
    if (-not (Test-Path $config)) {
        $config = Join-Path $HOME ".config\opencode\opencode.json"
    }
    return $config
}

# --- plugin directories per package -----------------------------------
# OpenCode v2 loads DIRECTORIES, not files: the loader resolves `index.ts`
# (or `server.ts`) inside the directory and silently drops a path that is a
# file. Cognition ships three independent plugin ids, so it maps to three
# directories.
$SFFMC_DIR_FWD = ($SFFMC_DIR -replace '\\','/').TrimEnd('/')

$PKG_DIRS = @{
    "safety"    = @("packages/safety/src")
    "memory"    = @("packages/memory/src")
    "runtime"   = @("packages/runtime/src")
    "cognition" = @(
        "packages/cognition/src/max-mode/src",
        "packages/cognition/src/compose/src",
        "packages/cognition/src/health/src"
    )
}

$MINIMAL_PKGS = "safety,memory,runtime,cognition"
$ALL_PKGS     = "safety,memory,runtime,cognition"

# jq prelude: an entry is a string path or {"package": ..., "options": ...};
# `target` returns it without the file:// scheme.
$JQ_TARGET_FILTER = 'def target: if type=="string" then (ltrimstr("file://") | rtrimstr("/")) elif type=="object" then (.package // "") else "" end;'
# v1 entries pointed at files inside this repo; v2 drops them silently.
$JQ_V1_FILTER = 'def sffmc_v1_file: (type=="string") and ((target | startswith($dir + "/packages/")) and (target | endswith("/index.ts")));'

function Resolve-Plugins {
    param([string]$Names)  # comma-separated
    $result = @()
    foreach ($name in ($Names -split ',' | ForEach-Object { $_.Trim() })) {
        if (-not $name) { continue }
        if ($PKG_DIRS.ContainsKey($name)) {
            foreach ($dir in $PKG_DIRS[$name]) { $result += "$SFFMC_DIR_FWD/$dir" }
        } elseif ($name -eq "utilities") {
            Write-Warn "utilities is a shared library, not a plugin entry - nothing to add"
        } else {
            Write-Warn "Unknown package: $name (skipping)"
        }
    }
    return $result
}

# Write UTF-8 without BOM: jq output through Out-File adds a BOM on
# Windows PowerShell 5.1, which some JSON readers reject.
function Write-JsonFile {
    param([string]$Path, [string]$Json)
    $text = ($Json.TrimEnd("`r","`n")) + "`n"
    [System.IO.File]::WriteAllText($Path, $text, (New-Object System.Text.UTF8Encoding $false))
}

# --- init subcommand --------------------------------------------------
function Invoke-Init {
    $mode = "minimal"
    $yes  = $false
    $only = $null
    $rest = @()

    for ($i = 0; $i -lt $Args.Count; $i++) {
        switch ($Args[$i]) {
            "--minimal" { $mode = "minimal" }
            "--all"     { $mode = "all" }
            "--only"    { $mode = "only"; if (++$i -lt $Args.Count) { $only = $Args[$i] } else { Write-Err "--only requires a comma-separated list"; exit 2 } }
            "--yes"     { $yes = $true }
            "-h"        { Show-Usage; exit 0 }
            "--help"    { Show-Usage; exit 0 }
            default     { Write-Err "Unknown option: $($Args[$i])"; Show-Usage; exit 2 }
        }
    }

    if ($env:SFFMC_AUTO_YES -eq "1" -or $env:SFFMC_AUTO_YES -eq "true") {
        $yes = $true
    }

    # Check for jq
    if (!(Get-Command jq -ErrorAction SilentlyContinue)) {
        Write-Err "jq is required for opencode.json editing."
        Write-Err "  Install via: winget install jqlang.jq  or  choco install jq"
        Write-Err "  Or add to PATH from: https://jqlang.github.io/jq/download/"
        exit 2
    }

    $config = Get-ConfigPath
    if (!(Test-Path $config)) {
        Write-Err "No opencode.json found at: $config"
        Write-Err "Create one first (e.g. echo '{}' > config) and run sffmc init again."
        exit 2
    }

    # Determine plugin paths to add
    $wanted = @()
    switch ($mode) {
        "minimal" {
            $wanted = @(Resolve-Plugins $MINIMAL_PKGS)
            Write-Info "Minimal install: safety, memory, runtime + 3 cognition plugins"
        }
        "all" {
            $wanted = @(Resolve-Plugins $ALL_PKGS)
            Write-Info "Full install: every installable plugin package (utilities is a library)"
        }
        "only" {
            $wanted = @(Resolve-Plugins $only)
            Write-Info "Selective install: adding requested packages"
        }
    }

    if ($wanted.Count -eq 0) {
        Write-Err "No valid packages to add."
        exit 2
    }

    Write-Host ""
    foreach ($p in $wanted) { Write-Host "  + $p" }
    Write-Host ""

    if (-not $yes) {
        $answer = Read-Host "[sffmc] Add these to $config? [Y/n]"
        if ($answer -eq "n" -or $answer -eq "N") {
            Write-Info "Aborted."
            exit 0
        }
    }

    # v2 migrated the v1 key to "plugins"; a leftover v1 list is inert but
    # confusing, so point it out rather than editing it behind the user's back.
    $legacyCount = (& jq -r 'if (.plugin | type) == "array" then (.plugin | length) else 0 end' $config)
    if ([int]$legacyCount -gt 0) {
        Write-Warn "This config still has a v1 `"plugin`" list ($legacyCount entries). OpenCode v2 reads `"plugins`"; the v1 key is left untouched."
    }

    # Plan the edit before touching anything: drop stale v1 file entries and
    # append the directories that are not listed yet. Nothing is written when
    # the plan changes nothing, so a second run is a true no-op.
    $addJson = @($wanted) | ConvertTo-Json -Compress
    if ($wanted.Count -eq 1) { $addJson = "[$addJson]" }
    $planFilter = $JQ_TARGET_FILTER + $JQ_V1_FILTER + @'

    . as $cfg
    | [ ($cfg.plugins // [])[] | select(sffmc_v1_file | not) ] as $kept
    | [ $add[] | select(. as $a | ([ $kept[] | target ] | index($a)) == null) ] as $missing
    | { doc: ($cfg + { plugins: ($kept + $missing) }),
        added: ($missing | length),
        removed: ((($cfg.plugins // []) | length) - ($kept | length)) }
'@
    $plan = (& jq -c --arg dir $SFFMC_DIR_FWD --argjson add $addJson $planFilter $config)
    if ($LASTEXITCODE -ne 0 -or -not $plan) {
        Write-Err "Could not parse $config as JSON. Nothing written."
        exit 2
    }
    $added   = [int](($plan | & jq -r '.added') -join "")
    $removed = [int](($plan | & jq -r '.removed') -join "")

    if ($added -eq 0 -and $removed -eq 0) {
        Write-Ok "All requested plugins already in config. Nothing to do."
        exit 0
    }

    if ($removed -gt 0) {
        Write-Info "Replacing $removed v1 file path(s) with v2 plugin directories"
    }

    # Backup
    $backup = "$config.bak-sffmc-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item $config $backup
    Write-Ok "Backed up config to $(Split-Path $backup -Leaf)"

    # Write back atomically, then prove the result parses
    $doc = ($plan | & jq -c '.doc')
    $tmpFile = "$config.tmp"
    Write-JsonFile -Path $tmpFile -Json $doc
    & jq -e . $tmpFile > $null
    if ($LASTEXITCODE -ne 0) {
        Remove-Item -Force $tmpFile
        Write-Err "Generated config is not valid JSON - nothing written. Restore from $(Split-Path $backup -Leaf)."
        exit 2
    }
    Move-Item -Force $tmpFile $config

    Write-Ok "Added $added plugin directory entry/entries to $config"
    if ($removed -gt 0) { Write-Info "Removed $removed stale v1 file path(s)" }
    Write-Host ""
    Write-Info "Restart OpenCode for changes to take effect."
    Write-Info "Verify with: sffmc doctor"
}

# --- update subcommand ------------------------------------------------
function Invoke-Update {
    Write-Info "Updating SFFMC from git..."
    Push-Location $SFFMC_DIR
    try {
        git fetch origin --tags 2>&1 | ForEach-Object { Write-Host "  $_" }
        git pull --ff-only 2>&1 | ForEach-Object { Write-Host "  $_" }
        $head = (git rev-parse --short HEAD 2>$null) -replace "`n|`r", ""
        Write-Ok "Updated to $head"
    } finally {
        Pop-Location
    }
    Write-Host ""
    Write-Info "Re-syncing opencode.json..."
    Invoke-Init @Args
}

# --- uninstall subcommand ---------------------------------------------
function Invoke-Uninstall {
    $config = Get-ConfigPath
    if (!(Test-Path $config)) {
        Write-Err "No opencode.json found at: $config"
        exit 2
    }

    if (!(Get-Command jq -ErrorAction SilentlyContinue)) {
        Write-Err "jq is required."
        exit 2
    }

    $prefix = $SFFMC_DIR_FWD
    $countFilter = $JQ_TARGET_FILTER + @'

    [ (.plugins // [])[] | select(target | startswith($dir + "/packages/")) ] | length
'@
    $count = [int]((& jq -r --arg dir $prefix $countFilter $config) -join "")

    if ($count -eq 0) {
        Write-Info "No SFFMC entries found in config. Nothing to uninstall."
        exit 0
    }

    Write-Info "Found $count SFFMC plugin(s) in $config"
    $answer = Read-Host "[sffmc] Remove them? [y/N]"
    if ($answer -ne "y" -and $answer -ne "Y") {
        Write-Info "Aborted."
        exit 0
    }

    $backup = "$config.bak-sffmc-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item $config $backup
    Write-Ok "Backed up to $(Split-Path $backup -Leaf)"

    $removeFilter = $JQ_TARGET_FILTER + @'

    .plugins = [ (.plugins // [])[] | select((target | startswith($dir + "/packages/")) | not) ]
'@
    $tmpFile = "$config.tmp"
    $doc = (& jq -c --arg dir $prefix $removeFilter $config)
    if ($LASTEXITCODE -ne 0 -or -not $doc) {
        Write-Err "Could not parse $config as JSON. Nothing written."
        exit 2
    }
    Write-JsonFile -Path $tmpFile -Json $doc
    & jq -e . $tmpFile > $null
    if ($LASTEXITCODE -ne 0) {
        Remove-Item -Force $tmpFile
        Write-Err "Generated config is not valid JSON - nothing written. Restore from $(Split-Path $backup -Leaf)."
        exit 2
    }
    Move-Item -Force $tmpFile $config

    Write-Ok "Removed $count SFFMC plugin(s) from $config"
    Write-Info "Restart OpenCode for changes to take effect."
}

# --- doctor subcommand ------------------------------------------------
function Invoke-Doctor {
    $healthScript = Join-Path $SFFMC_DIR "scripts\run-health.ts"
    if (!(Test-Path $healthScript)) {
        Write-Err "Health script not found: $healthScript"
        exit 2
    }

    if (!(Get-Command bun -ErrorAction SilentlyContinue)) {
        Write-Err "bun is required to run the doctor diagnostic. Install: https://bun.sh"
        exit 2
    }

    Write-Info "Running 9-check diagnostic..."
    Push-Location $SFFMC_DIR
    try {
        bun run $healthScript
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    } finally {
        Pop-Location
    }
}

# --- path subcommand --------------------------------------------------
function Invoke-Path {
    Write-Host $SFFMC_DIR
}

# --- dispatch ---------------------------------------------------------
if (-not $Command) {
    Show-Usage
    exit 0
}

switch ($Command) {
    "init"       { Invoke-Init @Args; break }
    "update"     { Invoke-Update @Args; break }
    "uninstall"  { Invoke-Uninstall @Args; break }
    "doctor"     { Invoke-Doctor @Args; break }
    "path"       { Invoke-Path; break }
    "help"       { Show-Usage; break }
    "--help"     { Show-Usage; break }
    "-h"         { Show-Usage; break }
    default      { Write-Err "Unknown command: $Command"; Show-Usage; exit 2 }
}
