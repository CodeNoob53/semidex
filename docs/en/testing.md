# Testing

This guide covers the full semidex checkout: indexing, retrieval, MCP, the admin UI, and the Search/Ask APIs. Tests use Node's built-in `node:test` runner. The declared Node.js minimum is 20.16; CI uses the current LTS release.

## Everyday checks

After installing dependencies with `npm ci`, run the same main checks as CI:

```sh
npm run admin:build
npm test
npm run smoke
```

`npm test` first runs `typecheck:lite-client`, then runs `tests/unit/**/*.test.js` with one test file at a time and a 512 MB V8 heap limit per process. The type check validates the shared public client contracts even when working on Full. These checks need no running Qdrant or generation service. Some HTTP tests start temporary loopback servers; “offline” does not mean “no sockets.” Tokenizer-dependent cases can use an existing local cache or skip when it is absent.

| Check | Command | Requirements and scope |
|---|---|---|
| Main automated suite | `npm test` | Pure logic, injected adapters/providers, temporary files, and local HTTP tests |
| Offline smoke | `npm run smoke` | Broad provider, indexing, chunking, skeleton, and MCP regression checks; optional cached-tokenizer checks |
| Full UI build | `npm run admin:build` | Builds the Full admin assets; verifies bundling, not browser interaction |
| Watch / coverage | `npm run test:watch` / `npm run test:coverage` | Same unit-test glob; these commands do not run the `pretest` type check |
| Ask v2 conversation integration | `node --test tests/integration/ask-v2-conversation-flow.integration.test.js` | Real local HTTP/SSE client and server with stub storage, embeddings, and generation |
| Real tokenizer integration | `npm run test:integration:onnx-tokenizer` | Explicit opt-in; may download BGE-M3 tokenizer files from Hugging Face; uses a fake ONNX session, not the full model |
| Live retrieval checks | `npm run smoke:retrieval-live` and related scripts | Live Qdrant and the configured embedding provider; may index fixtures |
| Retrieval quality evaluation | `npm run bench:custom50` | Existing benchmark collection and real embeddings; see [Benchmarking](benchmarking.md) |

The files under `tests/integration/` are outside the `npm test` glob. A passing main suite therefore does not imply they ran. Likewise, `accept:lite-release-live` is a separate Lite release workflow, not Full acceptance coverage.

## What the test base covers

| Location | Main responsibilities |
|---|---|
| `tests/unit/core/` | Provider and embedding-profile resolution, storage adapters, retrieval, settings, generation, Ask coordination, evidence/citations, agent runtime, and API contracts |
| `tests/unit/indexer/` | Parsing and chunking, skeleton structure, payloads, summaries, tags, and indexing behavior |
| `tests/unit/mcp/` | Tool behavior, navigation, bounded content retrieval, formatting, and windows |
| `tests/unit/admin/` | Admin API routes, jobs, collection/reader behavior, Ask streaming, UI logic, and theme behavior |
| `tests/unit/security/` | Authentication and collection authorization, request/audience boundaries, CSRF/CORS, secrets, egress, path containment, and spending/rate limits |
| `tests/unit/architecture/`, `local/`, `lite/` | Module boundaries, local capabilities, edition isolation, and shared behavior |
| `tests/unit/examples/`, `scripts/`, `tests/types/` | Example clients, script helpers, and TypeScript consumer contracts |
| `tests/integration/` | Explicit integration checks outside the default test glob |
| `src/smoke/` | Additional offline regression checks across the indexing/retrieval pipeline |
| `benchmarks/` | Live retrieval and performance experiments plus their fixtures and historical reports |

Treat these as coverage areas, not a promise that every path is tested. The HTTP tests use controlled dependencies; they do not establish real model quality, Qdrant compatibility for every deployment, or browser accessibility. UI/theme changes also need visual checks, contrast verification, and Full/Lite parity checks.

## Focused runs

```sh
node --test tests/unit/core/point-id.test.js
node --test --test-name-pattern="makePointId" tests/unit/core/point-id.test.js
npm run typecheck:lite-client
npm run test:coverage
```

Coverage uses Node's experimental built-in reporter. Prefer assertions about observable behavior and failure boundaries over a coverage percentage. Do not interpret skipped model/cache cases as passes of the real provider path.

## Writing tests

- Import `tests/helpers/setup.js` before source modules that read environment variables at import time. Tests specifically checking bootstrap behavior may intentionally omit it. The helper disables optional rerankers and supplies a fallback Qdrant URL; it is not a network sandbox and does not clear every local setting.
- Use `node:assert/strict` and describe the behavior being protected. Keep tests beside the relevant responsibility under `tests/unit/`.
- Inject storage, embedding, generation, clock, and transport dependencies where supported. Keep external service calls and model downloads out of the default suite.
- Restore changed environment variables, close HTTP servers, and clean up temporary resources. File-level isolation does not replace cleanup within a test file.
- Put tests requiring actual services or downloads behind an explicit integration or live command. State their prerequisites and any collection/file mutations.
- Keep useful smoke assertions until equivalent coverage has actually moved; both suites remain part of CI.

## CI and live verification

[The CI workflow](../../.github/workflows/smoke.yml) runs on pushes and pull requests on Ubuntu: dependency installation, Full admin build, `npm test`, and `npm run smoke`. It does not run live benchmarks or all standalone integration scripts.

For environment failures, start with `npm run doctor`. When validating live retrieval, use dedicated benchmark collections and inspect the selected script first: `smoke:prune-live`, for example, exercises indexing and pruning rather than a read-only search. Real model execution, GPU/provider behavior, retrieval relevance, and end-to-end generated answers require their corresponding live checks. See [Benchmarking](benchmarking.md) for reproducible quality evaluation and the limits of historical results.
