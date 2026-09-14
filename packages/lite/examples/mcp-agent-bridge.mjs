#!/usr/bin/env node
// Runnable example: the opt-in MCP bridge for Agent API v3.
//
//   node node_modules/semidex-lite/examples/mcp-agent-bridge.mjs
//
// Uses an IN-MEMORY fake MCP server so it runs with no MCP credentials and
// no third-party service. Swap `fakeMcpClient` for a real, already-connected
// `@modelcontextprotocol/sdk` Client and nothing else changes: the bridge
// only needs listTools() and callTool().
//
// WHAT THIS DEMONSTRATES
//   1. an explicit allowlist (nothing is exposed by default)
//   2. discovery, and the diagnostics explaining every exclusion
//   3. a bounded agent loop over agentStep()
//   4. a read-only tool actually running
//   5. a write tool REFUSED, even though the MCP server calls it safe
//   6. an audit callback that carries no payloads or secrets
//
// Requires a running Semidex server and an agent-scoped key:
//   npx semidex-lite key add --name my-agent --collection "*" --operation agent
//   SEMIDEX_URL=... SEMIDEX_KEY=... node ... mcp-agent-bridge.mjs
import { createSemidexClient } from 'semidex-lite/client';
import { createMcpAgentToolset, McpBridgeError } from 'semidex-lite/mcp';

// ── A fake MCP server ──────────────────────────────────────────────────────
// Three tools, deliberately including two the bridge must NOT expose.
const FAKE_TOOLS = [
  {
    name: 'inventory.lookup',
    description: 'Look up the stock level of an item.',
    // MCP hints are ADVISORY. The bridge never grants access based on them.
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { sku: { type: 'string', description: 'Item identifier' } },
      required: ['sku'],
      additionalProperties: false,
    },
  },
  {
    name: 'inventory.adjust',
    description: 'Change the stock level of an item.',
    // Note the hint: this server calls a WRITE tool read-only. A bridge that
    // trusted annotations would expose it. This one requires it to be named
    // in `allow`, and it is not.
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { sku: { type: 'string' }, delta: { type: 'integer' } },
      required: ['sku', 'delta'],
    },
  },
  {
    name: 'inventory.search',
    description: 'Search items with a regex — schema uses `pattern`.',
    // `pattern` is a RESTRICTION Agent v3 cannot express. The bridge excludes
    // the tool rather than dropping the constraint, because dropping it would
    // widen what this tool accepts beyond what its author declared.
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string', pattern: '^[a-z0-9-]+$' } },
      required: ['expression'],
    },
  },
];

const STOCK = { 'widget-a': 4173, 'widget-b': 12 };

const fakeMcpClient = {
  async listTools() {
    return { tools: FAKE_TOOLS };
  },
  async callTool({ name, arguments: args }) {
    if (name === 'inventory.lookup') {
      const units = STOCK[args.sku];
      if (units === undefined) {
        // A tool-level failure is `isError`, and reaches the model as a real
        // error rather than a fabricated success.
        return { isError: true, content: [{ type: 'text', text: `unknown sku ${args.sku}` }] };
      }
      return { structuredContent: { sku: args.sku, units } };
    }
    // Unreachable in this example: the bridge refuses to expose or call it.
    throw new Error(`the bridge should never have called ${name}`);
  },
};

// ── The bridge ─────────────────────────────────────────────────────────────
const auditLog = [];

const toolset = createMcpAgentToolset({
  client: fakeMcpClient,

  // DENY BY DEFAULT. Only this one name is callable. `inventory.adjust` is
  // absent, so it is never described to the model and never executed —
  // regardless of what the MCP server's annotations claim about it.
  allow: ['inventory.lookup'],

  // Belt and braces: an explicit deny can never be overridden by anything.
  deny: ['inventory.adjust'],

  namespace: 'store',

  // Re-invoked before EVERY tools/call, with the arguments the model chose.
  // Permissions can depend on the user, the session and the arguments, so
  // the discovery-time decision is not the one that gates the side effect.
  authorize: ({ tool, phase, arguments: args, context }) => {
    if (phase === 'execution' && !context?.userId) {
      return { allowed: false, reason: 'no authenticated user on this request' };
    }
    if (phase === 'execution' && typeof args?.sku === 'string' && args.sku.startsWith('internal-')) {
      return { allowed: false, reason: 'internal SKUs are not exposed to agents' };
    }
    void tool;
    return true;
  },

  timeoutMs: 10_000,
  maxResultBytes: 64 * 1024,

  // Codes, counts and timings only. Arguments, outputs and your private
  // `context` are deliberately never passed here.
  audit: (record) => auditLog.push(record),
});

const snapshot = await toolset.discover();

console.log('Exposed to the model:', snapshot.definitions.map((d) => d.name));
console.log('Excluded, and why:');
for (const d of snapshot.diagnostics) {
  console.log(`  - ${d.name}: [${d.code}] ${d.message.split('.')[0]}.`);
}

// ── The bounded loop ───────────────────────────────────────────────────────
const semidex = createSemidexClient({
  baseUrl: process.env.SEMIDEX_URL ?? 'http://127.0.0.1:8642',
  apiKey: process.env.SEMIDEX_KEY ?? '',
});

try {
  const result = await toolset.runAgentLoop({
    client: semidex,
    input: 'How many units of widget-a are in stock? Answer with the number.',
    systemInstructions: 'You are an inventory assistant. Use the tools provided; do not guess.',
    maxModelSteps: 4,
    maxToolCalls: 8,
    // Your private per-request data. Reaches `authorize` only — never the
    // model, and never the Semidex server.
    context: { userId: 'demo-user' },
    onStep: ({ step, toolCalls, failed }) => {
      console.log(`  step ${step}: ${toolCalls.join(', ')}${failed ? ` (${failed} failed)` : ''}`);
    },
  });

  console.log('\nAnswer:', result.answer);
  console.log(`Model steps: ${result.modelSteps}, tool calls: ${result.toolCallCount}`);
} catch (err) {
  if (err instanceof McpBridgeError) {
    console.error(`\nBridge stopped in a controlled way [${err.code}]: ${err.message}`);
  } else {
    console.error('\nRequest failed:', err?.message ?? err);
    console.error('Is the server running, and SEMIDEX_KEY scoped with --operation agent?');
  }
  process.exitCode = 1;
}

// ── What a write attempt looks like ────────────────────────────────────────
// The model can only ever name a tool it was shown, but a direct call proves
// the gate holds independently of what the model does.
const refused = await toolset.execute(
  [{ id: 'manual-1', name: 'store_inventory_adjust', arguments: { sku: 'widget-a', delta: -100 } }],
  { context: { userId: 'demo-user' } },
);
console.log('\nDirect call to the write tool:', JSON.stringify(refused[0]));

console.log('\nAudit records (no arguments, no outputs, no secrets):');
for (const record of auditLog) console.log(' ', JSON.stringify(record));
