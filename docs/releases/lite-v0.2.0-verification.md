# Semidex Lite 0.2.0 candidate verification

Date: 2026-09-14. Local Windows verification with Node `v25.2.1` and npm
`11.6.2`.

## Results

| Check | Result |
| --- | --- |
| `npm test` (including client typecheck) | 5298 tests: 5294 passed, 0 failed, 4 skipped |
| `npm run smoke` | 1316 passed, 0 failed |
| `npm run admin:build` | Passed; 243 modules transformed |
| `npm pack --dry-run --json` in `packages/lite` | Passed for `semidex-lite@0.2.0` |
| Lite source closure | 172 staged files; five-part validator passed |
| npm package | 202 entries; 767699 bytes packed, 2511581 bytes unpacked; no bundled dependencies |
| clean-install acceptance inside the full suite | Passed, including both public exports and deny-by-default MCP behavior |
| `git diff --check` | Passed |

## Remaining release gates

- Linux/Node 24 CI has not yet run for this candidate. The publish workflow
  repeats the build, full unit suite, smoke suite and package dry-run before
  npm publication.
- No live third-party MCP write was made for this release. The bridge is
  covered by deterministic fake-client tests and an installed-package
  acceptance test; the shipped example is intentionally credential-free.
- No tag, push, GitHub release or npm publication was performed during
  candidate preparation. Publishing a GitHub release with tag `lite-v0.2.0`
  triggers the existing npm publication workflow.

## Release scope

This release adds a generic client-side MCP execution bridge for Agent API v3.
It does not move MCP credentials or execution into the Semidex server, grant
tools implicitly, retry ambiguous tool calls, or change existing API defaults.
