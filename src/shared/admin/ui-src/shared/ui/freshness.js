// Collection freshness formatting (Phase 5 S3b) — the "when was this last
// indexed?" label shared by Overview's collections table and Collection
// Home's fact chips, so the two can never drift into saying it differently.
//
// Pure: takes an ISO string (or null) and returns strings. No DOM, no
// clock injection beyond the optional `now` argument the tests use.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Relative, human phrasing for an indexing timestamp.
 *
 * null/absent is NOT an error and NOT "never" — semidex only began
 * recording this in Phase 5 S3a, so a collection indexed before then has
 * genuinely unknown freshness. Saying "never indexed" there would be a
 * confident lie about a collection that is fully indexed and searchable.
 *
 * @param {string|null|undefined} iso
 * @param {number} [now] — epoch ms, injectable for deterministic tests
 * @returns {string} e.g. "just now", "6 minutes ago", "3 days ago", "unknown"
 */
export function formatLastIndexed(iso, now = Date.now()) {
  if (!iso) return 'unknown';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'unknown';

  const delta = now - then;
  // A clock skew (server ahead of browser, or a machine whose time moved)
  // must not render as a negative or a nonsense future age.
  if (delta < 0) return 'just now';
  if (delta < MINUTE) return 'just now';
  if (delta < HOUR) return `${plural(Math.floor(delta / MINUTE), 'minute')} ago`;
  if (delta < DAY) return `${plural(Math.floor(delta / HOUR), 'hour')} ago`;
  if (delta < 30 * DAY) return `${plural(Math.floor(delta / DAY), 'day')} ago`;
  // Past a month, a relative age stops being useful — an absolute date
  // answers "is this stale?" better than "47 days ago".
  return new Date(then).toLocaleDateString();
}

/**
 * The exact timestamp, for a tooltip beside the relative label above —
 * relative phrasing is easier to read, but an operator deciding whether to
 * reindex sometimes needs the real instant.
 *
 * @returns {string|null} null when there is nothing precise to show
 */
export function exactIndexedAt(iso) {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return new Date(then).toLocaleString();
}

/**
 * "6 documents" / "1 document" / "documents unknown" — the count of
 * distinct source files in a collection.
 *
 * null means the count could not be determined (the facet call failed),
 * which is reported honestly rather than as 0: "0 documents" and "we could
 * not count them" are very different states to an operator.
 */
export function formatDocumentCount(fileCount) {
  if (fileCount === null || fileCount === undefined) return 'documents unknown';
  return plural(fileCount, 'document');
}

function plural(n, noun) {
  return `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
}
