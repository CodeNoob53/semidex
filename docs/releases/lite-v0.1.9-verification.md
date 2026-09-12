# Semidex Lite 0.1.9 candidate verification

Date: 2026-09-14. Local Windows verification with Node 25.2.1 and npm 11.6.2.

## Results

| Check | Result |
| --- | --- |
| `npm test` (including client typecheck) | 5148 tests; 5144 passed, 0 failed, 4 skipped |
| `npm run smoke` | 1316 passed, 0 failed |
| `npm run admin:build` | Passed; 243 modules transformed |
| `npm pack --dry-run --json` in `packages/lite` | Passed; includes Lite UI build and closure validation |
| Lite UI build | Passed; 242 modules transformed |
| Lite source closure | 172 staged source files; validator passed |
| npm package | `semidex-lite@0.1.9`; 196 files; 735,650 bytes packed, 2,413,207 bytes unpacked |
| clean-install acceptance inside the full suite | Passed from a fresh read-only package install |
| `git diff --check` | Passed; Git reported only expected line-ending notices |

The clean-install checks exercised CLI help, doctor without credentials,
server health, package write isolation, import containment, exclusion of
local-only dependencies and environment files, and the public client export.
The package closure includes the updated Agent v3 route, Gemini failure
classifier, strict provider-failure audit event and typed client.

## Remaining release gates

- Linux/Node 24 CI has not yet run for this candidate. The publish workflow
  repeats the build, full unit suite, smoke suite and package dry-run before
  npm publication.
- No live Qdrant Cloud or Gemini acceptance call was made for this patch. The
  changed provider-failure paths are covered with deterministic route and
  real-HTTP client tests.
- No tag, push, GitHub release or npm publication was performed during
  candidate preparation. Publishing a GitHub release with tag `lite-v0.1.9`
  triggers the existing npm publication workflow.

## Release scope

This patch changes Agent v3 pre-stream error metadata and opt-in client retry
classification. It does not change the default attempt count, execute tools,
persist conversations, or alter Search and Ask v1/v2 contracts.
