/**
 * Type declarations for `semidex-lite/mcp` — the opt-in, client-side MCP
 * bridge for Agent API v3.
 *
 * The bridge runs in YOUR backend. The Semidex server never executes a tool,
 * never connects to an MCP server, and never receives MCP credentials.
 */

import type {
  AgentToolCall, AgentToolDefinition, AgentToolResult, AgentUsage, DeepReadonly,
} from '../client/index.js';

// Re-exported so `semidex-lite/mcp` consumers can name the type used by
// `definitions`/`diagnostics` without also importing `semidex-lite/client`.
// There is exactly ONE definition, in the client declarations — two copies
// would inevitably drift.
export type { DeepReadonly };

/* ── The injected MCP client ───────────────────────────────────────────── */

/** One tool as published by an MCP server's `tools/list`. */
export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
  /**
   * MCP's optional behaviour hints (`readOnlyHint`, `destructiveHint`, …).
   *
   * These are UNTRUSTED: the server describing the tool is the same party
   * whose trustworthiness is in question, and absence means "unknown", never
   * "safe". The bridge forwards them to `authorize` as advisory context and
   * never grants access based on them.
   */
  annotations?: Record<string, unknown>;
}

export interface McpListToolsResult {
  tools: McpToolDescriptor[];
  /**
   * MCP's opaque pagination cursor. The bridge follows it to the last page,
   * so a client that paginates must be able to declare it — without this
   * field a typed `McpClientLike` could not express a paginated response at
   * all, even though the runtime reads it.
   */
  nextCursor?: string;
}

export interface McpCallToolResult {
  content?: unknown;
  structuredContent?: unknown;
  /** MCP's tool-level failure flag. Becomes `{ ok: false, error }`, never a successful output. */
  isError?: boolean;
}

/**
 * The minimum surface the bridge needs from an already-connected MCP
 * session. `Client` from `@modelcontextprotocol/sdk` satisfies this
 * structurally — the bridge deliberately does not import the SDK, so you
 * keep control of its version, the transport, and the OAuth lifecycle.
 */
export interface McpRequestOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface McpClientLike {
  /**
   * `params.cursor` carries MCP pagination; `options` carries the signal and
   * deadline, so a cancellation reaches the transport instead of only ending
   * the bridge's wait. Both are optional, so a simpler client still satisfies
   * this type.
   */
  listTools(
    params?: { cursor?: string },
    options?: McpRequestOptions,
  ): Promise<McpListToolsResult | McpToolDescriptor[]>;
  callTool(
    args: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: McpRequestOptions,
  ): Promise<McpCallToolResult | unknown>;
}

/* ── Policy ────────────────────────────────────────────────────────────── */

export type McpPolicyPhase = 'discovery' | 'execution';

export interface McpAuthorizeInfo {
  /** Identified by its ORIGINAL MCP name — the stable identity policy is written against. */
  tool: { name: string; description?: string; annotations?: Record<string, unknown> };
  /** The sanitized, possibly namespaced name the model sees. */
  agentToolName: string;
  phase: McpPolicyPhase;
  /** Present only in the `execution` phase: the arguments the model actually produced. */
  arguments?: Record<string, unknown>;
  /** Whatever you passed as `context`. Never sent to the model or to Semidex. */
  context?: unknown;
}

export type McpAuthorizeResult =
  | boolean
  | { allowed: boolean; reason?: string };

export interface McpAuditRecord {
  event: 'mcp_discovery' | 'mcp_tool_call';
  snapshotId: number;
  [key: string]: unknown;
}

/** Why a discovered tool is not exposed to the model. */
export interface McpToolDiagnostic {
  /** The original MCP tool name. */
  name: string;
  code: string;
  message: string;
}

/* ── Toolset ───────────────────────────────────────────────────────────── */

export interface McpToolOverride {
  name?: string;
  description?: string;
  /** An explicit v3 schema. Still converted, so it cannot smuggle an unsupported keyword. */
  inputSchema?: unknown;
}

export interface CreateMcpAgentToolsetOptions {
  /** An ALREADY-CONNECTED MCP client. The bridge never performs OAuth or opens a transport. */
  client: McpClientLike;
  /**
   * Explicit allowlist of ORIGINAL MCP tool names. Required unless
   * `authorize` is supplied — there is no permissive default.
   */
  allow?: string[];
  /** Denied names. Always wins over `allow` and over `authorize`. */
  deny?: string[];
  /** Prefix for generated agent tool names, to keep two MCP servers apart. */
  namespace?: string;
  /** Re-invoked before EVERY `tools/call`, with the real arguments. */
  authorize?: (info: McpAuthorizeInfo) => McpAuthorizeResult | Promise<McpAuthorizeResult>;
  /**
   * Per-call deadline in milliseconds. Must be a positive, finite number —
   * a non-finite or non-positive value would disable the deadline entirely
   * and is rejected at construction. A timeout is reported as a failed
   * result and never retried.
   */
  timeoutMs?: number;
  /** Cap on one serialized tool result. Oversized results fail rather than truncate. */
  maxResultBytes?: number;
  /**
   * Observability sink. Receives codes, counts and timings — never arguments,
   * output, or secrets. May be async: a thrown error or a rejected promise is
   * swallowed, so a failing sink can never break a tool call or surface as an
   * unhandled rejection. Not awaited — an observer must not delay a call.
   */
  audit?: (record: McpAuditRecord) => void | Promise<void>;
  /** Rename, re-describe, hand-write a schema for, or exclude (return `null`) one tool. */
  mapTool?: (tool: McpToolDescriptor) => McpToolOverride | null | false | undefined;
}

export interface McpDiscoverOptions {
  signal?: AbortSignal;
  context?: unknown;
}

declare const McpSnapshotBrand: unique symbol;

/**
 * A frozen, point-in-time tool contract.
 *
 * NOMINAL, not structural: the brand is a private unique symbol no caller can
 * produce, so a hand-built `{ id, definitions, diagnostics }` is not
 * assignable however complete it looks. That mirrors the runtime, which
 * checks OWNERSHIP through a private WeakMap — a snapshot from another
 * toolset (or from nowhere) is refused, because executing it would run a
 * different MCP session's tools and schemas through this toolset's client
 * and credentials.
 *
 * Every field is readonly to the depth the runtime actually freezes.
 */
export interface McpSnapshot {
  /** @internal Nominal brand. Not constructible by callers; never present at runtime. */
  readonly [McpSnapshotBrand]: true;
  /** Increments on every discover()/refresh(). Identifies the tool contract a run is bound to. */
  readonly id: number;
  readonly definitions: ReadonlyArray<DeepReadonly<AgentToolDefinition>>;
  readonly diagnostics: ReadonlyArray<DeepReadonly<McpToolDiagnostic>>;
}

export interface McpExecuteOptions {
  /** Passed through to `authorize`. Never sent to the model or to Semidex. */
  context?: unknown;
  signal?: AbortSignal;
  /**
   * Pin execution to a specific snapshot — one returned by THIS toolset's
   * `discover()`/`refresh()`, whose `definitions` you sent to `agentStep()`.
   *
   * Ownership is enforced: a snapshot from a DIFFERENT toolset is refused
   * with `invalid_options`, because executing it would run another MCP
   * session's tools and schemas through this toolset's client and
   * credentials, bypassing this toolset's own policy.
   *
   * Pass this whenever you write your own continuation loop instead of using
   * `runAgentLoop()`. Without it, `execute()` uses whatever snapshot is
   * current, so a `refresh()` between two steps of a run would dispatch the
   * model's calls against a tool set it was never shown. `runAgentLoop()`
   * pins automatically; a hand-written loop needs this field to get the same
   * guarantee.
   */
  snapshot?: McpSnapshot;
}

export interface McpAgentLoopOptions {
  /** A Semidex client (from `semidex-lite/client`). */
  client: { agentStep: (args: any) => Promise<any> };
  input: string;
  systemInstructions?: string;
  model?: string;
  /** Positive integer. Validated before the first model call, and also sent to the server, which freezes it for the run. */
  maxModelSteps?: number;
  /** Positive integer. Validated before the first model call, and also sent to the server, which freezes it for the run. */
  maxToolCalls?: number;
  maxOutputTokens?: number;
  context?: unknown;
  signal?: AbortSignal;
  /**
   * Per-step observer. Like `audit`, it may be async and cannot affect the
   * loop: it runs after the MCP side effects and before the continuation, so
   * letting it throw would strand a run with its tools executed and its
   * results undelivered.
   */
  onStep?: (info: { step: number; toolCalls: string[]; failed: number }) => void | Promise<void>;
}

export interface McpAgentLoopResult {
  status: 'completed';
  answer: string;
  usage: AgentUsage;
  modelSteps: number;
  toolCallCount: number;
}

export interface McpAgentToolset {
  /**
   * Reads the COMPLETE `tools/list` (following MCP pagination) and freezes
   * the result as a snapshot.
   *
   * Throws `McpBridgeError` rather than returning a partial tool set when
   * the list cannot be read faithfully: a repeated pagination cursor
   * (`discovery_failed`), more than 32 allowed tools (`too_many_tools`), or
   * definitions over 64KB (`schema_too_large`). The two ceiling errors carry
   * `details` naming the overflow. Discovery deliberately does NOT trim to
   * fit — `tools/list` order is not a priority policy, so which tools an
   * agent loses stays the application's decision.
   */
  discover(options?: McpDiscoverOptions): Promise<McpSnapshot>;
  /** Re-runs discovery and REPLACES the snapshot. A run already in flight keeps its pinned one. */
  refresh(options?: McpDiscoverOptions): Promise<McpSnapshot>;
  /** v3 definitions for the exposed tools. Throws if `discover()` has not run. */
  readonly definitions: ReadonlyArray<DeepReadonly<AgentToolDefinition>>;
  /** Alias of `definitions`. */
  readonly tools: ReadonlyArray<DeepReadonly<AgentToolDefinition>>;
  /** Why each discovered tool was excluded. */
  readonly diagnostics: ReadonlyArray<DeepReadonly<McpToolDiagnostic>>;
  readonly snapshotId: number;
  /**
   * Runs the model's tool calls and returns one result per call, in order.
   * A denied, invalid, failed, timed-out or oversized call becomes a failed
   * result — never a successful one, and never a thrown exception that would
   * strand the other calls in the batch.
   */
  execute(toolCalls: readonly AgentToolCall[], options?: McpExecuteOptions): Promise<AgentToolResult[]>;
  /** A bounded continuation loop over `agentStep()`. Never continues with a partial result set. */
  runAgentLoop(options: McpAgentLoopOptions): Promise<McpAgentLoopResult>;
}

export declare function createMcpAgentToolset(options: CreateMcpAgentToolsetOptions): McpAgentToolset;

/* ── Errors ────────────────────────────────────────────────────────────── */

export declare const MCP_BRIDGE_ERROR: {
  readonly INVALID_OPTIONS: 'invalid_options';
  readonly NOT_DISCOVERED: 'not_discovered';
  readonly DISCOVERY_FAILED: 'discovery_failed';
  readonly UNKNOWN_TOOL: 'unknown_tool';
  readonly DUPLICATE_CALL_ID: 'duplicate_call_id';
  readonly POLICY_DENIED: 'policy_denied';
  readonly INVALID_ARGUMENTS: 'invalid_arguments';
  readonly TOOL_ERROR: 'tool_error';
  readonly TOOL_TIMEOUT: 'tool_timeout';
  readonly TRANSPORT_ERROR: 'transport_error';
  readonly RESULT_TOO_LARGE: 'result_too_large';
  readonly ABORTED: 'aborted';
  readonly STEP_LIMIT: 'max_model_steps_exceeded';
  readonly TOOL_CALL_LIMIT: 'max_tool_calls_exceeded';
  readonly TOO_MANY_TOOLS: 'too_many_tools';
  readonly SCHEMA_TOO_LARGE: 'schema_too_large';
};

export declare class McpBridgeError extends Error {
  readonly name: 'McpBridgeError';
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, opts?: { details?: unknown });
}

export declare class McpPolicyError extends Error {
  readonly name: 'McpPolicyError';
  readonly code: string;
}

export declare class McpSchemaError extends Error {
  readonly name: 'McpSchemaError';
  readonly code: string;
}

export declare const POLICY_DECISION: {
  readonly ALLOWED: 'allowed';
  readonly DENIED: 'denied';
};

/* ── Schema helpers (exported for testing and custom mapping) ──────────── */

/** Agent API v3's aggregate ceilings, enforced at discovery so an oversized server fails with a diagnostic, not a 400. */
export declare const AGENT_TOOL_LIMITS: {
  readonly maxTools: number;
  readonly maxToolsJsonBytes: number;
};

export declare const SCHEMA_LIMITS: {
  readonly maxNameLength: number;
  readonly maxDescriptionLength: number;
  readonly maxSchemaDepth: number;
  readonly maxSchemaNodes: number;
  readonly maxProperties: number;
  readonly maxEnumValues: number;
};

/** Converts an MCP `inputSchema` to the v3 subset, or throws `McpSchemaError`. */
export declare function convertInputSchema(inputSchema: unknown, path?: string): AgentToolDefinition['inputSchema'];

/** Sanitizes an MCP tool name into a v3-legal identifier. Many-to-one: check for collisions. */
export declare function toAgentToolName(mcpName: string, namespace?: string): string;

/** Validates arguments against a converted schema, with the server's own rules. */
export declare function validateArguments(
  schema: AgentToolDefinition['inputSchema'],
  args: unknown,
): { ok: true } | { ok: false; message: string };
