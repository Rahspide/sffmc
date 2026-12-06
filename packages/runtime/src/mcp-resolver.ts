// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Tool discovery + the INHERIT resolver.
//
// Two inventories exist and they answer different questions:
//
//  - HOST tools (`ctx.tool.list()` → port `toolList`): what OpenCode itself
//    registered — file access, shell, search, and every MCP tool the host
//    federates. These are handed to an LLM via `agent({ tools })`.
//
//  - SERVER tools (`mcp-registry.ts`): what the runtime's own MCP client can
//    reach directly, named `server__tool`. These are what `mcp.call()` can
//    dispatch.
//
// `resolveInheritedTools()` merges both: a workflow that says `tools:
// "INHERIT"` means "everything the agent could plausibly use", and that is
// host tools plus the runtime's own server tools. Duplicates collapse.
//
// Both functions are pure (no shared state) and SDK-agnostic — they operate on
// the `PluginContext` port from `runtime.ts` and the `McpToolRouter` from
// `mcp-registry.ts`.

import { createLogger } from "@sffmc/utilities"
import * as v from "valibot"
import type { PluginContext } from "./runtime.ts"
import type { McpToolRouter } from "./mcp-registry.ts"
import type { ResolvedTools, ToolWhitelist } from "./mcp-types.ts"

const log = createLogger("workflow")

/** Valibot schema for the array of tool names `ctx.toolList()` resolves to. */
const ToolNameArraySchema = v.array(v.string())

/** Alias for `ctx.toolList()`'s return type, derived from the schema above. */
export type ToolListResult = v.InferOutput<typeof ToolNameArraySchema>

/** Discover the host's tool set (`ctx.tool.list()`).
 *
 *  Returns the resolved array of tool names, or null when no discovery
 *  surface is available. `null` is distinct from `[]` — the latter means
 *  the parent explicitly has no tools; null means "unknown". */
export async function discoverParentTools(
  ctx: PluginContext,
): Promise<string[] | null> {
  const list = ctx.toolList
  if (!list) return null

  try {
    const raw = await list()
    if (!v.is(ToolNameArraySchema, raw)) {
      log.debug("ctx.toolList() returned a non string[] value; ignoring")
      return null
    }
    return [...raw]
  } catch (e) {
    log.debug("ctx.toolList() failed; falling back:", e)
    return null
  }
}

/** Discover the runtime's own MCP server tools (`server__tool`).
 *
 *  Returns `[]` — not null — when the router has nothing: an empty catalogue
 *  is a fact ("no server tools"), while a failed listing already produced a
 *  logged warning inside the registry and its servers are skipped there. */
export async function discoverServerTools(
  router: McpToolRouter,
): Promise<string[]> {
  try {
    return [...(await router.listTools())]
  } catch (e) {
    log.debug("MCP server tool discovery failed; ignoring:", e)
    return []
  }
}

/** Resolve `opts.tools === "INHERIT"` against both inventories.
 *  Returns either a concrete `string[]` (the discovered tools) or the literal
 *  `"INHERIT"` sentinel when host discovery is unavailable and no server tools
 *  exist.
 *
 *  When `opts.tools` is an array, returns a shallow copy (so callers can
 *  freely mutate without surprising the workflow script). */
export async function resolveInheritedTools(
  optsTools: ToolWhitelist | undefined,
  ctx: PluginContext,
  router?: McpToolRouter,
): Promise<ResolvedTools> {
  // undefined → keep the existing "no caller preference" path: the literal
  // "INHERIT" sentinel is returned unchanged.
  if (optsTools === undefined) return "INHERIT"

  // Explicit array → forward a shallow copy.
  if (Array.isArray(optsTools)) return [...optsTools]

  // Literal "INHERIT" → resolve against host + server inventories.
  const host = await discoverParentTools(ctx)
  const servers = router === undefined ? [] : await discoverServerTools(router)

  if (host === null && servers.length === 0) return "INHERIT" // nothing known
  const merged = new Set<string>(host ?? [])
  for (const name of servers) merged.add(name)
  return [...merged]
}
