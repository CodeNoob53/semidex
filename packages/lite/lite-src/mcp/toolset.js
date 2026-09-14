// createMcpAgentToolset() — an opt-in bridge between an MCP client and
// Semidex Agent API v3.
//
// WHERE THIS RUNS, AND WHY THAT MATTERS
// -------------------------------------
//   MCP client -> THIS BRIDGE -> agentStep()
//   requires_action -> policy gate -> MCP tools/call -> toolResults -> continuation
//
// Every part of that lives in the INTEGRATOR'S backend process. The Semidex
// server still never receives MCP credentials, never connects to an MCP
// server, and never executes a tool: it only ever sees tool NAMES, converted
// argument SCHEMAS, and the results the application chooses to send back.
// That boundary is the whole point of Agent API v3, and this bridge does not
// move it — it only removes the boilerplate on the application's own side.
//
// The MCP client is INJECTED, already connected. This bridge never performs
// OAuth, never stores a token, and never opens a transport. Session lifetime
// stays with the application, which is the only party that can know when a
// user's session ends.
//
// SNAPSHOT SEMANTICS
// ------------------
// discover() takes a point-in-time snapshot of tools/list and freezes it.
// The definitions handed to a run, and the tools executable during that run,
// come from ONE snapshot. If the MCP server's tool list changes mid-run, the
// run continues against the snapshot it started with. Anything else would
// mean the contract the model was shown is not the contract being executed —
// the model could be told `search(query)` and, three steps later, have its
// call dispatched to a renamed tool with different semantics.
//
// refresh() is therefore explicit. There is no background polling and no
// global registry: each toolset instance belongs to one MCP session, so two
// users' sessions can never share or overwrite each other's tool state.
import { createPolicy, POLICY_DECISION } from './policy.js';
import {
  convertInputSchema, toAgentToolName, assertAgentToolName, validateArguments, McpSchemaError,
} from './schema.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESULT_BYTES = 128 * 1024;
const DEFAULT_MAX_MODEL_STEPS = 8;
const DEFAULT_MAX_TOOL_CALLS = 32;
/** A tools/list that never stops paginating is a broken or hostile server, not a big one. */
const MAX_DISCOVERY_PAGES = 50;

/**
 * Agent API v3's own aggregate ceilings (src/core/agent/tool-schema.js
 * TOOL_LIMITS). Checked at DISCOVERY so an oversized MCP server produces a
 * diagnostic before a run starts, instead of a 400 from the first
 * agentStep() — by which point the integrator has no idea which tool pushed
 * them over.
 */
export const AGENT_TOOL_LIMITS = Object.freeze({
  maxTools: 32,
  maxToolsJsonBytes: 64 * 1024,
});

/**
 * Builds the per-request options object the MCP SDK accepts as its second
 * argument (`{ signal, timeout }`).
 *
 * This is what makes cancellation REAL. Racing a promise locally only stops
 * us waiting; the SDK keeps the request in flight, so for a write tool the
 * operation could still commit after the bridge reported an abort. Passing
 * the signal down lets the SDK cancel the JSON-RPC request itself.
 *
 * A client that ignores the extra argument is unaffected — it is optional in
 * the SDK and harmless to a duck-typed fake.
 */
function requestOptions({ signal, timeoutMs }) {
  const options = {};
  if (signal) options.signal = signal;
  if (Number.isFinite(timeoutMs)) options.timeout = timeoutMs;
  return options;
}

/** Error codes this module produces. Stable strings — integrators branch on them. */
export const MCP_BRIDGE_ERROR = Object.freeze({
  INVALID_OPTIONS: 'invalid_options',
  NOT_DISCOVERED: 'not_discovered',
  DISCOVERY_FAILED: 'discovery_failed',
  UNKNOWN_TOOL: 'unknown_tool',
  DUPLICATE_CALL_ID: 'duplicate_call_id',
  POLICY_DENIED: 'policy_denied',
  INVALID_ARGUMENTS: 'invalid_arguments',
  TOOL_ERROR: 'tool_error',
  TOOL_TIMEOUT: 'tool_timeout',
  TRANSPORT_ERROR: 'transport_error',
  RESULT_TOO_LARGE: 'result_too_large',
  ABORTED: 'aborted',
  STEP_LIMIT: 'max_model_steps_exceeded',
  TOOL_CALL_LIMIT: 'max_tool_calls_exceeded',
  TOO_MANY_TOOLS: 'too_many_tools',
  SCHEMA_TOO_LARGE: 'schema_too_large',
});

/**
 * JSON-RPC error codes the MCP SDK raises, mapped to this bridge's own codes.
 *
 * Without this, which code an integrator sees for a timeout depended on whose
 * timer fired first: the bridge's local race produced TOOL_TIMEOUT, while the
 * SDK's own deadline produced an McpError that fell through to
 * TRANSPORT_ERROR. Since the bridge now forwards its deadline to the SDK, the
 * SDK usually wins — so the stable classification has to come from the error
 * itself, not from a race.
 *
 * -32001 is the SDK's RequestTimeout; -32800 is JSON-RPC's RequestCancelled,
 * which is what an abort propagated to the SDK surfaces as.
 */
const MCP_RPC_ERROR_CODES = Object.freeze({
  '-32001': MCP_BRIDGE_ERROR.TOOL_TIMEOUT,
  '-32800': MCP_BRIDGE_ERROR.ABORTED,
});

/**
 * Classifies a failure from an MCP call into a stable bridge code.
 *
 * Timeout and cancellation stay distinguishable from an ordinary transport
 * fault because they mean different things to a caller: both are ambiguous
 * for side effects, but a timeout says the request was accepted and may
 * still be running, while a transport error may mean it never arrived.
 */
function classifyCallFailure(err) {
  if (err instanceof McpBridgeError) return err.code;
  const rpcCode = typeof err?.code === 'number' ? String(err.code) : null;
  if (rpcCode && Object.hasOwn(MCP_RPC_ERROR_CODES, rpcCode)) return MCP_RPC_ERROR_CODES[rpcCode];
  // An AbortError from fetch/undici or a DOMException-style abort.
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
    return err.name === 'TimeoutError' ? MCP_BRIDGE_ERROR.TOOL_TIMEOUT : MCP_BRIDGE_ERROR.ABORTED;
  }
  return MCP_BRIDGE_ERROR.TRANSPORT_ERROR;
}

export class McpBridgeError extends Error {
  /** @param {string} code @param {string} message @param {{ details?: unknown }} [opts] */
  constructor(code, message, { details } = {}) {
    super(message);
    this.name = 'McpBridgeError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively freezes a value.
 *
 * A shallow Object.freeze() on a tool definition is not enough: the part that
 * matters is the NESTED `inputSchema.properties`, which is what argument
 * validation reads. Leaving it mutable meant a caller (or any code sharing
 * the object) could change a property's declared type AFTER discovery, so the
 * schema the model was shown and the schema arguments are validated against
 * could silently diverge — the exact guarantee the snapshot exists to make.
 */
function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  // Recurse on ALREADY-FROZEN objects too. `Object.isFrozen` is not a marker
  // of "already deep-frozen": a shallow Object.freeze() elsewhere leaves the
  // children writable, and skipping those was exactly how a frozen-looking
  // inputSchema kept a mutable `.properties`. `seen` handles cycles, which
  // isFrozen was incidentally covering before.
  if (seen.has(value)) return value;
  seen.add(value);
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return value;
}

/**
 * Emits an audit record, never letting a failing sink break a tool call.
 *
 * What is deliberately NOT recorded: tool arguments, tool output, MCP
 * credentials, and the integrator's private `context`. Arguments and results
 * routinely carry exactly the user data and secrets an audit log must not
 * accumulate, and this sink is the one part of the bridge most likely to be
 * wired to disk or a third-party collector. Callers who need payloads have
 * them in hand at the call site and can log them under their own retention
 * rules; the bridge's default must not make that decision for them.
 */
function emitAudit(audit, record) {
  callObserver(audit, Object.freeze(record));
}

/**
 * Invokes an observational callback so that NOTHING it does can affect the
 * bridge — not a synchronous throw, and not a rejected promise.
 *
 * A bare try/catch only covers the synchronous case. These callbacks are
 * typed as returning void, which in TypeScript happily accepts an `async`
 * function, so an integrator wiring up `audit: async (r) => log(r)` is
 * writing ordinary, type-checking code. If that promise rejects, the
 * rejection escapes the try/catch entirely and surfaces as an
 * unhandledRejection — which, under `--unhandled-rejections=strict` (or Node's
 * default for unhandled rejections), terminates the backend process. An
 * observability sink must never be able to do that.
 */
function callObserver(fn, arg) {
  if (typeof fn !== 'function') return;
  try {
    const returned = fn(arg);
    // Attach a handler to any thenable so a rejection is consumed here
    // rather than becoming an unhandled rejection. Deliberately NOT awaited:
    // an observer must not be able to delay a tool call either.
    if (returned && typeof returned.then === 'function') {
      returned.then(undefined, () => {});
    }
  } catch {
    // Observability, never control flow.
  }
}

/** Byte size of a JSON-serialized value; Infinity when it cannot be serialized. */
function jsonByteLength(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? Infinity : Buffer.byteLength(json, 'utf8');
  } catch {
    return Infinity;
  }
}

/**
 * Races a promise against a timeout and an AbortSignal.
 *
 * This is the LOCAL half of cancellation, and it is a backstop, not the
 * mechanism: the signal and timeout are also passed to the MCP client itself
 * (see requestOptions()), which is what actually cancels the in-flight
 * JSON-RPC request. This race exists because a client may ignore those
 * options — a duck-typed fake, or an older SDK — and the bridge must still
 * bound how long it waits.
 *
 * Even with real upstream cancellation, a timed-out or aborted tools/call
 * remains an AMBIGUOUS outcome: the server may have committed the side
 * effect before the cancellation reached it. That is why the bridge never
 * retries one — see executeOne().
 */
function withDeadline(promise, { timeoutMs, signal, toolName }) {
  if (!Number.isFinite(timeoutMs) && !signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn) => (value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const ok = finish(resolve);
    const bad = finish(reject);

    const onAbort = signal
      ? () => bad(new McpBridgeError(MCP_BRIDGE_ERROR.ABORTED, `Tool call "${toolName}" was aborted.`))
      : null;

    if (signal) {
      if (signal.aborted) {
        bad(new McpBridgeError(MCP_BRIDGE_ERROR.ABORTED, `Tool call "${toolName}" was aborted.`));
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        bad(new McpBridgeError(MCP_BRIDGE_ERROR.TOOL_TIMEOUT,
          `Tool call "${toolName}" exceeded ${timeoutMs}ms. The call was NOT retried: its side effect may already have happened.`));
      }, timeoutMs);
      timer.unref?.();
    }
    promise.then(ok, bad);
  });
}

/**
 * Creates a bridge between one connected MCP session and Agent API v3.
 *
 * @param {{
 *   client: { listTools: Function, callTool: Function },
 *   allow?: string[],
 *   deny?: string[],
 *   namespace?: string,
 *   authorize?: Function,
 *   timeoutMs?: number,
 *   maxResultBytes?: number,
 *   audit?: (record: Object) => void,
 *   mapTool?: (tool: Object) => Object | null | undefined,
 * }} options
 */
export function createMcpAgentToolset({
  client,
  allow,
  deny,
  namespace,
  authorize,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResultBytes = DEFAULT_MAX_RESULT_BYTES,
  audit,
  mapTool,
} = {}) {
  if (!client || typeof client.listTools !== 'function' || typeof client.callTool !== 'function') {
    throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
      'createMcpAgentToolset requires a connected MCP client exposing listTools() and callTool().');
  }
  if (namespace !== undefined && (typeof namespace !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(namespace))) {
    throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
      'namespace must be a plain identifier (letters, digits, underscore; not leading with a digit).');
  }
  if (mapTool !== undefined && typeof mapTool !== 'function') {
    throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS, 'mapTool must be a function.');
  }
  if (!Number.isFinite(maxResultBytes) || maxResultBytes <= 0) {
    throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS, 'maxResultBytes must be a positive number.');
  }
  // A non-finite or non-positive deadline silently DISABLES the guarantee:
  // Number.isFinite() guards both the local timer and the SDK's `timeout`, so
  // NaN/Infinity would leave a call able to hang forever, and 0/-1 would make
  // "has a deadline" mean "has no deadline". Refuse at construction, where it
  // is an obvious configuration error, rather than at the first hung call.
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
      'timeoutMs must be a positive, finite number of milliseconds — a non-finite or non-positive '
      + 'value would disable the per-call deadline entirely.');
  }
  if (audit !== undefined && typeof audit !== 'function') {
    throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS, 'audit must be a function.');
  }

  const policy = createPolicy({ allow, deny, authorize });

  /**
   * Snapshots this toolset created -> their private tool tables. A WeakMap so
   * ownership is provable without putting the table (or any way to reach it)
   * on the snapshot object itself, and so discarded snapshots are collectable.
   * @type {WeakMap<object, Map<string, Object>>}
   */
  const ownedSnapshots = new WeakMap();
  /** @type {{ id: number, definitions: Object[], diagnostics: Object[] } | null} */
  let snapshot = null;
  let snapshotSeq = 0;

  /** Applies mapTool + schema conversion to one MCP tool. Returns an entry or a diagnostic. */
  function buildEntry(tool) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.length === 0) {
      return { diagnostic: { name: String(tool?.name ?? '<unnamed>'), code: 'invalid_tool', message: 'MCP tool entry has no usable name.' } };
    }

    let override;
    if (mapTool) {
      try {
        override = mapTool(tool);
      } catch (err) {
        return { diagnostic: { name: tool.name, code: 'map_tool_failed', message: `mapTool() threw: ${err?.message ?? String(err)}` } };
      }
      // An explicit null/false is the integrator saying "exclude this tool".
      if (override === null || override === false) {
        return { diagnostic: { name: tool.name, code: 'excluded_by_map_tool', message: 'mapTool() excluded this tool.' } };
      }
    }

    try {
      const agentName = assertAgentToolName(
        override?.name ?? toAgentToolName(tool.name, namespace),
        `tool "${tool.name}"`,
      );
      // An override's schema is trusted as the integrator's assertion of
      // equivalence, but still CONVERTED — so it is held to the same v3
      // subset and cannot smuggle an unsupported keyword to the server.
      const inputSchema = convertInputSchema(
        override?.inputSchema ?? tool.inputSchema,
        `tool "${tool.name}".inputSchema`,
      );
      const description = override?.description ?? tool.description;
      return {
        entry: Object.freeze({
          mcpName: tool.name,
          agentName,
          annotations: isPlainObject(tool.annotations) ? Object.freeze({ ...tool.annotations }) : undefined,
          definition: Object.freeze({
            name: agentName,
            ...(typeof description === 'string' && description.length > 0
              ? { description: description.slice(0, 1024) }
              : {}),
            inputSchema: Object.freeze(inputSchema),
          }),
        }),
      };
    } catch (err) {
      if (err instanceof McpSchemaError) {
        return { diagnostic: { name: tool.name, code: err.code, message: err.message } };
      }
      throw err;
    }
  }

  /**
   * Fetches the COMPLETE tools/list and builds a fresh immutable snapshot.
   *
   * MCP paginates tools/list with an opaque `nextCursor`. Reading only the
   * first page meant tools on later pages were silently missing: an
   * allowlist entry for one would produce no definition and no diagnostic,
   * which looks identical to the server not having that tool at all. So this
   * follows every cursor to exhaustion, and a server that keeps handing back
   * pages is stopped by an explicit page ceiling rather than looping forever.
   */
  async function discover({ signal, context } = {}) {
    const rawTools = [];
    /** Every cursor already followed, so a cycle of any length is caught, not just A->A. */
    const seenCursors = new Set();
    let cursor;
    let pages = 0;

    do {
      if (signal?.aborted) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.ABORTED, 'Discovery was aborted.');
      }
      pages += 1;
      if (pages > MAX_DISCOVERY_PAGES) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.DISCOVERY_FAILED,
          `MCP tools/list returned more than ${MAX_DISCOVERY_PAGES} pages; refusing to keep paginating.`);
      }

      let listed;
      try {
        // Forward the caller's signal/deadline to the SDK so a hung
        // discovery is actually cancelled upstream, not merely abandoned here.
        listed = await withDeadline(
          Promise.resolve(cursor === undefined
            ? client.listTools(undefined, requestOptions({ signal, timeoutMs }))
            : client.listTools({ cursor }, requestOptions({ signal, timeoutMs }))),
          { timeoutMs, signal, toolName: 'tools/list' },
        );
      } catch (err) {
        // An abort stays an abort whether it came from the local race or was
        // propagated by the SDK; everything else is a discovery failure.
        if (classifyCallFailure(err) === MCP_BRIDGE_ERROR.ABORTED) {
          throw new McpBridgeError(MCP_BRIDGE_ERROR.ABORTED, 'Discovery was aborted.');
        }
        throw new McpBridgeError(MCP_BRIDGE_ERROR.DISCOVERY_FAILED,
          `MCP tools/list failed: ${err?.message ?? String(err)}`);
      }

      const page = Array.isArray(listed) ? listed : (listed?.tools ?? []);
      if (!Array.isArray(page)) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.DISCOVERY_FAILED, 'MCP tools/list did not return a tools array.');
      }
      rawTools.push(...page);

      // An array return carries no cursor; only the object form paginates.
      const nextCursor = Array.isArray(listed) ? undefined : listed?.nextCursor;
      if (typeof nextCursor === 'string' && nextCursor.length > 0) {
        // A cursor we have already followed means the server is cycling.
        // Treating that as "pagination finished" was wrong twice over: the
        // repeated page had ALREADY been appended, so its tools collided
        // with their own earlier copies and the collision rule excluded both
        // — producing a SUCCESSFUL snapshot containing zero tools. A
        // malformed server must fail loudly, not silently yield an empty
        // toolset that looks like a policy outcome.
        if (seenCursors.has(nextCursor)) {
          throw new McpBridgeError(MCP_BRIDGE_ERROR.DISCOVERY_FAILED,
            `MCP tools/list returned a repeated pagination cursor, so the tool list cannot be read completely. `
            + 'Discovery failed rather than returning a partial or empty tool set.');
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        cursor = undefined;
      }
    } while (cursor !== undefined);

    const diagnostics = [];
    /** @type {Map<string, Object>} */
    const byAgentName = new Map();
    const collided = new Set();

    for (const tool of rawTools) {
      const built = buildEntry(tool);
      if (built.diagnostic) {
        diagnostics.push(built.diagnostic);
        continue;
      }
      const { entry } = built;

      const decision = await policy.decide({
        tool: { name: entry.mcpName, description: entry.definition.description, annotations: entry.annotations },
        agentToolName: entry.agentName,
        phase: 'discovery',
        context,
      });
      if (decision.decision !== POLICY_DECISION.ALLOWED) {
        diagnostics.push({ name: entry.mcpName, code: decision.code, message: decision.reason });
        continue;
      }

      const existing = byAgentName.get(entry.agentName);
      if (existing) {
        // BOTH tools are excluded. Keeping either would mean a model call to
        // that name dispatches to whichever one happened to win, and the
        // integrator's allowlist entry for the loser silently stops meaning
        // what it says. A missing tool is diagnosable; a shadowed one is not.
        collided.add(entry.agentName);
        diagnostics.push({
          name: entry.mcpName,
          code: 'name_collision',
          message: `MCP tools "${existing.mcpName}" and "${entry.mcpName}" both map to the agent tool name "${entry.agentName}". `
            + 'Both are excluded. Use `namespace`, or `mapTool` to rename one explicitly.',
        });
        continue;
      }
      byAgentName.set(entry.agentName, entry);
    }

    for (const name of collided) {
      const loser = byAgentName.get(name);
      if (loser) {
        diagnostics.push({
          name: loser.mcpName,
          code: 'name_collision',
          message: `Excluded: agent tool name "${name}" is claimed by more than one MCP tool.`,
        });
        byAgentName.delete(name);
      }
    }

    // AGGREGATE CEILINGS — checked here rather than discovered at the first
    // agentStep(), because v3's 400 names no tool and leaves the integrator
    // with nothing to act on.
    //
    // FAIL CLOSED, do not trim. An earlier version kept the first 32 tools
    // and dropped the rest, which quietly made `tools/list` ORDER the
    // priority policy — a property no MCP server promises and no integrator
    // declared. Whether an agent loses `refund_payment` or `list_currencies`
    // is exactly the kind of decision this bridge must not make silently on
    // someone's behalf. Discovery fails, names the overflow, and the
    // application narrows its own allowlist.
    const exposed = [...byAgentName.values()];
    if (exposed.length > AGENT_TOOL_LIMITS.maxTools) {
      throw new McpBridgeError(MCP_BRIDGE_ERROR.TOO_MANY_TOOLS,
        `${exposed.length} tools are allowed, but Agent API v3 accepts at most ${AGENT_TOOL_LIMITS.maxTools}. `
        + 'Discovery failed instead of choosing which tools to drop — tools/list order is not a priority policy. '
        + 'Narrow `allow`/`deny`, or split the work across several toolsets.',
        { details: { allowed: exposed.length, limit: AGENT_TOOL_LIMITS.maxTools, tools: exposed.map((e) => e.mcpName) } });
    }

    const definitions = exposed.map((e) => e.definition);
    const definitionsBytes = definitions.length === 0
      ? 0
      : Buffer.byteLength(JSON.stringify(definitions), 'utf8');
    if (definitionsBytes > AGENT_TOOL_LIMITS.maxToolsJsonBytes) {
      // Same reasoning as the tool count: dropping "the last ones until it
      // fits" is an arbitrary choice dressed up as a limit.
      throw new McpBridgeError(MCP_BRIDGE_ERROR.SCHEMA_TOO_LARGE,
        `The combined tool definitions are ${definitionsBytes} bytes, exceeding Agent API v3's `
        + `${AGENT_TOOL_LIMITS.maxToolsJsonBytes}-byte limit. Discovery failed rather than dropping tools by list order. `
        + 'Shorten tool descriptions, or expose fewer tools per toolset.',
        { details: { bytes: definitionsBytes, limit: AGENT_TOOL_LIMITS.maxToolsJsonBytes } });
    }

    // The tool table never appears on the snapshot at all — it is stored in
    // the ownedSnapshots WeakMap below. Object.freeze() does not stop
    // Map.prototype.set/delete, so any reference reachable from a snapshot
    // would leave the table mutable however thoroughly the surrounding object
    // is frozen; keeping it private also makes ownership provable by
    // construction rather than by shape.
    const table = new Map(exposed.map((e) => [e.agentName, deepFreeze(e)]));
    snapshotSeq += 1;
    // DEEP freeze. The nested inputSchema.properties is what argument
    // validation reads, so leaving it mutable would let the validated
    // contract drift from the one the model was shown.
    snapshot = deepFreeze({
      id: snapshotSeq,
      definitions: definitions.map((d) => deepFreeze(d)),
      diagnostics,
    });
    // The tool table lives in a WeakMap this closure owns, NOT on the
    // snapshot object. Two consequences, both deliberate:
    //  - the table cannot be read or replaced by anyone holding a snapshot;
    //  - only snapshots THIS toolset produced are registered here, so
    //    ownership is checked by construction rather than by shape.
    ownedSnapshots.set(snapshot, table);

    emitAudit(audit, {
      event: 'mcp_discovery',
      snapshotId: snapshot.id,
      listed: rawTools.length,
      exposed: snapshot.definitions.length,
      excluded: diagnostics.length,
    });
    return snapshot;
  }

  function requireSnapshot() {
    if (snapshot === null) {
      throw new McpBridgeError(MCP_BRIDGE_ERROR.NOT_DISCOVERED,
        'Call discover() before using the toolset — tool definitions come from an explicit tools/list snapshot.');
    }
    return snapshot;
  }

  /** Normalizes an MCP CallToolResult into an AgentToolResult payload. */
  function normalizeResult(raw) {
    // MCP signals a tool-level failure with isError, NOT a transport error.
    // Forwarding that as a successful output would let the model build on a
    // failure it never learned about.
    if (isPlainObject(raw) && raw.isError === true) {
      return { ok: false, error: { message: 'The MCP tool reported an error.', content: raw.content ?? null } };
    }
    if (isPlainObject(raw) && raw.structuredContent !== undefined) {
      return { ok: true, output: raw.structuredContent };
    }
    if (isPlainObject(raw) && raw.content !== undefined) {
      return { ok: true, output: raw.content };
    }
    return { ok: true, output: raw ?? null };
  }

  /** Executes exactly one tool call. Never throws for a tool-level failure — returns a failed result. */
  async function executeOne(call, { activeSnapshot, table, context, signal }) {
    const started = Date.now();
    const fail = (code, message, extra = {}) => {
      emitAudit(audit, {
        event: 'mcp_tool_call',
        snapshotId: activeSnapshot.id,
        agentTool: call.name,
        mcpTool: extra.mcpName ?? null,
        outcome: 'failed',
        code,
        durationMs: Date.now() - started,
      });
      return { callId: call.id, ok: false, error: { code, message } };
    };

    const entry = table.get(call.name);
    if (!entry) {
      // The model named something not in THIS run's snapshot. That includes a
      // tool that exists now but did not when the run started — refusing is
      // what keeps the executed contract equal to the advertised one.
      return fail(MCP_BRIDGE_ERROR.UNKNOWN_TOOL,
        `No tool named "${call.name}" in the snapshot this run was started with.`);
    }

    const args = call.arguments ?? {};

    // RE-AUTHORIZE. The discovery-phase decision was made without arguments
    // and possibly minutes ago; this is the decision that actually gates the
    // side effect.
    const decision = await policy.decide({
      tool: { name: entry.mcpName, description: entry.definition.description, annotations: entry.annotations },
      agentToolName: entry.agentName,
      phase: 'execution',
      arguments: args,
      context,
    });
    if (decision.decision !== POLICY_DECISION.ALLOWED) {
      return fail(MCP_BRIDGE_ERROR.POLICY_DENIED,
        `Tool "${entry.mcpName}" was denied at execution time: ${decision.reason}`, { mcpName: entry.mcpName });
    }

    // Validate on OUR side of the boundary too. The server validated against
    // the schema it was given; this re-checks immediately before the call
    // that has real consequences, and is what makes a mapTool override safe.
    const valid = validateArguments(entry.definition.inputSchema, args);
    if (!valid.ok) {
      return fail(MCP_BRIDGE_ERROR.INVALID_ARGUMENTS,
        `Arguments for "${entry.mcpName}" failed validation: ${valid.message}`, { mcpName: entry.mcpName });
    }

    let raw;
    try {
      raw = await withDeadline(
        // The signal/timeout go to the SDK too, so an abort actually cancels
        // the in-flight request rather than only stopping us listening —
        // which for a write tool is the difference between "did not happen"
        // and "happened after we stopped watching".
        Promise.resolve(client.callTool(
          { name: entry.mcpName, arguments: args },
          undefined,
          requestOptions({ signal, timeoutMs }),
        )),
        { timeoutMs, signal, toolName: entry.mcpName },
      );
    } catch (err) {
      // NO AUTOMATIC RETRY — not here, not anywhere. A timeout or a socket
      // error after tools/call was sent is AMBIGUOUS: the tool may have run
      // to completion and only the response was lost. Retrying a write in
      // that state duplicates the side effect. The model is told it failed
      // and may choose to ask again; that is a decision with a human-visible
      // trail, unlike a silent retry.
      // Classified from the error itself, so the code does not depend on
      // whether the bridge's timer or the SDK's fired first.
      const code = classifyCallFailure(err);
      return fail(code, `Tool "${entry.mcpName}" failed: ${err?.message ?? String(err)}`, { mcpName: entry.mcpName });
    }

    const normalized = normalizeResult(raw);

    // Bound the payload BEFORE it goes back to the model. Truncating
    // structured output would hand the model well-formed-looking but
    // incomplete data, so an oversized result is a failure instead.
    const size = jsonByteLength(normalized.ok ? normalized.output : normalized.error);
    if (size > maxResultBytes) {
      return fail(MCP_BRIDGE_ERROR.RESULT_TOO_LARGE,
        `Result from "${entry.mcpName}" is ${Number.isFinite(size) ? `${size} bytes` : 'not JSON-serializable'}, `
        + `exceeding the ${maxResultBytes}-byte limit. It was not truncated, because partial structured output would be indistinguishable from complete output.`,
        { mcpName: entry.mcpName });
    }

    emitAudit(audit, {
      event: 'mcp_tool_call',
      snapshotId: activeSnapshot.id,
      agentTool: entry.agentName,
      mcpTool: entry.mcpName,
      outcome: normalized.ok ? 'ok' : 'tool_error',
      resultBytes: Number.isFinite(size) ? size : null,
      durationMs: Date.now() - started,
    });

    if (normalized.ok) return { callId: call.id, ok: true, output: normalized.output };
    return { callId: call.id, ok: false, error: normalized.error };
  }

  /**
   * Executes a batch of tool calls, returning one result per call, in order.
   *
   * Calls run SEQUENTIALLY. Concurrency here would be a bridge-level decision
   * to run someone else's side effects in parallel, which is not this
   * module's call to make.
   */
  async function execute(toolCalls, { context, signal, snapshot: pinned } = {}) {
    const activeSnapshot = pinned ?? requireSnapshot();
    // OWNERSHIP, not shape. A duck-typed check ("does it have a lookup
    // function?") accepted a genuine snapshot from a DIFFERENT toolset,
    // which is a real privilege escalation: toolset B would execute A's tool
    // table — A's names, A's schemas, A's mapTool overrides — through B's own
    // MCP client and credentials, silently bypassing B's narrower policy.
    // Only snapshots this instance created are in the WeakMap.
    const table = ownedSnapshots.get(activeSnapshot);
    if (table === undefined) {
      throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
        'execute(): `snapshot` must be a snapshot returned by THIS toolset\'s discover()/refresh(). '
        + 'A snapshot from another toolset carries another MCP session\'s tools and policy, and is refused.');
    }
    if (!Array.isArray(toolCalls)) {
      throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS, 'execute() requires an array of tool calls.');
    }

    const seen = new Set();
    const results = [];
    for (const call of toolCalls) {
      if (!isPlainObject(call) || typeof call.id !== 'string' || typeof call.name !== 'string') {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
          'Each tool call must be an object with string `id` and `name`.');
      }
      if (seen.has(call.id)) {
        // A duplicate id makes results ambiguous: the continuation is keyed
        // by callId, so two results for one id cannot both be delivered.
        throw new McpBridgeError(MCP_BRIDGE_ERROR.DUPLICATE_CALL_ID,
          `Duplicate tool call id "${call.id}" — results could not be matched unambiguously.`);
      }
      seen.add(call.id);
      results.push(await executeOne(call, { activeSnapshot, table, context, signal }));
    }
    return results;
  }

  /**
   * A bounded agent loop over agentStep().
   *
   * Ends only by: a completed answer, a controlled McpBridgeError on a
   * ceiling, an abort, or an error from the client. It never continues with
   * a partial result set — v3 requires results for EVERY pending call, and
   * the loop always sends exactly the results execute() produced, including
   * the failed ones.
   *
   * @param {{
   *   client: { agentStep: Function },
   *   input: string,
   *   systemInstructions?: string,
   *   model?: string,
   *   maxModelSteps?: number,
   *   maxToolCalls?: number,
   *   maxOutputTokens?: number,
   *   context?: unknown,
   *   signal?: AbortSignal,
   *   onStep?: (info: Object) => void,
   * }} args
   */
  async function runAgentLoop({
    client: semidexClient,
    input,
    systemInstructions,
    model,
    maxModelSteps = DEFAULT_MAX_MODEL_STEPS,
    maxToolCalls = DEFAULT_MAX_TOOL_CALLS,
    maxOutputTokens,
    context,
    signal,
    onStep,
  } = {}) {
    if (!semidexClient || typeof semidexClient.agentStep !== 'function') {
      throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
        'runAgentLoop requires a Semidex client with agentStep().');
    }
    // Validate the ceilings BEFORE the first model call. They are compared
    // only later in the loop, so Infinity or NaN would quietly remove the
    // loop's own bound — an unbounded agent burning real tokens against a
    // real MCP server — and 0 would already be too late to prevent the first
    // request it is supposed to forbid. These also go to the server, which
    // freezes them for the run, so a bad value is not locally contained.
    for (const [name, value] of [['maxModelSteps', maxModelSteps], ['maxToolCalls', maxToolCalls]]) {
      if (!Number.isInteger(value) || value < 1) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
          `${name} must be a positive integer; received ${String(value)}. `
          + 'A non-finite or zero ceiling would leave the loop effectively unbounded.');
      }
    }
    // PIN the snapshot for the whole run. A concurrent refresh() replaces the
    // instance's snapshot, but this run keeps executing against the tool set
    // the model was actually shown.
    const pinned = requireSnapshot();
    if (pinned.definitions.length === 0) {
      throw new McpBridgeError(MCP_BRIDGE_ERROR.INVALID_OPTIONS,
        'No MCP tools are exposed: every discovered tool was excluded by policy or schema conversion. '
        + 'Inspect discover().diagnostics.');
    }

    let step = await semidexClient.agentStep({
      input,
      tools: [...pinned.definitions],
      // Send the loop's own ceilings to the server as well. v3 FREEZES these
      // for the life of a run, so declaring them at start is the only chance
      // to keep the client-side and server-side policies aligned; otherwise
      // the local limit and the server's default can disagree, and the run
      // stops at whichever is hit first for reasons the integrator never set.
      // A client may only ever lower an operator ceiling, never raise it.
      maxModelSteps,
      maxToolCalls,
      ...(systemInstructions !== undefined ? { systemInstructions } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });

    let modelSteps = 1;
    let toolCallCount = 0;

    while (step.status === 'requires_action') {
      if (signal?.aborted) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.ABORTED, 'The agent loop was aborted.');
      }
      if (modelSteps >= maxModelSteps) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.STEP_LIMIT,
          `The agent loop reached its ceiling of ${maxModelSteps} model steps without completing. `
          + `The run was abandoned with continuation ${step.continuationId} still pending.`,
          { details: { continuationId: step.continuationId, modelSteps, toolCallCount } });
      }
      if (toolCallCount + step.toolCalls.length > maxToolCalls) {
        throw new McpBridgeError(MCP_BRIDGE_ERROR.TOOL_CALL_LIMIT,
          `The agent loop would exceed its ceiling of ${maxToolCalls} tool calls. No further tools were executed.`,
          { details: { continuationId: step.continuationId, modelSteps, toolCallCount } });
      }

      const results = await execute(step.toolCalls, { context, signal, snapshot: pinned });
      toolCallCount += step.toolCalls.length;

      // An OBSERVATIONAL callback must never decide control flow. It runs
      // after the MCP side effects have already happened but before the
      // continuation is sent, so letting it throw would strand a run with
      // its tools executed and its results undelivered — and re-running the
      // whole request could then duplicate a write.
      callObserver(onStep, {
        step: modelSteps,
        toolCalls: step.toolCalls.map((c) => c.name),
        failed: results.filter((r) => !r.ok).length,
      });

      step = await semidexClient.agentStep({
        continuationId: step.continuationId,
        toolResults: results,
        ...(signal !== undefined ? { signal } : {}),
      });
      modelSteps += 1;
    }

    return { status: 'completed', answer: step.answer, usage: step.usage, modelSteps, toolCallCount };
  }

  return {
    discover,
    /** Re-runs tools/list and REPLACES the snapshot. Runs already in flight keep their pinned one. */
    refresh: discover,
    get definitions() { return requireSnapshot().definitions; },
    get tools() { return requireSnapshot().definitions; },
    get diagnostics() { return requireSnapshot().diagnostics; },
    get snapshotId() { return requireSnapshot().id; },
    execute,
    runAgentLoop,
  };
}
