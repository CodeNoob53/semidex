// MCP -> Agent v3 schema conversion: the FAIL-CLOSED contract.
//
// The single property under test throughout: an MCP schema this converter
// cannot represent exactly makes the TOOL UNAVAILABLE. It is never
// simplified, stripped, or approximated — because every construct in this
// space is a RESTRICTION, and dropping one silently WIDENS what somebody's
// tool accepts while its published schema still claims otherwise.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  convertInputSchema, toAgentToolName, validateArguments, McpSchemaError, SCHEMA_LIMITS,
} from '../../../../packages/lite/lite-src/mcp/schema.js';

function rejects(schema, expectedCode) {
  assert.throws(
    () => convertInputSchema(schema),
    (err) => {
      assert.ok(err instanceof McpSchemaError, `expected McpSchemaError, got ${err?.name}`);
      if (expectedCode) assert.equal(err.code, expectedCode);
      return true;
    },
  );
}

describe('convertInputSchema — compatible schemas convert faithfully', () => {
  it('converts the ordinary object/scalar/array/enum shape unchanged', () => {
    const out = convertInputSchema({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'what to look for' },
        limit: { type: 'integer' },
        mode: { type: 'string', enum: ['fast', 'thorough'] },
        tags: { type: 'array', items: { type: 'string' } },
        nested: { type: 'object', properties: { flag: { type: 'boolean' } } },
      },
      required: ['query'],
      additionalProperties: false,
    });
    assert.deepEqual(out, {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'what to look for' },
        limit: { type: 'integer' },
        mode: { type: 'string', enum: ['fast', 'thorough'] },
        tags: { type: 'array', items: { type: 'string' } },
        nested: { type: 'object', properties: { flag: { type: 'boolean' } } },
      },
      required: ['query'],
      additionalProperties: false,
    });
  });

  it('a tool with no inputSchema becomes an explicit zero-argument schema', () => {
    // Faithful, not a guess: "this tool takes no arguments" is exactly what
    // an absent schema means, and saying so explicitly is narrower than
    // leaving the argument surface open.
    for (const empty of [undefined, null, {}]) {
      assert.deepEqual(convertInputSchema(empty), {
        type: 'object', properties: {}, additionalProperties: false,
      });
    }
  });

  it('drops $schema and title — annotations that cannot widen anything', () => {
    const out = convertInputSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'SearchArgs',
      type: 'object',
      properties: { q: { type: 'string' } },
    });
    assert.deepEqual(out, { type: 'object', properties: { q: { type: 'string' } } });
  });

  it('truncates an over-long description instead of rejecting the tool', () => {
    // A description is prose for the model, not a constraint — shortening it
    // cannot widen the accepted arguments, so this is the one safe normalization.
    const out = convertInputSchema({
      type: 'object',
      description: 'x'.repeat(SCHEMA_LIMITS.maxDescriptionLength + 500),
      properties: {},
    });
    assert.equal(out.description.length, SCHEMA_LIMITS.maxDescriptionLength);
  });
});

describe('convertInputSchema — incompatible schemas are REJECTED, never simplified', () => {
  // Each of these is a real restriction. The assertion that matters is not
  // merely "it throws" but that no widened schema is ever produced.
  const constraintKeywords = [
    ['pattern', { type: 'object', properties: { a: { type: 'string', pattern: '^ok$' } } }],
    ['const', { type: 'object', properties: { a: { type: 'string', const: 'fixed' } } }],
    ['format', { type: 'object', properties: { a: { type: 'string', format: 'email' } } }],
    ['minimum', { type: 'object', properties: { a: { type: 'integer', minimum: 1 } } }],
    ['maxLength', { type: 'object', properties: { a: { type: 'string', maxLength: 10 } } }],
    ['minItems', { type: 'object', properties: { a: { type: 'array', items: { type: 'string' }, minItems: 1 } } }],
    ['$ref', { type: 'object', properties: { a: { $ref: '#/$defs/x' } } }],
    ['anyOf', { type: 'object', properties: { a: { anyOf: [{ type: 'string' }, { type: 'number' }] } } }],
    ['oneOf', { type: 'object', properties: { a: { oneOf: [{ type: 'string' }] } } }],
    ['allOf', { type: 'object', properties: { a: { allOf: [{ type: 'string' }] } } }],
    ['not', { type: 'object', properties: { a: { not: { type: 'string' } } } }],
    ['patternProperties', { type: 'object', patternProperties: { '^x': { type: 'string' } } }],
    ['default', { type: 'object', properties: { a: { type: 'string', default: 'x' } } }],
    ['nullable', { type: 'object', properties: { a: { type: 'string', nullable: true } } }],
  ];

  for (const [name, schema] of constraintKeywords) {
    it(`rejects "${name}" rather than dropping the constraint`, () => {
      rejects(schema, 'unsupported_schema_keyword');
    });
  }

  it('rejects a union type instead of picking one branch', () => {
    rejects({ type: 'object', properties: { a: { type: ['string', 'null'] } } }, 'unsupported_schema_keyword');
  });

  it('rejects an unsupported type rather than coercing it', () => {
    rejects({ type: 'object', properties: { a: { type: 'null' } } }, 'unsupported_schema_type');
  });

  it('rejects tuple items rather than collapsing to one item schema', () => {
    rejects({ type: 'object', properties: { a: { type: 'array', items: [{ type: 'string' }] } } },
      'unsupported_schema_keyword');
  });

  it('rejects an unconstrained array — v3 cannot express "items of any shape"', () => {
    rejects({ type: 'object', properties: { a: { type: 'array' } } }, 'invalid_schema');
  });

  it('rejects a sub-schema additionalProperties — neither true nor false is equivalent', () => {
    rejects({ type: 'object', additionalProperties: { type: 'string' } }, 'unsupported_schema_keyword');
  });

  it('rejects a non-object root', () => {
    rejects({ type: 'array', items: { type: 'string' } }, 'invalid_schema');
  });

  it('rejects a schema that exceeds the depth ceiling', () => {
    let node = { type: 'string' };
    for (let i = 0; i < SCHEMA_LIMITS.maxSchemaDepth + 2; i += 1) {
      node = { type: 'object', properties: { n: node } };
    }
    rejects(node, 'schema_too_deep');
  });

  it('rejects required naming an undeclared property', () => {
    rejects({ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] }, 'invalid_schema');
  });

  it('the error message names the keyword AND points at the mapTool escape hatch', () => {
    // A fail-closed converter is only usable if it tells the integrator both
    // what broke and what to do about it.
    try {
      convertInputSchema({ type: 'object', properties: { a: { type: 'string', pattern: '^x$' } } });
      assert.fail('expected a rejection');
    } catch (err) {
      assert.match(err.message, /pattern/);
      assert.match(err.message, /mapTool/);
    }
  });
});

describe('toAgentToolName', () => {
  it('sanitizes MCP names into v3 identifiers', () => {
    assert.equal(toAgentToolName('search'), 'search');
    assert.equal(toAgentToolName('catalog.search'), 'catalog_search');
    assert.equal(toAgentToolName('catalog-search'), 'catalog_search');
    assert.equal(toAgentToolName('catalog/search'), 'catalog_search');
  });

  it('applies a namespace prefix', () => {
    assert.equal(toAgentToolName('search', 'store'), 'store_search');
  });

  it('is many-to-one, which is WHY callers must detect collisions', () => {
    // Documents the hazard the toolset guards against: two distinct MCP
    // tools can produce one agent name, so uniqueness must be checked, not
    // assumed.
    assert.equal(toAgentToolName('a.b'), toAgentToolName('a-b'));
  });

  it('prefixes a leading digit so the result stays a legal identifier', () => {
    assert.equal(toAgentToolName('2fa_verify'), 't_2fa_verify');
  });
});

describe('validateArguments — the integrator-side re-check', () => {
  const schema = {
    type: 'object',
    properties: {
      query: { type: 'string' },
      limit: { type: 'integer' },
      mode: { type: 'string', enum: ['fast', 'thorough'] },
      tags: { type: 'array', items: { type: 'string' } },
    },
    required: ['query'],
  };

  it('accepts valid arguments', () => {
    assert.deepEqual(validateArguments(schema, { query: 'x', limit: 2, mode: 'fast', tags: ['a'] }), { ok: true });
  });

  it('rejects a missing required argument', () => {
    assert.equal(validateArguments(schema, {}).ok, false);
  });

  it('rejects a wrong scalar type', () => {
    assert.equal(validateArguments(schema, { query: 5 }).ok, false);
  });

  it('rejects a value outside an enum', () => {
    assert.equal(validateArguments(schema, { query: 'x', mode: 'sideways' }).ok, false);
  });

  it('rejects a non-integer for type integer', () => {
    assert.equal(validateArguments(schema, { query: 'x', limit: 1.5 }).ok, false);
  });

  it('rejects a wrong array item type', () => {
    assert.equal(validateArguments(schema, { query: 'x', tags: [1] }).ok, false);
  });

  it('defaults additionalProperties to FALSE, matching the server', () => {
    // JSON Schema's own default is true. For a tool call an undeclared
    // argument is far likelier to be a model mistake than an intentional
    // extension, and forwarding it to a real executor is the exact thing
    // this check exists to stop.
    assert.equal(validateArguments(schema, { query: 'x', surprise: 1 }).ok, false);
  });

  it('honours an explicit additionalProperties: true', () => {
    assert.equal(validateArguments({ ...schema, additionalProperties: true }, { query: 'x', extra: 1 }).ok, true);
  });
});
