// The access policy: DENY BY DEFAULT, deny beats allow, annotations never grant.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, POLICY_DECISION, McpPolicyError } from '../../../../packages/lite/lite-src/mcp/policy.js';

const tool = (name, annotations) => ({ name, description: `desc ${name}`, annotations });

async function decide(policy, name, extra = {}) {
  return policy.decide({ tool: tool(name, extra.annotations), agentToolName: name, phase: extra.phase ?? 'discovery', ...extra });
}

describe('createPolicy — construction', () => {
  it('REFUSES to construct with neither allow nor authorize', () => {
    // There is no permissive default. Failing at construction is louder than
    // returning a toolset that silently exposes nothing.
    assert.throws(() => createPolicy({}), (err) => {
      assert.ok(err instanceof McpPolicyError);
      assert.match(err.message, /no permissive default/i);
      return true;
    });
  });

  it('accepts an allowlist alone, or an authorize callback alone', () => {
    assert.ok(createPolicy({ allow: ['a'] }));
    assert.ok(createPolicy({ authorize: () => true }));
  });

  it('rejects a malformed allow list', () => {
    assert.throws(() => createPolicy({ allow: 'search' }), McpPolicyError);
    assert.throws(() => createPolicy({ allow: [''] }), McpPolicyError);
  });
});

describe('createPolicy — allow / deny', () => {
  it('allows only what the allowlist names', async () => {
    const policy = createPolicy({ allow: ['search'] });
    assert.equal((await decide(policy, 'search')).decision, POLICY_DECISION.ALLOWED);
    const denied = await decide(policy, 'delete_everything');
    assert.equal(denied.decision, POLICY_DECISION.DENIED);
    assert.equal(denied.code, 'not_allowlisted');
  });

  it('deny WINS over allow for the same tool', async () => {
    const policy = createPolicy({ allow: ['search'], deny: ['search'] });
    const result = await decide(policy, 'search');
    assert.equal(result.decision, POLICY_DECISION.DENIED);
    assert.equal(result.code, 'denied_by_policy');
  });

  it('deny WINS over a permissive authorize()', async () => {
    // deny is checked first precisely so no later rule can resurrect a
    // denied tool — including an authorize() that says yes to everything.
    const policy = createPolicy({ deny: ['drop_table'], authorize: () => true });
    const result = await decide(policy, 'drop_table');
    assert.equal(result.decision, POLICY_DECISION.DENIED);
    assert.equal(result.code, 'denied_by_policy');
  });

  it('authorize() can further RESTRICT an allowlisted tool but cannot widen the set', async () => {
    const policy = createPolicy({ allow: ['search'], authorize: ({ tool: t }) => t.name !== 'search' });
    // Allowlisted but refused by authorize -> denied.
    assert.equal((await decide(policy, 'search')).decision, POLICY_DECISION.DENIED);
    // Not allowlisted; authorize would say yes, but never gets consulted.
    const other = await decide(policy, 'other');
    assert.equal(other.decision, POLICY_DECISION.DENIED);
    assert.equal(other.code, 'not_allowlisted');
  });
});

describe('createPolicy — MCP annotations are advisory, never a grant', () => {
  it('readOnlyHint: true does NOT make a tool callable', async () => {
    // The server describing the tool is the same party whose trustworthiness
    // is in question. A compromised or merely optimistic server can label a
    // destructive tool read-only, so the hint can never stand in for an
    // explicit application decision.
    const policy = createPolicy({ allow: ['search'] });
    const result = await decide(policy, 'wipe_database', { annotations: { readOnlyHint: true } });
    assert.equal(result.decision, POLICY_DECISION.DENIED);
    assert.equal(result.code, 'not_allowlisted');
  });

  it('a write tool is allowed by NAME, through the same mechanism as a read-only one', async () => {
    const policy = createPolicy({ allow: ['place_order'] });
    assert.equal((await decide(policy, 'place_order', { annotations: { destructiveHint: true } })).decision,
      POLICY_DECISION.ALLOWED);
  });

  it('annotations ARE forwarded to authorize() as advisory context', async () => {
    const seen = [];
    const policy = createPolicy({ authorize: (info) => { seen.push(info); return info.tool.annotations?.readOnlyHint === true; } });
    await decide(policy, 'search', { annotations: { readOnlyHint: true } });
    assert.equal(seen[0].tool.annotations.readOnlyHint, true);
    assert.equal(seen[0].tool.name, 'search');
  });
});

describe('createPolicy — authorize() failure modes fail CLOSED', () => {
  it('an authorize() that THROWS is a denial, not a grant', async () => {
    // A bug in the permission check must never become an authorization.
    const policy = createPolicy({ authorize: () => { throw new Error('user store unreachable'); } });
    const result = await decide(policy, 'search');
    assert.equal(result.decision, POLICY_DECISION.DENIED);
    assert.equal(result.code, 'authorize_failed');
    assert.match(result.reason, /user store unreachable/);
  });

  it('a non-decision (undefined/null/0/"yes") is a denial, never a default-yes', async () => {
    for (const verdict of [undefined, null, 0, '', 'yes', {}]) {
      const policy = createPolicy({ authorize: () => verdict });
      assert.equal((await decide(policy, 'search')).decision, POLICY_DECISION.DENIED,
        `verdict ${JSON.stringify(verdict)} must not authorize`);
    }
  });

  it('accepts both the boolean and the { allowed, reason } forms', async () => {
    assert.equal((await decide(createPolicy({ authorize: () => true }), 'search')).decision, POLICY_DECISION.ALLOWED);
    assert.equal((await decide(createPolicy({ authorize: () => ({ allowed: true }) }), 'search')).decision,
      POLICY_DECISION.ALLOWED);
    const denied = await decide(createPolicy({ authorize: () => ({ allowed: false, reason: 'out of hours' }) }), 'search');
    assert.equal(denied.reason, 'out of hours');
  });

  it('supports an async authorize()', async () => {
    const policy = createPolicy({ authorize: async () => ({ allowed: true }) });
    assert.equal((await decide(policy, 'search')).decision, POLICY_DECISION.ALLOWED);
  });
});
