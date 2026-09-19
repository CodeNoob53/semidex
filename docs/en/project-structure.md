# Project structure

This is the source map for **Full semidex**. Start with
[architecture](architecture.md) for runtime behavior and
[testing](testing.md) for the test and benchmark commands.

## Entry points

| File | Command / responsibility |
| --- | --- |
| `src/indexer/index.js` | `npm run index`; delegates to the Full indexer composition root |
| `src/indexer/index-full.js` | Constructs local/cloud capabilities and starts the shared indexing runtime |
| `src/mcp/server.js` | `npm run mcp`; Full read-only stdio MCP server |
| `src/admin/bootstrap.js` | `npm run admin`; environment/settings/runtime bootstrap |
| `src/admin/server-full.js` | Full Admin/application server composition |
| `src/sync.js` | `npm run sync`; Qdrant payload indexes and local collection cache |
| `src/doctor.js` | `npm run doctor`; environment health checks |
| `src/backfill-tags.js` | `npm run backfill:tags`; optional tag generation for existing content |
| `src/backfill-entity-refs.js` | `npm run backfill:entity-refs`; structural reference maintenance |
| `src/key.js` | `npm run key -- ...`; integration-key management |
| `src/smoke.js` | `npm run smoke`; offline smoke suite |

## Main source areas

```text
src/
  shared/
    core/         Embedding orchestration, config cache, environment, IDs, token utilities
    indexer/      File discovery, shared runtime, indexing phases and bounded pipeline
    admin/        Shared server infrastructure, APIs, jobs and browser UI
  core/
    storage/      StorageAdapter contract, factory and Qdrant implementation
    qdrant/       SDK client, network operations, payload/schema and navigation filters
    embedding-profile/  Immutable profile schema, resolution, availability and model catalog
    retrieval/    Shared hybrid search and request parsing
    assembly/     Bounded anchored content, window assembly and cursors
    ask/          Grounded evidence, prompt, citations, budgets and v1/v2 coordinators
    ask-api/      Versioned Ask v1/v2 request and HTTP/SSE contracts
    search-api/   Versioned Search v1 contract
    agent/        Tool-schema validation, model-step runtime and continuation store
    agent-api/    Versioned Agent v3 contract
    generation/   Generation contracts, runtime/registry and Ollama provider
    auth/         Key storage, authorization policy, rate limits and token budgets
    audit/        Audit events, sink resolution and JSONL sink
    http/         JSON/SSE, route audiences, authorization and request security
    security/     Allowed-root and direct-loopback guards
    settings/     Definitions, persistence, precedence and edition policies
  local/
    core/         Ollama client, ONNX embedding, runtime resolution/probes/management
    indexer/      ONNX tag generation and its worker
    admin/        Full-only local-provider routes, system checks and UI
  cloud/
    embedding/    Cloud embedding capability, input budgets and tokenizers
    generation/   Gemini generation, model discovery/probe and agent-step adapter
    admin/        Qdrant Cloud and Gemini probe routes
  indexer/        Full/Lite indexer composition roots
  admin/          Full/Lite Admin composition and UI entry points
  mcp/            Full MCP server and read-only tools
  smoke/          Offline smoke sections and helpers
```

Composition roots inject provider implementations into shared orchestration.
`src/local/` is excluded from the Lite distribution; `src/cloud/` is available to
both editions. Some local reranking and generation implementations still live
under `src/core/`, so directory names alone do not define package reachability.

## Indexing

`src/shared/indexer/index-runtime.js` owns CLI startup;
`src/shared/indexer/run.js` orchestrates parsing, context/tags, embedding and
upsert. `files.js` handles supported formats and `.semidexignore`.

The `phases/` directory separates Markdown structure (`skeleton.js`,
`skeleton-chunk.js`, `skeleton-index.js`, `skeleton-summary.js`) from legacy
format parsing (`chunk.js`). Context/tag work lives in `context.js`, `tag.js`
and `combined.js`; structural splitting and budget handling live in
`entity-split.js` and `token-budget-split.js`.

`pipeline/bounded-file-pipeline.js` schedules bounded work across files, while
`device/` determines resource compatibility for overlapping stages. Local ONNX
tagging is implemented in `src/local/indexer/`; shared phases receive its
capability rather than importing an inference worker directly.

## Retrieval and MCP

`src/core/retrieval/search.js` is the common hybrid retrieval service for MCP,
Admin, Search API and Ask. `src/core/assembly/anchored-content.js` assembles
bounded coherent content. `src/core/rerank-provider.js` supplies optional
MCP reranking capabilities.

| MCP tool module under `src/mcp/tools/` | Responsibility |
| --- | --- |
| `collections.js` | Collection inventory and embedding metadata |
| `search.js` | Search formatting, filters, windows and optional reranking |
| `getChunk.js` | A chunk with neighboring context |
| `getContent.js` | Bounded anchored section/file content |
| `getSkeleton.js`, `getSkeletonNode.js`, `getSkeletonChildren.js` | Skeleton navigation |
| `getNode.js` | Original structural entity by node identity |
| `listDirectories.js`, `listFiles.js` | Source discovery |
| `listTags.js`, `findByTag.js` | Tag discovery and filtering |

The MCP server is an independent stdio process. It reads indexed content from
Qdrant and does not expose document indexing tools.

## Application server and UI

`src/admin/server-full.js` constructs dependencies and calls
`src/shared/admin/register-neutral-routes.js`. Shared routes cover collection
operations, jobs, search, reading, settings and the versioned Search/Ask/Agent
endpoints. Local provider routes are registered by the Full composition root.

`src/shared/admin/jobs/registry.js` receives an edition-specific indexer spawn
function from `src/admin/jobs/`. The task registry tracks other server-side
operations. This separates request handling from background indexing work.

The browser source is in `src/shared/admin/ui-src/`; Full-only features are in
`src/local/admin/ui-src/`. Vite starts from
`src/admin/ui-src/entries/full.js` and builds to `dist/admin-ui/` through
`npm run admin:build`. `app.css` is the canonical semantic token source, and
`shared/theme.js` manages the local browser theme preference.

## Edition packaging

`packages/lite/` contains the separate Semidex Lite distribution, its package
builder and JavaScript/TypeScript client. Its composition roots include
`src/indexer/index-lite.js` and `src/admin/composition/lite.js`, and its UI uses
`src/admin/ui-src/entries/lite.js`.

Lite packaging selects the shared/cloud runtime closure and excludes the Full
MCP server and local inference implementations. It does not replace the root
repository's Full commands. See [Lite documentation](../../packages/lite/README.md)
only when working on that distribution or its client.

## Tests, benchmarks and documentation

| Directory | Contents |
| --- | --- |
| `tests/unit/` | `node:test` coverage for runtime logic, routes, UI contracts, providers and packaging boundaries |
| `tests/types/` | TypeScript contract checks for the packaged client |
| `tests/helpers/` | Test setup and shared helpers |
| `src/smoke/` | Offline smoke suite, with coverage partly overlapping unit tests |
| `benchmarks/retrieval/` | Retrieval regression, quality/stress corpora and live checks |
| `benchmarks/` | ONNX/provider and indexing-performance diagnostics |
| `scripts/` | Integration/release validation, runtime management and maintenance utilities |
| `docs/en/` | Maintained English guides and API documentation |
| `docs/ua/` | Ukrainian entry documentation and translation tracking |
| `docs/design/`, `docs/adr/` | Design history and architecture decisions |
| `docs/security/` | Authentication, budgets, audit and threat-model details |

Use [testing](testing.md) and [benchmarking](benchmarking.md) for current suite
selection and prerequisites. Historical design documents explain decisions;
current runtime contracts and source code determine shipped behavior.

## Local and generated state

`.env`, `config.json`, `models/`, `.tmp/` and built UI assets are operational
artifacts. Persistent application settings, integration keys, audit files and
managed runtime data use their configured application-data locations. Consult
[configuration](configuration.md) and [operations](operations.md) before moving
or resetting state.

Tracked examples include `.env.example` and `config.example.json`. Do not commit
local configuration, secrets or downloaded model caches. Qdrant collection
metadata remains the authority for existing embedding identity; the local
`config.json` cache is not a substitute for it.
