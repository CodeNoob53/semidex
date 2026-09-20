// GET /api/health, GET /api/capabilities — StorageAdapter-only, no direct
// Qdrant/store access.
import { sendJson } from '../../../core/http/http.js';
import { sanitiseErrorMessage } from '../../core/doctor-checks.js';
import { AUDIENCE, OPERATION, COST_CLASS } from '../../../core/http/route-audience.js';

// adapter.ping()'s `detail` on failure is a raw err.message from the
// underlying store client (e.g. qdrant-adapter.js's ping() catch block) —
// a network/auth failure message can embed the full request URL, which for
// a Qdrant Cloud cluster may carry credentials or an API key, and this
// route is not behind the router's uncaught-exception catch-all (it never
// throws), so it must redact explicitly before responding. Same helper/
// pattern as core/ask-api/v1/route.js and api/generation.js's own
// safeMessage() (code review finding: this endpoint was the one remaining
// raw-detail path — the new #/settings screen surfaces this text directly
// to the user).
function safeMessage(message) {
  return message == null ? null : sanitiseErrorMessage(message, process.env.QDRANT_KEY);
}

export function registerHealthRoutes(router, adapter) {
  router.get('/api/health', async ({ res }) => {
    const storagePing = await adapter.ping();
    sendJson(res, 200, {
      ok: storagePing.ok,
      storage: {
        backend: adapter.name(),
        ok: storagePing.ok,
        detail: safeMessage(storagePing.detail),
      },
    });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.PROBE, resourceType: 'system', costClass: COST_CLASS.QDRANT });

  // Deeper storage diagnosis than /api/health (Phase 5 S4) — the backend's
  // own readiness/version/self-reported issues. Separate from /api/health
  // because that one is polled continuously by every client; this one is
  // read only when someone actually opens Diagnostics.
  //
  // `supported: false` is an honest answer, not a degraded one: an adapter
  // that cannot report this says so, and the UI shows that rather than an
  // empty-looking "all clear".
  router.get('/api/system/storage-diagnostics', async ({ res }) => {
    if (typeof adapter.diagnostics !== 'function') {
      sendJson(res, 200, { supported: false, backend: adapter.name(), diagnostics: null });
      return;
    }
    const diagnostics = await adapter.diagnostics();
    sendJson(res, 200, {
      supported: true,
      backend: adapter.name(),
      diagnostics: {
        ...diagnostics,
        // Same redaction rationale as safeMessage() above: a Qdrant Cloud
        // failure message can embed the request URL, which may carry the
        // API key. Both free-text fields get it.
        message: safeMessage(diagnostics.message),
        readyDetail: safeMessage(diagnostics.readyDetail),
      },
    });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.PROBE, resourceType: 'system', costClass: COST_CLASS.QDRANT });

  router.get('/api/capabilities', ({ res }) => {
    sendJson(res, 200, {
      backend: adapter.name(),
      capabilities: adapter.capabilities(),
    });
  }, { audience: AUDIENCE.ADMIN, operation: OPERATION.READ, resourceType: 'system', costClass: COST_CLASS.LOW });
}
