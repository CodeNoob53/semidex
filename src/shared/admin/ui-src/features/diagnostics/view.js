// ── Diagnostics (Phase 5 S4) ──────────────────────────────────────────────
// Answers "why isn't something working?" organised by CAPABILITY (vector
// storage, answer generation) rather than by technology stack, with the
// hierarchy the redesign research asks for:
//
//   capability -> verdict -> what the server actually said -> technical details
//
// Hard rule for this screen: every value shown comes from a real server
// response. There is no inferred, estimated or placeholder field anywhere
// below. Where something cannot be determined, it says so — "unknown" and
// "could not ask" are real answers here, and are never rendered as a
// reassuring "all clear".
//
// What this screen deliberately does NOT do: run the ONNX / Qdrant Cloud /
// generation-model probes. Those live in Settings because they exist to
// test STAGED, UNSAVED edits — the ONNX probe reads the runtime-path input
// live at click time (see local-features.js's runOnnxProbe), so a copy
// here could only ever test already-saved values, which is a quieter and
// worse behaviour than not offering it. Each capability instead links to
// the Settings section where its real probe works.
import { subscribe as subscribeStatus, getStatus, startPolling as startStatusPolling, pollNow as pollStatusNow } from '../../shared/status/store.js';
import { apiGet } from '../../shared/api/client.js';
import { createViewController } from '../../shared/lifecycle/view.js';
import { createStatusBadge } from '../../shared/ui/status-badge.js';
import { createLiveRegion } from '../../shared/ui/live-region.js';

const SHELL_HTML = `
  <div class="page-heading">
    <div><p class="eyebrow">System</p><h1 class="view-title">Diagnostics</h1>
    <p class="view-sub">What each capability can do right now, and what the server says when it cannot.</p></div>
    <button type="button" class="btn-ghost" id="diag-recheck">Re-check</button>
  </div>
  <div id="diag-checks"></div>
`;

export function mount(host) {
  const view = createViewController();
  host.innerHTML = SHELL_HTML;
  const live = createLiveRegion();
  host.appendChild(live.el);

  const checksEl = host.querySelector('#diag-checks');

  // Storage diagnostics are NOT polled: they are read when this screen is
  // opened or re-checked. /api/health (polled continuously by the shell) is
  // the routine signal; this is the deeper, on-demand one.
  let storage = null;          // last successful response body
  let storageError = null;     // ApiError from the last attempt
  let storageLoading = true;

  function render() {
    const status = getStatus();
    checksEl.replaceChildren(
      vectorStorageCheck(status, { storage, storageError, storageLoading }),
      generationCheck(status),
    );
  }

  function loadStorage() {
    storageLoading = true;
    storageError = null;
    render();
    const gen = view.nextGeneration();
    apiGet('/api/system/storage-diagnostics', { signal: view.signal })
      .then((body) => {
        if (!view.isCurrent(gen)) return;
        storage = body;
        storageLoading = false;
        render();
        live.announce(summariseForAnnounce(getStatus(), body));
      })
      .catch((err) => {
        if (!view.isCurrent(gen)) return;
        storageError = err;
        storageLoading = false;
        render();
      });
  }

  host.querySelector('#diag-recheck').addEventListener('click', () => {
    loadStorage();
    pollStatusNow(); // refresh /api/health + /api/generation/status too
  }, { signal: view.signal });

  view.onDispose(subscribeStatus(render));
  startStatusPolling(); // idempotent — already running since app boot
  render();
  loadStorage();

  return { dispose: () => view.dispose() };
}

// ── capability cards ────────────────────────────────────────────────────

function vectorStorageCheck(status, { storage, storageError, storageLoading }) {
  const rows = [];
  let verdict = { tone: 'unknown', label: 'checking' };

  // Layer 1: the same reachability signal the shell already polls.
  if (status.healthError) {
    verdict = { tone: 'fail', label: 'failed' };
    rows.push(['Reachability', `Status check failed — ${status.healthError.message}`]);
  } else if (status.health) {
    const ok = status.health.ok;
    verdict = ok ? { tone: 'ok', label: 'passed' } : { tone: 'fail', label: 'failed' };
    rows.push(['Reachability', ok ? 'Reachable' : (status.health.storage.detail || 'Unreachable')]);
  }

  // Layer 2: the backend's own deeper answer.
  if (storageLoading) {
    rows.push(['Backend report', 'Checking…']);
  } else if (storageError) {
    rows.push(['Backend report', `Could not read — ${storageError.message}`]);
  } else if (storage && storage.supported === false) {
    // Honest: this backend cannot answer, which is not the same as healthy.
    rows.push(['Backend report', `Not available for the ${storage.backend} backend`]);
  } else if (storage?.diagnostics) {
    const d = storage.diagnostics;
    if (d.ready === true) {
      rows.push(['Readiness', d.readyDetail || 'Ready']);
    } else if (d.ready === false) {
      verdict = { tone: 'fail', label: 'failed' };
      rows.push(['Readiness', d.readyDetail || d.message || 'Not ready']);
    }

    // Qdrant's OWN detected problems — the server's diagnosis, not ours.
    if (Array.isArray(d.issues)) {
      if (d.issues.length) {
        if (verdict.tone === 'ok') verdict = { tone: 'warn', label: 'needs attention' };
        for (const issue of d.issues) rows.push(['Reported issue', issueText(issue)]);
      } else {
        rows.push(['Reported issues', 'None reported by the server']);
      }
    } else {
      // null means the call failed — never render that as "no issues".
      rows.push(['Reported issues', 'Could not be read']);
    }
  }

  const technical = [];
  if (storage?.diagnostics?.version) technical.push(['Server version', storage.diagnostics.version]);
  if (storage?.diagnostics?.commit) technical.push(['Build commit', storage.diagnostics.commit]);
  if (storage?.backend) technical.push(['Backend', storage.backend]);
  if (status.health?.storage?.backend) technical.push(['Adapter', status.health.storage.backend]);

  return capabilityCard({
    title: 'Vector storage',
    subtitle: 'Where indexed content is stored and searched.',
    verdict,
    rows,
    technical,
    action: { href: '#/settings/storage', label: 'Open storage settings' },
  });
}

function generationCheck(status) {
  const rows = [];
  let verdict = { tone: 'unknown', label: 'checking' };

  if (status.generationError) {
    verdict = { tone: 'fail', label: 'failed' };
    rows.push(['Status', `Status check failed — ${status.generationError.message}`]);
  } else if (status.generation) {
    const g = status.generation;
    verdict = g.ready ? { tone: 'ok', label: 'passed' } : { tone: 'warn', label: 'needs attention' };
    rows.push(['Provider', g.backend ?? 'unknown']);
    rows.push(['Model', g.model ?? 'not selected']);
    if (!g.ready) rows.push(['Reason', g.reason || 'Not ready']);
  }

  const technical = [];
  const g = status.generation;
  if (g) {
    if (typeof g.numCtx === 'number') technical.push(['Context window', String(g.numCtx)]);
    if (g.capabilities) {
      const on = Object.entries(g.capabilities).filter(([, v]) => v).map(([k]) => k);
      technical.push(['Capabilities', on.length ? on.join(', ') : 'none reported']);
    }
    // Where each value came from — the provenance the API already reports.
    for (const [key, meta] of Object.entries(g.configuration ?? {})) {
      if (meta?.source) technical.push([`${key} source`, meta.source]);
    }
  }

  return capabilityCard({
    title: 'Answer generation',
    subtitle: 'The model that writes answers from retrieved content.',
    verdict,
    rows,
    technical,
    // The real model probe lives in Settings, where it can test a staged,
    // not-yet-saved model — and where the user is told it may bill.
    action: { href: '#/settings/ai', label: 'Open generation settings' },
  });
}

// ── presentation ────────────────────────────────────────────────────────

function capabilityCard({ title, subtitle, verdict, rows, technical, action }) {
  const panel = document.createElement('section');
  panel.className = 'panel diag-check';

  const head = document.createElement('div');
  head.className = 'panel-head';
  const titleWrap = document.createElement('div');
  const h2 = document.createElement('h2');
  h2.className = 'panel-title';
  h2.textContent = title;
  const sub = document.createElement('p');
  sub.className = 'panel-description';
  sub.textContent = subtitle;
  titleWrap.append(h2, sub);
  head.append(titleWrap, createStatusBadge(verdict.tone, verdict.label));
  panel.appendChild(head);

  const body = document.createElement('div');
  body.className = 'panel-body';
  body.appendChild(definitionList(rows));

  if (action) {
    const a = document.createElement('a');
    a.className = 'diag-action';
    a.href = action.href;
    a.textContent = action.label;
    body.appendChild(a);
  }

  if (technical.length) {
    const details = document.createElement('details');
    details.className = 'advanced-panel diag-technical';
    const summary = document.createElement('summary');
    summary.textContent = 'Show technical details';
    details.append(summary, definitionList(technical, { mono: true }));
    body.appendChild(details);
  }

  panel.appendChild(body);
  return panel;
}

function definitionList(rows, { mono = false } = {}) {
  const dl = document.createElement('dl');
  dl.className = 'kv';
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    if (mono) dd.className = 'mono';
    dd.textContent = value;
    dl.append(dt, dd);
  }
  return dl;
}

// Qdrant issue objects are server-shaped; render whatever identifying text
// they actually carry rather than assuming one field exists.
function issueText(issue) {
  if (typeof issue === 'string') return issue;
  const parts = [issue?.code, issue?.description ?? issue?.message].filter(Boolean);
  if (parts.length) return parts.join(' — ');
  try {
    return JSON.stringify(issue);
  } catch {
    return String(issue);
  }
}

function summariseForAnnounce(status, storage) {
  const bits = [];
  const d = storage?.diagnostics;
  if (d?.ready === true) bits.push('Vector storage ready');
  else if (d?.ready === false) bits.push('Vector storage not ready');
  if (Array.isArray(d?.issues) && d.issues.length) bits.push(`${d.issues.length} reported issue${d.issues.length > 1 ? 's' : ''}`);
  if (status.generation) bits.push(`Generation ${status.generation.ready ? 'ready' : 'not ready'}`);
  return bits.length ? `Diagnostics: ${bits.join('; ')}.` : 'Diagnostics updated.';
}
