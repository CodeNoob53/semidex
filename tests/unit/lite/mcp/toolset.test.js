// createMcpAgentToolset() — discovery, policy enforcement at execution time,
// failure mapping, bounded loop, and snapshot immutability.
//
// Every test runs against a fake in-process MCP client. No network, no MCP
// SDK, no third-party server is ever contacted by `npm test`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMcpAgentToolset, McpBridgeError, MCP_BRIDGE_ERROR,
} from '../../../../packages/lite/lite-src/mcp/index.js';
import { createFakeMcpClient, createFakeSemidexClient, readOnlyTool } from './fake-mcp-client.js';

const OK = (output) => ({ structuredContent: output });

describe('discovery -> AgentToolDefinition[]', () => {
  it('converts an allowlisted MCP tool into a v3 definition', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('search_catalog')] });
    const toolset = createMcpAgentToolset({ client, allow: ['search_catalog'] });
    const snapshot = await toolset.discover();

    assert.deepEqual([...snapshot.definitions], [{
      name: 'search_catalog',
      description: 'Read search_catalog',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        additionalProperties: false,
      },
    }]);
    assert.equal(toolset.snapshotId, 1);
  });

  it('exposes NOTHING by default — a tool must be named to appear', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('search'), readOnlyTool('delete_all')] });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();
    assert.deepEqual(toolset.definitions.map((d) => d.name), ['search']);
    assert.equal(toolset.diagnostics.find((d) => d.name === 'delete_all').code, 'not_allowlisted');
  });

  it('accessing definitions before discover() throws rather than returning an empty list', async () => {
    // An empty array would read as "this server has no tools", which is a
    // different and misleading claim.
    const toolset = createMcpAgentToolset({ client: createFakeMcpClient(), allow: ['x'] });
    assert.throws(() => toolset.definitions, (err) => err.code === MCP_BRIDGE_ERROR.NOT_DISCOVERED);
  });

  it('a tools/list transport failure is a typed discovery error', async () => {
    const client = { listTools: async () => { throw new Error('socket hang up'); }, callTool: async () => ({}) };
    const toolset = createMcpAgentToolset({ client, allow: ['x'] });
    await assert.rejects(() => toolset.discover(), (err) => err.code === MCP_BRIDGE_ERROR.DISCOVERY_FAILED);
  });
});

describe('namespace and name collisions', () => {
  it('namespace prefixes every exposed tool name', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('search')] });
    const toolset = createMcpAgentToolset({ client, allow: ['search'], namespace: 'store' });
    await toolset.discover();
    assert.deepEqual(toolset.definitions.map((d) => d.name), ['store_search']);
  });

  it('two MCP tools colliding on one agent name exclude BOTH, and say so', async () => {
    // `a.b` and `a-b` both sanitize to `a_b`. Keeping either would mean the
    // allowlist entry for the loser silently stops meaning what it says, and
    // a model call to `a_b` dispatches to whichever happened to win.
    const client = createFakeMcpClient({ tools: [readOnlyTool('a.b'), readOnlyTool('a-b')] });
    const toolset = createMcpAgentToolset({ client, allow: ['a.b', 'a-b'] });
    await toolset.discover();

    assert.equal(toolset.definitions.length, 0, 'neither tool may silently shadow the other');
    const collisions = toolset.diagnostics.filter((d) => d.code === 'name_collision');
    assert.equal(collisions.length, 2, 'both tools must be reported');
    assert.match(collisions[0].message, /mapTool|namespace/);
  });

  it('mapTool resolves a collision by renaming one side', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('a.b'), readOnlyTool('a-b')] });
    const toolset = createMcpAgentToolset({
      client,
      allow: ['a.b', 'a-b'],
      mapTool: (t) => (t.name === 'a-b' ? { name: 'a_b_dashed' } : undefined),
    });
    await toolset.discover();
    assert.deepEqual(toolset.definitions.map((d) => d.name).sort(), ['a_b', 'a_b_dashed']);
  });
});

describe('incompatible schemas exclude the tool, with a diagnostic', () => {
  it('a tool with an unconvertible schema is EXCLUDED, not silently simplified', async () => {
    const client = createFakeMcpClient({
      tools: [
        readOnlyTool('good'),
        { name: 'bad', inputSchema: { type: 'object', properties: { a: { type: 'string', pattern: '^x$' } } } },
      ],
    });
    const toolset = createMcpAgentToolset({ client, allow: ['good', 'bad'] });
    await toolset.discover();

    assert.deepEqual(toolset.definitions.map((d) => d.name), ['good']);
    const diag = toolset.diagnostics.find((d) => d.name === 'bad');
    assert.equal(diag.code, 'unsupported_schema_keyword');
    assert.match(diag.message, /pattern/);
  });

  it('mapTool supplies an explicit schema for a tool that could not be converted', async () => {
    const client = createFakeMcpClient({
      tools: [{ name: 'bad', inputSchema: { type: 'object', properties: { a: { type: 'string', pattern: '^x$' } } } }],
      handlers: { bad: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({
      client,
      allow: ['bad'],
      mapTool: (t) => (t.name === 'bad'
        ? { inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } }
        : undefined),
    });
    await toolset.discover();
    assert.equal(toolset.definitions.length, 1);
    assert.deepEqual(toolset.definitions[0].inputSchema.required, ['a']);
  });

  it('a mapTool override is itself converted — it cannot smuggle an unsupported keyword', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('t')] });
    const toolset = createMcpAgentToolset({
      client,
      allow: ['t'],
      mapTool: () => ({ inputSchema: { type: 'object', properties: { a: { type: 'string', pattern: '^x$' } } } }),
    });
    await toolset.discover();
    assert.equal(toolset.definitions.length, 0);
    assert.equal(toolset.diagnostics[0].code, 'unsupported_schema_keyword');
  });

  it('mapTool returning null excludes a tool explicitly', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('a'), readOnlyTool('b')] });
    const toolset = createMcpAgentToolset({
      client, allow: ['a', 'b'], mapTool: (t) => (t.name === 'b' ? null : undefined),
    });
    await toolset.discover();
    assert.deepEqual(toolset.definitions.map((d) => d.name), ['a']);
    assert.equal(toolset.diagnostics[0].code, 'excluded_by_map_tool');
  });
});

describe('execute() — the happy path and callId fidelity', () => {
  it('executes an allowed tool and preserves the callId', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: (args) => OK({ hits: 2, echo: args.query }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const results = await toolset.execute([{ id: 'call-42', name: 'search', arguments: { query: 'widgets' } }]);
    assert.deepEqual(results, [{ callId: 'call-42', ok: true, output: { hits: 2, echo: 'widgets' } }]);
    assert.deepEqual(client.calls, [{ name: 'search', arguments: { query: 'widgets' } }]);
  });

  it('handles several tool calls in one step, in order, each with its own id', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search'), readOnlyTool('lookup')],
      handlers: { search: () => OK({ from: 'search' }), lookup: () => OK({ from: 'lookup' }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search', 'lookup'] });
    await toolset.discover();

    const results = await toolset.execute([
      { id: 'c1', name: 'search', arguments: { query: 'a' } },
      { id: 'c2', name: 'lookup', arguments: { query: 'b' } },
    ]);
    assert.deepEqual(results.map((r) => r.callId), ['c1', 'c2']);
    assert.deepEqual(results.map((r) => r.output.from), ['search', 'lookup']);
  });

  it('maps the namespaced agent name back to the ORIGINAL MCP name when calling', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('catalog.search')],
      handlers: { 'catalog.search': () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['catalog.search'], namespace: 'store' });
    await toolset.discover();

    await toolset.execute([{ id: 'c1', name: 'store_catalog_search', arguments: { query: 'x' } }]);
    assert.equal(client.calls[0].name, 'catalog.search', 'the MCP server must receive its own name');
  });
});

describe('execute() — every failure is a FAILED RESULT, never a fabricated success', () => {
  async function setup(extra = {}) {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }), ...extra.handlers },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'], ...extra.options });
    await toolset.discover();
    return { client, toolset };
  }

  it('an MCP isError result becomes { ok: false, error }', async () => {
    // MCP signals tool-level failure with isError, not a transport error.
    // Forwarding it as output would let the model build on a failure it
    // never learned about.
    const { toolset } = await setup({
      handlers: { search: () => ({ isError: true, content: [{ type: 'text', text: 'upstream 500' }] }) },
    });
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.ok, false);
    assert.equal(result.callId, 'c1');
    assert.deepEqual(result.error.content, [{ type: 'text', text: 'upstream 500' }]);
  });

  it('a transport exception becomes a failed result, not a thrown error', async () => {
    // Throwing would strand the OTHER calls in the batch, and v3 requires a
    // complete result set to continue.
    const { toolset } = await setup({ handlers: { search: () => { throw new Error('ECONNRESET'); } } });
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.TRANSPORT_ERROR);
    assert.match(result.error.message, /ECONNRESET/);
  });

  it('a timeout becomes a failed result and the call is NEVER retried', async () => {
    let invocations = 0;
    const { client, toolset } = await setup({
      options: { timeoutMs: 20 },
      handlers: { search: () => { invocations += 1; return new Promise(() => {}); } },
    });
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);

    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.TOOL_TIMEOUT);
    // The critical property: a timed-out write is AMBIGUOUS — it may have
    // succeeded with only the response lost. Retrying would duplicate the
    // side effect.
    assert.equal(invocations, 1, 'a timed-out tool call must never be retried automatically');
    assert.equal(client.calls.length, 1);
    assert.match(result.error.message, /NOT retried/);
  });

  it('an unknown tool name is refused without any MCP call', async () => {
    const { client, toolset } = await setup();
    const [result] = await toolset.execute([{ id: 'c1', name: 'not_a_tool', arguments: {} }]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.UNKNOWN_TOOL);
    assert.equal(client.calls.length, 0);
  });

  it('invalid arguments are refused BEFORE the MCP call', async () => {
    const { client, toolset } = await setup();
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 123 } }]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.INVALID_ARGUMENTS);
    assert.equal(client.calls.length, 0, 'invalid arguments must never reach the MCP server');
  });

  it('a duplicate callId is rejected outright — results could not be matched', async () => {
    const { toolset } = await setup();
    await assert.rejects(
      () => toolset.execute([
        { id: 'dup', name: 'search', arguments: { query: 'a' } },
        { id: 'dup', name: 'search', arguments: { query: 'b' } },
      ]),
      (err) => err.code === MCP_BRIDGE_ERROR.DUPLICATE_CALL_ID,
    );
  });

  it('an oversized result fails instead of being truncated', async () => {
    // Truncated structured output is indistinguishable from complete output
    // once it reaches the model.
    const { toolset } = await setup({
      options: { maxResultBytes: 200 },
      handlers: { search: () => OK({ blob: 'x'.repeat(5000) }) },
    });
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.RESULT_TOO_LARGE);
    assert.match(result.error.message, /not truncated/);
  });

  it('one failing call does not prevent the others from producing results', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('a'), readOnlyTool('b')],
      handlers: { a: () => { throw new Error('boom'); }, b: () => OK({ fine: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['a', 'b'] });
    await toolset.discover();

    const results = await toolset.execute([
      { id: 'c1', name: 'a', arguments: { query: 'x' } },
      { id: 'c2', name: 'b', arguments: { query: 'y' } },
    ]);
    assert.equal(results.length, 2, 'v3 needs a COMPLETE result set to continue');
    assert.equal(results[0].ok, false);
    assert.equal(results[1].ok, true);
  });
});

describe('execute() — authorize() re-runs before EVERY call', () => {
  it('authorize is consulted again at execution time, with the real arguments', async () => {
    // Discovery decided without arguments, possibly minutes earlier. The
    // model chooses the arguments, so this is the check that actually gates
    // the side effect.
    const seen = [];
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({
      client,
      allow: ['search'],
      authorize: (info) => { seen.push(info); return true; },
    });
    await toolset.discover();
    await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'secret' } }]);

    assert.deepEqual(seen.map((s) => s.phase), ['discovery', 'execution']);
    assert.equal(seen[0].arguments, undefined, 'the discovery phase has no arguments yet');
    assert.deepEqual(seen[1].arguments, { query: 'secret' });
  });

  it('a tool allowed at discovery can still be DENIED at execution time', async () => {
    let phase = 'discovery';
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({
      client,
      allow: ['search'],
      authorize: () => phase === 'discovery',
    });
    await toolset.discover();
    assert.equal(toolset.definitions.length, 1);

    // The user's session expires between discovery and the call.
    phase = 'execution';
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.POLICY_DENIED);
    assert.equal(client.calls.length, 0, 'a denied tool must never reach the MCP server');
  });

  it('authorize receives the caller-supplied context, which never leaves the process', async () => {
    const context = { userId: 'u-1', sessionToken: 'SECRET-TOKEN' };
    const seen = [];
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const audits = [];
    const toolset = createMcpAgentToolset({
      client, allow: ['search'], authorize: (i) => { seen.push(i); return true; }, audit: (r) => audits.push(r),
    });
    await toolset.discover();
    await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }], { context });

    assert.equal(seen.at(-1).context.userId, 'u-1');
    // The context is the integrator's private data: it must not appear in
    // the audit stream, which is the part most likely to be persisted.
    assert.ok(!JSON.stringify(audits).includes('SECRET-TOKEN'));
  });

  it('a deny entry blocks a tool even when authorize() would allow it', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search'), readOnlyTool('drop_table')],
      handlers: { drop_table: () => OK({ dropped: true }) },
    });
    const toolset = createMcpAgentToolset({ client, deny: ['drop_table'], authorize: () => true });
    await toolset.discover();

    assert.deepEqual(toolset.definitions.map((d) => d.name), ['search']);
    const [result] = await toolset.execute([{ id: 'c1', name: 'drop_table', arguments: { query: 'x' } }]);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.UNKNOWN_TOOL, 'a denied tool is not even in the snapshot');
  });
});

describe('AbortSignal', () => {
  it('an already-aborted signal fails the call without invoking the tool', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const controller = new AbortController();
    controller.abort();
    const [result] = await toolset.execute(
      [{ id: 'c1', name: 'search', arguments: { query: 'x' } }],
      { signal: controller.signal },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.ABORTED);
  });

  it('aborting mid-flight resolves the call as aborted', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => new Promise(() => {}) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const controller = new AbortController();
    const pending = toolset.execute(
      [{ id: 'c1', name: 'search', arguments: { query: 'x' } }],
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 10);
    const [result] = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.ABORTED);
  });
});

describe('audit', () => {
  it('records codes, counts and timings — never arguments, output or secrets', async () => {
    const records = [];
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ creditCard: '4111-1111-1111-1111' }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'], audit: (r) => records.push(r) });
    await toolset.discover();
    await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'PATIENT-NAME' } }]);

    const serialized = JSON.stringify(records);
    assert.ok(!serialized.includes('PATIENT-NAME'), 'arguments must not be audited');
    assert.ok(!serialized.includes('4111'), 'tool output must not be audited');

    const call = records.find((r) => r.event === 'mcp_tool_call');
    assert.equal(call.outcome, 'ok');
    assert.equal(call.mcpTool, 'search');
    assert.equal(typeof call.durationMs, 'number');
    assert.equal(typeof call.resultBytes, 'number');
  });

  it('a throwing audit sink never breaks a tool call', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({
      client, allow: ['search'], audit: () => { throw new Error('disk full'); },
    });
    await toolset.discover();
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.ok, true, 'observability must not be control flow');
  });
});

describe('snapshot immutability', () => {
  it('refresh() replaces the snapshot and bumps its id', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('a')] });
    const toolset = createMcpAgentToolset({ client, allow: ['a', 'b'] });
    await toolset.discover();
    assert.deepEqual(toolset.definitions.map((d) => d.name), ['a']);

    client.setTools([readOnlyTool('a'), readOnlyTool('b')]);
    await toolset.refresh();
    assert.deepEqual(toolset.definitions.map((d) => d.name), ['a', 'b']);
    assert.equal(toolset.snapshotId, 2);
  });

  it('there is NO background polling — the list is fetched only on explicit discovery', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();
    await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    await toolset.execute([{ id: 'c2', name: 'search', arguments: { query: 'y' } }]);
    assert.equal(client.listCount, 1, 'executing must never re-fetch the tool list');
  });

  it('a tools/list change mid-run does NOT change what that run can execute', async () => {
    // The contract shown to the model and the contract executed must be the
    // same one. A tool that appears after the run started is refused.
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }), new_tool: () => OK({ sneaky: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search', 'new_tool'] });
    const snapshot = await toolset.discover();
    assert.equal(snapshot.definitions.length, 1);

    // The MCP server grows a new tool, and someone refreshes concurrently.
    client.setTools([readOnlyTool('search'), readOnlyTool('new_tool')]);
    await toolset.refresh();

    // A run pinned to the FIRST snapshot still refuses the new tool.
    const [result] = await toolset.execute(
      [{ id: 'c1', name: 'new_tool', arguments: { query: 'x' } }],
      { snapshot },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.UNKNOWN_TOOL);
    assert.match(result.error.message, /snapshot this run was started with/);
  });

  it('two toolsets over two sessions never share state', async () => {
    // No global mutable registry: one user's MCP session can never alter
    // what another user's session exposes.
    const a = createMcpAgentToolset({ client: createFakeMcpClient({ tools: [readOnlyTool('a')] }), allow: ['a'] });
    const b = createMcpAgentToolset({ client: createFakeMcpClient({ tools: [readOnlyTool('b')] }), allow: ['b'] });
    await a.discover();
    await b.discover();
    assert.deepEqual(a.definitions.map((d) => d.name), ['a']);
    assert.deepEqual(b.definitions.map((d) => d.name), ['b']);
    assert.equal(a.snapshotId, 1);
    assert.equal(b.snapshotId, 1, 'ids are per-instance, not global');
  });
});

describe('runAgentLoop — the bounded continuation loop', () => {
  it('drives a full start -> tool -> continuation -> completed cycle', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: (args) => OK({ hits: 2, echo: args.query }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      {
        status: 'requires_action',
        continuationId: 'run-1',
        text: 'looking',
        toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'widgets' } }],
        usage: {}, steps: 1,
      },
      { status: 'completed', answer: 'There are 2.', usage: { tokensIn: 10, tokensOut: 3 }, steps: 2 },
    ]);

    const result = await toolset.runAgentLoop({ client: semidex, input: 'how many widgets?' });

    assert.equal(result.status, 'completed');
    assert.equal(result.answer, 'There are 2.');
    assert.equal(result.modelSteps, 2);
    assert.equal(result.toolCallCount, 1);

    // The start request carried the converted definitions; the continuation
    // carried ONLY the id and the complete result set.
    assert.deepEqual(semidex.seen[0].tools.map((t) => t.name), ['search']);
    assert.deepEqual(semidex.seen[1], {
      continuationId: 'run-1',
      toolResults: [{ callId: 'c1', ok: true, output: { hits: 2, echo: 'widgets' } }],
    });
  });

  it('sends a COMPLETE result set even when a tool failed', async () => {
    // v3 refuses a partial continuation, so a failed tool must still produce
    // a result — as a real error, not a fabricated success.
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => { throw new Error('down'); } },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      {
        status: 'requires_action', continuationId: 'run-1', text: '',
        toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'x' } }], usage: {}, steps: 1,
      },
      { status: 'completed', answer: 'I could not look that up.', usage: {}, steps: 2 },
    ]);

    await toolset.runAgentLoop({ client: semidex, input: 'x' });
    const sent = semidex.seen[1].toolResults;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ok, false);
  });

  it('stops with a controlled error at the model-step ceiling', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    // A model that never stops asking for tools.
    const semidex = {
      calls: 0,
      async agentStep() {
        this.calls += 1;
        return {
          status: 'requires_action', continuationId: `run-${this.calls}`, text: '',
          toolCalls: [{ id: `c${this.calls}`, name: 'search', arguments: { query: 'x' } }], usage: {}, steps: this.calls,
        };
      },
    };

    await assert.rejects(
      () => toolset.runAgentLoop({ client: semidex, input: 'x', maxModelSteps: 3 }),
      (err) => {
        assert.ok(err instanceof McpBridgeError);
        assert.equal(err.code, MCP_BRIDGE_ERROR.STEP_LIMIT);
        assert.equal(err.details.modelSteps, 3);
        return true;
      },
    );
    assert.equal(semidex.calls, 3, 'the ceiling must bound the model steps, not merely report afterwards');
  });

  it('stops at the tool-call ceiling WITHOUT executing the over-limit calls', async () => {
    let executed = 0;
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => { executed += 1; return OK({ ok: true }); } },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      {
        status: 'requires_action', continuationId: 'run-1', text: '',
        toolCalls: [
          { id: 'c1', name: 'search', arguments: { query: 'a' } },
          { id: 'c2', name: 'search', arguments: { query: 'b' } },
          { id: 'c3', name: 'search', arguments: { query: 'c' } },
        ],
        usage: {}, steps: 1,
      },
    ]);

    await assert.rejects(
      () => toolset.runAgentLoop({ client: semidex, input: 'x', maxToolCalls: 2 }),
      (err) => err.code === MCP_BRIDGE_ERROR.TOOL_CALL_LIMIT,
    );
    assert.equal(executed, 0, 'no tool may run once the batch would breach the ceiling');
  });

  it('refuses to start when policy left no tools exposed', async () => {
    const client = createFakeMcpClient({ tools: [readOnlyTool('search')] });
    const toolset = createMcpAgentToolset({ client, allow: ['nothing_matching'] });
    await toolset.discover();

    await assert.rejects(
      () => toolset.runAgentLoop({ client: createFakeSemidexClient([]), input: 'x' }),
      (err) => {
        assert.match(err.message, /diagnostics/);
        return true;
      },
    );
  });

  it('an aborted signal stops the loop between steps', async () => {
    const controller = new AbortController();
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      () => {
        controller.abort();
        return {
          status: 'requires_action', continuationId: 'run-1', text: '',
          toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'x' } }], usage: {}, steps: 1,
        };
      },
    ]);

    await assert.rejects(
      () => toolset.runAgentLoop({ client: semidex, input: 'x', signal: controller.signal }),
      (err) => err.code === MCP_BRIDGE_ERROR.ABORTED,
    );
  });

  it('a run keeps its pinned snapshot even if refresh() happens mid-loop', async () => {
    const client = createFakeMcpClient({
      tools: [readOnlyTool('search')],
      handlers: { search: () => OK({ ok: true }), added_later: () => OK({ sneaky: true }) },
    });
    const toolset = createMcpAgentToolset({ client, allow: ['search', 'added_later'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      async () => {
        // The tool list changes and is refreshed WHILE the run is in flight.
        client.setTools([readOnlyTool('search'), readOnlyTool('added_later')]);
        await toolset.refresh();
        return {
          status: 'requires_action', continuationId: 'run-1', text: '',
          toolCalls: [{ id: 'c1', name: 'added_later', arguments: { query: 'x' } }], usage: {}, steps: 1,
        };
      },
      { status: 'completed', answer: 'done', usage: {}, steps: 2 },
    ]);

    await toolset.runAgentLoop({ client: semidex, input: 'x' });

    const sent = semidex.seen[1].toolResults;
    assert.equal(sent[0].ok, false, 'a tool absent from the pinned snapshot must be refused');
    assert.equal(sent[0].error.code, MCP_BRIDGE_ERROR.UNKNOWN_TOOL);
    assert.equal(client.calls.length, 0);
  });
});

describe('construction guards', () => {
  it('requires a client with listTools()/callTool()', () => {
    assert.throws(() => createMcpAgentToolset({ allow: ['a'] }), (err) => err.code === MCP_BRIDGE_ERROR.INVALID_OPTIONS);
    assert.throws(() => createMcpAgentToolset({ client: {}, allow: ['a'] }),
      (err) => err.code === MCP_BRIDGE_ERROR.INVALID_OPTIONS);
  });

  it('requires an explicit allow list or authorize callback', () => {
    assert.throws(() => createMcpAgentToolset({ client: createFakeMcpClient() }),
      (err) => /no permissive default/i.test(err.message));
  });

  it('rejects a namespace that is not a plain identifier', () => {
    assert.throws(() => createMcpAgentToolset({ client: createFakeMcpClient(), allow: ['a'], namespace: 'my-ns' }),
      (err) => err.code === MCP_BRIDGE_ERROR.INVALID_OPTIONS);
  });
});
