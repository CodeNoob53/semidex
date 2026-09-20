// Tests for features/diagnostics/view.js — the Phase 5 S4 capability-first
// Diagnostics screen. Real ESM imports against a linkedom document, with
// globalThis.fetch stubbed and the real shared status store driven through
// its own polling.
//
// The assertions here are mostly about HONESTY, because that is this
// screen's whole point: "could not determine" must never render as a
// reassuring pass, and no value may appear that the server did not send.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { mount } from '../../../src/shared/admin/ui-src/features/diagnostics/view.js';
import { resetForTests as resetStatus } from '../../../src/shared/admin/ui-src/shared/status/store.js';

const originalDocument = globalThis.document;
const originalFetch = globalThis.fetch;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const HEALTH_OK = { ok: true, storage: { backend: 'qdrant', ok: true, detail: 'Qdrant reachable' } };
const GENERATION_OK = {
  backend: 'gemini', model: 'gemini-3.5-flash-lite', ready: true, reason: null,
  numCtx: 8192,
  capabilities: { streaming: true, clientAbort: true, upstreamCancellation: false, hardOutputCap: true, toolCalling: true },
  devicePolicy: { value: 'auto', supported: ['auto'] },
  configuration: { backend: { source: 'config_json' }, model: { source: 'os_env' } },
};

function diagnostics(over = {}) {
  return {
    supported: true,
    backend: 'qdrant',
    diagnostics: {
      reachable: true, message: null,
      ready: true, readyDetail: 'all shards are ready',
      version: '1.17.1', commit: 'eabee371fda447974a94d29fbaa675a6a596cc7b',
      issues: [],
      ...over,
    },
  };
}

function routedFetch(map) {
  return async (path) => {
    const url = String(path);
    for (const [key, value] of Object.entries(map)) {
      if (url.includes(key)) {
        const resolved = typeof value === 'function' ? value() : value;
        if (resolved instanceof Error) throw resolved;
        return resolved;
      }
    }
    return new Promise(() => {}); // unconfigured — deliberate hang
  };
}

function baseStubs(over = {}) {
  return {
    '/api/health': jsonResponse(HEALTH_OK),
    '/api/generation/status': jsonResponse(GENERATION_OK),
    '/api/system/storage-diagnostics': jsonResponse(diagnostics()),
    ...over,
  };
}

async function settle(times = 8) {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

async function mountDiagnostics(stubs) {
  const { document } = parseHTML('<html><body><div id="main"></div></body></html>');
  globalThis.document = document;
  globalThis.fetch = routedFetch(stubs);
  const host = document.querySelector('#main');
  const controller = mount(host);
  await settle();
  return { host, controller };
}

describe('Diagnostics — capability-first verdicts from real server answers', () => {
  beforeEach(() => { resetStatus(); });
  afterEach(() => {
    resetStatus();
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  });

  it('groups by capability, not by technology stack', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs());
    const titles = [...host.querySelectorAll('.diag-check .panel-title')].map((h) => h.textContent);
    assert.deepEqual(titles, ['Vector storage', 'Answer generation'],
      'headings must name capabilities — never "ONNX" / "Qdrant" / "Gemini"');
    controller.dispose();
  });

  it('reports a healthy backend using the wording the server actually sent', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs());
    const storage = host.querySelectorAll('.diag-check')[0];
    assert.match(storage.textContent, /passed/);
    assert.match(storage.textContent, /all shards are ready/, 'readiness text is the server\'s own, not a paraphrase');
    assert.match(storage.textContent, /None reported by the server/);
    controller.dispose();
  });

  it('puts server version and build commit behind technical details, not on the summary', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs());
    const storage = host.querySelectorAll('.diag-check')[0];
    const details = storage.querySelector('details.diag-technical');
    assert.ok(details, 'technical truth must be reachable');
    assert.equal(details.hasAttribute('open'), false, 'and collapsed by default');
    assert.match(details.textContent, /1\.17\.1/);
    assert.match(details.textContent, /eabee371/);
    controller.dispose();
  });

  it('surfaces the server\'s OWN reported issues as the probable cause', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs({
      '/api/system/storage-diagnostics': jsonResponse(diagnostics({
        issues: [{ code: 'MISSING_PAYLOAD_INDEX', description: 'Payload index missing on field "tags"' }],
      })),
    }));
    const storage = host.querySelectorAll('.diag-check')[0];
    assert.match(storage.textContent, /MISSING_PAYLOAD_INDEX/);
    assert.match(storage.textContent, /Payload index missing/);
    assert.match(storage.textContent, /needs attention/, 'a reported issue must downgrade the verdict');
    controller.dispose();
  });

  it('never renders "could not read issues" as "no issues"', async () => {
    // issues: null means the getIssues call failed. Rendering that as an
    // empty list would be a fabricated all-clear.
    const { host, controller } = await mountDiagnostics(baseStubs({
      '/api/system/storage-diagnostics': jsonResponse(diagnostics({ issues: null })),
    }));
    const storage = host.querySelectorAll('.diag-check')[0];
    assert.match(storage.textContent, /Could not be read/);
    assert.doesNotMatch(storage.textContent, /None reported by the server/);
    controller.dispose();
  });

  it('fails the verdict when the backend reports it is not ready, and shows why', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs({
      '/api/system/storage-diagnostics': jsonResponse(diagnostics({
        ready: false, readyDetail: 'shard 2 is not ready',
      })),
    }));
    const storage = host.querySelectorAll('.diag-check')[0];
    assert.match(storage.textContent, /failed/);
    assert.match(storage.textContent, /shard 2 is not ready/);
    controller.dispose();
  });

  it('says plainly when a backend cannot report diagnostics at all', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs({
      '/api/system/storage-diagnostics': jsonResponse({ supported: false, backend: 'memory', diagnostics: null }),
    }));
    const storage = host.querySelectorAll('.diag-check')[0];
    assert.match(storage.textContent, /Not available for the memory backend/,
      'an unsupported backend is stated, never silently omitted into a clean-looking card');
    controller.dispose();
  });

  it('reports a failed diagnostics request instead of showing stale confidence', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs({
      '/api/system/storage-diagnostics': jsonResponse({ error: { message: 'boom' } }, 500),
    }));
    const storage = host.querySelectorAll('.diag-check')[0];
    assert.match(storage.textContent, /Could not read/);
    controller.dispose();
  });

  it('shows the generation reason when the model is not ready', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs({
      '/api/generation/status': jsonResponse({
        ...GENERATION_OK, ready: false, reason: 'GEMINI_API_KEY is not configured',
      }),
    }));
    const generation = host.querySelectorAll('.diag-check')[1];
    assert.match(generation.textContent, /needs attention/);
    assert.match(generation.textContent, /GEMINI_API_KEY is not configured/);
    controller.dispose();
  });

  it('links each capability to the settings section where its real probe lives', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs());
    const hrefs = [...host.querySelectorAll('.diag-action')].map((a) => a.getAttribute('href'));
    assert.deepEqual(hrefs, ['#/settings/storage', '#/settings/ai']);
    controller.dispose();
  });

  it('does not run the billable model probe or the ONNX probe on its own', async () => {
    const calls = [];
    const { controller } = await mountDiagnostics({
      ...baseStubs(),
      '/api/generation/model-probe': () => { calls.push('model-probe'); return jsonResponse({}); },
      '/api/system/onnx-probe': () => { calls.push('onnx-probe'); return jsonResponse({}); },
      '/api/system/qdrant-cloud-probe': () => { calls.push('qdrant-cloud-probe'); return jsonResponse({}); },
    });
    assert.deepEqual(calls, [], 'opening Diagnostics must never trigger a probe that costs money or spawns a runtime');
    controller.dispose();
  });

  it('dispose() unsubscribes from the status store', async () => {
    const { host, controller } = await mountDiagnostics(baseStubs());
    assert.ok(host.querySelector('.diag-check'));
    controller.dispose();
    // A post-dispose status tick must not throw or re-render into a
    // detached host.
    await settle(2);
  });
});
