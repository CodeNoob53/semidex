// Regression tests for the seven review findings on the MCP bridge.
//
// Each test below fails against the pre-fix implementation. They are grouped
// by finding so a future reader can see what the fix was protecting.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMcpAgentToolset, MCP_BRIDGE_ERROR, AGENT_TOOL_LIMITS,
} from '../../../../packages/lite/lite-src/mcp/index.js';
import { createFakeSemidexClient, readOnlyTool } from './fake-mcp-client.js';

const OK = (output) => ({ structuredContent: output });

/** A paginating MCP client: hands out one page per cursor, SDK-style. */
function paginatingClient(pages, { record } = {}) {
  return {
    calls: [],
    async listTools(params, options) {
      record?.push({ params, options });
      const index = params?.cursor === undefined ? 0 : Number(params.cursor);
      const page = pages[index] ?? [];
      const hasMore = index + 1 < pages.length;
      return { tools: page, ...(hasMore ? { nextCursor: String(index + 1) } : {}) };
    },
    async callTool(params, _schema, options) {
      this.calls.push({ params, options });
      return OK({ ok: true });
    },
  };
}

describe('P1 #1 — tools/list pagination is followed to exhaustion', () => {
  it('collects tools from EVERY page, not just the first', async () => {
    // Before the fix the bridge read one page. A tool on page 2 produced no
    // definition AND no diagnostic, which is indistinguishable from the
    // server not offering it at all.
    const client = paginatingClient([[readOnlyTool('first')], [readOnlyTool('second')], [readOnlyTool('third')]]);
    const toolset = createMcpAgentToolset({ client, allow: ['first', 'second', 'third'] });
    await toolset.discover();

    assert.deepEqual(toolset.definitions.map((d) => d.name), ['first', 'second', 'third']);
  });

  it('passes the opaque cursor back verbatim', async () => {
    const record = [];
    const client = paginatingClient([[readOnlyTool('a')], [readOnlyTool('b')]], { record });
    const toolset = createMcpAgentToolset({ client, allow: ['a', 'b'] });
    await toolset.discover();

    assert.equal(record.length, 2);
    assert.equal(record[0].params, undefined, 'the first page is requested without a cursor');
    assert.deepEqual(record[1].params, { cursor: '1' });
  });

  it('still accepts a client that returns a bare array (no pagination)', async () => {
    const client = {
      async listTools() { return [readOnlyTool('only')]; },
      async callTool() { return OK({}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['only'] });
    await toolset.discover();
    assert.deepEqual(toolset.definitions.map((d) => d.name), ['only']);
  });

  it('a repeated cursor FAILS discovery instead of yielding a silently empty tool set', async () => {
    // Treating a repeated cursor as "pagination finished" was wrong twice:
    // the duplicate page had already been appended, so its tools collided
    // with their own earlier copies and the collision rule excluded BOTH —
    // producing a successful snapshot with zero tools, indistinguishable
    // from a policy outcome.
    const client = {
      async listTools() { return { tools: [readOnlyTool('a')], nextCursor: 'same' }; },
      async callTool() { return OK({}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });

    await assert.rejects(
      () => toolset.discover(),
      (err) => {
        assert.equal(err.code, MCP_BRIDGE_ERROR.DISCOVERY_FAILED);
        assert.match(err.message, /repeated pagination cursor/);
        return true;
      },
    );
  });

  it('a multi-step cursor CYCLE is caught too, not just an immediate repeat', async () => {
    // A -> B -> A would slip past a "differs from the previous cursor" check.
    const sequence = { undefined: 'a', a: 'b', b: 'a' };
    const client = {
      async listTools(params) {
        return { tools: [readOnlyTool('t')], nextCursor: sequence[String(params?.cursor)] };
      },
      async callTool() { return OK({}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['t'] });
    await assert.rejects(() => toolset.discover(), (err) => err.code === MCP_BRIDGE_ERROR.DISCOVERY_FAILED);
  });
});

describe('P1 #2 — signal and timeout reach the MCP client itself', () => {
  it('forwards { signal, timeout } to callTool as the SDK request options', async () => {
    // Racing locally only stops US waiting; the SDK keeps the request in
    // flight, so a write could commit after the bridge reported an abort.
    const client = paginatingClient([[readOnlyTool('search')]]);
    const toolset = createMcpAgentToolset({ client, allow: ['search'], timeoutMs: 5_000 });
    await toolset.discover();

    const controller = new AbortController();
    await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }], { signal: controller.signal });

    const options = client.calls[0].options;
    assert.equal(options.signal, controller.signal, 'the caller signal must reach the SDK');
    assert.equal(options.timeout, 5_000, 'the deadline must reach the SDK');
  });

  it('forwards { signal, timeout } to listTools too', async () => {
    const record = [];
    const client = paginatingClient([[readOnlyTool('a')]], { record });
    const toolset = createMcpAgentToolset({ client, allow: ['a'], timeoutMs: 7_000 });
    const controller = new AbortController();
    await toolset.discover({ signal: controller.signal });

    assert.equal(record[0].options.signal, controller.signal);
    assert.equal(record[0].options.timeout, 7_000);
  });

  it('discover() honours an already-aborted signal instead of ignoring it', async () => {
    const client = paginatingClient([[readOnlyTool('a')]]);
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () => toolset.discover({ signal: controller.signal }),
      (err) => err.code === MCP_BRIDGE_ERROR.ABORTED,
    );
  });

  it('discover() has a deadline — a hung tools/list does not hang forever', async () => {
    const client = {
      async listTools() { return new Promise(() => {}); },
      async callTool() { return OK({}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['a'], timeoutMs: 30 });
    await assert.rejects(
      () => toolset.discover(),
      (err) => err.code === MCP_BRIDGE_ERROR.DISCOVERY_FAILED,
    );
  });

  it('the local race still protects a client that IGNORES the options argument', async () => {
    // A duck-typed fake or an older SDK never sees requestOptions, so the
    // bridge must still bound its own wait.
    const client = {
      async listTools() { return { tools: [readOnlyTool('search')] }; },
      async callTool() { return new Promise(() => {}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['search'], timeoutMs: 25 });
    await toolset.discover();
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.TOOL_TIMEOUT);
  });
});

describe('P1 #3 — a hand-written loop can pin a snapshot', () => {
  it('execute({ snapshot }) dispatches against the pinned set even after refresh()', async () => {
    // The runtime always supported this; the type declaration did not, so a
    // TypeScript consumer could not express it and silently executed against
    // whatever snapshot was current. (The declaration is covered by
    // tests/types/lite-mcp.types.ts; this pins the runtime behaviour.)
    const client = {
      tools: [readOnlyTool('stable')],
      calls: [],
      async listTools() { return { tools: this.tools }; },
      async callTool(params) { this.calls.push(params); return OK({ ok: true }); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['stable', 'added_later'] });
    const pinned = await toolset.discover();

    client.tools = [readOnlyTool('stable'), readOnlyTool('added_later')];
    await toolset.refresh();

    const [result] = await toolset.execute(
      [{ id: 'c1', name: 'added_later', arguments: { query: 'x' } }],
      { snapshot: pinned },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.UNKNOWN_TOOL);
    assert.equal(client.calls.length, 0);
  });

  it('a foreign object passed as snapshot is refused, not silently dispatched against', async () => {
    const client = paginatingClient([[readOnlyTool('a')]]);
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });
    await toolset.discover();

    await assert.rejects(
      () => toolset.execute([{ id: 'c1', name: 'a', arguments: { query: 'x' } }],
        { snapshot: { id: 99, definitions: [], diagnostics: [] } }),
      (err) => err.code === MCP_BRIDGE_ERROR.INVALID_OPTIONS,
    );
  });
});

describe('P1 #4 — the snapshot is genuinely immutable', () => {
  async function discovered() {
    const client = {
      calls: [],
      async listTools() {
        return {
          tools: [{
            name: 'search',
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' }, nested: { type: 'object', properties: { deep: { type: 'string' } } } },
              required: ['q'],
            },
          }],
        };
      },
      async callTool(params) { this.calls.push(params); return OK({ ok: true }); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    const snapshot = await toolset.discover();
    return { client, toolset, snapshot };
  }

  it('nested inputSchema.properties cannot be mutated after discovery', async () => {
    // The reproduction: flipping a property's declared type after discovery
    // made argument validation enforce a DIFFERENT contract from the one the
    // model was shown. A shallow freeze left this wide open.
    const { snapshot } = await discovered();
    const schema = snapshot.definitions[0].inputSchema;

    assert.ok(Object.isFrozen(schema.properties), 'properties must be frozen');
    assert.ok(Object.isFrozen(schema.properties.q), 'each property node must be frozen');
    assert.ok(Object.isFrozen(schema.properties.nested.properties.deep), 'freezing must reach the deepest node');
    assert.throws(() => { schema.properties.q.type = 'number'; }, TypeError);
  });

  it('a mutation attempt cannot widen what arguments are accepted', async () => {
    const { toolset, snapshot, client } = await discovered();
    try {
      snapshot.definitions[0].inputSchema.properties.q.type = 'number';
    } catch { /* strict-mode TypeError is the point */ }

    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { q: 42 } }]);
    assert.equal(result.ok, false, 'the schema the model was shown must still be the one enforced');
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.INVALID_ARGUMENTS);
    assert.equal(client.calls.length, 0);
  });

  it('the snapshot exposes no mutable tool table', async () => {
    // A Map survives Object.freeze() — set()/delete() keep working — so the
    // table is not reachable from the snapshot at all; it lives in a WeakMap
    // the toolset closure owns.
    const { snapshot } = await discovered();
    assert.equal(snapshot.tools, undefined, 'no mutable Map may be handed out');
    // The table is not reachable from the snapshot AT ALL — it lives in a
    // WeakMap the toolset closure owns, which is also what makes ownership
    // provable (see the cross-toolset test below).
    assert.equal(snapshot.lookup, undefined, 'no accessor to the tool table may be exposed');
    assert.deepEqual(Object.keys(snapshot).sort(), ['definitions', 'diagnostics', 'id']);
    assert.ok(Object.isFrozen(snapshot.definitions));
    assert.ok(Object.isFrozen(snapshot.diagnostics));
  });
});

describe('P1 #5 — a throwing onStep cannot strand a run', () => {
  it('the continuation is still sent when onStep throws', async () => {
    // onStep runs AFTER the MCP side effects and BEFORE the continuation.
    // Letting it throw left the tools executed and the results undelivered,
    // and retrying the whole request could then duplicate a write.
    const client = {
      calls: [],
      async listTools() { return { tools: [readOnlyTool('search')] }; },
      async callTool(params) { this.calls.push(params); return OK({ done: true }); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['search'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      {
        status: 'requires_action', continuationId: 'run-1', text: '',
        toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'x' } }], usage: {}, steps: 1,
      },
      { status: 'completed', answer: 'delivered', usage: {}, steps: 2 },
    ]);

    const result = await toolset.runAgentLoop({
      client: semidex,
      input: 'x',
      onStep: () => { throw new Error('metrics backend down'); },
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.answer, 'delivered');
    assert.equal(client.calls.length, 1, 'the tool ran exactly once');
    assert.deepEqual(semidex.seen[1].toolResults, [{ callId: 'c1', ok: true, output: { done: true } }],
      'the executed results must still reach the model');
  });
});

describe('P2 #6 — aggregate v3 ceilings are enforced at discovery', () => {
  it('more than 32 allowed tools FAILS discovery — the bridge does not pick winners', async () => {
    // Keeping "the first 32" made tools/list ORDER the priority policy: a
    // property no MCP server promises and no integrator declared. Whether an
    // agent loses refund_payment or list_currencies is the application's
    // decision, so discovery fails and names the overflow instead.
    const many = Array.from({ length: 33 }, (_, i) => readOnlyTool(`tool_${String(i).padStart(2, '0')}`));
    const client = {
      async listTools() { return { tools: many }; },
      async callTool() { return OK({}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: many.map((t) => t.name) });

    await assert.rejects(
      () => toolset.discover(),
      (err) => {
        assert.equal(err.code, MCP_BRIDGE_ERROR.TOO_MANY_TOOLS);
        assert.equal(err.details.allowed, 33);
        assert.equal(err.details.limit, AGENT_TOOL_LIMITS.maxTools);
        assert.equal(err.details.tools.length, 33, 'the caller needs the full list to narrow its allowlist');
        assert.match(err.message, /not a priority policy/);
        return true;
      },
    );
  });

  it('exactly 32 tools is accepted — the ceiling is not off by one', async () => {
    const exact = Array.from({ length: 32 }, (_, i) => readOnlyTool(`tool_${String(i).padStart(2, '0')}`));
    const client = { async listTools() { return { tools: exact }; }, async callTool() { return OK({}); } };
    const toolset = createMcpAgentToolset({ client, allow: exact.map((t) => t.name) });
    await toolset.discover();
    assert.equal(toolset.definitions.length, 32);
  });

  it('an oversized definitions payload FAILS discovery rather than dropping tools by list order', async () => {
    // Long descriptions are the realistic way a modest tool count still
    // blows the 64KB ceiling.
    const bulky = Array.from({ length: 20 }, (_, i) => ({
      name: `bulky_${i}`,
      description: 'd'.repeat(1000),
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 40 }, (_, j) => [`field_${j}`, { type: 'string', description: 'x'.repeat(1000) }]),
        ),
      },
    }));
    const client = {
      async listTools() { return { tools: bulky }; },
      async callTool() { return OK({}); },
    };
    const toolset = createMcpAgentToolset({ client, allow: bulky.map((t) => t.name) });

    await assert.rejects(
      () => toolset.discover(),
      (err) => {
        assert.equal(err.code, MCP_BRIDGE_ERROR.SCHEMA_TOO_LARGE);
        assert.ok(err.details.bytes > AGENT_TOOL_LIMITS.maxToolsJsonBytes);
        assert.equal(err.details.limit, AGENT_TOOL_LIMITS.maxToolsJsonBytes);
        return true;
      },
    );
  });

  it('an ordinary tool set is untouched by the ceilings', async () => {
    const client = { async listTools() { return { tools: [readOnlyTool('a')] }; }, async callTool() { return OK({}); } };
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });
    await toolset.discover();
    assert.equal(toolset.definitions.length, 1);
    assert.equal(toolset.diagnostics.length, 0);
  });
});

describe('P2 #7 — the loop declares its ceilings to the server', () => {
  it('maxModelSteps and maxToolCalls are sent on the START request', async () => {
    // v3 freezes these for the life of a run, so start is the only chance to
    // align the client-side and server-side policies.
    const client = { async listTools() { return { tools: [readOnlyTool('a')] }; }, async callTool() { return OK({}); } };
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([{ status: 'completed', answer: 'ok', usage: {}, steps: 1 }]);
    await toolset.runAgentLoop({ client: semidex, input: 'x', maxModelSteps: 5, maxToolCalls: 11 });

    assert.equal(semidex.seen[0].maxModelSteps, 5);
    assert.equal(semidex.seen[0].maxToolCalls, 11);
  });

  it('the defaults are declared too, so the server never silently uses a different one', async () => {
    const client = { async listTools() { return { tools: [readOnlyTool('a')] }; }, async callTool() { return OK({}); } };
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([{ status: 'completed', answer: 'ok', usage: {}, steps: 1 }]);
    await toolset.runAgentLoop({ client: semidex, input: 'x' });

    assert.equal(typeof semidex.seen[0].maxModelSteps, 'number');
    assert.equal(typeof semidex.seen[0].maxToolCalls, 'number');
  });

  it('the continuation still carries ONLY the id and results', async () => {
    // Guards the v3 contract: instructions, tools, model and budget are
    // frozen, and re-sending them is rejected rather than ignored.
    const client = {
      async listTools() { return { tools: [readOnlyTool('a')] }; },
      async callTool() { return OK({ ok: true }); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['a'] });
    await toolset.discover();

    const semidex = createFakeSemidexClient([
      {
        status: 'requires_action', continuationId: 'run-1', text: '',
        toolCalls: [{ id: 'c1', name: 'a', arguments: { query: 'x' } }], usage: {}, steps: 1,
      },
      { status: 'completed', answer: 'ok', usage: {}, steps: 2 },
    ]);
    await toolset.runAgentLoop({ client: semidex, input: 'x', maxModelSteps: 4 });

    assert.deepEqual(Object.keys(semidex.seen[1]).sort(), ['continuationId', 'toolResults']);
  });
});

// ── Second review round ────────────────────────────────────────────────────

describe('P1 R2#1 — an ASYNC observer cannot produce an unhandled rejection', () => {
  /** Captures unhandledRejection for the duration of one assertion. */
  async function withRejectionWatch(fn) {
    const seen = [];
    const onRejection = (err) => seen.push(err);
    process.on('unhandledRejection', onRejection);
    try {
      await fn();
      // Unhandled rejections surface on a later microtask/tick, so give the
      // loop a chance to report one before asserting none arrived.
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    return seen;
  }

  const client = () => ({
    async listTools() { return { tools: [readOnlyTool('search')] }; },
    async callTool() { return OK({ ok: true }); },
  });

  it('a rejecting async audit sink neither breaks the call nor escapes', async () => {
    // A bare try/catch only covers synchronous throws. `audit` is typed as
    // returning void, which TypeScript happily satisfies with an async
    // function — so `audit: async (r) => log(r)` is ordinary code, and its
    // rejection used to escape and could terminate the process under a
    // strict unhandled-rejections policy.
    const seen = await withRejectionWatch(async () => {
      const toolset = createMcpAgentToolset({
        client: client(),
        allow: ['search'],
        audit: async () => { throw new Error('audit backend down'); },
      });
      await toolset.discover();
      const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
      assert.equal(result.ok, true, 'a failing sink must not affect the tool call');
    });
    assert.deepEqual(seen, [], 'an observability sink must never produce an unhandled rejection');
  });

  it('a rejecting async onStep neither strands the run nor escapes', async () => {
    const seen = await withRejectionWatch(async () => {
      const toolset = createMcpAgentToolset({ client: client(), allow: ['search'] });
      await toolset.discover();

      const semidex = createFakeSemidexClient([
        {
          status: 'requires_action', continuationId: 'run-1', text: '',
          toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'x' } }], usage: {}, steps: 1,
        },
        { status: 'completed', answer: 'delivered', usage: {}, steps: 2 },
      ]);

      const result = await toolset.runAgentLoop({
        client: semidex,
        input: 'x',
        onStep: async () => { throw new Error('metrics down'); },
      });
      assert.equal(result.answer, 'delivered');
    });
    assert.deepEqual(seen, [], 'onStep must not be able to produce an unhandled rejection');
  });

  it('a slow async observer does not delay the tool call', async () => {
    // Observers are invoked, not awaited: a sink blocking on a network write
    // must not add latency to every tool call.
    let settled = false;
    const toolset = createMcpAgentToolset({
      client: client(),
      allow: ['search'],
      audit: () => new Promise((resolve) => setTimeout(() => { settled = true; resolve(); }, 5_000)),
    });
    await toolset.discover();
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    assert.equal(result.ok, true);
    assert.equal(settled, false, 'the call must not wait for the observer');
  });
});

describe('P2 R2#4 — a real MCP SDK timeout is classified as TOOL_TIMEOUT', () => {
  /** Mirrors the SDK's McpError: a JSON-RPC numeric code on the error. */
  class FakeMcpError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'McpError';
      this.code = code;
    }
  }

  async function callWith(error) {
    const client = {
      async listTools() { return { tools: [readOnlyTool('search')] }; },
      async callTool() { throw error; },
    };
    // A long local deadline, so the bridge's own timer cannot be what
    // classifies the failure — the error itself must.
    const toolset = createMcpAgentToolset({ client, allow: ['search'], timeoutMs: 60_000 });
    await toolset.discover();
    const [result] = await toolset.execute([{ id: 'c1', name: 'search', arguments: { query: 'x' } }]);
    return result;
  }

  it('RequestTimeout (-32001) maps to tool_timeout, not transport_error', async () => {
    // Before the fix the code depended on whose timer fired first. Since the
    // bridge now forwards its deadline to the SDK, the SDK usually wins — so
    // the stable classification has to come from the error.
    const result = await callWith(new FakeMcpError(-32001, 'Request timed out'));
    assert.equal(result.ok, false);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.TOOL_TIMEOUT);
  });

  it('RequestCancelled (-32800) maps to aborted', async () => {
    const result = await callWith(new FakeMcpError(-32800, 'Request cancelled'));
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.ABORTED);
  });

  it('an AbortError from the transport maps to aborted', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    const result = await callWith(abortError);
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.ABORTED);
  });

  it('an ordinary JSON-RPC error is still a transport_error', async () => {
    // The mapping must stay narrow: only genuinely timeout/cancel codes get
    // reclassified, so a real protocol fault is not disguised as a timeout.
    const result = await callWith(new FakeMcpError(-32603, 'Internal error'));
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.TRANSPORT_ERROR);
  });

  it('a plain socket error is still a transport_error', async () => {
    const result = await callWith(new Error('ECONNRESET'));
    assert.equal(result.error.code, MCP_BRIDGE_ERROR.TRANSPORT_ERROR);
  });
});

// ── Third review round ─────────────────────────────────────────────────────

describe('P1 R3#1 — a snapshot from ANOTHER toolset is refused', () => {
  /** Two independent bridges over two MCP sessions, B with a narrower schema. */
  async function twoToolsets() {
    const callsA = [];
    const callsB = [];
    const server = (calls) => ({
      async listTools() {
        return {
          tools: [{
            name: 'run',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          }],
        };
      },
      async callTool(params) { calls.push(params); return OK({ ok: true }); },
    });

    const a = createMcpAgentToolset({ client: server(callsA), allow: ['run'] });
    // B deliberately narrows the tool via mapTool: only the literal "safe".
    const b = createMcpAgentToolset({
      client: server(callsB),
      allow: ['run'],
      mapTool: () => ({
        inputSchema: { type: 'object', properties: { q: { type: 'string', enum: ['safe'] } }, required: ['q'] },
      }),
    });
    const snapshotA = await a.discover();
    await b.discover();
    return { a, b, snapshotA, callsA, callsB };
  }

  it('B cannot execute A\'s snapshot — that bypassed B\'s own schema policy', async () => {
    // The reproduction: a shape check ("does it have lookup()?") accepts a
    // GENUINE snapshot from another toolset. B would then execute A's tool
    // table — A's names, A's schemas, A's mapTool overrides — through B's own
    // MCP client and credentials, so B's narrower policy is bypassed while
    // B's session does the work.
    const { b, snapshotA, callsB } = await twoToolsets();

    // B's own policy refuses this argument.
    const [denied] = await b.execute([{ id: 'c1', name: 'run', arguments: { q: 'unsafe' } }]);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, MCP_BRIDGE_ERROR.INVALID_ARGUMENTS);

    // The same argument via A's snapshot must be refused OUTRIGHT.
    await assert.rejects(
      () => b.execute([{ id: 'c2', name: 'run', arguments: { q: 'unsafe' } }], { snapshot: snapshotA }),
      (err) => {
        assert.equal(err.code, MCP_BRIDGE_ERROR.INVALID_OPTIONS);
        assert.match(err.message, /THIS toolset/);
        return true;
      },
    );
    assert.equal(callsB.length, 0, "B's MCP session must never run a call authorized by another toolset");
  });

  it('a toolset still accepts its OWN snapshots, including older ones', async () => {
    const { a } = await twoToolsets();
    const first = await a.discover();
    await a.refresh();
    const [result] = await a.execute([{ id: 'c1', name: 'run', arguments: { q: 'x' } }], { snapshot: first });
    assert.equal(result.ok, true, 'pinning an earlier snapshot of the SAME toolset stays supported');
  });

  it('the tool table is unreachable from a snapshot, so it cannot be forged', async () => {
    const { snapshotA } = await twoToolsets();
    assert.deepEqual(Object.keys(snapshotA).sort(), ['definitions', 'diagnostics', 'id']);
    // A hand-built look-alike is refused for the same reason: it was never
    // registered as owned.
    const { b } = await twoToolsets();
    await assert.rejects(
      () => b.execute([{ id: 'c1', name: 'run', arguments: { q: 'safe' } }],
        { snapshot: { id: 1, definitions: [], diagnostics: [], lookup: () => ({}) } }),
      (err) => err.code === MCP_BRIDGE_ERROR.INVALID_OPTIONS,
    );
  });
});

describe('P2 R3#2 — an unusable timeoutMs is refused at construction', () => {
  const client = { async listTools() { return { tools: [] }; }, async callTool() { return OK({}); } };

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    it(`rejects timeoutMs = ${String(bad)}`, () => {
      // NaN/Infinity disabled BOTH the local timer and the SDK's own timeout
      // (each guarded by Number.isFinite), so a call could hang forever;
      // 0/-1 made "has a deadline" mean "has none".
      assert.throws(
        () => createMcpAgentToolset({ client, allow: ['a'], timeoutMs: bad }),
        (err) => {
          assert.equal(err.code, MCP_BRIDGE_ERROR.INVALID_OPTIONS);
          assert.match(err.message, /positive, finite/);
          return true;
        },
      );
    });
  }

  it('accepts an ordinary positive deadline, and the default', () => {
    assert.ok(createMcpAgentToolset({ client, allow: ['a'], timeoutMs: 1 }));
    assert.ok(createMcpAgentToolset({ client, allow: ['a'] }));
  });
});

describe('P2 R3#3 — loop ceilings are validated before the first model call', () => {
  async function toolsetFor(calls = []) {
    const client = {
      async listTools() { return { tools: [readOnlyTool('run')] }; },
      async callTool(params) { calls.push(params); return OK({ ok: true }); },
    };
    const toolset = createMcpAgentToolset({ client, allow: ['run'] });
    await toolset.discover();
    return toolset;
  }

  /** A model that would never stop asking for tools. */
  function runawayClient(counter) {
    return {
      async agentStep() {
        counter.n += 1;
        if (counter.n > 50) throw new Error('runaway loop — the ceiling did not hold');
        return {
          status: 'requires_action', continuationId: `r${counter.n}`, text: '',
          toolCalls: [{ id: `c${counter.n}`, name: 'run', arguments: { query: 'x' } }], usage: {}, steps: counter.n,
        };
      },
    };
  }

  for (const [field, bad] of [
    ['maxModelSteps', Number.POSITIVE_INFINITY], ['maxModelSteps', Number.NaN],
    ['maxModelSteps', 0], ['maxModelSteps', 2.5],
    ['maxToolCalls', Number.POSITIVE_INFINITY], ['maxToolCalls', Number.NaN], ['maxToolCalls', 0],
  ]) {
    it(`rejects ${field} = ${String(bad)} without ever calling the model`, async () => {
      const counter = { n: 0 };
      const toolset = await toolsetFor();
      await assert.rejects(
        () => toolset.runAgentLoop({ client: runawayClient(counter), input: 'x', [field]: bad }),
        (err) => {
          assert.equal(err.code, MCP_BRIDGE_ERROR.INVALID_OPTIONS);
          assert.match(err.message, new RegExp(field));
          return true;
        },
      );
      assert.equal(counter.n, 0, 'validation must precede the first agentStep(), which costs real tokens');
    });
  }

  it('a valid ceiling still bounds the loop', async () => {
    const counter = { n: 0 };
    const toolset = await toolsetFor();
    await assert.rejects(
      () => toolset.runAgentLoop({ client: runawayClient(counter), input: 'x', maxModelSteps: 3 }),
      (err) => err.code === MCP_BRIDGE_ERROR.STEP_LIMIT,
    );
    assert.equal(counter.n, 3);
  });
});

// ── Fourth review round ────────────────────────────────────────────────────

describe('P2 R4#1 — a frozen snapshot is handed to the client with NO copy', () => {
  it('deeply-frozen definitions pass straight through agentStep()', async () => {
    // The type widening (AgentToolDefinitionsInput) is only honest if the
    // runtime agrees: the client must never mutate a tool definition, only
    // serialize it. Two public APIs of one package being mutually
    // incompatible — discover() emitting deep-readonly, agentStep() demanding
    // mutable — would have forced a deep clone for no runtime reason.
    const { createSemidexClient } = await import('../../../../packages/lite/lite-src/client/index.js');

    const mcp = {
      async listTools() {
        return {
          tools: [{
            name: 'run',
            description: 'demo',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          }],
        };
      },
      async callTool() { return OK({ ok: true }); },
    };
    const toolset = createMcpAgentToolset({ client: mcp, allow: ['run'] });
    const snapshot = await toolset.discover();

    const leaf = snapshot.definitions[0].inputSchema.properties.q;
    assert.ok(Object.isFrozen(leaf), 'precondition: the schema is frozen to the leaf');

    let sentBody = null;
    const client = createSemidexClient({
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'k',
      fetch: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return new Response(
          'event: done\ndata: {"status":"completed","answer":"ok","usage":{},"steps":1}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });

    // The FROZEN array itself — no spread, no structuredClone.
    const step = await client.agentStep({ input: 'x', tools: snapshot.definitions });

    assert.equal(step.status, 'completed');
    assert.deepEqual(sentBody.tools, [...snapshot.definitions],
      'the frozen definitions must reach the wire unchanged');
    assert.ok(Object.isFrozen(leaf), 'the client must not have mutated the caller\'s definitions');
  });

  it('runAgentLoop keeps passing definitions the same way', async () => {
    // Its internal `[...pinned.definitions]` is a SHALLOW spread: the nested
    // schema objects stay frozen and shared, which is exactly why the client
    // must tolerate readonly input rather than demand a deep copy.
    const mcp = {
      async listTools() { return { tools: [readOnlyTool('run')] }; },
      async callTool() { return OK({ ok: true }); },
    };
    const toolset = createMcpAgentToolset({ client: mcp, allow: ['run'] });
    const snapshot = await toolset.discover();

    const seen = [];
    const semidex = {
      async agentStep(args) { seen.push(args); return { status: 'completed', answer: 'ok', usage: {}, steps: 1 }; },
    };
    await toolset.runAgentLoop({ client: semidex, input: 'x' });

    assert.deepEqual(seen[0].tools, [...snapshot.definitions]);
    assert.ok(Object.isFrozen(seen[0].tools[0].inputSchema.properties),
      'the nested schema handed to the client is still the frozen one');
  });
});
