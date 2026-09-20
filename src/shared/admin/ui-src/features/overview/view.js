// Overview v2 (design plan §5.1, §13 S1/S2B). The v2 replacement for
// collection-view.js's old renderOverview(): answers exactly one question —
// "is this instance working, and what is running?" — via a status strip
// (storage, generation, edition), a bounded active/recent operations list,
// and a Collections panel. No charts, no promotional copy, no nested cards,
// no fake metrics (design plan §2.1, §5.1).
//
// S2B correction: the standalone #/collections directory duplicated both
// the sidebar and this screen — it has been removed, and its richer
// Collections table/state-machine (name/points/vector schema/embedding
// profile/dense provider-model columns, delegated row activation, a visible
// "Index a folder" action, and the full loading/ready/empty/error/
// known-storage-down-unavailable/partial-degraded state set) now lives here
// instead of Overview's old, simpler 3-column table.
//
// A lifecycle-owned view controller: mount(host, params) -> { dispose() }
// (design plan §8.1/§8.4). Every fetch this module starts is either (a) the
// shared shell-owned status store / the shared operation store — neither of
// which this view starts or stops, it only subscribes — or (b) its own
// one-shot GET /api/collections, ownership-checked per §8.7 so a navigation
// away (dispose()) or a second overlapping mount can never let a stale
// response commit into a detached or superseded view.
import { createViewController } from '../../shared/lifecycle/view.js';
import { apiGet } from '../../shared/api/client.js';
import { validateCollectionsListResponse } from '../../shared/api/contracts/collections.js';
import { subscribe as subscribeStatus, getStatus, startPolling as startStatusPolling } from '../../shared/status/store.js';
import {
  whenCapabilitiesReady,
  capabilities as getBootCapabilities,
  capabilityEdition,
  capabilityError,
} from '../../shared/capabilities/boot.js';
import { subscribe as subscribeOperations, getOperations } from '../../operation-store.js';
import { openOperationModal } from '../../operation-modal.js';
import { createStatusBadge } from '../../shared/ui/status-badge.js';
import { createLiveRegion } from '../../shared/ui/live-region.js';
import { createLoadingState, createEmptyState, createErrorState } from '../../shared/ui/states.js';
import { createDataTable } from '../../shared/ui/table.js';
import { formatLastIndexed, exactIndexedAt, formatDocumentCount } from '../../shared/ui/freshness.js';

// Bounded list (design plan §5.1: "active + recent operations (bounded
// list)") — provisional (design plan §11.6), no measured value exists yet
// for how many rows an operator actually scans on this screen.
const RECENT_OPERATIONS_LIMIT = 8;

const KIND_LABEL = { index: 'Index', reindex: 'Reindex', repair: 'Repair' };
const STATE_TONE = {
  queued: 'unknown', running: 'warn', cancelling: 'warn',
  succeeded: 'ok', failed: 'fail', cancelled: 'unknown',
};

const SCHEMA_TONE = { named: 'ok', flat: 'warn', empty: 'fail' };
const PROFILE_TONE = { valid: 'ok', missing: 'warn', invalid: 'fail', schema_mismatch: 'fail', unsupported_schema_version: 'fail' };

// Static shell markup only — no interpolated data anywhere in this string,
// so assigning it via innerHTML is safe by construction (same convention
// collection-view.js's own `main.innerHTML = overviewShell` already uses
// for its static partial). Every dynamic value below is appended as a real
// DOM node/text, never concatenated into this string.
const SHELL_HTML = `
  <div class="page-heading">
    <div><p class="eyebrow">Your workspace</p><h1 class="view-title">Overview</h1>
    <p class="view-sub">Explore your knowledge. Find a collection or bring in something new.</p></div>
    <a class="btn-amber" href="#/index" id="ov-index-cta">Create a collection</a>
  </div>
  <div class="ov-banner" id="ov-banner" hidden></div>
  <section class="panel collections-panel" aria-label="Collections">
    <div class="panel-head">
      <div><h2 class="panel-title">Collections</h2><p class="panel-description">Open a collection to search and read its documents.</p></div>
      <span class="collection-match-count" id="ov-filter-count" aria-live="polite"></span>
    </div>
    <div class="collection-toolbar"><label class="collection-filter-label" for="ov-filter">Find a collection</label>
      <input class="q-input collection-filter" id="ov-filter" type="search" placeholder="Filter by collection name…" autocomplete="off" aria-controls="ov-collections">
      <button type="button" class="btn-ghost ov-technical-toggle" id="ov-technical-toggle" aria-controls="ov-collections" aria-expanded="false">Show technical details</button>
    </div>
    <div class="ov-banner" id="ov-collections-banner" hidden></div>
    <div class="panel-body" id="ov-collections"></div>
    <p class="collection-no-match" id="ov-no-match" hidden>No matching collections. Try a different name.</p>
  </section>
  <div class="grid-2 overview-secondary">
    <div class="panel"><div class="panel-head">System status</div><div class="panel-body" id="ov-status"></div></div>
    <div class="panel"><div class="panel-head">Recent activity</div><div class="panel-body" id="ov-operations"></div></div>
  </div>
`;

/**
 * @param {HTMLElement} host
 * @param {Object} [_params] — unused; Overview takes no route params
 * @returns {{ dispose(): void }}
 */
export function mount(host, _params = {}) {
  const view = createViewController();

  host.innerHTML = SHELL_HTML;
  const els = {
    banner: host.querySelector('#ov-banner'),
    status: host.querySelector('#ov-status'),
    operations: host.querySelector('#ov-operations'),
    collectionsBanner: host.querySelector('#ov-collections-banner'),
    collections: host.querySelector('#ov-collections'),
    technicalToggle: host.querySelector('#ov-technical-toggle'),
  };
  const live = createLiveRegion();
  host.appendChild(live.el);

  // ── collections panel local state — combined with the shared status
  // store's live snapshot on every render, since either can change
  // independently (the collections fetch resolves once; the status store
  // keeps polling for the lifetime of the page).
  let collectionsPhase = 'loading'; // 'loading' | 'ready' | 'error'
  let collections = [];
  let collectionsError = null;

  const filter = host.querySelector('#ov-filter');
  const applyFilter = () => {
    const query = filter.value.trim().toLocaleLowerCase();
    const rows = [...els.collections.querySelectorAll('tr[data-row-key]')];
    let matches = 0;
    for (const row of rows) {
      row.hidden = !row.dataset.rowKey.toLocaleLowerCase().includes(query);
      if (!row.hidden) matches++;
    }
    host.querySelector('#ov-filter-count').textContent = rows.length ? `${matches} of ${rows.length}` : '';
    host.querySelector('#ov-no-match').hidden = !rows.length || matches > 0;
  };
  filter.addEventListener('input', applyFilter, { signal: view.signal });

  // Phase 5 S3b: storage/implementation columns are one click away, not
  // gone. Per-view state (not persisted): the default surface is the
  // deliberate one, so every visit starts from the question-shaped view.
  let showTechnical = false;

  const renderCollectionsUi = () => { renderCollectionsPanel(els, live, {
    phase: collectionsPhase,
    collections,
    error: collectionsError,
    status: getStatus(),
    retry: () => loadCollections(),
    showTechnical,
  }); applyFilter(); };

  const technicalToggle = els.technicalToggle;
  technicalToggle.addEventListener('click', () => {
    showTechnical = !showTechnical;
    technicalToggle.setAttribute('aria-expanded', String(showTechnical));
    technicalToggle.textContent = showTechnical ? 'Hide technical details' : 'Show technical details';
    renderCollectionsUi();
  }, { signal: view.signal });

  // ── status strip: storage + generation + edition, from the shared
  // shell-owned status store — never a second poller (design plan §8.3,
  // §13 S1 exit gate: "topbar and Overview share status data without
  // duplicate polling/fetch loops"). A status tick also re-classifies the
  // Collections panel below (its unavailable/partial-banner states depend
  // on the same shared storage/generation health), never a second poller
  // of its own.
  const renderStatus = () => renderStatusStrip(
    els,
    live,
    getStatus(),
    getBootCapabilities(),
    capabilityEdition(),
    capabilityError(),
  );
  const renderOnStatusChange = () => { renderStatus(); renderCollectionsUi(); };
  renderStatus();
  view.onDispose(subscribeStatus(renderOnStatusChange));
  startStatusPolling(); // idempotent — already running from app boot; safe to call from any subscriber

  whenCapabilitiesReady().then(() => {
    if (!view.signal.aborted) renderStatus();
  }).catch(() => {
    if (!view.signal.aborted) renderStatus();
  });

  // ── operations: reuse the existing shared operation-store (already
  // polling continuously since app boot) — never a second /api/operations
  // poller.
  const activateOperation = (event) => {
    const row = event.target.closest('[data-op-id]');
    if (row && els.operations.contains(row)) openOperationModal(row.dataset.opId);
  };
  els.operations.addEventListener('click', activateOperation, { signal: view.signal });
  els.operations.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const row = event.target.closest('[data-op-id]');
    if (row && els.operations.contains(row)) {
      event.preventDefault();
      openOperationModal(row.dataset.opId);
    }
  }, { signal: view.signal });

  const renderOps = (operations) => renderOperations(els.operations, operations);
  renderOps(getOperations());
  view.onDispose(subscribeOperations((event) => { if (event.type === 'update') renderOps(event.operations); }));

  // ── collections: one-shot fetch per mount, ownership-checked (design
  // plan §8.7) so a navigation-away or a second overlapping mount's later
  // response can never commit into a stale/detached view.
  function loadCollections() {
    collectionsPhase = 'loading';
    renderCollectionsUi();
    const gen = view.nextGeneration();
    apiGet('/api/collections', { signal: view.signal })
      .then(validateCollectionsListResponse)
      .then((body) => {
        if (!view.isCurrent(gen)) return; // superseded by dispose()/a later request — discard, do not render
        collectionsPhase = 'ready';
        collections = body.collections;
        collectionsError = null;
        renderCollectionsUi();
      })
      .catch((err) => {
        if (!view.isCurrent(gen)) return;
        collectionsPhase = 'error';
        collectionsError = err;
        renderCollectionsUi();
      });
  }
  loadCollections();

  return { dispose: () => view.dispose() };
}

// ── status strip ────────────────────────────────────────────────────────

function statusRow(label, tone, text, href) {
  const row = document.createElement('div');
  row.className = 'ov-status-row';
  const dt = document.createElement('span');
  dt.className = 'ov-status-label';
  dt.textContent = label;
  const dd = document.createElement('span');
  dd.className = 'ov-status-value';
  const badge = createStatusBadge(tone, text);
  if (href) {
    const a = document.createElement('a');
    a.className = 'ov-status-link';
    a.href = href;
    a.appendChild(badge);
    dd.appendChild(a);
  } else {
    dd.appendChild(badge);
  }
  row.append(dt, dd);
  return row;
}

function renderStatusStrip(els, live, status, caps, edition, capsError) {
  const list = document.createElement('div');
  list.className = 'ov-status-list';

  if (status.healthError) {
    const lastKnown = status.health
      ? ` · last known ${status.health.ok ? 'reachable' : 'unreachable'}`
      : '';
    list.appendChild(statusRow('Storage', 'fail', `Status check failed${lastKnown}`, '#/settings/storage'));
  } else if (status.health) {
    const tone = status.health.ok ? 'ok' : 'fail';
    const text = `${status.health.storage.backend} — ${status.health.ok ? 'reachable' : 'unreachable'}`;
    list.appendChild(statusRow('Storage', tone, text, '#/settings/storage'));
  } else {
    list.appendChild(statusRow('Storage', 'unknown', 'Checking…', null));
  }

  if (status.generationError) {
    const lastKnown = status.generation
      ? ` · last known ${status.generation.ready ? 'ready' : 'not ready'}`
      : '';
    list.appendChild(statusRow('Generation', 'fail', `Status check failed${lastKnown}`, '#/settings/ai'));
  } else if (status.generation) {
    const tone = status.generation.ready ? 'ok' : 'warn';
    const text = status.generation.ready
      ? `${status.generation.backend ?? 'unknown'}${status.generation.model ? ` — ${status.generation.model}` : ''}`
      : (status.generation.reason || 'not ready');
    list.appendChild(statusRow('Generation', tone, text, '#/settings/ai'));
  } else {
    list.appendChild(statusRow('Generation', 'unknown', 'Checking…', null));
  }

  if (caps) {
    const onCount = Object.values(caps.storage.capabilities).filter(Boolean).length;
    const text = `${caps.edition} · ${caps.storage.backend} · ${onCount} ${onCount === 1 ? 'capability' : 'capabilities'} on`;
    list.appendChild(statusRow('Edition', 'ok', text, '#/settings'));
  } else if (capsError) {
    list.appendChild(statusRow('Edition', 'warn', `${edition ?? 'unknown'} · capabilities unavailable`, '#/settings/storage'));
  } else {
    list.appendChild(statusRow('Edition', 'unknown', edition ? `${edition} · checking capabilities…` : 'Checking…', null));
  }

  els.status.replaceChildren(list);
  renderBanner(els.banner, status, live);
}

function renderBanner(bannerEl, status, live) {
  const items = [];
  if (status.healthError) {
    items.push({ label: 'Storage status', text: status.healthError.message, href: '#/settings/storage' });
  } else if (status.health && !status.health.ok) {
    items.push({ label: 'Storage', text: status.health.storage.detail || 'unreachable', href: '#/settings/storage' });
  }
  if (status.generationError) {
    items.push({ label: 'Generation status', text: status.generationError.message, href: '#/settings/ai' });
  } else if (status.generation && !status.generation.ready) {
    items.push({ label: 'Generation', text: status.generation.reason || 'not ready', href: '#/settings/ai' });
  }
  bannerEl.replaceChildren();
  if (!items.length) {
    bannerEl.hidden = true;
    return;
  }
  bannerEl.hidden = false;
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'ov-banner-row';
    row.appendChild(createStatusBadge('warn', `${item.label}: ${item.text}`));
    const a = document.createElement('a');
    a.href = item.href;
    a.textContent = 'Open settings';
    row.appendChild(a);
    bannerEl.appendChild(row);
  }
  live.announce(`Degraded: ${items.map((i) => `${i.label} ${i.text}`).join('; ')}`);
}

// ── operations panel ────────────────────────────────────────────────────

function operationLabel(op) {
  const kind = KIND_LABEL[op.kind] ?? op.kind;
  return `${kind} · ${op.collection} · ${op.state}`;
}

function renderOperations(host, operations) {
  const bounded = operations.slice(0, RECENT_OPERATIONS_LIMIT);
  if (!bounded.length) {
    host.replaceChildren(createEmptyState('No operations recorded yet.'));
    return;
  }
  const list = document.createElement('ul');
  list.className = 'ov-op-list';
  for (const op of bounded) {
    const li = document.createElement('li');
    li.className = 'ov-op-row';
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    li.dataset.opId = op.id;
    li.appendChild(createStatusBadge(STATE_TONE[op.state] ?? 'unknown', operationLabel(op)));
    list.appendChild(li);
  }
  host.replaceChildren(list);
}

// ── collections panel: classification (design plan §5's fixed state
// vocabulary) — ported from the removed features/collections/view.js
// (S2A), which owned this exact state machine for the standalone directory
// before it was folded into this screen (S2B). ──────────────────────────

// "Shared status polling currently reports an error" (design plan §5.2's
// `partial` state) is not just the storage/health poll — the same shared
// store also polls GET /api/generation/status (design plan §8.3), and a
// failure there is just as much "a subsystem this panel depends on for its
// banner is currently unknown" as a failed health poll. Each subsystem is
// named honestly and independently — a generation-status failure must never
// be reported as a "Storage" problem, and vice versa (both can fail at once).
function collectionsPartialBanners(status) {
  const storageDown = !!(status.health && status.health.ok === false);
  const banners = [];
  if (storageDown) {
    banners.push({ subsystem: 'storage', href: '#/settings/storage', message: 'Storage is reported unreachable — this list may be out of date.' });
  } else if (status.healthError) {
    banners.push({ subsystem: 'storage', href: '#/settings/storage', message: 'Storage status check is currently failing — reachability is unknown.' });
  }
  if (status.generationError) {
    banners.push({ subsystem: 'generation', href: '#/settings/ai', message: 'Generation status check is currently failing — readiness is unknown.' });
  }
  return banners;
}

function classifyCollections({ phase, collections: rows, status }) {
  const storageDown = !!(status.health && status.health.ok === false);

  if (phase === 'loading') return { kind: 'loading' };

  const isEmpty = phase === 'ready' && rows.length === 0;
  const isFailed = phase === 'error';

  // "degraded/unavailable when storage health is known to be down, without
  // presenting an empty list as if there were zero collections" — only
  // overrides when the collections fetch itself has nothing trustworthy to
  // show (failed, or genuinely empty); a real, non-empty result is trusted
  // over a possibly-racy separate health poll (still bannered below).
  if (storageDown && (isFailed || isEmpty)) return { kind: 'unavailable' };
  if (isFailed) return { kind: 'error' };
  if (isEmpty) return { kind: 'empty' };
  return { kind: 'ready', banners: collectionsPartialBanners(status) };
}

function renderCollectionsPanel(els, live, state) {
  const result = classifyCollections(state);
  // The toggle only means anything when there is a table under it — a
  // loading/empty/error panel must not offer to reveal columns of nothing.
  if (els.technicalToggle) els.technicalToggle.hidden = result.kind !== 'ready';

  if (result.kind === 'loading') {
    els.collections.replaceChildren(createLoadingState('Loading collections…'));
    renderCollectionsBanner(els.collectionsBanner, null);
    return;
  }

  if (result.kind === 'error') {
    els.collections.replaceChildren(createErrorState(state.error, { retry: state.retry }));
    renderCollectionsBanner(els.collectionsBanner, null);
    live.announce(`Collections could not be loaded: ${state.error?.message ?? 'unknown error'}`);
    return;
  }

  if (result.kind === 'unavailable') {
    els.collections.replaceChildren(createUnavailableState(state.retry));
    renderCollectionsBanner(els.collectionsBanner, null);
    live.announce('Storage is unreachable; collections cannot be listed right now.');
    return;
  }

  if (result.kind === 'empty') {
    els.collections.replaceChildren(createEmptyState('No collections indexed yet.', { href: '#/index', label: 'Index a folder' }));
    renderCollectionsBanner(els.collectionsBanner, null);
    live.announce('No collections indexed yet.');
    return;
  }

  // ready, non-empty. Rebuilding the table is keyed off the `collections`
  // array's own identity, not just phase/kind — a status-store tick that
  // leaves the classification at 'ready' with the SAME already-fetched data
  // (e.g. a routine health/generation poll while nothing about the list
  // itself changed) must only refresh the banner, never tear down and
  // recreate the whole table (which would drop focus/hover state and
  // re-register delegated listeners for no reason). A genuinely new fetch
  // (initial load, Retry, a later poll tick) always hands in a fresh array
  // from JSON.parse, so real data changes still rebuild.
  // showTechnical joins the cache key: toggling it must rebuild the table
  // even though the underlying array is identity-unchanged, which the
  // collections-only check above would otherwise skip.
  if (els.lastRenderedCollections !== state.collections
    || els.lastRenderedShowTechnical !== state.showTechnical) {
    els.collections.replaceChildren(
      createCollectionsTable(state.collections, { showTechnical: state.showTechnical }),
    );
    els.lastRenderedCollections = state.collections;
    els.lastRenderedShowTechnical = state.showTechnical;
  }
  renderCollectionsBanner(els.collectionsBanner, result.banners);
  const count = state.collections.length;
  // Deterministic from state alone (no timestamps/object identity) so the
  // shared live-region primitive's own de-dupe (identical consecutive
  // message -> no-op, see shared/ui/live-region.js) actually holds across
  // unrelated status-store ticks that change nothing this panel cares about.
  const suffix = result.banners.length ? ` ${result.banners.map((b) => b.message).join(' ')}` : '';
  live.announce(`Loaded ${count} ${count === 1 ? 'collection' : 'collections'}.${suffix}`);
}

function renderCollectionsBanner(bannerEl, banners) {
  bannerEl.replaceChildren();
  if (!banners || !banners.length) {
    bannerEl.hidden = true;
    return;
  }
  bannerEl.hidden = false;
  for (const b of banners) {
    const row = document.createElement('div');
    row.className = 'ov-banner-row';
    row.appendChild(createStatusBadge('warn', b.message));
    const a = document.createElement('a');
    a.href = b.href;
    a.textContent = 'Open settings';
    row.appendChild(a);
    bannerEl.appendChild(row);
  }
}

// A confirmed-down storage backend gets its own explicit panel — never the
// plain empty state (which would read as "zero collections exist, index
// one"), and never the plain error state (this isn't our own request
// failing; it's a known cause). Built with the same shared-primitive visual
// language (state-box/state-partial) as shared/ui/states.js's own
// createPartialState(), plus a Retry action since the operator's next step
// really is "try again once storage is back."
function createUnavailableState(retry) {
  const el = document.createElement('div');
  el.className = 'state-box state-partial';
  el.setAttribute('role', 'status');
  const p = document.createElement('p');
  p.className = 'state-message';
  p.textContent = 'Storage is unreachable. Collections cannot be listed until it recovers.';
  el.appendChild(p);
  if (retry) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-ghost state-retry';
    btn.textContent = 'Retry';
    btn.addEventListener('click', retry);
    el.appendChild(btn);
  }
  return el;
}

// ── collections table ───────────────────────────────────────────────────

function schemaTone(vectorSchema) {
  return SCHEMA_TONE[vectorSchema] ?? 'unknown';
}

function profileTone(embeddingProfileState) {
  return PROFILE_TONE[embeddingProfileState] ?? 'unknown';
}

function providerText(provider) {
  const parts = [provider.denseProvider, provider.denseModel].filter(Boolean);
  return parts.length ? parts.join(' · ') : '—';
}

// Phase 5 S3b. The default columns answer "what is in this collection, is
// it current, and can I search it?" — the questions someone opening
// Overview actually has. `Points`, `Vector schema` and `Embedding profile`
// are storage/implementation facts: still exactly one click away (see
// showTechnical below), never deleted, just no longer the first thing the
// screen says. Renaming `Points` to something friendlier was considered and
// rejected: one Qdrant point is not always one chunk, so a nicer label
// would be a less true one.
const DEFAULT_COLUMNS = [
  { label: 'Collection name', key: 'name' },
  { label: 'Documents', numeric: true, render: (c) => formatDocumentCount(c.fileCount) },
  {
    label: 'Last indexed',
    render: (c) => {
      const span = document.createElement('span');
      span.textContent = formatLastIndexed(c.lastIndexedAt);
      const exact = exactIndexedAt(c.lastIndexedAt);
      if (exact) span.title = `Last indexed ${exact}`;
      return span;
    },
  },
  // Readiness, phrased as the capability rather than the mechanism: the
  // embedding-profile state is what actually decides whether search works,
  // so it stays visible by default — just not under an implementation name.
  { label: 'Search', render: (c) => createStatusBadge(profileTone(c.embeddingProfileState), searchReadinessLabel(c.embeddingProfileState)) },
];

const TECHNICAL_COLUMNS = [
  { label: 'Points', numeric: true, render: (c) => Number(c.pointCount ?? 0).toLocaleString('en-US') },
  { label: 'Vector schema', render: (c) => createStatusBadge(schemaTone(c.vectorSchema), c.vectorSchema) },
  { label: 'Embedding profile', render: (c) => createStatusBadge(profileTone(c.embeddingProfileState), c.embeddingProfileState) },
  { label: 'Provider / model', mono: true, render: (c) => providerText(c.provider) },
];

// 'valid' is the only state in which retrieval genuinely works; every other
// state is a real problem, and the technical columns name which one.
const SEARCH_READINESS_LABEL = {
  valid: 'ready',
  missing: 'not configured',
  invalid: 'failed',
  schema_mismatch: 'failed',
  unsupported_schema_version: 'failed',
};

function searchReadinessLabel(embeddingProfileState) {
  return SEARCH_READINESS_LABEL[embeddingProfileState] ?? 'unknown';
}

function createCollectionsTable(collections, { showTechnical = false } = {}) {
  return createDataTable({
    columns: showTechnical ? [...DEFAULT_COLUMNS, ...TECHNICAL_COLUMNS] : DEFAULT_COLUMNS,
    rows: collections,
    getRowKey: (c) => c.name,
    onActivateRow: (name) => { location.hash = `#/c/${encodeURIComponent(name)}`; },
  });
}
