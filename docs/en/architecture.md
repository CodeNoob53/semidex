# Architecture

This page describes **Full semidex**: the local-first document indexer, MCP
retrieval server, and Admin/application server in this repository. Full supports
local inference and optional cloud providers. Semidex Lite is a separate
cloud-only distribution of selected shared components.

## Runtime surfaces

| Surface | Entry point | Responsibility |
| --- | --- | --- |
| Indexer | `npm run index` → `src/indexer/index-full.js` | Parse source files, build context and optional tags, embed, and write Qdrant points |
| MCP server | `npm run mcp` → `src/mcp/server.js` | Read-only retrieval and navigation tools over stdio for external agents |
| Admin/application server | `npm run admin` → `src/admin/bootstrap.js` | Browser dashboard, collection operations, jobs, settings, Search and Ask APIs |
| Operational CLIs | `sync`, `doctor`, `backfill:tags`, `key` | Synchronization, diagnostics, metadata maintenance, and integration keys |

The indexer and MCP server do not require the Admin server to be running. All
three surfaces use the same collection embedding profiles and Qdrant backend.
The dashboard is an application client; external integrations use the versioned
HTTP contracts rather than depending on dashboard routes.

```text
Source files
  ├─ Markdown → AST → skeleton + structural content → deterministic context
  └─ Other formats → extraction/conversion → legacy chunks → context
                              │
                         optional tags
                              │
                 dense + sparse embedding → Qdrant
                                              │
                       shared hybrid retrieval + content assembly
                         ├─ MCP → external agent controls retrieval
                         ├─ Search API → application consumes evidence
                         └─ Ask v1/v2 → generation → answer + citations

Application → Agent v3 → model step → requested tool calls
     └─ executes tools and submits results for the next model step
```

## Composition and provider boundaries

Composition roots construct concrete capabilities and pass them to shared
services. The Full indexer, Admin server, and MCP server select their own local
and cloud capabilities; ONNX sessions are owned by capability instances rather
than a shared process-wide model singleton.

| Area | Role |
| --- | --- |
| `src/shared/` | Edition-neutral indexing, embedding orchestration, Admin APIs and UI |
| `src/core/` | Storage contracts and Qdrant adapter, retrieval, content assembly, embedding profiles, Ask/Agent runtimes, auth and settings; also some local reranking/generation modules |
| `src/local/` | Ollama clients, ONNX embedding/tagging and runtime management, Full-only Admin features |
| `src/cloud/` | Qdrant Cloud Inference and Gemini implementations and provider probes |
| `src/indexer/`, `src/admin/`, `src/mcp/` | Runtime entry points and composition wiring |

The directory split does not mean every module under `src/core/` is edition
neutral. Lite's package build validates its import closure and excludes local
implementations and Full-only entry points. Full includes both local and cloud
paths; selecting a cloud provider is optional.

### Embedding and generation are separate choices

| Capability | Full implementations |
| --- | --- |
| Dense embeddings | Ollama, local BGE-M3 ONNX, Qdrant Cloud Inference |
| Sparse embeddings | Hashed lexical fallback with Ollama; neural sparse BGE-M3 with ONNX; profile-selected cloud sparse model |
| Grounded answer generation | Ollama or Gemini |
| Agent tool calling | Gemini capability; unsupported backends return `capability_unavailable` |

Query embedding must match the collection's stored profile. Generation can be
configured independently of embeddings. With local Qdrant, Ollama and ONNX,
document processing can stay local; configuring cloud embedding or generation
sends the corresponding text to that provider.

## Indexing pipeline

The shared orchestrator is `src/shared/indexer/run.js`. It discovers supported
files, applies `.semidexignore`, resolves the collection profile, checks required
providers, and processes files through a bounded pipeline. Device/resource
identities determine which compute stages can overlap safely.

Always set `COLLECTION` when invoking the indexer. A file hash and indexing /
chunking schema metadata determine whether an unchanged file can be skipped.
Changed files are replaced using deterministic point identities, with obsolete
content cleaned up. `PRUNE_STALE=1` removes deleted or renamed sources and must
only be used against the full source root.

### Parsing and context

| Input | Processing | Structural identity |
| --- | --- | --- |
| `.md` | Markdown AST, headings, typed tables/code/checklists, skeleton-aware chunking | Skeleton navigation and content node IDs |
| `.txt` | Plain-text/legacy chunking | Chunk indices, without skeleton node identity |
| `.pdf` | PDF-to-Markdown extraction, then legacy chunking | No skeleton node identity |
| `.docx`, `.odt`, `.rtf`, `.epub`, `.html`, `.htm` | Pandoc conversion, then legacy chunking | No skeleton node identity |

Markdown always uses the skeleton path. Context comes from heading ancestry
and structural carryover; it does **not** require an LLM summary per chunk.
Navigation summaries are separate and can optionally use an LLM. The converted
Markdown text of a PDF or Word file does not make that source a skeleton file.
Conversion fidelity depends on the source text and structure; scanned PDFs have
no built-in OCR guarantee.

Other formats retain the legacy context path, including LLM-generated context
or `CONTEXT_MODE=deterministic`. Optional tags (`TAG_GEN=1`) support discovery
and filtering; normal hybrid retrieval does not require them. Tags can also be
backfilled after indexing.

Embedding normally combines the contextual text with the raw chunk body.
Cloud model budgets use the target model's tokenizer. The pipeline can split
oversized content into budget-aware chunks and trim contextual prefixes; it
must not silently truncate a chunk body to make an embedding request fit.
See [chunking quality](chunking-quality.md) and [configuration](configuration.md).

## Storage and collection identity

Qdrant is the live retrieval source of truth. Retrieval reads indexed text and
metadata from Qdrant rather than reopening the original files. The storage
contract lives in `src/core/storage/`; the SDK-backed implementation is in
`src/core/qdrant/`, re-exported through `src/shared/core/qdrant.js`.

A collection includes both retrievable content points and, for Markdown,
`skeleton_nav` points. Navigation points provide orientation and summaries;
they are excluded from ordinary search and are not answer evidence.

Content payloads carry raw `text`, `context`, `section`, `source_file`,
`chunk_index`, `total_chunks`, optional `tags` and source `links`, file hashes,
and provider/schema metadata. Skeleton content adds node identity and
structural fields. The collection's profile specifies named dense/sparse
vectors, dimensions, distance, model and execution mode. Required payload
indexes are centralized in `src/core/qdrant/schema.js`, including `parent_id`
for section-to-content lookup.

Stable chunk UUIDs derive from collection, normalized source path, chunk index,
and embedding schema version. Structural/navigation nodes use their own node
identity scheme. This supports repeatable upserts without accumulating a new
copy of every chunk on each run.

Embedding identity is stored in native collection metadata under
`semidex_embedding_profile`. Mutable indexing versions live separately under
`semidex_indexing_state`. The profile is immutable once valid: changing the
embedding model/provider/schema requires a deliberate reindex, not editing a
local dimension field. `config.json` is a rebuildable local cache; `npm run sync`
reconciles collection information and required indexes.

For local/client execution, semidex sends vector arrays to Qdrant. For
`qdrant-cloud` execution, it sends model/text descriptors and Qdrant performs
inference. Both paths share the same storage and retrieval contracts.

## Retrieval and evidence assembly

`src/core/retrieval/search.js` owns hybrid-search orchestration for MCP, Admin
Search, the Search API and Ask. It resolves the stored embedding profile,
embeds the query or builds cloud inference inputs, excludes navigation points,
and combines dense/sparse retrieval through reciprocal rank fusion. MCP adds
its optional deterministic or cross-encoder reranking after shared retrieval.
An RRF score is a ranking value, not a confidence probability.

Agents can navigate the skeleton, search for evidence, then expand a hit with
`qdrant_get_chunk`. For Markdown content with a valid `node_id`,
`qdrant_get_content` assembles bounded section/file context with continuation
cursors. Tables, code and checklists retain authoritative raw content at their
structural position. `qdrant_get_node` retrieves an individual original entity.
Legacy collections without node identity need reindexing before anchored
content assembly is available.

See [retrieval](retrieval.md) and [MCP tools](mcp-tools.md) for tool contracts and
recommended search workflows.

## Ask and application-controlled agents

| Endpoint | Runtime behavior |
| --- | --- |
| `POST /api/v1/search` | Retrieval results, without answer generation |
| `POST /api/v1/ask` | One grounded turn: retrieve evidence, assemble prompt, stream answer, validate citations/refusal |
| `POST /api/v2/ask` | Grounded Ask with caller-supplied conversation context and bounded rewrite/compaction |
| `POST /api/v3/ask` | Experimental application-controlled tool calling; one model step per request |

Ask's transport-neutral coordinators live in `src/core/ask/`; versioned route
modules validate requests and project HTTP/SSE events. Evidence limits, token
budgets and a shared single-flight generation gate bound work. Ask v1/v2 use
Ollama or Gemini and retain their grounded-answer contracts.

Agent v3 is a separate mode. The application supplies tool schemas and
instructions. Semidex validates model-requested calls and returns
`requires_action`; **the application executes the tools** and continues with
results. There is no hidden retrieval or automatic MCP execution, and external
tool output is not treated as index-verified citation evidence.

Continuations are principal-bound, process-local and non-durable: a server
restart invalidates active runs. The runtime enforces per-run limits and shares
the generation gate with Ask. Agent mode requires a tool-calling provider and
its own `agent` authorization scope. See [Agent API v3](agent-api-v3.md),
[Ask v1 contract](../ask-api-v1-contract-2026-07-28.md), and
[Ask v2 design](../design/ask-v2-conversational-context.md).

## Admin, configuration and security

The Admin server hosts collection/document browsing, structured reading,
search, Ask, indexing jobs, settings and provider diagnostics. The Full UI adds
local Ollama/ONNX controls. Shared UI tokens and the `system | light | dark`
theme contract live in `src/shared/admin/ui-src/`; theme preference stays local
to the browser.

Settings resolve through `src/core/settings/`; entry points preserve OS
environment and `.env` provenance before applying persisted settings. Provider
capability checks distinguish configured/reachable services from verified
inference readiness.

The server separates Admin and integration route audiences. Integration keys
carry operation and collection scopes, with rate limits and generation token
budgets. Host/origin checks, allowed indexing roots and audit logging cover
additional operational boundaries. Deployments beyond loopback require the
configured remote-access controls and an appropriate application/reverse-proxy
boundary; the Admin server is not a general public multi-tenant service.

See [operations](operations.md),
[integration authentication](../security/integration-api-auth-design-note.md),
and [testing](testing.md). For the source map, see
[project structure](project-structure.md).
