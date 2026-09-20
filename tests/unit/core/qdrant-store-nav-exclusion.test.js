// Source-level regression guards for src/core/qdrant/store.js's nav-point
// exclusion — no live Qdrant needed (network-backed store.js functions are
// checked for correct wiring here, not invoked; see
// tests/unit/core/storage/qdrant-adapter.test.js's header comment for the
// same "belongs to a live-smoke tier" rationale this file follows).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(
  fileURLToPath(new URL('../../../src/core/qdrant/store.js', import.meta.url)),
  'utf-8',
);

describe('fetchWindowChunks() excludes skeleton_nav points (Phase 3F regression)', () => {
  it('wraps its filter in withNavExcluded, same as every other content-facing scroll', () => {
    // Regression: fetchWindowChunks() (the admin file view's windowed
    // chunk fetch, also used by the MCP getChunk tool) built its Qdrant
    // filter with only a source_file + chunk_index range clause — no
    // point_kind exclusion at all, unlike listSourceFiles/search/
    // getFirstContentChunkByParent, which all route through
    // withNavExcluded(). A skeleton_nav point that happens to carry a
    // chunk_index in the requested range would have silently slipped into
    // "content" results.
    const start = src.indexOf('export async function fetchWindowChunks');
    const end = src.indexOf('\n}\n', start);
    const fn = src.slice(start, end);
    assert.match(fn, /withNavExcluded\(/, 'fetchWindowChunks must filter through withNavExcluded');
  });
});

describe('getFileChunks() — whole-file primitive for the admin UI file view (Phase 3F)', () => {
  it('is defined, exhaustively paginated, and excludes nav points both server- and client-side', () => {
    const start = src.indexOf('export async function getFileChunks');
    assert.ok(start > -1, 'getFileChunks must be defined');
    const end = src.indexOf('\n}\n', start);
    const fn = src.slice(start, end);
    assert.match(fn, /scrollAllFiltered\(/,
      'must paginate exhaustively (scrollAllFiltered), not a single-page scroll() — a file can have more chunks than one page');
    assert.match(fn, /withNavExcluded\(/, 'must filter nav points out server-side');
    assert.match(fn, /isNavPoint\(/, 'must also defensively filter nav points client-side, matching getFirstContentChunkByParent\'s belt-and-suspenders pattern');
    assert.match(fn, /source_file/, 'must filter by source_file');
    assert.match(fn, /sort\(/, 'must return chunks in chunk_index order');
  });
});

describe('countContentPoints() — exact nav-excluded count for the admin UI collection header (Phase 3G)', () => {
  it('is defined and counts through withNavExcluded, not the raw collection total', () => {
    // Code-review fix: Qdrant's getCollectionInfo().points_count is a raw
    // total that includes skeleton_nav points on any collection with
    // skeleton navigation on. The admin header's "N chunks" chip needs an
    // honest count of real content points only — this is that primitive.
    const start = src.indexOf('export async function countContentPoints');
    assert.ok(start > -1, 'countContentPoints must be defined');
    const end = src.indexOf('\n}\n', start);
    const fn = src.slice(start, end);
    assert.match(fn, /withNavExcluded\(/, 'must exclude nav points via the shared withNavExcluded filter, same as every other content-facing query');
    assert.match(fn, /client\.count\(/, 'must use Qdrant\'s server-side count endpoint, not scroll+length (cheap, no payload/vector transfer)');
    assert.match(fn, /exact:\s*true/, 'must request an exact count, not an approximate one');
  });
});

describe('countSourceFiles() — distinct-document count via Qdrant facet (Phase 5 S3a)', () => {
  it('uses the native facet endpoint rather than paginating every point', () => {
    // The admin UI's "N documents" figure. listSourceFiles() below answers
    // the same question with a full scroll — measured at ~3.1s / ~53 round
    // trips on a 13,195-point collection, versus ~85ms and one request for
    // facet (both returning the same 653). That gap is what makes this
    // callable from a per-collection detail endpoint at all.
    const start = src.indexOf('export async function countSourceFiles');
    assert.ok(start > -1, 'countSourceFiles must be defined');
    // Slice to the NEXT export, not a '\n}\n' boundary: this file is stored
    // with CRLF endings, so that boundary never matches and the slice would
    // silently run to EOF — swallowing every later function (and their
    // `scroll` calls) into what this test believes is one function body.
    const end = src.indexOf('export ', start + 1);
    const fn = src.slice(start, end === -1 ? undefined : end);
    assert.match(fn, /client\.facet\(/, 'must use the SDK\'s native facet call, not scroll+Set');
    assert.doesNotMatch(fn, /scroll/, 'must not fall back to scrolling — that is the cost this function exists to avoid');
    assert.match(fn, /key:\s*'source_file'/, 'must facet on the source_file payload key');
    assert.match(fn, /exact:\s*true/, 'an approximate document count rendered as a plain number would be quietly wrong');
    assert.match(fn, /withNavExcluded\(/,
      'must exclude nav/entity_raw points — a skeleton collection\'s nav point carries its own source_file and would inflate the count by one');
  });
});
