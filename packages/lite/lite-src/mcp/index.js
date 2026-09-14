// `semidex-lite/mcp` — opt-in MCP bridge for Agent API v3.
//
// This module is CLIENT-SIDE. It runs in the integrator's backend, next to
// their MCP client, and exists so that every application does not have to
// re-implement the same six steps (list tools, rewrite schemas, handle
// requires_action, call MCP, build toolResults, continue) and invent its own
// surrogate facade tools to avoid them.
//
// The Semidex server's boundary is unchanged: it still never executes a
// tool, never connects to an MCP server, and never receives MCP credentials.
// See ../client/index.js for the HTTP client this pairs with.
//
// Nothing here imports an MCP SDK. The client is injected and duck-typed on
// listTools()/callTool(), so @modelcontextprotocol/sdk's Client satisfies it
// structurally without semidex-lite taking a dependency on — or pinning a
// version of — the SDK, and without ever touching session lifetime or OAuth.
export { createMcpAgentToolset, McpBridgeError, MCP_BRIDGE_ERROR, AGENT_TOOL_LIMITS } from './toolset.js';
export { McpPolicyError, POLICY_DECISION } from './policy.js';
export {
  convertInputSchema, toAgentToolName, validateArguments, McpSchemaError, SCHEMA_LIMITS,
} from './schema.js';
