// Strict TypeScript consumer check for `semidex-lite/mcp`.
//
// Never executed — `tests/types/tsconfig.json` runs it through `tsc --noEmit`
// (strict) via `npm run typecheck:lite-client`. Its job is to fail the build
// the moment packages/lite/lite-src/mcp/index.d.ts drifts from what a real,
// external, strict TypeScript consumer sees. Every `@ts-expect-error` is a
// NEGATIVE assertion: if the marked line stops erroring, tsc fails with
// "Unused '@ts-expect-error' directive".
import {
  createMcpAgentToolset,
  McpBridgeError,
  MCP_BRIDGE_ERROR,
  AGENT_TOOL_LIMITS,
  convertInputSchema,
  toAgentToolName,
  validateArguments,
  type McpClientLike,
  type McpToolDescriptor,
  type McpListToolsResult,
  type McpAgentToolset,
  type McpAuthorizeInfo,
  type McpAuditRecord,
  type McpToolDiagnostic,
  type McpSnapshot,
  type DeepReadonly,
} from '../../packages/lite/lite-src/mcp/index.js';
import type {
  AgentToolCall, AgentToolDefinition, AgentToolDefinitionsInput, AgentToolResult,
  DeepReadonly as ClientDeepReadonly,
} from '../../packages/lite/lite-src/client/index.js';

/* ── A structurally-satisfying MCP client ──────────────────────────────── */
// This is the load-bearing type claim of the whole bridge: any already-
// connected MCP client satisfies McpClientLike structurally, so semidex-lite
// never has to depend on (or pin a version of) @modelcontextprotocol/sdk.
const client: McpClientLike = {
  async listTools() {
    return { tools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }] };
  },
  async callTool(args: { name: string; arguments?: Record<string, unknown> }) {
    return { structuredContent: { echoed: args.name } };
  },
};

/**
 * A PAGINATED client must be typable. The runtime follows `nextCursor` to the
 * last page, so a consumer has to be able to declare it — otherwise the type
 * describes less than the implementation reads.
 */
const paginatingClient: McpClientLike = {
  async listTools(params?: { cursor?: string }): Promise<McpListToolsResult> {
    const cursor: string | undefined = params?.cursor;
    return cursor === undefined
      ? { tools: [{ name: 'search' }], nextCursor: 'page-2' }
      : { tools: [{ name: 'other' }] };
  },
  async callTool() {
    return {};
  },
};
void paginatingClient;

/** The SDK's shape returns an array in some versions; the union must accept it. */
const arrayReturningClient: McpClientLike = {
  async listTools(): Promise<McpToolDescriptor[]> {
    return [{ name: 'search' }];
  },
  async callTool() {
    return {};
  },
};
void arrayReturningClient;

/* ── Construction ──────────────────────────────────────────────────────── */

const toolset: McpAgentToolset = createMcpAgentToolset({
  client,
  allow: ['search'],
  deny: ['drop_table'],
  namespace: 'store',
  timeoutMs: 15_000,
  maxResultBytes: 64 * 1024,
  authorize: (info: McpAuthorizeInfo) => {
    const phase: 'discovery' | 'execution' = info.phase;
    const name: string = info.tool.name;
    // Annotations are advisory and optional — the type must NOT pretend they exist.
    const hint: unknown = info.tool.annotations?.readOnlyHint;
    void phase; void name; void hint;
    return phase === 'discovery' ? true : { allowed: true, reason: 'session valid' };
  },
  audit: (record: McpAuditRecord) => {
    const event: 'mcp_discovery' | 'mcp_tool_call' = record.event;
    void event;
  },
  mapTool: (tool: McpToolDescriptor) => (tool.name === 'legacy' ? null : { description: 'override' }),
});

// `client` is required.
// @ts-expect-error - missing required client
createMcpAgentToolset({ allow: ['a'] });

// namespace must be a string.
// @ts-expect-error - namespace is not a number
createMcpAgentToolset({ client, allow: ['a'], namespace: 7 });

// allow is a list of strings, not a single string.
// @ts-expect-error - allow must be an array
createMcpAgentToolset({ client, allow: 'search' });

/* ── Discovery ─────────────────────────────────────────────────────────── */

async function useDiscovery(): Promise<void> {
  const snapshot: McpSnapshot = await toolset.discover();
  const id: number = snapshot.id;
  void id;

  // The snapshot is DEEP-readonly, matching the runtime's deep freeze.
  const definitions: ReadonlyArray<DeepReadonly<AgentToolDefinition>> = snapshot.definitions;
  const diagnostics: ReadonlyArray<DeepReadonly<McpToolDiagnostic>> = snapshot.diagnostics;
  void definitions; void diagnostics;

  // A hand-written loop must be able to hand the snapshot's definitions
  // STRAIGHT to agentStep(), with no copy: the client only serializes them.
  // Requiring a deep clone here would have been a type-level tax with no
  // runtime justification — and the two halves of one package would have
  // been mutually incompatible.
  const forAgentStep: AgentToolDefinitionsInput = snapshot.definitions;
  void forAgentStep;

  // A plain mutable array still satisfies the same input — widening an input
  // type never breaks an existing caller.
  const mutableTools: AgentToolDefinitionsInput = [
    { name: 'legacy', inputSchema: { type: 'object', properties: {} } },
  ];
  void mutableTools;

  // Nested schema nodes are readonly all the way down, so the declaration
  // cannot bless a mutation that throws at runtime.
  // @ts-expect-error - deeply readonly
  snapshot.definitions[0].inputSchema.type = 'object';
  // @ts-expect-error - readonly field
  snapshot.id = 99;
  // @ts-expect-error - readonly field
  snapshot.definitions = [];

  await toolset.refresh({ context: { userId: 'u1' } });

  // definitions are READONLY — a caller must not be able to mutate the
  // snapshot the run is bound to.
  // @ts-expect-error - readonly array
  toolset.definitions.push({ name: 'x', inputSchema: { type: 'object' } });

  const firstDiagnostic: McpToolDiagnostic | undefined = toolset.diagnostics[0];
  const code: string | undefined = firstDiagnostic?.code;
  void code;
}
void useDiscovery;

/* ── Execution ─────────────────────────────────────────────────────────── */

async function useExecute(): Promise<void> {
  const calls: AgentToolCall[] = [{ id: 'c1', name: 'store_search', arguments: { query: 'x' } }];
  const results: AgentToolResult[] = await toolset.execute(calls, {
    context: { userId: 'u1' },
    signal: new AbortController().signal,
  });

  // A HAND-WRITTEN continuation loop must be able to pin the snapshot it
  // showed the model. Without `snapshot` on the options type, a strict
  // TypeScript consumer could not express this at all and would silently
  // execute against whatever snapshot happened to be current after a
  // refresh() — the tool set the model was never shown.
  const pinned: McpSnapshot = await toolset.discover();
  await toolset.execute(calls, { snapshot: pinned, context: { userId: 'u1' } });

  // It must be a real snapshot, not any object with the right-looking shape.
  // A STRUCTURALLY COMPLETE forgery must also be rejected: the previous
  // version of this check passed only an incomplete { id: 1 }, which proved
  // that missing fields are caught but not that a full look-alike is. The
  // nominal brand is what makes this fail, mirroring the runtime WeakMap
  // ownership check.
  // @ts-expect-error - a complete but unbranded object is not an McpSnapshot
  await toolset.execute(calls, { snapshot: { id: 1, definitions: [], diagnostics: [] } });
  // @ts-expect-error - a hand-built partial object is not an McpSnapshot either
  await toolset.execute(calls, { snapshot: { id: 1 } });

  // The result union is discriminated on `ok` — narrowing must work.
  for (const result of results) {
    if (result.ok) {
      const output: unknown = result.output;
      void output;
      // @ts-expect-error - `error` exists only on the failure branch
      void result.error;
    } else {
      const err: unknown = result.error;
      void err;
      // @ts-expect-error - `output` exists only on the success branch
      void result.output;
    }
  }
}
void useExecute;

/* ── Bounded loop ──────────────────────────────────────────────────────── */

async function useLoop(): Promise<void> {
  const semidex = { agentStep: async (_args: unknown) => ({ status: 'completed' as const, answer: 'ok' }) };
  const result = await toolset.runAgentLoop({
    client: semidex,
    input: 'how many?',
    systemInstructions: 'Be terse.',
    maxModelSteps: 6,
    maxToolCalls: 12,
    context: { userId: 'u1' },
    signal: new AbortController().signal,
    onStep: (info) => {
      const step: number = info.step;
      const names: string[] = info.toolCalls;
      const failed: number = info.failed;
      void step; void names; void failed;
    },
  });

  // The loop only ever RESOLVES as completed; a ceiling throws instead.
  const status: 'completed' = result.status;
  const answer: string = result.answer;
  const steps: number = result.modelSteps;
  void status; void answer; void steps;

  // `input` is required to start a run.
  // @ts-expect-error - missing input
  await toolset.runAgentLoop({ client: semidex });
}
void useLoop;

/* ── DeepReadonly is a usable public type ──────────────────────────────── */

// Functions must survive DeepReadonly unchanged. Without an explicit
// function branch every function matches `T extends object` and is rewritten
// into a mapped object with no call signature — `{}` — so the exported
// helper would silently destroy any callable it touched.
declare const readonlyFn: DeepReadonly<(a: number, b: string) => boolean>;
const fnResult: boolean = readonlyFn(1, 'x');
void fnResult;

// Objects CARRYING functions keep them callable too.
declare const withMethod: DeepReadonly<{ run: (n: number) => string; label: string }>;
const methodResult: string = withMethod.run(2);
void methodResult;
// ...while their data is still readonly.
// @ts-expect-error - readonly property
withMethod.label = 'changed';

// The MCP entry point re-exports the CLIENT's definition — one type, not two
// copies that can drift. Assigning each to the other proves they are identical.
declare const fromMcp: DeepReadonly<AgentToolDefinition>;
const asClientType: ClientDeepReadonly<AgentToolDefinition> = fromMcp;
const backAgain: DeepReadonly<AgentToolDefinition> = asClientType;
void backAgain;

/* ── Errors and helpers ────────────────────────────────────────────────── */

function useErrors(err: unknown): void {
  if (err instanceof McpBridgeError) {
    const code: string = err.code;
    const details: unknown = err.details;
    void code; void details;
  }
  const maxTools: number = AGENT_TOOL_LIMITS.maxTools;
  const maxBytes: number = AGENT_TOOL_LIMITS.maxToolsJsonBytes;
  void maxTools; void maxBytes;
  const timeoutCode: 'tool_timeout' = MCP_BRIDGE_ERROR.TOOL_TIMEOUT;
  const deniedCode: 'policy_denied' = MCP_BRIDGE_ERROR.POLICY_DENIED;
  void timeoutCode; void deniedCode;

  // The codes are a frozen literal map, not mutable strings.
  // @ts-expect-error - readonly property
  MCP_BRIDGE_ERROR.TOOL_TIMEOUT = 'something_else';
}
void useErrors;

function useSchemaHelpers(): void {
  const schema: AgentToolDefinition['inputSchema'] = convertInputSchema({
    type: 'object',
    properties: { q: { type: 'string' } },
  });
  const name: string = toAgentToolName('catalog.search', 'store');
  const verdict = validateArguments(schema, { q: 'x' });
  if (!verdict.ok) {
    const message: string = verdict.message;
    void message;
  }
  void name;
}
void useSchemaHelpers;
