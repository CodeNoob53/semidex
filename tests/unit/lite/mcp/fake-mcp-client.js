// A fake MCP client for the bridge tests. NO NETWORK, no MCP SDK.
//
// The bridge duck-types `listTools()`/`callTool()`, which is exactly what
// makes this possible: the tests exercise the real bridge against a
// controllable session, and no test ever reaches a third-party MCP server.
// Deliberately generic names throughout — the bridge is library code for any
// MCP server, so the tests must not read as a tuning exercise for one vendor.

/**
 * @param {{
 *   tools?: Object[],
 *   handlers?: Record<string, (args: Object) => unknown>,
 *   onListTools?: () => void,
 * }} opts
 */
export function createFakeMcpClient({ tools = [], handlers = {}, onListTools } = {}) {
  const calls = [];
  let listCount = 0;
  let currentTools = tools;

  return {
    calls,
    get listCount() { return listCount; },
    /** Simulates the MCP server's tool list changing under us. */
    setTools(next) { currentTools = next; },

    async listTools() {
      listCount += 1;
      onListTools?.();
      return { tools: currentTools };
    },

    async callTool({ name, arguments: args }) {
      calls.push({ name, arguments: args });
      const handler = handlers[name];
      if (!handler) return { content: [{ type: 'text', text: `no handler for ${name}` }], isError: true };
      return handler(args ?? {});
    },
  };
}

/** A Semidex client stub whose agentStep() replays a scripted sequence. */
export function createFakeSemidexClient(script) {
  const seen = [];
  let i = 0;
  return {
    seen,
    async agentStep(args) {
      seen.push(args);
      const next = script[i++];
      if (!next) throw new Error(`fake agentStep: no scripted step ${i}`);
      if (typeof next === 'function') return next(args);
      return next;
    },
  };
}

/** A minimal read-only tool descriptor with a v3-compatible schema. */
export function readOnlyTool(name, extra = {}) {
  return {
    name,
    description: `Read ${name}`,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    ...extra,
  };
}
