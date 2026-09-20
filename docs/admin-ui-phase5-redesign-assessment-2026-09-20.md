# Phase 5 — UX redesign research: assessment and implementation plan

Assessment of the external UX/IA research report against the actual state of
`src/shared/admin/ui-src`, and the slice order I recommend acting on it.

Scope note: the report is a *strategy* document. It is right about direction
and wrong about cost in a few specific places, because it was written against
HTML/JS/CSS snapshots rather than the module graph. This doc records which is
which so the sequencing is based on real code.

## 1. Verdict

**Accept the mental model. Reject "five top-level zones" as a P0.**

The report's core claim — that the UI mirrors backend architecture
(`points`, vector schema, embedding profile, execution provider) where it
should mirror user questions — is correct and worth acting on. Its
progressive-disclosure ladder (Default → Expanded → Advanced → Diagnostics)
is a good rule and cheap to apply incrementally.

Its IA proposal (Home · Knowledge · Search · Activity · Settings) is a
larger and riskier change than the report implies, and only part of it earns
its cost right now. See §3.

## 2. What the report gets right about this codebase

These are verified against the source, not taken on the report's word.

**Activity is genuinely cheap to promote.** The report calls this a P0
and assumes it is mostly an IA refactor rather than new backend concepts.
That is correct, and the reason is that `operation-store.js` is already the
single poller (`ACTIVE_POLL_MS`/`IDLE_POLL_MS`, subscriber set, transition
tracking) and `operation-render.js` already exposes `renderOperationCard` /
`updateOperationCard` / `updateOperationLog` independently of the modal.
`operation-modal.js` is just one consumer of that pair. An Activity route
is a third consumer of an existing store and an existing renderer — not a
new data path.

**The score-presentation critique is already half-implemented.** `search.js`
frames score as ranking evidence rather than an absolute measure. The
report's advice (rank first, raw score in the inspector) extends work
already started rather than reversing it.

**`configured` vs `verified` must stay distinct.** The report explicitly
warns not to collapse these when simplifying diagnostics. Worth stating as a
standing constraint: any Diagnostics rework keeps the distinction between a
provider that is configured and one that answered a real probe.

**Do not rename `Points` to `Chunks`.** One Qdrant point is not always one
chunk. The report's own conclusion — hide the backend metric from the default
surface rather than give it a friendlier but false name — is the right call
and should be treated as binding.

## 3. Where the report underestimates cost

**"Five top-level zones" is three new routes, not a renaming.**
`routes.js` today resolves: `overview`, `collection-home`, `collection`
(reader, via `f/` and `n/` sub-routes), `settings`, `global-settings`,
`index`. There is no Activity route and no global Search route. The report
presents Home/Knowledge/Search/Activity/Settings as a re-labelling of
existing navigation; in this codebase, Activity, global Search, and the
Knowledge/Home split are all new surfaces with new mount points.

`router.js` has a clean contract for adding them (dispose-then-mount, with
`currentView` tracking and the `markActive` re-run after async mounts), so
each is tractable — but "rework the IA" is several slices, not one.

**Global Search across collections may not be backed by the API.** The
report assumes a global retrieval playground whose scope can be one *or
several* collections. Current search is collection-scoped
(`initSearchPanel(name)`). Multi-collection scope is a backend question, not
a presentation one. Treating it as P0 UI work would front-run an API
decision. Deferred here deliberately.

**`global-settings-view.js` is 1493 lines.** The report's "Settings
capability model" (group by capability, not by provider) is a rewrite of the
single largest module in the UI, which also owns the schema-driven
provenance logic the report wants preserved. This is the highest-risk item
in the whole P0 list and should go last, not early.

## 4. Already in flight (uncommitted)

The working tree has a slice that overlaps the report and predates it:
responsive shell navigation (`shell-navigation.js` + test), a skip link,
`Overview` re-pitched around collections with a filter, collection-table
headers changed from `mono` lowercase to sentence case, and a search-status
string rewritten from implementation framing to user framing.

That work is consistent with the report's direction. Two notes:

- `shell-navigation.js` registers the `.skip-link` click handler **twice**
  (identical block, lines 6-13). Harmless at runtime — the second
  `preventDefault`/`focus` is idempotent — but it is duplicated code and
  should be deleted before commit.
- The collection table still renders `Points`, `Vector schema`, and
  `Embedding profile` as primary columns. Per §2, those are exactly the
  columns the report argues do not belong on the default surface. The
  sentence-case relabelling improves them without relocating them.

## 5. Recommended slice order

Each slice is independently shippable and leaves the app working. This
deliberately front-loads the cheap structural wins and defers the expensive
rewrite.

**S1 — finish and commit the in-flight slice.** ✅ Done (`b8e452a`).
Duplicated skip-link handler removed; responsive nav + a11y shipped.

**S2 — Activity as a route.** ✅ Done (`d5d76a6`). `#/activity` in
`routes.js`, `features/activity/view.js` subscribing to `operation-store`
and reusing `renderOperationCard`, nav entry in both editions, and a
"View all activity" link out of the modal.

One deviation from the plan above, worth recording. The intent was to
repoint the topbar job chip at Activity. `ui-topbar.test.js` turned out to
carry an explicit regression guard — the chip used to navigate to `#/index`,
a screen with no jobs on it, and the fix was "open the modal in place."
Navigating to `#/activity` is not that bug, but it still discards the user's
current context, and the report itself keeps the modal as a legitimate
secondary surface. So the chip was left alone and the two surfaces are
linked from inside the modal instead. The guard stays meaningful.

**S3 — Collection Overview demotion.** Re-scoped after reading the code and
probing the live Qdrant API; the original "no API change; presentation only"
was wrong on two counts.

*What the original scoping got wrong.* `Points` is already demoted on
Collection Home — `features/collection-home/view.js` puts it in a
collapsed Details panel and its fact chips already use `chunkCount`, not
`pointCount`. The stale `Points` column is on the **Overview table**, not
Collection Home. And the fields the report wants promoted (freshness,
source, document count) do not exist in the API at all.

*What the live API actually supports* (verified against Qdrant 1.17.1, not
assumed):

- `GET /collections/:name` returns **no timestamp** — no `created_at`, no
  `updated_at`. Point payloads have none either (`file_hash`, `source_file`,
  schema versions, but nothing temporal). So `lastIndexedAt` genuinely
  requires a new write, and `config.metadata.semidex_indexing_state` is the
  right home: it is explicitly the mutable, write-freely sibling of the
  immutable embedding profile, with a strict key allow-list.
- **File count and source path need no new writes.** Qdrant has a native
  **facet API** (`POST /collections/:name/facet`) that counts distinct
  payload values server-side. It accepts the existing `withNavExcluded()`
  filter, and the nav exclusion genuinely matters (ml-math-tests-skeleton:
  32 distinct `source_file` values unfiltered vs 31 filtered).

*Measured cost.* On `bitwize-music` (13,195 points) facet returns all 653
distinct source files in **~12ms, one request**. `store.js`'s existing
`listSourceFiles()` answers the same question with a full paginated scroll —
roughly 53 round-trips. Nothing in this repo uses facet today.

So S3 splits into:

- **S3a (backend):** ✅ Done (`786a829`). `lastIndexedAt` in the
  indexing-state allow-list/builder/validator, written from the indexer's
  single existing `setIndexingState()` call site; facet-backed
  `countSourceFiles()` in the store; `fileCount` + `lastIndexedAt` on the
  collection **detail** contract.
- **S3b (UI):** ✅ Done. Both fields extended to the **list** endpoint too
  (`lastIndexedAt` is free there — it comes off the `getCollectionInfo`
  call `listCollections` already makes; `fileCount` adds one facet per
  collection, fanned out by the existing `Promise.all`: measured 406ms for
  all 22 local collections end to end). Collection Home leads its fact
  chips with documents and freshness. The Overview table now reads
  **Collection name · Documents · Last indexed · Search**, with `Points` /
  `Vector schema` / `Embedding profile` / `Provider / model` moved behind a
  "Show technical details" toggle — reachable in one click, never deleted.

Two notes from doing it:

- `Points` was deliberately **not** renamed. One Qdrant point is not always
  one chunk, so a friendlier label would be a less true one — the fix is to
  stop leading with the number, not to rename it.
- Unknown is rendered as unknown. `fileCount: null` reads "documents
  unknown" (never "0 documents" — an empty collection and a failed count
  are different states), and a missing `lastIndexedAt` reads "unknown"
  (never "never indexed" — collections indexed before S3a are fully
  searchable). Shared `shared/ui/freshness.js` so Overview and Collection
  Home cannot drift in how they say it.

Storing a source path is deliberately left out for now: it would put an
absolute filesystem path into Qdrant metadata readable by anyone with
collection access, and unlike the other two fields it buys little the
collection name does not already convey. Revisit only if asked.

**S4 — Diagnostics hierarchy.** ✅ Done. `#/diagnostics`, capability-first
(`Vector storage`, `Answer generation`), each as verdict → what the server
said → recommended action → collapsed `Show technical details`.

*Re-scoped mid-build, deliberately.* The original plan said "merge the ONNX
and Qdrant probe panels" into Diagnostics. Reading the code showed that
would be a silent regression: the ONNX probe exists to test **staged,
unsaved** edits — `runOnnxProbe()` reads the runtime-path input live at
click time (`.gs-path-input[data-key="ONNXRUNTIME_NODE_PATH"]`), with a
comment explaining that a render-time snapshot would go stale. The Qdrant
Cloud panel likewise only appears when `EMBEDDING_BACKEND` is *staged* to
`qdrant-cloud` and reads `currentPendingValue`. A standalone route has none
of those inputs, so a moved probe could only ever test already-saved
values. The probes stay in Settings; Diagnostics links to each.

*What Diagnostics reports instead is Qdrant's own diagnosis.* The SDK's
service API exposes `readyz` / `healthz` / `livez`, `versionInfo()` and
`getIssues()` — none of which this repo used. New
`store.getQdrantDiagnostics()` calls them through the existing
`getQdrantClient()` boundary (never a hand-rolled fetch, so the egress
policy still applies), surfaced via `GET /api/system/storage-diagnostics`
and an optional `adapter.diagnostics()` — optional on purpose, so adding it
does not break `REQUIRED_ADAPTER_METHODS` for any other backend.

Verified live: `ready: true`, `readyDetail: "all shards are ready"`,
`version: "1.17.1"`, `commit: eabee371…`, `issues: []` — ~200ms.

*Honesty rules enforced by tests.* `issues: null` (the call failed) renders
"Could not be read", never "None reported". An adapter without
`diagnostics()` renders "Not available for the <backend> backend", never a
clean-looking pass. Opening the screen runs no billable probe. Both
free-text fields go through the same `sanitiseErrorMessage` redaction
`/api/health` already uses, since a Qdrant Cloud failure can embed the key.

**S5 — Add Knowledge flow.** ✅ Done, re-scoped twice after the code
contradicted the plan.

*The ONNX checkbox was worse than mislabelled — it was often inert.*
`env.js`'s `resolveEffectiveEmbeddingBackend()` gives `DENSE_PROVIDER`
strict precedence, and `ONNX_EMBED` is only its legacy fallback. So on any
deployment with `EMBEDDING_BACKEND` set in Settings, ticking "ONNX
embeddings" did nothing at all — silently. Verified by running the real
resolver: with Settings on `qdrant-cloud`, both checked and unchecked
produced `qdrant-cloud`.

*"Local vs Cloud" was rejected as a fix.* `ONNX_EMBED` toggles ONNX ↔
Ollama — **both local**. Relabelling it Local/Cloud would have been a
second lie on top of the first.

*Presets were rejected too.* The report proposes `Recommended` / `Local
privacy` / `High quality`. No server-side preset concept exists; they would
be labels over the same four booleans. Dressing one flag as a "quality"
choice is exactly the mock functionality this project forbids.

*What shipped instead — a real contract change.* `onnxEmbed: boolean`
became `embeddingBackend: 'ollama' | 'bge-m3-onnx' | 'qdrant-cloud'`:

- `buildJobEnv()` writes the canonical `DENSE_PROVIDER` + `SPARSE_PROVIDER`
  pair (from a new `SPARSE_PROVIDER_FOR_DENSE`, derived from the existing
  `VALID_PROVIDER_COMBOS` rather than retyped), which is what makes the
  choice authoritative. The shared resolver's precedence is untouched — it
  is deliberately shared with Settings' read-side view so the two cannot
  drift.
- `onnxEmbed: true` still maps to `bge-m3-onnx`. `onnxEmbed: false` stays
  "no opinion", **not** "force ollama" — it historically meant "don't force
  ONNX", and promoting it to an explicit backend would silently override a
  cloud deployment.
- A contradictory `embeddingBackend` + `onnxEmbed` pair is a loud 400, not
  a silent winner.
- Cloud-only deployments allow `qdrant-cloud` and reject the two local
  backends by name — Lite can still create the one backend it supports.
- Omitting the option overrides nothing: an unmade choice stays unmade.

*Form changes.* The create form now offers the three backends plus "Use the
configured default", and says the choice applies only to a new collection.
`Prune stale` left the create form entirely (meaningless before a
collection exists) and stays on reindex. The reindex form's own "ONNX
embeddings" checkbox was removed as well — a collection's embedding profile
is write-once, so that control could never have worked there.

**S6 — Settings capability model.** The `global-settings-view.js` rework.
Reuse the existing schema/provenance logic; change presentation only, per
the report's own implementation warning. Last because it is the largest and
the most able to break working configuration behavior.

Deferred pending decisions outside the UI: global multi-collection search
(§3), command palette, compact density mode, and anything from the report's
P2 polish list.

## 6. Standing constraints for all slices

- Status vocabulary stays fixed across features: `ready`, `needs attention`,
  `running`, `failed`, `not configured`, `configured, not verified`.
- Status is never colour alone — icon + label + colour (WCAG 1.4.1).
- Monospace means "machine value" (IDs, paths, raw output), not "developer
  aesthetic".
- Power-user data is relocated, never deleted: raw scores, model IDs,
  provider endpoints, execution provider, provenance, schema versions, job
  logs, chunk IDs all remain reachable via Advanced / Inspector /
  Technical details / Diagnostics.
- No screen presents all four disclosure levels at once.
