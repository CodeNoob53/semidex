# semidex Documentation (English)

These guides document **Full Semidex**, the source-run application with local
and cloud providers, MCP, the Admin UI, and HTTP integration APIs. Start with
the [root README](../../README.md) for a runnable introduction. The separate
cloud-oriented package has its own [Lite guide](../../packages/lite/README.md).

Other languages: [Українська](../ua/README.md) (not yet synchronized with all
of these updated guides).

| Document | Purpose |
|----------|---------|
| [installation.md](installation.md) | Lite and Full installation, provider setup, indexing, and verification |
| [features.md](features.md) | Full capabilities, interfaces, provider choices, and current limitations |
| [architecture.md](architecture.md) | Runtime composition, indexing, retrieval, storage, and API boundaries |
| [retrieval.md](retrieval.md) | Hybrid search, providers, RRF, and reranking |
| [mcp-tools.md](mcp-tools.md) | MCP tool reference and agent workflows |
| [configuration.md](configuration.md) | Environment variables, formats, provider config, indexes |
| [windows-cuda-onnxruntime-install.md](windows-cuda-onnxruntime-install.md) | Reproducible managed CUDA `onnxruntime-node` installer for Windows |
| [chunking-quality.md](chunking-quality.md) | Chunking guarantees, failure modes, quality metrics, large-doc benchmark plan |
| [testing.md](testing.md) | Unit and smoke suites, fixtures, CI, and opt-in integration tests |
| [benchmarking.md](benchmarking.md) | Current retrieval evaluation, frozen corpora, metrics, and result caveats |
| [benchmark-dataset-plan.md](benchmark-dataset-plan.md) | Three-tier benchmark strategy: custom-50 dev loop, custom-150 validation, holdout-50 blind test |
| [roadmap.md](roadmap.md) | Product direction, near-term priorities, and non-goals |
| [project-structure.md](project-structure.md) | Source tree, runtime entry points, generated files |
| [operations.md](operations.md) | Usage examples, limitations, troubleshooting |
| [agent-api-v3.md](agent-api-v3.md) | Experimental caller-controlled model steps and tool continuations |

Product and architecture designs (background and plans; use the guides above
for current runtime behavior):

| Document | Purpose |
|----------|---------|
| [Ask application runtime](../design/ask-application-runtime.md) | Public Ask boundary, demo scope, website/bot integrations, provider separation, and evaluation gates |
| [Ask dashboard reference client](../design/ask-chat.md) | Admin Ask UI behavior built on the application runtime |
