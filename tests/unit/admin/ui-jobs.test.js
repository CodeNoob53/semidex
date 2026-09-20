// Tests for src/admin/ui-src/jobs-view.js — the collection-creation form at
// #/index. Job manager/API behavior itself is covered in jobs.test.js;
// operation status rendering/polling (Phase 3S) moved to
// ui-operation-render.test.js / ui-operation-store.test.js /
// ui-operation-modal.test.js — the old "Indexing progress" panel that used
// to live in this file (job list, per-job Show details, its own poller) was
// deleted from jobs-view.js, not hidden, so its tests are deleted here too,
// not ported — the behavior they covered is ported to the new modules'
// tests instead (see docs/admin-ui-phase3s-unified-operation-status-2026-07-11.md).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readUiSource, readUiModuleWithPartial, loadJobsViewHelpers } from './ui-test-helpers.js';

describe('collection-creation form (ui-src/jobs-view.js source)', () => {
  it('posts to /api/jobs/index; pruneStale is read directly, the other three options are collected via the local-features.js capability seam (Phase 6 — jobs-view.js itself no longer names onnxEmbed/llmSummaries/tagGen, since those string literals must be physically absent from the Lite bundle)', () => {
    const js = readUiSource('jobs-view.js');
    assert.match(js, /apiPost\(["']\/api\/jobs\/index["']/, 'must POST to /api/jobs/index');
    assert.match(js, /pruneStale/);
    assert.match(js, /localCapabilities\?\.collectLocalJobOptions/);
    assert.ok(!/onnxEmbed|llmSummaries|tagGen/.test(js), 'jobs-view.js must not itself reference these local-only option field names — they live only in local-features.js');
    const localFeatures = readUiSource('local-features.js');
    assert.match(localFeatures, /onnxEmbed/);
    assert.match(localFeatures, /llmSummaries/);
    assert.match(localFeatures, /tagGen/);
  });

  it('sends no skeletonChunking/skeletonNav options — skeleton-first indexing is unconditional architecture, not a per-job choice', () => {
    const js = readUiSource('jobs-view.js');
    assert.ok(!/skeletonChunking/.test(js));
    assert.ok(!/skeletonNav/.test(js));
  });

  it('keeps the required safety copy', () => {
    const js = readUiModuleWithPartial('jobs-view.js', 'full/index-view.html'); // copy lives in index-view.html, ?raw-imported into jobs-view.js
    assert.match(js, /Indexing writes to the selected collection/);
  });

  // ── Phase 3S ────────────────────────────────────────────────────────────
  function startIndexJobSource(js) {
    const start = js.indexOf('async function startIndexJob');
    const end = js.indexOf('\n}', start);
    return js.slice(start, end);
  }

  it('opens the global operation modal after starting a job, instead of rendering its own progress panel', () => {
    const js = readUiSource('jobs-view.js');
    assert.match(js, /import\s*\{\s*openOperationModal\s*\}\s*from ['"]\.\/operation-modal\.js['"]/);
    assert.match(startIndexJobSource(js), /openOperationModal\(job\.id\)/);
  });

  it('forces an immediate store poll (pollNow) right after starting, so the modal is not stuck showing a stale snapshot', () => {
    const js = readUiSource('jobs-view.js');
    assert.match(js, /import\s*\{\s*pollNow\s*\}\s*from ['"]\.\/operation-store\.js['"]/);
    assert.match(startIndexJobSource(js), /pollNow\(\)/);
  });

  it('surfaces the server\'s 409 "already running" message clearly, without a dead-end (#/index no longer has its own progress panel to point at)', () => {
    const js = readUiSource('jobs-view.js');
    const fn = startIndexJobSource(js);
    assert.match(fn, /err\.status === 409/);
    assert.match(fn, /\$\{err\.message\}/);
    assert.ok(!/#\/index/.test(fn), 'must not point the user back at the old #/index jobs list, which no longer exists');
  });

  it('the old job-list rendering machinery (renderJobRow, loadJobs, tickRunningJobRows, per-job cancel/log fetch) is gone from this module', () => {
    const js = readUiSource('jobs-view.js');
    assert.ok(!/function renderJobRow/.test(js));
    assert.ok(!/function loadJobs\(/.test(js));
    assert.ok(!/tickRunningJobRows/.test(js));
    assert.ok(!/loadJobLog/.test(js));
    assert.ok(!/api\(["']\/api\/jobs["']\)/.test(js), 'must not GET the job list — that is operation-store.js\'s job now');
  });
});

// ── Phase 3A0: simplified create-collection form (happy-path defaults visible,
// prune-stale/generate-tags collapsed behind an Advanced disclosure) ────────
describe('simplified indexing form — advanced options collapsed (ui-src source)', () => {
  // The create-collection form's own <details class="advanced-box"> lives in
  // index-view.html (?raw-inlined into jobs-view.js at build time). Anchor
  // on the "Advanced options" summary text specifically (not just the class,
  // which the search panel's own separate "Advanced" disclosure also uses).
  function findAdvancedBoxRange(js) {
    const summaryStart = js.indexOf('<summary>Advanced options</summary>');
    if (summaryStart === -1) return null;
    const detailsStart = js.lastIndexOf('<details class="advanced-box">', summaryStart);
    if (detailsStart === -1) return null;
    const detailsEnd = js.indexOf('</details>', summaryStart);
    if (detailsEnd === -1) return null;
    return [detailsStart, detailsEnd];
  }

  it('collapses generate-tags behind an "Advanced options" disclosure', () => {
    const js = readUiModuleWithPartial('jobs-view.js', 'full/index-view.html');
    const range = findAdvancedBoxRange(js);
    assert.ok(range, 'the create-collection form must have an Advanced options disclosure');
    const inside = js.slice(range[0], range[1]);
    assert.match(inside, /Advanced options/);
    assert.match(inside, /id="opt-tags"/, 'generate-tags must be inside the disclosure');
  });

  it('does not offer prune-stale when CREATING a collection — it is maintenance, not creation (Phase 5 S5)', () => {
    // "Remove entries whose source file is gone" is meaningless for a
    // collection that does not exist yet. It lives on the reindex form.
    const js = readUiModuleWithPartial('jobs-view.js', 'full/index-view.html');
    assert.ok(!js.includes('id="opt-prune"'), 'prune-stale must not appear in the create-collection form');
  });

  it('offers a real three-way embedding-backend choice, not a two-state ONNX checkbox (Phase 5 S5)', () => {
    // The old `<input type="checkbox" id="opt-onnx">` could not express
    // qdrant-cloud at all, and was silently ignored whenever a deployment
    // had EMBEDDING_BACKEND configured (DENSE_PROVIDER wins in env.js).
    const js = readUiModuleWithPartial('jobs-view.js', 'full/index-view.html');
    const range = findAdvancedBoxRange(js);
    assert.ok(range);
    const [detailsStart] = range;
    const backendIdx = js.indexOf('id="opt-onnx-backend"');
    assert.ok(backendIdx !== -1, 'the backend selector must be present');
    assert.ok(backendIdx < detailsStart, 'the backend choice belongs above the Advanced disclosure');
    assert.ok(!/<input[^>]*id="opt-onnx"[^>]*>/.test(js), 'the two-state ONNX checkbox must be gone');
    for (const backend of ['bge-m3-onnx', 'ollama', 'qdrant-cloud']) {
      assert.ok(js.includes(`value="${backend}"`), `the selector must offer ${backend}`);
    }
    assert.match(js, /Use the configured default/, 'an unmade choice must stay unmade, not default to a guess');

    const llmIdx = js.indexOf('id="opt-llm-summaries"');
    assert.ok(llmIdx !== -1 && llmIdx < detailsStart, 'summaries stay visible above the disclosure');
  });

  it('no longer offers skeleton chunking/skeleton nav checkboxes — skeleton-first indexing is unconditional, not a per-job option', () => {
    const js = readUiModuleWithPartial('jobs-view.js', 'full/index-view.html');
    assert.ok(!js.includes('id="opt-skel-chunk"'));
    assert.ok(!js.includes('id="opt-skel-nav"'));
  });

  it('explains that the backend choice only applies to a NEW collection', () => {
    // An existing collection keeps the backend it was indexed with (the
    // embedding profile is write-once), so the form must say so rather
    // than implying the choice applies on every run.
    const js = readUiModuleWithPartial('jobs-view.js', 'full/index-view.html');
    assert.match(js, /Applies only when creating a new collection/);
  });
});

// ── Phase 3S: #/index no longer contains the old jobs console ──────────────
describe('#/index has no legacy jobs console (ui-src source)', () => {
  it('index-view.html has no "Indexing progress" panel/job-list container', () => {
    const html = readUiSource('partials/full/index-view.html');
    assert.ok(!/Indexing progress/.test(html));
    assert.ok(!/id="idx-jobs"/.test(html));
  });
});

// ── folder picker (developer-form redesign) ──────────────────────────────
describe('folder picker (ui-src/jobs-view.js source)', () => {
  it('has a primary "Choose folder" button wired to POST /api/system/pick-folder', () => {
    const js = readUiSource('jobs-view.js');
    assert.match(js, /idx-choose-folder/);
    assert.match(js, /apiPost\(["']\/api\/system\/pick-folder["']/);
  });

  it('has a manual-path fallback state that is shown when the picker fails', () => {
    const js = readUiSource('jobs-view.js');
    assert.match(js, /idx-path-fallback/);
    assert.match(js, /idx-path-manual/);
    // The fallback must actually be revealed on picker failure, not just present in markup.
    const fnStart = js.indexOf('async function chooseIndexFolder');
    assert.ok(fnStart !== -1, 'chooseIndexFolder should be defined');
    const fn = js.slice(fnStart, fnStart + 800);
    assert.match(fn, /catch/);
    assert.match(fn, /fallback\.style\.display\s*=\s*["']{2}/);
  });
});

describe('LLM summaries — Ollama dependency status (Phase 6: this behavior now lives in local-features.js, reached from jobs-view.js only through the capability seam — see local-features.js\'s own header comment for why the "#opt-llm-summaries"/"#idx-ollama-status" selector strings must never appear in jobs-view.js itself)', () => {
  it('local-features.js shows "LLM summaries require Ollama" copy with a status badge, not a silent checkbox', () => {
    const js = readUiSource('local-features.js');
    assert.match(js, /LLM summaries require Ollama/);
    assert.match(js, /idx-ollama-status/);
    assert.match(js, /\/api\/system\/ollama-status/);
  });

  it('local-features.js wires the LLM summaries checkbox to trigger an Ollama status check; jobs-view.js calls that wiring through the capability seam, not directly', () => {
    const localFeatures = readUiSource('local-features.js');
    assert.match(localFeatures, /opt-llm-summaries["']\)/);
    assert.match(localFeatures, /addEventListener\(["']change["']/);
    assert.match(localFeatures, /loadOllamaStatus/);
    const jobsView = readUiSource('jobs-view.js');
    assert.match(jobsView, /localCapabilities\?\.wireIndexingFormLocalOptions/);
    // Code-only (comments excluded) — this file's own header comment
    // legitimately names "#opt-llm-summaries" in prose while explaining
    // this exact invariant; only a real selector-string usage in code
    // would be the regression this assertion exists to catch.
    const codeOnly = jobsView.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.ok(!/opt-llm-summaries/.test(codeOnly), 'jobs-view.js itself must never reference the #opt-llm-summaries selector string in code');
  });

  it('local-features.js maps each Ollama status (available/missing/model_missing) to a distinct badge class', () => {
    const js = readUiSource('local-features.js');
    assert.match(js, /available:\s*["']badge badge-ok["']/);
    assert.match(js, /missing:\s*["']badge badge-fail["']/);
    assert.match(js, /model_missing:\s*["']badge badge-warn["']/);
  });

  it('jobs-view.js surfaces a 503 dependency error from job start by calling the capability seam\'s retryOllamaStatus(), not a generic failure', () => {
    const js = readUiSource('jobs-view.js');
    const start = js.indexOf('async function startIndexJob');
    const end = js.indexOf('\n}', start);
    const fn = js.slice(start, end);
    assert.match(fn, /err\.status === 503/);
    assert.match(fn, /localCapabilities\?\.retryOllamaStatus/);
  });
});

// ── effective indexing-root policy state (#/index) ──────────────────────
// Behavioral (real DOM, real jobs-view.js source run in a vm context) —
// not source-regex — because the bug these tests exist to catch is exactly
// "renderRootsState() computed the right-looking text from the WRONG
// settings field (configuredValue instead of activeValue)", which a regex
// over the source text cannot distinguish (both are five-character-ish
// property-access strings that "look right" either way; only actually
// running the function against a mocked GET /api/settings response proves
// which one it read).
describe('effective indexing-root policy state (#/index, ui-src/jobs-view.js behavior)', () => {
  async function settle() {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }

  function settingsResponse({ rootsActive, rootsConfigured = rootsActive, remoteActive, remoteConfigured = remoteActive }) {
    return {
      settings: [
        { key: 'INDEX_ALLOWED_ROOTS', configuredValue: rootsConfigured, activeValue: rootsActive },
        { key: 'ADMIN_ALLOW_REMOTE', configuredValue: remoteConfigured, activeValue: remoteActive },
      ],
    };
  }

  async function renderAndRead(apiResponse) {
    const shellHtml = readUiSource('index.html');
    const context = loadJobsViewHelpers(shellHtml, { apiImpl: async () => apiResponse });
    const main = context.document.getElementById('main');
    await context.renderIndexingView(main);
    await settle();
    return context.document.getElementById('idx-roots-state').textContent;
  }

  it('empty roots + active local-only: states any existing local file/folder may be indexed', async () => {
    const text = await renderAndRead(settingsResponse({ rootsActive: [], remoteActive: false }));
    assert.match(text, /local-only/);
    assert.match(text, /any existing folder on this computer may be indexed/);
  });

  it('empty roots + active remote: states HTTP/dashboard indexing is disabled', async () => {
    const text = await renderAndRead(settingsResponse({ rootsActive: [], remoteActive: true }));
    assert.match(text, /disabled/);
    assert.match(text, /allows remote access/);
  });

  it('non-empty roots: states indexing is restricted to the configured roots', async () => {
    const text = await renderAndRead(settingsResponse({ rootsActive: ['/a/b', '/c/d'], remoteActive: false }));
    assert.match(text, /restricted to 2 configured roots/);
  });

  it('configured remote=true but active remote=false (pending restart): reports the ACTIVE mode, not the pending one', async () => {
    // ADMIN_ALLOW_REMOTE is appliesAt: 'next_restart' — an operator who just
    // flipped it on and saved sees configuredValue=true immediately, but the
    // running server is still enforcing activeValue=false until an actual
    // restart. The indexing page must describe what THIS server is doing
    // right now, not the pending change.
    const text = await renderAndRead(settingsResponse({
      rootsActive: [], remoteConfigured: true, remoteActive: false,
    }));
    assert.match(text, /local-only/, 'must report the still-active local-only policy, not the pending remote change');
    assert.ok(!/disabled/.test(text), 'must not report indexing as disabled based on a not-yet-active setting');
  });

  it('route revisit after a settings update reflects fresh state, in the same document, with no full reload', async () => {
    const shellHtml = readUiSource('index.html');
    let response = settingsResponse({ rootsActive: [], remoteActive: false });
    const context = loadJobsViewHelpers(shellHtml, { apiImpl: async () => response });
    const main = context.document.getElementById('main');

    await context.renderIndexingView(main);
    await settle();
    assert.match(context.document.getElementById('idx-roots-state').textContent, /local-only/);

    // Simulate: operator navigates to Settings, saves a new INDEX_ALLOWED_ROOTS,
    // then navigates back to #/index — the router calls renderIndexingView()
    // again on the SAME document/main element (see router.js's route()), never
    // reloading the page.
    response = settingsResponse({ rootsActive: ['/kb'], remoteActive: false });
    await context.renderIndexingView(main);
    await settle();
    assert.match(context.document.getElementById('idx-roots-state').textContent, /restricted to 1 configured root\b/);
  });
});
