// POST /api/jobs/index, GET /api/jobs, GET /api/jobs/:id,
// POST /api/jobs/:id/cancel — indexing job control. No StorageAdapter call
// needed here (jobs are a process-management concern, not storage), but the
// endpoints still speak semidex domain shapes only — no indexer internals,
// no raw child_process objects, ever serialized to the client.
//
// checkOllamaFn has NO static-import default (Semidex Lite composition
// split, admin/register-neutral-routes.js's registerNeutralRoutes()) —
// this module must
// never statically pull in admin/system/ollama.js (-> local/core/ollama.js),
// since a cloud-only Lite composition root never registers a check at all.
// The FULL composition root (createApp() in server-full.js) is the one place
// that imports the real checkOllama and passes it in; Lite's composition
// root passes none, and jobPolicy.allowLlmSummaries=false makes the
// llmSummaries branch unreachable anyway (see registerJobsRoutes below).
import { sendJson, badRequest, notFound, conflict, dependencyUnavailable, HttpError } from '../../../core/http/http.js';
import { readJsonBody } from '../../../core/http/http.js';
import { AUDIENCE, OPERATION, COST_CLASS, COLLECTION_SOURCE } from '../../../core/http/route-audience.js';
import { recordAuditEvent } from '../../../core/audit/sink.js';
import { AUDIT_EVENT_TYPE, hashIdentifier } from '../../../core/audit/event.js';
import { SELECTABLE_DENSE_PROVIDERS } from '../../core/env.js';

const DEFAULT_CONTEXT_MODEL = process.env.CONTEXT_MODEL || 'gemma3:4b';

const MAX_LOG_LINES_IN_RESPONSE = 200;

function requireStringField(body, name) {
  const v = body?.[name];
  if (typeof v !== 'string' || v.trim() === '') {
    throw badRequest(`Body field "${name}" is required and must be a non-empty string`);
  }
  return v;
}

// Collection names can now be human-readable (spaces, Cyrillic, etc. — the
// UI/API already round-trip these fine via encodeURIComponent), but "/" and
// "\" are still rejected: the router matches route segments literally, so a
// name containing either would either fail to match ":name" as a single
// segment or, if percent-encoded, create a collection whose name can't be
// cleanly round-tripped back through GET/DELETE /api/collections/:name.
const PATH_SEPARATOR_RE = /[/\\]/;

function requireCollectionNameField(body, name) {
  const raw = requireStringField(body, name);
  const trimmed = raw.trim();
  if (PATH_SEPARATOR_RE.test(trimmed)) {
    throw badRequest(`Body field "${name}" must not contain "/" or "\\": "${trimmed}"`);
  }
  return trimmed;
}

// This MVP indexes local paths only (task spec: "Do not accept remote URLs
// as source path"). A URL-shaped string (any scheme://) would otherwise
// pass the non-empty-string check above and reach the indexer's own
// argument parsing, which has no such guard — reject it here instead of
// relying on the indexer to fail safely on an input it was never designed
// to receive.
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function requireLocalPathField(body, name) {
  const v = requireStringField(body, name);
  if (URL_SCHEME_RE.test(v)) {
    throw badRequest(`Body field "${name}" must be a local filesystem path, not a URL: "${v}"`);
  }
  return v;
}

// Known option names — used both to build the validated options object and
// to detect the misnesting mistake below (sending these at the top level
// of the body instead of under "options").
const KNOWN_OPTION_NAMES = [
  'embeddingBackend', 'onnxEmbed', 'llmSummaries', 'pruneStale', 'tagGen',
];

// jobPolicy (Semidex Lite composition split): which of the four known
// options a composition root allows AT ALL. FULL_JOB_POLICY (every option
// allowed) is the exact pre-existing behavior and is the default — full
// Semidex's createApp() never has to pass one explicitly.
//
// pruneStale is Qdrant-only stale-cleanup (deleteByFilter/
// deleteBySourceFile — no local model involved, fully Qdrant-Cloud-
// compatible), so it stays allowed even under a cloud-only policy — only
// onnxEmbed/llmSummaries/tagGen are local-model-shaped and rejected there.
export const FULL_JOB_POLICY = Object.freeze({
  allowOnnxEmbed: true, allowLlmSummaries: true, allowTagGen: true, allowPruneStale: true,
});

// Which dense backends a composition root allows a JOB to request
// (Phase 5 S5). Distinct from the boolean option policy above because this
// is an enum, not an on/off: Lite is cloud-only, so it allows
// 'qdrant-cloud' and rejects the two local-model backends — but it must
// still allow the option itself, otherwise Lite could not create a
// collection with the one backend it does support.
export const FULL_ALLOWED_EMBEDDING_BACKENDS = Object.freeze(['ollama', 'bge-m3-onnx', 'qdrant-cloud']);
export const LITE_ALLOWED_EMBEDDING_BACKENDS = Object.freeze(['qdrant-cloud']);

// Derived from the policy a composition root already passes, rather than
// carried as a second parallel parameter every caller would have to thread
// (and could forget). `allowedEmbeddingBackends` may be stated explicitly
// on a policy; otherwise it follows allowOnnxEmbed, which is exactly the
// flag that distinguishes a local-model deployment from a cloud-only one.
function allowedBackendsFor(jobPolicy) {
  if (Array.isArray(jobPolicy?.allowedEmbeddingBackends)) return jobPolicy.allowedEmbeddingBackends;
  return jobPolicy?.allowOnnxEmbed ? FULL_ALLOWED_EMBEDDING_BACKENDS : LITE_ALLOWED_EMBEDDING_BACKENDS;
}

const POLICY_KEY_BY_OPTION = Object.freeze({
  onnxEmbed: 'allowOnnxEmbed', llmSummaries: 'allowLlmSummaries', tagGen: 'allowTagGen', pruneStale: 'allowPruneStale',
});

// A policy-disallowed option is rejected the SAME way REMOVED_OPTION_NAMES
// already is below — a loud 400 naming exactly which option and why, never
// a silent ignore that could let a caller believe an unsupported local mode
// actually ran.
function requireOptionsAllowedByPolicy(o, jobPolicy) {
  const disallowed = Object.keys(o).filter((name) => name in POLICY_KEY_BY_OPTION && o[name] !== undefined && !jobPolicy[POLICY_KEY_BY_OPTION[name]]);
  if (disallowed.length) {
    throw new HttpError(
      400, 'not_available_in_lite',
      `Indexing option(s) ${disallowed.map((n) => `"${n}"`).join(', ')} are not available in this deployment.`,
    );
  }
}

// skeletonChunking/skeletonNav were removed as job options — skeleton-first
// chunking and navigation-point generation are unconditional architecture
// now, not a per-job choice. Compatibility policy: an explicit, loud 400
// rejection if a caller still sends either (regardless of its value,
// including false), rather than silently accepting and ignoring it —
// silently pretending a removed option still works would let a caller
// believe they successfully disabled skeleton chunking when they did not.
const REMOVED_OPTION_NAMES = ['skeletonChunking', 'skeletonNav'];

function parseOptions(body, jobPolicy) {
  const o = body?.options;
  if (o === undefined || o === null) return {};
  if (typeof o !== 'object' || Array.isArray(o)) {
    throw badRequest('Body field "options" must be an object when provided');
  }
  const removed = REMOVED_OPTION_NAMES.filter((name) => name in o);
  if (removed.length) {
    throw badRequest(
      `Indexing option(s) ${removed.map((n) => `"${n}"`).join(', ')} are no longer supported — skeleton-first indexing is always on and cannot be disabled per job.`
    );
  }
  requireOptionsAllowedByPolicy(o, jobPolicy);
  const allowedEmbeddingBackends = allowedBackendsFor(jobPolicy);
  const bool = (name) => {
    const v = o[name];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw badRequest(`Body field "options.${name}" must be a boolean`);
    return v;
  };
  const onnxEmbed = bool('onnxEmbed');
  const embeddingBackend = parseEmbeddingBackend(o, allowedEmbeddingBackends, onnxEmbed);
  return {
    embeddingBackend,
    onnxEmbed,
    llmSummaries: bool('llmSummaries'),
    pruneStale: bool('pruneStale'),
    tagGen: bool('tagGen'),
  };
}

// `embeddingBackend` names the dense provider a NEW collection is created
// with (Phase 5 S5). `onnxEmbed` is the deprecated boolean it replaces —
// still accepted, and still meaningful, so existing callers and scripts
// keep working:
//
//   - embeddingBackend given          -> used as-is; onnxEmbed must agree
//   - only onnxEmbed: true            -> 'bge-m3-onnx'
//   - only onnxEmbed: false           -> undefined (deployment default),
//                                        NOT 'ollama' — false historically
//                                        meant "don't force ONNX", never
//                                        "force Ollama", and turning it
//                                        into an explicit backend would
//                                        silently override a cloud
//                                        deployment's own configuration.
//   - neither                         -> undefined (deployment default)
//
// A contradictory pair is rejected loudly rather than picking a winner:
// silently honouring one of two conflicting instructions is exactly the
// class of bug this whole option exists to fix.
function parseEmbeddingBackend(o, allowedEmbeddingBackends, onnxEmbed) {
  const raw = o.embeddingBackend;
  if (raw === undefined) {
    return onnxEmbed === true ? 'bge-m3-onnx' : undefined;
  }
  if (typeof raw !== 'string') {
    throw badRequest('Body field "options.embeddingBackend" must be a string');
  }
  if (!SELECTABLE_DENSE_PROVIDERS.includes(raw)) {
    throw badRequest(
      `Body field "options.embeddingBackend" must be one of ${SELECTABLE_DENSE_PROVIDERS.map((b) => `"${b}"`).join(', ')}`,
    );
  }
  if (!allowedEmbeddingBackends.includes(raw)) {
    throw new HttpError(
      400, 'not_available_in_lite',
      `Embedding backend "${raw}" is not available in this deployment. Available: ${allowedEmbeddingBackends.map((b) => `"${b}"`).join(', ')}.`,
    );
  }
  if (onnxEmbed !== undefined) {
    const impliedByFlag = onnxEmbed ? 'bge-m3-onnx' : null;
    if (impliedByFlag !== null && impliedByFlag !== raw) {
      throw badRequest(
        `Body fields "options.embeddingBackend" ("${raw}") and "options.onnxEmbed" (true) contradict each other — send only "embeddingBackend".`,
      );
    }
    if (onnxEmbed === false && raw === 'bge-m3-onnx') {
      throw badRequest(
        'Body fields "options.embeddingBackend" ("bge-m3-onnx") and "options.onnxEmbed" (false) contradict each other — send only "embeddingBackend".',
      );
    }
  }
  return raw;
}

// A known option sent at the top level of the body (instead of nested
// under "options") used to be silently ignored — parseOptions() only reads
// body.options, so the request would "succeed" with every option at its
// default, producing a wrong-shape collection (e.g. tagGen silently off)
// with no indication anything was misconfigured. Reject it loudly instead.
function requireOptionsNotMisnested(body) {
  const misnested = KNOWN_OPTION_NAMES.filter((name) => name in body);
  if (misnested.length) {
    throw badRequest(`Indexing options must be nested under "options" (found at top level: ${misnested.join(', ')}).`);
  }
}

// 'kind' is an optional display-label hint (Phase 3S — distinguishes a
// brand-new collection from a reindex of an existing one in the operation
// modal; both run identically otherwise). Defaults to 'index' so every
// pre-existing caller (and every old client that's never heard of this
// field) keeps behaving exactly as before.
function parseKind(body) {
  const v = body?.kind;
  if (v === undefined) return 'index';
  if (v !== 'index' && v !== 'reindex') {
    throw badRequest('Body field "kind" must be "index" or "reindex" when provided');
  }
  return v;
}

export function parseIndexJobRequest(body, jobPolicy = FULL_JOB_POLICY) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object');
  }
  requireOptionsNotMisnested(body);
  const collection = requireCollectionNameField(body, 'collection');
  const path = requireLocalPathField(body, 'path');
  const options = parseOptions(body, jobPolicy);
  const kind = parseKind(body);
  return { collection, path, options, kind };
}

// Derives the { processedFiles, totalFiles, currentFile, currentStep,
// currentFileProgress, percent } shape from the registry's raw
// job.progress. percent is computed here (not stored) so there's exactly
// one place that decides "known enough to show a real bar" vs
// "indeterminate": processedFiles/totalFiles/currentFileProgress must ALL
// be numbers and totalFiles > 0, or percent stays null and the UI falls
// back to an indeterminate indicator instead of a fabricated number.
//
// This is an estimate, not a measured ETA — currentFileProgress is a fixed
// phase weight (see progress-event.js), not profiled per-run timing. The
// bar moves smoothly and honestly reflects "roughly how far into this file
// are we", which is the whole point for small collections with a few large
// files, where processedFiles/totalFiles alone would jump in big, confusing
// steps (e.g. 0% → 25% → 50%).
function toProgressSummary(progress) {
  const processedFiles = progress?.processedFiles ?? null;
  const totalFiles = progress?.totalFiles ?? null;
  const currentFile = progress?.currentFile ?? null;
  const currentStep = progress?.currentStep ?? null;
  const currentFileProgress = typeof progress?.currentFileProgress === 'number' ? progress.currentFileProgress : null;
  const percent = (
    typeof totalFiles === 'number' && totalFiles > 0
    && typeof processedFiles === 'number'
    && typeof currentFileProgress === 'number'
  ) ? ((processedFiles + currentFileProgress) / totalFiles) * 100 : null;
  return { processedFiles, totalFiles, currentFile, currentStep, currentFileProgress, percent };
}

// snake_case-free domain shape (design doc §4 IndexingJob), no `child`
// process handle, no raw env, no secrets — only what a UI needs to render.
export function toJobSummary(job) {
  return {
    id: job.id,
    collection: job.collection,
    path: job.path,
    options: job.options,
    kind: job.kind ?? 'index', // ?? covers a job created before this field existed (in-memory registry, so only matters within one server process's lifetime)
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    progress: toProgressSummary(job.progress),
  };
}

export function toJobDetail(job) {
  const lines = job.log.slice(-MAX_LOG_LINES_IN_RESPONSE).map(l => `[${l.stream}] ${l.line}`);
  return { ...toJobSummary(job), log: lines };
}

// checkOllamaFn has no default — the full composition root (createApp(),
// server.js) is the only place that imports admin/system/ollama.js's real
// checkOllama and passes it in; this module must never statically import
// it. jobPolicy defaults to FULL_JOB_POLICY (today's exact behavior —
// every option allowed) so an existing caller that doesn't pass one is
// unaffected. A Lite composition root passes a policy with
// allowLlmSummaries:false (making options.llmSummaries unreachable via
// parseIndexJobRequest's own validation, below) and can therefore safely
// omit checkOllamaFn entirely — it is never called in that configuration.
// allowedRootsGuard has NO default — same "required DI, fail loud at
// construction, never a silent fallback" convention as jobRegistry
// (registry.js) and registerQdrantCloudRoutesFn (register-neutral-routes.js):
// a composition root that forgot to pass one would otherwise leave
// POST /api/jobs/index with no path-scope check at all, exactly the P1-3
// gap this feature exists to close, and a missing dependency should fail
// at server construction, not be silently permissive at request time.
// src/admin/server-full.js's createApp() and src/admin/composition/lite.js's
// createLiteApp() each construct their own guard (createAllowedRootsGuard()
// from allowed-roots-guard.js) from their own settingsService instance —
// tests inject their own fake (e.g. an always-allow stub) directly.
export function registerJobsRoutes(router, registry, { checkOllamaFn, jobPolicy = FULL_JOB_POLICY, allowedRootsGuard } = {}) {
  if (!allowedRootsGuard || typeof allowedRootsGuard.checkTarget !== 'function') {
    throw new TypeError('registerJobsRoutes: allowedRootsGuard is required — construct it via createAllowedRootsGuard({ settingsService }) (src/shared/admin/jobs/allowed-roots-guard.js), or pass a test fake shaped { checkTarget(path) }.');
  }
  router.post('/api/jobs/index', async ({ req, res, auth }) => {
    const body = await readJsonBody(req);
    const { collection, path, options, kind } = parseIndexJobRequest(body, jobPolicy);

    // Path-scope check runs BEFORE the Ollama availability check and before
    // any subprocess/external work (task requirement) — it is fully local
    // and cheap, so a request that's going to be denied anyway should never
    // first trigger a network call to Ollama. canonicalPath (realpath-
    // resolved, following symlinks/junctions) replaces the caller-supplied
    // spelling from here on — registry.startIndexJob()/spawnIndexer() must
    // never see the original, potentially-symlinked spelling.
    const scopeCheck = allowedRootsGuard.checkTarget(path);
    if (!scopeCheck.ok) {
      // pathHash, never the raw path — a denied indexing target is exactly
      // the kind of local filesystem path the audit contract forbids
      // logging in full (docs/security/audit-logging-design-2026-08.md §3).
      recordAuditEvent(auth?.auditSink, AUDIT_EVENT_TYPE.INDEX_ROOT_DENIED, {
        outcome: 'denied', requestId: auth?.requestId ?? null,
        route: { method: 'POST', path: '/api/jobs/index' }, audience: AUDIENCE.ADMIN, operation: OPERATION.INDEX,
        reason: scopeCheck.code, pathHash: hashIdentifier(path),
      });
      throw new HttpError(scopeCheck.status, scopeCheck.code, scopeCheck.message);
    }
    const canonicalPath = scopeCheck.canonicalPath;

    // LLM summaries need Ollama running with the context model pulled — the
    // indexer's own preflight only discovers this *after* the job has
    // already been spawned (failure buried in job logs). Check here first
    // (read-only — never starts Ollama) so the user gets an actionable 503
    // instead of a job that starts and immediately fails.
    //
    // options.llmSummaries can only be true here if jobPolicy.
    // allowLlmSummaries was true (parseIndexJobRequest already rejected it
    // otherwise) — so a policy that disallows LLM summaries never reaches
    // this branch and checkOllamaFn's absence is safe under that policy.
    if (options.llmSummaries) {
      if (!checkOllamaFn) {
        throw new HttpError(500, 'misconfigured', 'This deployment allows llmSummaries but was not configured with an Ollama availability check.');
      }
      const ollama = await checkOllamaFn({ requiredModel: DEFAULT_CONTEXT_MODEL });
      if (ollama.status !== 'available') {
        throw dependencyUnavailable(`LLM summaries require Ollama: ${ollama.message}`);
      }
    }

    let started;
    try {
      started = registry.startIndexJob({
        collection, path: canonicalPath, options, kind, requestId: auth?.requestId ?? null,
        rootMode: scopeCheck.mode,
      });
    } catch (err) {
      if (err.code === 'JOB_ALREADY_RUNNING') throw conflict(err.message);
      throw err;
    }

    const job = registry.getJob(started.id);
    sendJson(res, 202, { job: toJobSummary(job) });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.INDEX, resourceType: 'job', collectionSource: COLLECTION_SOURCE.BODY, costClass: COST_CLASS.INDEXING });

  router.get('/api/jobs', ({ res }) => {
    sendJson(res, 200, { jobs: registry.listJobs().map(toJobSummary) });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.READ, resourceType: 'job', costClass: COST_CLASS.LOW });

  router.get('/api/jobs/:id', ({ res, params }) => {
    const job = registry.getJob(params.id);
    if (!job) throw notFound(`Job "${params.id}" not found`);
    sendJson(res, 200, { job: toJobDetail(job) });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.READ, resourceType: 'job', costClass: COST_CLASS.LOW });

  router.post('/api/jobs/:id/cancel', ({ res, params, auth }) => {
    const job = registry.getJob(params.id);
    if (!job) throw notFound(`Job "${params.id}" not found`);
    recordAuditEvent(auth?.auditSink, AUDIT_EVENT_TYPE.INDEX_JOB_CANCEL_REQUESTED, {
      outcome: 'requested', requestId: auth?.requestId ?? null,
      route: { method: 'POST', path: '/api/jobs/:id/cancel' }, audience: AUDIENCE.ADMIN, operation: OPERATION.MUTATE,
      jobId: params.id,
    });
    const updated = registry.cancelJob(params.id);
    sendJson(res, 200, { job: toJobSummary(updated) });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.MUTATE, resourceType: 'job', costClass: COST_CLASS.LOW });
}
