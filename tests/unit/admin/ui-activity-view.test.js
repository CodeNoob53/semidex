// Tests for features/activity/view.js — the Phase 5 S2 Activity route.
// Real ESM imports against a linkedom document (same seam the other v2
// feature-view suites use), with the real operation-store driven through
// its own test hooks rather than a stub, so what these assert is the actual
// three-way contract: store -> view -> operation-render card.
//
// The HTML comes from a live server via withServer() because
// renderOperationCard() clones the real #tpl-job-row template — a hand-
// written fixture would let the card markup drift from production.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { withServer } from './ui-test-helpers.js';
import { mount } from '../../../src/shared/admin/ui-src/features/activity/view.js';
import {
  resetForTests, listenerCount, pollNow,
} from '../../../src/shared/admin/ui-src/operation-store.js';

const originalDocument = globalThis.document;
const originalFetch = globalThis.fetch;

// Field-complete per shared/api/contracts/operations.js: `path` and `error`
// must be PRESENT (nullable in value, not optional as keys), or the store's
// own response validation rejects the payload and nothing renders at all.
function running(id, over = {}) {
  return {
    id, kind: 'index', collection: 'my-docs', path: './docs', sourcePath: './docs',
    state: 'running', error: null,
    startedAt: new Date(Date.now() - 5000).toISOString(), finishedAt: null, cancellable: true,
    progress: { processedFiles: 2, totalFiles: 5, currentFile: 'b.md', phase: null, percent: 40 },
    ...over,
  };
}

function finished(id, over = {}) {
  return {
    id, kind: 'index', collection: 'my-docs', path: './docs', sourcePath: './docs',
    state: 'succeeded', error: null,
    startedAt: new Date(Date.now() - 9000).toISOString(),
    finishedAt: new Date(Date.now() - 1000).toISOString(),
    cancellable: false, progress: null, ...over,
  };
}

/** Serves an /api/operations list, so a mount()'s own pollNow() resolves
 * against a known snapshot instead of hanging or hitting the real server. */
function operationsFetch(list) {
  const calls = { cancelled: [] };
  globalThis.fetch = async (path, init) => {
    const url = String(path);
    if (url.includes('/cancel')) {
      calls.cancelled.push(url);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/api/operations')) {
      return new Response(JSON.stringify({ operations: list() }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Promise(() => {}); // unconfigured endpoint — deliberate hang
  };
  return calls;
}

async function setup(html, list) {
  const { document, window } = parseHTML(html);
  globalThis.document = document;
  const calls = operationsFetch(list);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = mount(host);
  // mount() fires its own pollNow(); await the store's poll promise (not a
  // guessed number of ticks) so the view has rendered `list()` before any
  // assertion runs.
  await pollNow();
  return { document, window, host, view, calls };
}

describe('Activity view — running vs recent, from the shared operation store', () => {
  beforeEach(() => { resetForTests(); });
  afterEach(() => {
    resetForTests();
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  });

  it('splits active operations into "Running now" and terminal ones into "Recent"', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      const { host, view } = await setup(html, () => [running('op-run'), finished('op-done')]);

      const runningCards = host.querySelectorAll('#activity-running .job-card');
      const recentCards = host.querySelectorAll('#activity-recent .job-card');
      assert.equal(runningCards.length, 1, 'the running operation belongs under Running now');
      assert.equal(recentCards.length, 1, 'the finished operation belongs under Recent');
      assert.match(host.querySelector('#activity-running').textContent, /my-docs/);
      view.dispose();
    });
  });

  it('treats queued and cancelling as active, not as history', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      const { host, view } = await setup(html, () => [
        running('op-q', { state: 'queued' }),
        running('op-c', { state: 'cancelling' }),
        finished('op-x', { state: 'cancelled' }),
      ]);
      assert.equal(host.querySelectorAll('#activity-running .job-card').length, 2);
      assert.equal(host.querySelectorAll('#activity-recent .job-card').length, 1);
      view.dispose();
    });
  });

  it('shows an actionable empty state when nothing has ever run', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      const { host, view } = await setup(html, () => []);
      assert.equal(host.querySelectorAll('.job-card').length, 0);
      const action = host.querySelector('#activity-recent .state-action');
      assert.ok(action, 'an empty Activity must offer a way forward, not just say "nothing"');
      assert.equal(action.getAttribute('href'), '#/index');
      view.dispose();
    });
  });

  it('updates an existing card in place on a poll tick instead of replacing the node', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      let percent = 40;
      const { host, view } = await setup(html, () => [running('op-run', {
        progress: { processedFiles: 2, totalFiles: 5, currentFile: 'b.md', phase: null, percent },
      })]);

      const first = host.querySelector('#activity-running .job-card');
      assert.match(first.querySelector('.job-progress-fill').style.width, /40%/);

      percent = 80;
      await pollNow(); // resolves once the store has notified subscribers

      const second = host.querySelector('#activity-running .job-card');
      assert.equal(first, second, 'the same DOM node must survive a poll tick (user <details>/selection state lives on it)');
      assert.match(second.querySelector('.job-progress-fill').style.width, /80%/,
        'the surviving node must still show the new snapshot, not a stale one');
      view.dispose();
    });
  });

  it('dispose() unsubscribes from the store — repeated mounts must not leak listeners', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      const { host, view } = await setup(html, () => [running('op-run')]);
      const mounted = listenerCount();
      assert.ok(mounted >= 1, 'a mounted Activity view subscribes to the store');
      view.dispose();
      assert.equal(listenerCount(), mounted - 1, 'dispose() must remove exactly its own subscription');
    });
  });

  it('dispose() stops the elapsed-time ticker', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      const live = new Set();
      globalThis.setInterval = (...args) => { const id = realSetInterval(...args); live.add(id); return id; };
      globalThis.clearInterval = (id) => { live.delete(id); return realClearInterval(id); };
      try {
        const { view } = await setup(html, () => [running('op-run')]);
        assert.equal(live.size, 1, 'the view runs one wall-clock ticker while mounted');
        view.dispose();
        assert.equal(live.size, 0, 'dispose() must clear it — a stray 1s timer would outlive the route');
      } finally {
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
      }
    });
  });

  it('cancelling a running operation posts to the jobs cancel endpoint', async () => {
    await withServer(async (base) => {
      const html = await (await fetch(base + '/')).text();
      const { host, view, calls } = await setup(html, () => [running('op-run')]);
      host.querySelector('#activity-running .job-cancel').click();
      // cancelOperation() is async (POST, then pollNow()); give both a turn.
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(calls.cancelled.length, 1);
      assert.match(calls.cancelled[0], /\/api\/jobs\/op-run\/cancel/);
      view.dispose();
    });
  });
});
