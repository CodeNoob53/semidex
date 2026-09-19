# Full semidex capabilities

Full semidex turns document collections into searchable evidence for AI agents
and applications. It combines indexing, Qdrant storage, read-only MCP retrieval,
a local Admin UI, and versioned HTTP APIs. This page describes the repository's
Full edition; the separately packaged Lite edition has a narrower runtime.

## Bring your documents

| Input | Processing |
|---|---|
| Markdown (`.md`) | Skeleton-aware parsing, section navigation, retrieval chunks, and original structural entities |
| Plain text (`.txt`) | Legacy text chunking |
| PDF (`.pdf`) | Structured extraction when possible, with plain-text fallback |
| Word, OpenDocument, RTF, EPUB, HTML (`.docx`, `.odt`, `.rtf`, `.epub`, `.html`, `.htm`) | Pandoc conversion; requires Pandoc on `PATH` |

Only actual Markdown inputs receive skeleton node identity. Internal conversion
of other formats does not enable skeleton navigation or anchored content
retrieval. PDF extraction is not an OCR service.

Index a file or directory with the CLI, or launch a job from Admin. Incremental
indexing tracks source content and indexing identity. Stale-source pruning is
opt-in and must run against the full source root. `.semidexignore` supports
source exclusions. Optional tags can be generated during indexing or backfilled.
Collection/provider/schema changes may require reindexing.

## Choose local or cloud execution

| Capability | Full edition choices |
|---|---|
| Vector storage | Qdrant, local or remote |
| Embeddings | Ollama with hashed-TF sparse; local BGE-M3 ONNX dense+sparse; Qdrant Cloud Inference |
| Answer generation | Ollama or Gemini |
| Optional MCP reranking | Deterministic token heuristics and local cross-encoder |

Embedding identity is resolved per collection. Generation is configured
separately: selecting cloud generation does not change existing vectors. Full
supports local operation after dependencies and models are available; selecting
cloud providers sends relevant text to those services. See
[configuration](configuration.md) and [retrieval](retrieval.md) for details.

## Retrieve evidence for agents

The stdio MCP server exposes 12 read-only tools for collection discovery, hybrid
search, file/directory/tag exploration, chunk windows, skeleton navigation, and
bounded section/file content. It does not index or delete documents.

Search supports file and tag filters. Results retain source identity so agents
can inspect evidence. Skeleton summaries provide a map; chunks and assembled
content provide evidence. [MCP tools](mcp-tools.md) documents the workflow.

## Operate the collection visually

Run `npm run admin:build`, then `npm run admin`. The Full Admin UI is served at
`http://127.0.0.1:8642` by default. It includes collection/file browsing,
skeleton and section navigation, a stitched document reader with structural
content, a search playground, indexing progress and operation status, collection
maintenance, and global runtime settings. Full also exposes Ollama model controls
and ONNX runtime diagnostics. Themes support system, light, and dark.

Settings indicate when changes apply: a subsequent search, job, or process
restart. Global defaults do not silently rewrite existing collection vectors.

## Integrate through HTTP

The Admin server also hosts versioned application APIs:

| Endpoint | Contract | Key operation |
|---|---|---|
| `POST /api/v1/search` | Source retrieval as JSON, without answer generation | `search` |
| `POST /api/v1/ask` | Grounded answer from one collection, streamed over SSE with sources, citations, and refusal handling | `generate` |
| `POST /api/v2/ask` | Grounded Ask with caller-supplied conversation, query rewriting, bounded history, and optional summary compaction | `generate` |
| `POST /api/v3/ask` | Experimental agent step: return a final response or tool calls for the caller to execute | `agent` |

Ask v2 does not store chat history: the caller supplies context on each request.
Ask v1/v2 share retrieval/grounding and one generation concurrency gate. HTTP
Search and Ask do not apply the optional MCP rerankers.

Agent v3 is a separate contract with native tool calling through Gemini. Semidex
validates proposed tool names and arguments but does not execute tools, connect
to the caller's MCP servers, or hold their credentials. The caller owns execution
and returns results using a continuation ID. It remains experimental, with live
happy-path characterization and broader simulated coverage; see
[Agent API v3](agent-api-v3.md).

Integration routes use Bearer keys with operation and collection scopes. Create
a Search key from the Full repository:

```bash
npm run key -- add --name docs-search --collection my-docs --operation search
```

The command prints the secret once. Keep it on the application backend. A
`generate` key does not grant `agent` permission. Integration authentication fails
closed when no usable key store is configured. Rate limiting, generation token
budgets, and audit logging support operational control.

Admin and integration routes have distinct security boundaries. Admin is local
by default; integration keys do not authenticate Admin endpoints. Remote binding
requires explicit configuration and Host allowlisting. Remote HTTP indexing also
requires allowed source roots. Remote deployments need appropriate access controls;
see [operations](operations.md).

## Verify behavior

The project includes offline unit/type checks and smoke tests, live integration
checks, and retrieval/indexing benchmarks. An offline pass cannot establish
provider availability or live retrieval quality. See [testing](testing.md) for
the test map and [benchmarking](benchmarking.md) for datasets and measured results.
