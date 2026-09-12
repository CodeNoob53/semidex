const TIMEOUT_NAMES = new Set(['TimeoutError']);
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function httpStatus(error) {
  const value = error?.status;
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function retryAfterValue(error) {
  if (Number.isFinite(error?.retryAfterSeconds)) return error.retryAfterSeconds;
  const headers = error?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get('retry-after');
  return headers['retry-after'] ?? headers['Retry-After'] ?? null;
}

/**
 * Parses an upstream Retry-After hint without inspecting error messages.
 * @param {unknown} value
 * @param {number} [nowMs]
 */
export function parseRetryAfterSeconds(value, nowMs = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 0 ? Math.max(1, Math.ceil(value)) : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(1, seconds) : null;
  }
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(trimmed)) return null;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  return Math.max(1, Math.ceil((at - nowMs) / 1000));
}

/** Provider-safe diagnostics for a failed Gemini Agent step. */
export function classifyGeminiAgentError(error, { phase, model }) {
  const status = httpStatus(error);
  const retryAfterSeconds = parseRetryAfterSeconds(retryAfterValue(error));
  let category = 'other';
  let retryable = false;

  if (status === 429) {
    category = 'rate_or_quota_limited';
    retryable = true;
  } else if (status === 503) {
    category = 'unavailable';
    retryable = true;
  } else if (
    status === 408 || status === 504
    || TIMEOUT_NAMES.has(error?.name)
    || TIMEOUT_CODES.has(error?.code)
  ) {
    category = 'timeout';
  }

  return {
    provider: 'gemini',
    providerFailureCategory: category,
    providerPhase: phase,
    providerModel: typeof model === 'string' && /^[A-Za-z0-9._:/-]{1,128}$/.test(model)
      ? model
      : 'custom',
    upstreamStatus: status,
    retryable,
    ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
  };
}
