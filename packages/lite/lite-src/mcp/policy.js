// Access policy for the MCP bridge — DENY BY DEFAULT.
//
// THE RULE
// --------
// No MCP tool is callable unless the application explicitly says so. There
// is no "allow everything" default, no implicit read-only pass, and no
// inference from anything the MCP server told us about itself.
//
// WHY MCP ANNOTATIONS ARE NOT A SECURITY BOUNDARY
// -----------------------------------------------
// MCP tools may carry `readOnlyHint` / `destructiveHint` annotations. Per the
// MCP specification these are explicitly UNTRUSTED hints: they are supplied
// by the very server whose tools we are deciding whether to trust, they are
// optional (absence means "unknown", never "safe"), and nothing verifies
// them against the tool's actual behaviour. A compromised, buggy, or merely
// optimistic server can label a database wipe `readOnlyHint: true`.
//
// So annotations are FORWARDED to the application's authorize() callback as
// advisory context and are never consulted by this module to grant access.
// They can inform a human's allowlist; they can never substitute for one.
//
// Concretely: `allow` is an explicit list of names, and a write/destructive
// tool becomes callable through exactly the same mechanism as a read-only
// one — being named. This is deliberate. A bridge that auto-allowed
// "read-only" tools would make the safety of the whole integration depend on
// a remote server's self-description.
//
// TWO-PHASE AUTHORIZATION
// -----------------------
// Phase 1 (discovery): decides which tools are even DESCRIBED to the model.
// Phase 2 (execution): re-runs authorize() immediately before every single
// tools/call, with the real arguments. Both phases matter, and the second is
// not redundant: discovery happens once per run, while permissions can
// depend on the user, the session, the specific arguments, and time. A tool
// that was allowed when the run started may not be allowed for THESE
// arguments now, and the model chooses the arguments.

/** Outcome codes an authorize() decision can produce. */
export const POLICY_DECISION = Object.freeze({
  ALLOWED: 'allowed',
  DENIED: 'denied',
});

export class McpPolicyError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'McpPolicyError';
    this.code = code;
  }
}

function normalizeNameList(value, label) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new McpPolicyError('invalid_policy', `${label} must be an array of tool names.`);
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new McpPolicyError('invalid_policy', `${label} must contain only non-empty strings.`);
    }
  }
  return new Set(value);
}

/**
 * Builds the policy gate.
 *
 * `allow`/`deny` match the tool's ORIGINAL MCP name — the stable identity
 * the MCP server publishes — not the namespaced/sanitized v3 name the model
 * sees. Two different MCP names can sanitize to the same v3 identifier, so
 * writing policy against the sanitized form would let a rename silently
 * change what a rule matches.
 *
 * @param {{
 *   allow?: string[],
 *   deny?: string[],
 *   authorize?: (info: {
 *     tool: { name: string, description?: string, annotations?: Record<string, unknown> },
 *     agentToolName: string,
 *     phase: 'discovery' | 'execution',
 *     arguments?: Record<string, unknown>,
 *     context?: unknown,
 *   }) => boolean | { allowed: boolean, reason?: string } | Promise<boolean | { allowed: boolean, reason?: string }>,
 * }} opts
 */
export function createPolicy({ allow, deny, authorize } = {}) {
  if (authorize !== undefined && typeof authorize !== 'function') {
    throw new McpPolicyError('invalid_policy', 'authorize must be a function.');
  }
  const allowSet = normalizeNameList(allow, 'allow');
  const denySet = normalizeNameList(deny, 'deny');

  if (allowSet === undefined && authorize === undefined) {
    // Failing loudly at construction beats silently producing a toolset that
    // exposes nothing and looks broken at runtime.
    throw new McpPolicyError('invalid_policy',
      'createMcpAgentToolset requires an explicit `allow` list or an `authorize` callback. '
      + 'There is no permissive default: MCP tools are denied unless the application names them.');
  }

  return {
    /**
     * Decides one tool, for one phase. Returns a structured decision rather
     * than throwing, so a denial at execution time becomes an ordinary failed
     * tool result the model can react to.
     */
    async decide({ tool, agentToolName, phase, arguments: args, context }) {
      // 1. deny ALWAYS wins, and is checked first so that no later rule —
      //    including a permissive authorize() — can resurrect a denied tool.
      if (denySet?.has(tool.name)) {
        return { decision: POLICY_DECISION.DENIED, code: 'denied_by_policy', reason: 'Tool is explicitly denied.' };
      }

      // 2. An allowlist, when present, is a hard precondition. authorize()
      //    can further RESTRICT an allowed tool but can never widen the set
      //    beyond what the allowlist named.
      if (allowSet !== undefined && !allowSet.has(tool.name)) {
        return { decision: POLICY_DECISION.DENIED, code: 'not_allowlisted', reason: 'Tool is not in the allowlist.' };
      }

      // 3. The application's own callback. Absent an allowlist it is the sole
      //    authority, so a non-decision is a denial, never a default-yes.
      if (authorize !== undefined) {
        let verdict;
        try {
          verdict = await authorize({
            tool: { name: tool.name, description: tool.description, annotations: tool.annotations },
            agentToolName,
            phase,
            ...(args !== undefined ? { arguments: args } : {}),
            context,
          });
        } catch (err) {
          // An authorize() that throws is a denial. Treating an error as
          // "allow" would turn a bug in the permission check into a grant.
          return {
            decision: POLICY_DECISION.DENIED,
            code: 'authorize_failed',
            reason: `authorize() threw: ${err?.message ?? String(err)}`,
          };
        }
        const allowed = typeof verdict === 'object' && verdict !== null ? verdict.allowed === true : verdict === true;
        if (!allowed) {
          const reason = (typeof verdict === 'object' && verdict !== null && typeof verdict.reason === 'string')
            ? verdict.reason
            : 'Denied by authorize().';
          return { decision: POLICY_DECISION.DENIED, code: 'denied_by_authorize', reason };
        }
      }

      return { decision: POLICY_DECISION.ALLOWED };
    },

    /** True when an authorize() callback exists, so execution-phase re-checking is meaningful. */
    hasAuthorize: authorize !== undefined,
  };
}
