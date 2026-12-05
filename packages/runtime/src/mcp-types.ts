// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// Types + constants shared across the MCP sub-modules.
//
// Matches MiMo-Code `ToolWhitelist = readonly string[] | "INHERIT"`
// (actor/schema.ts:19). When the value is the string "INHERIT" the parent SDK
// resolves it against the parent actor's available tool set; an explicit array
// is the resolved subset. Kept in sync with `AgentOptions.tools`.
//
// The `Mcp*` transport/spec schemas below are the `workflow.yaml` surface: a
// workflow can declare its own MCP servers, and the runtime connects to them
// with its own client (`mcp-client.ts`). They are valibot schemas rather than
// hand-written interfaces because YAML is external input — the schema is the
// boundary that keeps a typo in a config file from becoming a runtime crash.

import * as v from "valibot"

export type ToolWhitelist = readonly string[] | "INHERIT"

/** Internal type: the shape `callLLM` ultimately forwards to the SDK after
 *  INHERIT resolution. `string[]` means an explicit allowlist; `"INHERIT"` means
 *  "let the parent SDK resolve against its actor row". */
export type ResolvedTools = string[] | "INHERIT"

/** Default cap on MCP tool invocations per workflow run. Conservative: most
 *  workflows will issue <50 MCP calls; 500 leaves headroom for fan-out without
 *  letting a buggy guest loop drain the parent's MCP quota. Overridable per-run
 *  via `cfg.maxMcpCalls`. */
export const DEFAULT_MAX_MCP_CALLS = 500

/** A single MCP call dispatched from a workflow script. */
export interface McpCallRecord {
  /** Tool name as the guest invoked it. */
  name: string
  /** Tool arguments (already JSON-stringified by the sandbox). */
  args: unknown
  /** When the call started (epoch ms) — recorded by the bridge, not the guest,
   *  so it stays out of the determinism-sensitive guest code path. */
  startedMs: number
  /** Outcome status. */
  status: "ok" | "error" | "rejected"
  /** Human-readable error message when `status !== "ok"`. */
  error?: string
}

// ---------------------------------------------------------------------------
// Configurable MCP servers (`workflow.yaml` → `mcp:`)
// ---------------------------------------------------------------------------

/** stdio server: `command` is `[executable, ...args]`, spawned by the runtime.
 *  `environment` is merged over the runtime's own env, so a server inherits
 *  PATH/HOME without the config repeating them. */
const StdioServerTransportSchema = v.looseObject({
  type: v.literal("stdio"),
  command: v.pipe(v.array(v.string()), v.minLength(1)),
  cwd: v.optional(v.string()),
  environment: v.optional(v.record(v.string(), v.string())),
})

/** Streamable-HTTP server: one POST endpoint. `headers` is where an auth
 *  token goes (plain text in the config file, so the config file is the
 *  secret — keep its permissions tight). */
const HttpServerTransportSchema = v.looseObject({
  type: v.literal("http"),
  url: v.pipe(v.string(), v.regex(/^https?:\/\/\S+$/)),
  headers: v.optional(v.record(v.string(), v.string())),
})

export const McpServerTransportSchema = v.variant("type", [
  StdioServerTransportSchema,
  HttpServerTransportSchema,
])

export type McpServerTransport = v.InferOutput<typeof McpServerTransportSchema>

/** One entry of the `mcp:` list.
 *
 *  `name` is the namespace prefix every tool of this server gets
 *  (`name + "__" + tool`), so it must be a stable identifier. A double
 *  underscore is rejected: it would make the qualified name ambiguous. */
export const McpServerSpecSchema = v.looseObject({
  name: v.pipe(v.string(), v.regex(/^[A-Za-z0-9-]+(_[A-Za-z0-9-]+)*$/)),
  transport: McpServerTransportSchema,
  /** Per-call and per-handshake timeout. Default: 30s / 15s. */
  timeoutMs: v.optional(v.number()),
  /** Present and true keeps the entry in the config as documentation while
   *  the runtime ignores it. */
  disabled: v.optional(v.boolean()),
})

export type McpServerSpec = v.InferOutput<typeof McpServerSpecSchema>

/** What the host (`ctx.mcp.list()`) knows about a server: a name and a status,
 *  nothing more. The v2 plugin API exposes no transport details, which is why
 *  `workflow.yaml` is the authoritative source for how to connect. */
export const HostMcpServerSchema = v.looseObject({
  name: v.string(),
  status: v.looseObject({ status: v.string() }),
})

export type HostMcpServer = v.InferOutput<typeof HostMcpServerSchema>

/** The shape `ctx.mcp.list()` returns, narrowed to what discovery reads. */
export const HostMcpListSchema = v.looseObject({
  data: v.array(HostMcpServerSchema),
})

export type HostMcpList = v.InferOutput<typeof HostMcpListSchema>
