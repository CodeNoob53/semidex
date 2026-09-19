# Retrieval

Full semidex retrieves evidence through MCP, Admin Search, the versioned Search
API, and Ask. They share one collection-aware hybrid retrieval service. MCP can
additionally apply optional local reranking.

## Hybrid search

The default pipeline queries dense semantic and sparse lexical vectors and
combines ranked candidates with Qdrant's Reciprocal Rank Fusion (RRF). Dense
retrieval helps with paraphrases and multilingual questions; sparse retrieval
helps with identifiers, configuration keys, error strings, and rare terms.

```text
Resolve the collection's embedding profile
  -> embed locally or send inference descriptors to Qdrant Cloud
  -> retrieve dense + sparse candidates, excluding navigation nodes
  -> fuse candidates with RRF
  -> optional deterministic and/or cross-encoder rerank (MCP only)
  -> return evidence and optional neighboring chunks
```

| Setting | Default | Purpose |
|---|---|---|
| `RRF_K` | `60` | RRF smoothing constant |
| `HYBRID_PREFETCH_LIMIT` | `2` | Candidates per leg: `max(top × multiplier, top + 1)` |
| `RERANK_ENABLED` | `0` | Optional deterministic MCP reranking |
| `RERANK_CE_ENABLED` | `0` | Optional cross-encoder MCP reranking |

The shared service is
[`src/core/retrieval/search.js`](../../src/core/retrieval/search.js).
Admin Search, `POST /api/v1/search`, and Ask use this service without the MCP
reranking stages; enabling an MCP reranker does not change their ranking.

## Providers and collection identity

| Embedding route | Dense vectors | Sparse vectors | Execution |
|---|---|---|---|
| Ollama | Configured Ollama embedding model | Hashed term frequency | Client-side |
| BGE-M3 ONNX | BGE-M3, 1024 dimensions | Neural lexical weights | Local ONNX runtime |
| Qdrant Cloud Inference | Supported catalog model | Supported sparse model, or none | Qdrant Cloud |

Dimensions and input budgets belong to the selected model; they are not globally
fixed at 1024. The implemented Cloud catalog supports Multilingual E5 Small and
All MiniLM L6 v2 for dense embeddings, and Qdrant BM25 for sparse embeddings.
Entries marked `planned` are not enabled models. The authoritative catalog is
[`qdrant-cloud-models.js`](../../src/core/embedding-profile/qdrant-cloud-models.js).

Search resolves the target collection's own profile before embedding. An
unresolved or unsupported profile produces an explicit error rather than silently
using a default model. Cloud profiles send inference descriptors to Qdrant and do
not invoke local embeddings. Oversized cloud queries are rejected using the
selected model's tokenizer budget.

Do not mix providers or models within a collection. Changing embedding identity
requires reindexing. `npm run sync` reconciles collection metadata and indexes;
it does not regenerate missing document vectors.

### Dense-only compatibility

The local-vector Qdrant path falls back to dense search specifically when Qdrant
reports a missing sparse vector name. This is compatibility behavior for older
collections, not a selectable MCP search mode. A cloud profile without a sparse
model uses only its dense inference leg. Neither case provides the lexical
coverage of dense+sparse retrieval.

## Interpreting scores

RRF combines rank positions, not raw vector similarity:

```text
rrf(document) = 1 / (k + dense_rank) + 1 / (k + sparse_rank)
```

With `k=60`, a top rank contributes roughly `0.016` per leg. Scores around
`0.016–0.033` are common near the top of hybrid results, but this is not a
confidence scale or a guaranteed range. Lower-ranked results can score less;
custom `RRF_K`, dense-only compatibility, and reranking change interpretation.

Inspect source, section, exact identifiers, and surrounding evidence before
answering. Generated `context` summaries can orient a search but should not
replace source text. Check provider metadata and scope before changing ranking.

## Evidence and navigation

Markdown indexing creates retrieval content, skeleton navigation, and raw
structural entities. Skeleton summaries map collection, directory, file, and
section structure; they are excluded from search and are not answer evidence.

```text
qdrant_collection_info
  -> qdrant_get_skeleton / qdrant_get_skeleton_children
  -> qdrant_search(query, collection, top=3, window=1, window_format="compact")
  -> qdrant_get_chunk for full chunk text and neighbors
  -> qdrant_get_content for bounded, coherent section context
```

If no skeleton exists, discover paths with `qdrant_list_directories` and
`qdrant_list_files`. Non-Markdown inputs use the legacy chunker; reindexing them
alone does not add skeleton identity. The skeleton pipeline requires Markdown.

Compact window snippets contain at most 150 source characters plus an ellipsis
when truncated. Retrieve full chunks before interpreting cut-off structured
content. `qdrant_get_content` accepts a search-hit `node_id` and assembles
bounded section/file evidence with pagination. Use `qdrant_get_node` for the full
original structural entity. See [MCP tools](mcp-tools.md) for parameters.

## Filters and exact terms

Search supports an exact `source_file` filter and an OR match across supplied
tags. Combine them when the task's scope is known. Discover paths before filtering.
Tags require `TAG_GEN=1` during indexing or `npm run backfill:tags` afterward.

Include exact identifiers or log fragments in ordinary hybrid queries. There is
no separate verbatim-substring search mode. Hashed TF lacks corpus IDF and is not
BM25; BGE-M3 sparse vectors are neural lexical weights, not vocabulary expansion.
Evaluate the chosen provider on the actual corpus when exact-token or
cross-language recall matters.

## Reranking

Both rerankers are implemented, opt-in, and disabled by default. They reorder
MCP candidates and cannot recover a document absent from the candidate pool.

- **Deterministic:** boosts query-token matches in paths, sections, tags, and text;
  includes rank, diversity, intro-chunk, and top-hit protection signals. Technical
  token heuristics can hurt cross-language queries.
- **Cross-encoder:** scores query/passage pairs in a separate local worker. The
  default model is `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1`, with `cpu`, `dml`,
  or `cuda` requested through `RERANK_CE_DEVICE`. Runtime availability determines
  usable acceleration. Timeouts and worker failures preserve pre-CE candidates.

If both are enabled, deterministic reranking runs first. CE defaults are 40
candidates, batch size 16, `text+meta` passage input, and a 10,000 ms inference
timeout. Optional warmup moves model loading to startup.

```bash
RERANK_CE_ENABLED=1 RERANK_CE_DEVICE=dml RERANK_CE_WARMUP=1 npm run mcp
```

Measure corpus quality and hardware latency before enabling a reranker. Historical
results live in [benchmarking](benchmarking.md); they are not guarantees for
another collection.

## Experimental boundaries

Dense MMR and ColBERT/late-interaction experiments have benchmark commands, but
neither is a production MCP search mode. The public search schema has no
`search_mode` argument. Keep benchmark experiments separate from runtime support.

See also [Full features](features.md), [configuration](configuration.md), and
[testing](testing.md).
