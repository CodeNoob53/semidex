# Semidex Lite 0.2.0

Minor release candidate. Publication is a separate step from preparing this
commit.

## MCP bridge for Agent API v3

- Added the opt-in `semidex-lite/mcp` export for turning an already-connected
  MCP client into tools consumable by Semidex Agent API v3.
- Added complete `tools/list` discovery with opaque cursor pagination,
  immutable per-run snapshots and explicit snapshot ownership.
- Added fail-closed tool policy with explicit allow/deny rules and an optional
  authorization callback that runs again before every real tool call.
- Added conservative conversion from MCP input schemas to the Agent v3 subset.
  Unsupported constraints exclude the tool with a diagnostic instead of being
  silently removed.
- Added bounded sequential tool execution with argument validation, propagated
  cancellation and deadlines, result-size limits and no automatic retries
  after ambiguous MCP failures.
- Added a bounded `runAgentLoop()` helper that preserves call IDs, submits a
  complete result set and pins the exact tool contract shown to the model.
- Added payload-free audit events for discovery and execution outcomes.

## TypeScript and package integration

- Added public MCP bridge declarations without adding a dependency on
  `@modelcontextprotocol/sdk`; compatible clients are injected structurally.
- Added nominal, deeply readonly snapshot types and readonly-compatible Agent
  tool-definition inputs, so frozen definitions pass directly to
  `agentStep()` without copying.
- Added the shared `DeepReadonly` utility while preserving function and method
  call signatures.
- Added an installed-package example and clean-install acceptance coverage for
  the new export surface.
- Expanded the English and Ukrainian Lite documentation with the bridge's
  execution boundary, policy model, failure semantics and runnable example.

## Admin UI

The Lite admin UI is built from the shared Semidex admin sources, so this
release also includes the admin UI changes made since 0.1.9:

- Responsive shell navigation with accessibility improvements.
- Activity as a first-class route for indexing jobs.
- Collection views lead with document count and index freshness; storage
  internals are demoted.
- Diagnostics are organized around capabilities and use real server data.

## Compatibility

The new MCP bridge is additive and opt-in. The Semidex server still does not
connect to MCP servers, execute tools or receive MCP credentials. Existing
Search, Ask v1/v2, Agent v3, key-scope and continuation contracts remain
unchanged.

Final candidate results are recorded in `lite-v0.2.0-verification.md`.
