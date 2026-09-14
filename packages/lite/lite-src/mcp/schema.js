// MCP inputSchema -> AgentToolDefinition schema conversion, FAIL CLOSED.
//
// Agent API v3 accepts a small, explicitly documented JSON Schema subset and
// REJECTS everything else rather than ignoring it (see the server's own
// src/core/agent/tool-schema.js, whose accept/reject rules this file
// mirrors). MCP servers are free to publish full JSON Schema, so a bridge
// between the two has exactly one safe policy:
//
//   A construct this converter does not fully understand makes the TOOL
//   unavailable. It is never stripped, downgraded, or approximated.
//
// Why not "strip what v3 cannot express and send the rest": every dangerous
// keyword in this space is a RESTRICTION. `pattern`, `const`, `enum`,
// `maximum`, `maxLength`, `oneOf` all NARROW what a tool accepts. Dropping
// one silently widens the argument surface of somebody's write-capable tool
// while the MCP server's own declaration still claims it is narrow — the
// model could then produce, and the bridge would faithfully forward, an
// argument the tool author explicitly excluded. A missing tool is an obvious,
// loud failure; a silently widened one is an invisible bug in someone else's
// security boundary.
//
// The escape hatch is deliberate and explicit: `mapTool` lets an integrator
// hand-write a v3 schema for a tool whose MCP schema cannot be converted.
// That is a human asserting equivalence, which is a different and legitimate
// thing from the bridge guessing at it.

/** Mirrors the server's supported subset. Keep in sync with src/core/agent/tool-schema.js. */
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const SUPPORTED_TYPES = new Set([...SCALAR_TYPES, 'object', 'array']);

/**
 * Keys a schema node may carry. Anything else rejects the tool.
 *
 * `$schema` and `title` are the two exceptions: both are pure annotation
 * with no effect on what a schema ACCEPTS, and MCP servers emit them
 * routinely at the root (most JSON-Schema generators do). Dropping a
 * non-constraining annotation cannot widen an argument surface, which is the
 * only thing this converter refuses to do. Every other unknown key — and in
 * particular every constraint keyword — is a hard failure.
 */
const ALLOWED_KEYS = new Set([
  'type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum',
]);
const IGNORABLE_ANNOTATIONS = new Set(['$schema', 'title']);

/** The server's own bounds (src/core/agent/tool-schema.js TOOL_LIMITS). Checked HERE so an oversized MCP tool is reported as a diagnostic instead of a 400 mid-run. */
export const SCHEMA_LIMITS = Object.freeze({
  maxNameLength: 64,
  maxDescriptionLength: 1024,
  maxSchemaDepth: 5,
  maxSchemaNodes: 200,
  maxProperties: 50,
  maxEnumValues: 50,
});

/** The server requires a plain identifier; MCP names are far looser (dots, dashes, slashes are common). */
const TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class McpSchemaError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'McpSchemaError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new McpSchemaError(code, message);
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function matchesScalarType(value, type) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return false;
}

/**
 * Converts ONE schema node. Returns a new node containing only supported
 * keys; throws McpSchemaError on anything it cannot represent faithfully.
 */
function convertNode(node, path, ctx) {
  if (ctx.depth > SCHEMA_LIMITS.maxSchemaDepth) {
    fail('schema_too_deep', `${path}: nesting exceeds the maximum depth of ${SCHEMA_LIMITS.maxSchemaDepth}.`);
  }
  ctx.nodes.count += 1;
  if (ctx.nodes.count > SCHEMA_LIMITS.maxSchemaNodes) {
    fail('schema_too_large', `Schema exceeds the maximum of ${SCHEMA_LIMITS.maxSchemaNodes} nodes.`);
  }
  if (!isPlainObject(node)) fail('invalid_schema', `${path}: each schema node must be a plain object.`);

  for (const key of Object.keys(node)) {
    if (ALLOWED_KEYS.has(key) || IGNORABLE_ANNOTATIONS.has(key)) continue;
    // Named explicitly because these are the ones an integrator will
    // actually hit, and a generic "unsupported keyword" message sends them
    // hunting. The advice is the same in every case: supply mapTool.
    fail('unsupported_schema_keyword',
      `${path}: MCP schema uses "${key}", which Agent API v3 cannot express. `
      + 'The tool is excluded rather than converted, because dropping a constraint would widen '
      + 'the arguments the tool accepts beyond what its author declared. '
      + 'Supply mapTool for this tool to provide an equivalent v3 schema explicitly.');
  }

  const { type } = node;
  if (Array.isArray(type)) {
    fail('unsupported_schema_keyword',
      `${path}: union types (type as an array) are not supported. `
      + 'Declare exactly one type via mapTool.');
  }
  if (typeof type !== 'string') {
    fail('invalid_schema', `${path}: "type" is required and must be a string. `
      + 'A schema-less or inferred-type MCP tool must be given an explicit schema via mapTool.');
  }
  if (!SUPPORTED_TYPES.has(type)) {
    fail('unsupported_schema_type', `${path}: unsupported type "${type}" (supported: ${[...SUPPORTED_TYPES].join(', ')}).`);
  }

  /** @type {Record<string, unknown>} */
  const out = { type };

  if (node.description !== undefined) {
    if (typeof node.description !== 'string') fail('invalid_schema', `${path}.description must be a string.`);
    // Truncating a DESCRIPTION cannot widen the accepted argument surface —
    // it is prose for the model, not a constraint — so this is the one place
    // the converter normalizes instead of rejecting. An over-long MCP
    // description should not make an otherwise-fine tool unusable.
    out.description = node.description.length > SCHEMA_LIMITS.maxDescriptionLength
      ? node.description.slice(0, SCHEMA_LIMITS.maxDescriptionLength)
      : node.description;
  }

  if (node.enum !== undefined) {
    if (type === 'object' || type === 'array') {
      fail('unsupported_schema_keyword', `${path}: enum is supported only on scalar types.`);
    }
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      fail('invalid_schema', `${path}.enum must be a non-empty array.`);
    }
    if (node.enum.length > SCHEMA_LIMITS.maxEnumValues) {
      fail('invalid_schema', `${path}.enum exceeds ${SCHEMA_LIMITS.maxEnumValues} values.`);
    }
    for (const [i, v] of node.enum.entries()) {
      if (!matchesScalarType(v, type)) {
        fail('invalid_schema', `${path}.enum[${i}] does not match the declared type "${type}".`);
      }
    }
    out.enum = [...node.enum];
  }

  if (type === 'object') {
    if (node.items !== undefined) fail('invalid_schema', `${path}: "items" is only valid on type "array".`);
    if (node.properties !== undefined) {
      if (!isPlainObject(node.properties)) fail('invalid_schema', `${path}.properties must be an object.`);
      const names = Object.keys(node.properties);
      if (names.length > SCHEMA_LIMITS.maxProperties) {
        fail('schema_too_large', `${path}.properties exceeds the maximum of ${SCHEMA_LIMITS.maxProperties} properties.`);
      }
      const properties = {};
      for (const name of names) {
        properties[name] = convertNode(node.properties[name], `${path}.properties.${name}`,
          { depth: ctx.depth + 1, nodes: ctx.nodes });
      }
      out.properties = properties;
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || !node.required.every((r) => typeof r === 'string')) {
        fail('invalid_schema', `${path}.required must be an array of strings.`);
      }
      const known = new Set(Object.keys(node.properties ?? {}));
      for (const r of node.required) {
        if (!known.has(r)) {
          fail('invalid_schema', `${path}.required names "${r}", which is not declared in properties.`);
        }
      }
      if (new Set(node.required).size !== node.required.length) {
        fail('invalid_schema', `${path}.required contains duplicate entries.`);
      }
      out.required = [...node.required];
    }
    if (node.additionalProperties !== undefined) {
      if (typeof node.additionalProperties !== 'boolean') {
        // A sub-schema here is a real constraint on unlisted keys; v3 has no
        // way to express it, so approximating with `false` (too narrow) or
        // `true` (too wide) are both wrong.
        fail('unsupported_schema_keyword',
          `${path}.additionalProperties must be a boolean; a sub-schema value cannot be expressed in v3.`);
      }
      out.additionalProperties = node.additionalProperties;
    }
    return out;
  }

  if (type === 'array') {
    if (node.properties !== undefined || node.required !== undefined || node.additionalProperties !== undefined) {
      fail('invalid_schema', `${path}: properties/required/additionalProperties are only valid on type "object".`);
    }
    if (node.items === undefined) {
      fail('invalid_schema', `${path}: type "array" requires "items"; an unconstrained array cannot be expressed in v3.`);
    }
    if (Array.isArray(node.items)) {
      fail('unsupported_schema_keyword', `${path}.items: tuple form is not supported; declare one item schema.`);
    }
    out.items = convertNode(node.items, `${path}.items`, { depth: ctx.depth + 1, nodes: ctx.nodes });
    return out;
  }

  if (node.properties !== undefined || node.required !== undefined
    || node.additionalProperties !== undefined || node.items !== undefined) {
    fail('invalid_schema', `${path}: properties/required/additionalProperties/items are not valid on scalar type "${type}".`);
  }
  return out;
}

/**
 * Converts an MCP tool's `inputSchema` into a v3 `AgentToolInputSchema`.
 * Throws McpSchemaError if the schema cannot be represented without loss.
 *
 * An MCP tool with NO inputSchema (or an empty one) becomes a zero-argument
 * object schema — that is a faithful representation, not a guess.
 *
 * @param {unknown} inputSchema
 * @param {string} [path]
 */
export function convertInputSchema(inputSchema, path = 'inputSchema') {
  if (inputSchema === undefined || inputSchema === null) {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  if (!isPlainObject(inputSchema)) fail('invalid_schema', `${path} must be an object.`);
  if (inputSchema.type === undefined && Object.keys(inputSchema).length === 0) {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  if (inputSchema.type !== 'object') {
    fail('invalid_schema', `${path}.type must be "object" — a tool's arguments are always a named-parameter map.`);
  }
  return convertNode(inputSchema, path, { depth: 1, nodes: { count: 0 } });
}

/**
 * Namespaced, v3-legal tool name for an MCP tool.
 *
 * v3 requires a plain identifier. MCP names routinely contain dots, dashes
 * and slashes, so those are mapped to `_`. The mapping is many-to-one
 * (`a.b` and `a-b` both become `a_b`), which is precisely why the caller
 * must detect collisions rather than assume uniqueness — see
 * toolset.js, which reports a collision as a diagnostic and excludes BOTH
 * tools rather than letting one silently shadow the other.
 *
 * @param {string} mcpName @param {string} [namespace]
 */
export function toAgentToolName(mcpName, namespace) {
  const base = `${namespace ? `${namespace}_` : ''}${mcpName}`;
  const cleaned = base.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[0-9]/.test(cleaned) ? `t_${cleaned}` : cleaned;
}

/** Validates a name the converter (or a mapTool override) produced. */
export function assertAgentToolName(name, path) {
  if (typeof name !== 'string' || name.length === 0) {
    fail('invalid_tool', `${path}: tool name must be a non-empty string.`);
  }
  if (name.length > SCHEMA_LIMITS.maxNameLength) {
    fail('invalid_tool', `${path}: tool name exceeds ${SCHEMA_LIMITS.maxNameLength} characters.`);
  }
  if (!TOOL_NAME_RE.test(name)) {
    fail('invalid_tool', `${path}: tool name "${name}" must be a plain identifier (letters, digits, underscore; not leading with a digit).`);
  }
  return name;
}

/**
 * Validates model-produced arguments against a converted schema, using the
 * same rules the server applies — so the bridge never forwards to an MCP
 * server an argument object the server itself would have refused.
 *
 * The server already validates before returning a tool call, so this is a
 * SECOND, independent check on the integrator's side of the trust boundary.
 * It is what makes a mapTool override safe: an override the server never saw
 * in its stricter form is still enforced here, immediately before the call
 * that has real side effects.
 *
 * `additionalProperties` defaults to FALSE, matching the server.
 *
 * @param {Object} schema @param {unknown} args
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateArguments(schema, args) {
  try {
    checkValue(args, schema, 'arguments');
    return { ok: true };
  } catch (err) {
    if (err instanceof McpSchemaError) return { ok: false, message: err.message };
    throw err;
  }
}

function checkValue(value, schema, path) {
  const { type } = schema;

  if (type === 'object') {
    if (!isPlainObject(value)) fail('invalid_arguments', `${path} must be an object.`);
    const properties = schema.properties ?? {};
    const required = schema.required ?? [];
    for (const name of required) {
      if (!Object.hasOwn(value, name)) fail('invalid_arguments', `${path}.${name} is required.`);
    }
    const allowExtra = schema.additionalProperties === true;
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(properties, key)) {
        if (!allowExtra) {
          fail('invalid_arguments', `${path}.${key} is not a declared property and additionalProperties is not enabled.`);
        }
        continue;
      }
      checkValue(value[key], properties[key], `${path}.${key}`);
    }
    return;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) fail('invalid_arguments', `${path} must be an array.`);
    for (const [i, item] of value.entries()) checkValue(item, schema.items, `${path}[${i}]`);
    return;
  }

  if (!matchesScalarType(value, type)) {
    fail('invalid_arguments', `${path} must be of type "${type}".`);
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    fail('invalid_arguments', `${path} must be one of the declared enum values.`);
  }
}
