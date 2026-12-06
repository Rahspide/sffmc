// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Where MCP server definitions come from, and what wins.
//
// Two sources exist, and only one of them can actually connect:
//
//  1. `workflow.yaml` → `mcp:` — AUTHORITATIVE.
//     Each entry carries a transport (`stdio` command or `http` url),
//     optional headers and timeouts. This is the only source with enough
//     information to open a connection, so it decides what the runtime talks
//     to. Entries are validated as `McpServerSpec` when they are read
//     (`runtime-config.ts`), so anything reaching this module is well-formed.
//
//  2. `ctx.mcp.list()` — ADVISORY.
//     The v2 plugin API (`@opencode/plugin` 2.4.5, `MCPDomain extends
//     Pick<McpApi, "list">`) returns `{ name, status }` per server and nothing
//     else. There is no command, url or header in that response, and the only
//     read-write editor (`ctx.mcp.transform`) is a config mutation primitive,
//     not a reader. So the host list can never supply a transport; it is used
//     for one thing only — skipping a server the host has explicitly turned
//     off (`disabled`), and warning about ones it reports as failed.
//
// A server absent from the host list is still used: the runtime owns its own
// connection, so a workflow may legitimately point at a server the OpenCode
// host was never told about. That asymmetry is deliberate and is what makes
// the feature useful under v2.

import { createLogger } from "@sffmc/utilities"
import type { HostMcpServer, McpServerSpec } from "./mcp-types.ts"

const log = createLogger("workflow")

export interface SkippedMcpServer {
  readonly name: string
  readonly reason: string
}

export interface ResolvedMcpServers {
  /** Servers the runtime should connect to, in config order. */
  readonly servers: readonly McpServerSpec[]
  /** Entries that were dropped, with the reason (logging + diagnostics). */
  readonly skipped: readonly SkippedMcpServer[]
}

export interface ResolveMcpServerDeps {
  /** Already schema-validated `workflow.yaml` entries. */
  readonly configured: readonly McpServerSpec[]
  /** `ctx.mcp.list()` narrowed to name+status, or null when the host port is
   *  not wired / the call failed. Null means "no opinion", not "no servers". */
  readonly host: readonly HostMcpServer[] | null
}

/** Decide which configured servers the runtime will connect to.
 *
 *  Precedence, in order:
 *   1. duplicate names — first entry wins, later ones are skipped;
 *   2. `disabled: true` in the config — skipped;
 *   3. host status `disabled` — skipped (the user turned the server off);
 *   4. everything else is kept. A host `failed`/`needs_auth` status is logged
 *      but does not block: the runtime dials the server itself and may well
 *      succeed where the host did not. */
export function resolveMcpServers(deps: ResolveMcpServerDeps): ResolvedMcpServers {
  const skipped: SkippedMcpServer[] = []
  const servers: McpServerSpec[] = []
  const seen = new Set<string>()
  const hostByName = new Map<string, string>()
  for (const entry of deps.host ?? []) hostByName.set(entry.name, entry.status.status)

  for (const spec of deps.configured) {
    if (seen.has(spec.name)) {
      skipped.push({ name: spec.name, reason: "duplicate server name (first entry wins)" })
      continue
    }
    seen.add(spec.name)

    if (spec.disabled === true) {
      skipped.push({ name: spec.name, reason: "disabled in workflow config" })
      continue
    }

    const hostStatus = hostByName.get(spec.name)
    if (hostStatus === "disabled") {
      skipped.push({ name: spec.name, reason: "disabled on the OpenCode host" })
      continue
    }
    if (hostStatus === "failed" || hostStatus === "needs_auth") {
      log.warn(
        `mcp: "${spec.name}" is ${hostStatus} on the host; connecting anyway (workflow.yaml is authoritative)`,
      )
    } else if (hostStatus === undefined) {
      log.debug(
        `mcp: "${spec.name}" is not registered with the host; using workflow.yaml only`,
      )
    }

    servers.push(spec)
  }

  return { servers, skipped }
}
