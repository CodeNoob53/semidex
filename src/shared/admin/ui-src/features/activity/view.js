// ── Activity (Phase 5 S2) ─────────────────────────────────────────────────
// Answers "what is running, and what just happened?" as its own destination
// rather than only as the contents of the operation modal.
//
// Deliberately NOT a new data path: operation-store.js is already the one
// poller (it starts at app boot and keeps running regardless of route), and
// operation-render.js already knows how to draw one operation. This view is
// a third consumer of that existing pair — same as operation-modal.js and
// the topbar chip — so an operation started here, watched in the modal, and
// revisited after navigation is the same object throughout.
import {
  subscribe, getOperations, pollNow,
} from '../../operation-store.js';
import {
  renderOperationCard, updateOperationCard, tickElapsedRows,
} from '../../operation-render.js';
import { apiPost } from '../../shared/api/client.js';
import { createViewController } from '../../shared/lifecycle/view.js';
import { createEmptyState } from '../../shared/ui/states.js';

const ACTIVE_STATES = new Set(['queued', 'running', 'cancelling']);

const SHELL_HTML = `
  <div class="page-heading">
    <div><p class="eyebrow">Your workspace</p><h1 class="view-title">Activity</h1>
    <p class="view-sub">Indexing, reindexing and repair — running now and recently finished.</p></div>
  </div>
  <section class="panel" aria-labelledby="activity-running-title">
    <div class="panel-head"><h2 class="panel-title" id="activity-running-title">Running now</h2></div>
    <div class="panel-body" id="activity-running"></div>
  </section>
  <section class="panel" aria-labelledby="activity-recent-title">
    <div class="panel-head"><h2 class="panel-title" id="activity-recent-title">Recent</h2></div>
    <div class="panel-body" id="activity-recent"></div>
  </section>
`;

/**
 * @param {HTMLElement} host
 * @returns {{ dispose(): void }}
 */
export function mount(host) {
  const view = createViewController();
  host.innerHTML = SHELL_HTML;

  const runningEl = host.querySelector('#activity-running');
  const recentEl = host.querySelector('#activity-recent');

  // Cards are kept per operation id across renders so a poll tick updates
  // in place (updateOperationCard) instead of replacing the node — the same
  // reason operation-modal.js tracks renderedCard: rebuilding would fight
  // the user's own <details> toggle and any text selection inside the card.
  const cards = new Map();
  // "Has the user manually toggled details on this card?" — owned here, not
  // in the pure renderer, exactly as the modal owns its own copy.
  const detailsManualState = new Map();

  function resolveDetailsOpen(op) {
    if (detailsManualState.has(op.id)) return detailsManualState.get(op.id);
    return op.state === 'failed';
  }

  function cardFor(op) {
    const existing = cards.get(op.id);
    if (existing) {
      updateOperationCard(existing, op);
      return existing;
    }
    const card = renderOperationCard(op, {
      detailsOpen: resolveDetailsOpen(op),
      onToggleDetails: (open) => detailsManualState.set(op.id, open),
    });
    card.querySelector('.job-cancel')
      ?.addEventListener('click', () => cancelOperation(op.id), { signal: view.signal });
    cards.set(op.id, card);
    return card;
  }

  function render() {
    const operations = getOperations();
    const running = operations.filter(op => ACTIVE_STATES.has(op.state));
    const recent = operations.filter(op => !ACTIVE_STATES.has(op.state)).slice(0, 10);

    // Drop cards for operations that have fallen out of both lists, so the
    // map cannot grow without bound over a long-lived session.
    const visible = new Set([...running, ...recent].map(op => op.id));
    for (const id of [...cards.keys()]) {
      if (!visible.has(id)) { cards.delete(id); detailsManualState.delete(id); }
    }

    if (running.length) runningEl.replaceChildren(...running.map(cardFor));
    else runningEl.replaceChildren(createEmptyState('Nothing is running right now.'));

    if (recent.length) recentEl.replaceChildren(...recent.map(cardFor));
    else recentEl.replaceChildren(createEmptyState(
      'No operations yet. Indexing a collection will show its progress here.',
      { href: '#/index', label: 'Create a collection' },
    ));
  }

  const unsubscribe = subscribe((event) => {
    if (event.type === 'update') render();
  });
  view.onDispose(unsubscribe);

  // Elapsed time is wall-clock math, not a network concern — same split
  // the modal uses, so "Running · 42s elapsed" stays live between polls.
  const elapsedTimer = setInterval(() => tickElapsedRows(host), 1000);
  view.onDispose(() => clearInterval(elapsedTimer));

  render();
  // Never show a snapshot older than this navigation: arriving here right
  // after starting an operation must not render the pre-start list.
  pollNow();

  return { dispose: () => view.dispose() };
}

async function cancelOperation(id) {
  try {
    await apiPost(`/api/jobs/${encodeURIComponent(id)}/cancel`, {});
    pollNow();
  } catch {
    // Best-effort, same as the modal's cancel: a failure leaves the
    // operation in its current state with the button still available, and
    // the next poll tick tells the truth either way.
  }
}
