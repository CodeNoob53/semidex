# Benchmarking

semidex separates automated correctness checks from live retrieval quality and performance evaluation. Use [Testing](testing.md) for the default offline checks. This guide covers the full checkout's main benchmark workflows; the runnable commands are defined in [package.json](../../package.json).

## Choose the right evaluation

| Suite | Command | Purpose |
|---|---|---|
| Custom-50 v4 | `npm run bench:custom50` | Main regression/tuning set using reviewed relevance labels, a frozen skeleton corpus, and the production hybrid retrieval path |
| Small retrieval regression | `npm run bench:retrieval` | File/section/token retrieval checks on a small documentation fixture set |
| Custom-large | `npm run bench:custom-large` | Large-document chunking and retrieval diagnostics using evidence anchors |
| Custom-150 | `npm run bench:custom150` | Broader in-domain query classes; the name is a target size, not a guaranteed query count |
| Custom-raw | `npm run bench:custom-raw` | Noisy text, logs, config dumps, distractors, and scope-sensitive queries |
| Indexing / ONNX performance | `npm run bench:indexing` / `npm run bench:onnx-provider` | Runtime performance under the chosen model, hardware, and workload |

These are repository fixtures and development evaluations. Custom-50 is not an independent held-out benchmark. The older runners have their own corpus construction and metric conventions; they do not automatically inherit v4's content-hash guard. Do not combine their scores into a single product accuracy claim.

## External datasets and production-path evaluation

The repository also contains implemented external-dataset harnesses. Their directory guides describe locked profiles, commands, prerequisites, and result formats:

| Harness | What it evaluates | Scope and limits |
|---|---|---|
| [BEIR SciFact](../../benchmarks/external/beir/README.md) | Local BGE-M3 and Qdrant Cloud E5/BM25 provider retrieval on the English SciFact test split | One atomic point per document; bypasses production chunking/indexing. English evidence cannot establish Ukrainian quality. |
| [MIRACL Russian](../../benchmarks/external/miracl/README.md) | Local/cloud retrieval on a deterministic 100-query, 1,000-passage pooled subset of Russian dev data | This is a subset, not the full MIRACL corpus. MIRACL has no Ukrainian split; Russian results are not a Ukrainian proxy. |
| [Slavic / Belebele](../../benchmarks/external/slavic/README.md) | Local BGE-M3 dense, sparse, and hybrid retrieval across Ukrainian, Russian, Bulgarian, Polish, Czech, Slovak, and an English control; a separate weighted-RRF runner is also implemented | Ukrainian is already in the active matrix. Labels derive from reading-comprehension questions with one source passage each, not pooled/graded IR judgments or natural-document RAG evaluation. |
| [Fusion diagnostics](../../benchmarks/external/fusion/README.md) | Offline analysis of saved runs, live RRF-k sweeps, and live weighted-RRF validation | Offline weighted-RRF replay is candidate-selection evidence with truncated candidate pools, not equivalent to live validation. These experiments do not themselves change production defaults. |
| [Production-path suites](../../benchmarks/external/production-path/README.md) | Real indexer, storage adapter, and `runHybridSearch()` with local and cloud profiles on SciFact, MIRACL Russian, Slavic/Belebele, and an internal structural fixture | Hybrid retrieval only; includes chunking and structural entities. The structural fixture is internal. Implemented smoke/pilot/full runners do not imply a completed full evaluation. |

Broader Slavic language expansion is reserved for a later run; it is not part of the active seven-language matrix. The production-path guide still labels the full matrix as a proposed run. Cite completed reports with their actual scope rather than treating available runner code as a measured result. Existing Ukrainian Belebele coverage is useful multilingual ranking evidence; a dedicated Ukrainian natural-document retrieval/RAG evaluation remains a separate requirement for broader quality claims.

Live external harnesses can download datasets, execute models, call paid cloud inference, and create/delete benchmark collections. Offline analyzers need the saved caches and run files described in their guides. Their `*.test.mjs` tests are outside the default `npm test` glob; use the targeted test commands in each directory guide.
## Custom-50 v4: current workflow

`bench:custom50` runs [run-v4.mjs](../../benchmarks/retrieval/custom-50/run-v4.mjs), not the legacy v3 runner. It reads:

- `corpus.frozen.json`: the exact indexed chunks used to review relevance.
- `corpus.manifest.json`: corpus/fixture hashes, embedding profile, deterministic indexing settings, and code identity.
- `queries.v4.json`: reviewed relevance judgments (qrels), content hashes, and required evidence groups.

The committed manifest records 10 fixture files and 102 chunks. Those numbers identify this frozen corpus, not a general chunking guarantee.

First validate the committed qrels without Qdrant or model execution:

```sh
npm run bench:custom50:validate
```

For a live run, configure `QDRANT_URL` and `QDRANT_KEY` and make the collection's embedding provider available. The committed corpus uses BGE-M3 ONNX. By default the runner reads the existing `bench-retrieval-custom-50` collection, validates its per-file chunk content hashes against the frozen corpus, resolves its embedding profile, and calls production `runHybridSearch()`.

```sh
# Validate and evaluate an existing matching collection
npm run bench:custom50

# Rebuild the dedicated benchmark collection, then evaluate
npm run bench:custom50 -- --reindex

# Machine-readable output; diagnostics go to stderr
node benchmarks/retrieval/custom-50/run-v4.mjs --json > custom50-v4-result.json
```

`--reindex` deletes and recreates **bench-retrieval-custom-50** from fixtures using the manifest's deterministic settings. It runs the real indexer and requires its model/runtime dependencies. Keep production data out of this benchmark collection.

The runner rejects missing collections, unresolved profiles, invalid qrels, and live/frozen content mismatches. `--no-validate` bypasses the live content check for diagnostics; such results are not comparable validated runs. The default retrieval depth is 10. If using `--top=K`, retain the actual depth in the report: the summary still contains fixed-cutoff metrics such as `Hit@10`, which cannot measure ten retrieved candidates when fewer were requested.

The current runner uses CLI flags, rather than the old `BENCH_JSON` / `BENCH_SKIP_INDEX` examples associated with v3. The legacy entry point remains explicitly available as `npm run bench:custom50:v3-legacy`. Historical custom-50 matrix and analysis scripts may still consume legacy output; check their expected schema before passing them v4 JSON.

## Read the metrics correctly

The v4 relevance scale is 3 for direct answer evidence, 2 for supporting evidence, 1 for related content, and 0 for unjudged/irrelevant results.

| Metric | Interpretation |
|---|---|
| `Hit@K` | Fraction of eligible queries with at least one relevance-3 chunk in the first K results |
| `Recall@K` | Mean fraction of all relevance-3 chunks retrieved per eligible query |
| `supportHit@10` | At least one relevance-2-or-higher chunk in the first ten results |
| `gradedNDCG@10` | Ranking quality with gain `2^relevance - 1` |
| `MRR@10` | Mean reciprocal rank of the first relevance-3 chunk |
| `requiredEvidenceCoverage@10` | Fraction of eligible queries for which every required evidence group has a retrieved member |
| `negativeTokenAbsence@1` | Whether specified absent tokens are missing from the top result; a retrieval diagnostic only |

The old `chunkRecall@K` label measured a hit rate, not recall of all relevant chunks. Neither token-absence checks nor a nearest-neighbor rank establishes that an agent will abstain or answer correctly. Generated-answer quality needs an Ask/generation evaluation. Inspect `nError` and the exit status: errored queries are excluded from the positive/negative averages, and the runner exits nonzero if a query errors.

## Updating the evaluation data

Changing fixture text, chunking, or indexing settings can invalidate relevance labels even if chunk IDs still exist. Do not silence that drift by accepting an old score or disabling validation.

1. Build the new frozen corpus through `npm run bench:custom50:build-corpus`. This is a live operation: it indexes fixtures in a disposable collection and writes the committed corpus and manifest files.
2. Review evidence spans and relevance labels against the resulting chunks. `npm run bench:custom50:review` exposes the qrel review workflow; inspect its arguments before use.
3. Run `npm run bench:custom50:validate`, then rebuild/evaluate the dedicated live benchmark collection.
4. Review corpus, manifest, and qrel changes together and establish a new baseline with its code/model identity.

`npm run bench:custom50:build-corpus -- --check` is also a live rebuild, not an offline file check. It checks whether rebuilding produces the committed corpus.

## Broader checks and historical reports

Use the other suites to probe failure classes that the small tuning set misses: large sections and boundaries, cross-language questions, exact identifiers, noisy logs, and conflicting scopes. Inspect their runner and dataset together before comparing versions. In particular, legacy `source_file#chunk_index` judgments must still point to the intended evidence after chunking changes.

[Historical result files](../../benchmarks/retrieval/results/) preserve earlier experiments. May 2026 v3 scores and later diagnostic runs are not a current v4 baseline. Likewise, oracle recovery experiments that use qrels to decide when to search again measure a theoretical recovery ceiling, not an autonomous agent's measured behavior.

A useful result report records the commit, dirty-code state if relevant, corpus/qrel version or hash, collection embedding profile, model and execution provider, ranking settings, retrieval depth, validation status, query errors, and hardware/cache state for latency measurements. Compare runs only when those inputs make the comparison meaningful. Keep quality, latency, and agent-answer evaluation distinct.

For live agent checks, verify the evidence's environment and source scope. RRF scores are ranking signals, not confidence probabilities. A retriever can return plausible production evidence for an unanswered staging question; only an answer-level check can establish whether the caller handled that mismatch correctly.
