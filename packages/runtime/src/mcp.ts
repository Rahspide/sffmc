// SPDX-License-Identifier: MIT
// @sffmc/runtime — see ../../LICENSE

// MCP bridge for workflow scripts — barrel re-export.
//
// Workflows run inside a quickjs-emscripten WASM sandbox with no Node.js /
// Web surface. To call MCP tools, the script has TWO mechanisms:
//   1) `tools: "INHERIT"` on `agent()` opts — the parent's tool list is
//      forwarded to the LLM so any tool_use is dispatched via the parent SDK.
//   2) The `mcp.*` host functions (`mcp.list()`, `mcp.call(name, args)`)
//      injected as guest globals so a script can invoke an MCP tool DIRECTLY
//      without round-tripping through an LLM (per MiMo design w5-6 §6).
//
// All logic lives in the sibling mcp-* modules. This barrel re-exports the
// public surface so existing call sites (`import { McpBridge } from "./mcp.ts"`)
// keep working without any churn.

export {
  DEFAULT_MAX_MCP_CALLS,
  type McpCallRecord,
  type ToolWhitelist,
  type ResolvedTools,
  type McpServerSpec,
  type McpServerTransport,
  type HostMcpServer,
} from "./mcp-types.ts"

export { discoverParentTools, discoverServerTools, resolveInheritedTools } from "./mcp-resolver.ts"

export { McpBridge, makeMcpPrimitives } from "./mcp-bridge.ts"

// wave 2e — the runtime-owned MCP client. Exposed from the barrel so the
// plugin entry, the dispatcher and the tests share one import surface.
export { McpServerClient, mcpBackoffMs } from "./mcp-client.ts"
export { McpRegistry, qualifyToolName, MCP_TOOL_SEPARATOR } from "./mcp-registry.ts"
export type { McpToolRouter } from "./mcp-registry.ts"
export { resolveMcpServers } from "./mcp-discovery.ts"
export type { ResolvedMcpServers, SkippedMcpServer } from "./mcp-discovery.ts"
export { createTransport } from "./mcp-transport.ts"
export type { McpTransport, McpTransportRequest } from "./mcp-transport.ts"
export {
  McpError,
  McpProtocolError,
  McpRpcError,
  McpTimeoutError,
  McpToolError,
  McpToolNotFoundError,
  McpTransportError,
} from "./mcp-errors.ts"