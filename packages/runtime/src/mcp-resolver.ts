// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Parent-context tool discovery + INHERIT resolver.
//
// `discoverParentTools` reads the host tool inventory the plugin context
// exposes (`ctx.toolList`, mapped from v2 `ctx.tool.list()`);
// `resolveInheritedTools` is the runtime-side helper that resolves
// `opts.tools === "INHERIT"` against it.
//
// Both functions are pure (no shared state) and SDK-agnostic — they operate on
// the `PluginContext` port from `runtime.ts`.
//
// wave 2c: discovery is wired, dispatch is not. The v2 plugin context exposes
// no host tool-call surface, so `McpDispatcher.call()` fails closed until the
// wave 2e bridge lands. `resolveInheritedTools()` is therefore unused by
// `callLLM()` right now (v2 `experimental.generate.text` takes no tool list);
// it is kept for that bridge and for the script-side `mcp.list()` primitive.

import { createLogger } from "@sffmc/utilities"
import * as v from "valibot"
import type { PluginContext } from "./runtime.ts"
import type { ResolvedTools, ToolWhitelist } from "./mcp-types.ts"

const log = createLogger("workflow")

/** Valibot schema for the array of tool names `ctx.toolList()` resolves to. */
const ToolNameArraySchema = v.array(v.string())

/** Alias for `ctx.toolList()`'s return type, derived from the schema above. */
export type ToolListResult = v.InferOutput<typeof ToolNameArraySchema>

/** Discover the MCP tool set the parent OpenCode session currently exposes.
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

/** Resolve `opts.tools === "INHERIT"` against the parent context.
 *  Returns either a concrete `string[]` (the discovered tools) or the literal
 *  `"INHERIT"` sentinel when no discovery surface is available.
 *
 *  When `opts.tools` is an array, returns a shallow copy (so callers can
 *  freely mutate without surprising the workflow script). */
export async function resolveInheritedTools(
  optsTools: ToolWhitelist | undefined,
  ctx: PluginContext,
): Promise<ResolvedTools> {
  // undefined → keep the existing "no caller preference" path: the literal
  // "INHERIT" sentinel is returned unchanged.
  if (optsTools === undefined) return "INHERIT"

  // Explicit array → forward a shallow copy.
  if (Array.isArray(optsTools)) return [...optsTools]

  // Literal "INHERIT" → try to resolve against parent context.
  const discovered = await discoverParentTools(ctx)
  if (discovered === null) return "INHERIT" // parent surface unknown
  return discovered
}
