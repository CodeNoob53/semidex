// Tests for shared/ui/freshness.js — the collection freshness/document
// labels shared by Overview's table and Collection Home's fact chips
// (Phase 5 S3b). Pure functions, so these are direct calls with an
// injected clock; no DOM, no fixtures.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLastIndexed, exactIndexedAt, formatDocumentCount,
} from '../../../src/shared/admin/ui-src/shared/ui/freshness.js';

const NOW = Date.parse('2026-09-20T12:00:00.000Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('formatLastIndexed()', () => {
  it('phrases recent indexing relatively', () => {
    assert.equal(formatLastIndexed(ago(5_000), NOW), 'just now');
    assert.equal(formatLastIndexed(ago(6 * MINUTE), NOW), '6 minutes ago');
    assert.equal(formatLastIndexed(ago(1 * MINUTE), NOW), '1 minute ago');
    assert.equal(formatLastIndexed(ago(3 * HOUR), NOW), '3 hours ago');
    assert.equal(formatLastIndexed(ago(1 * HOUR), NOW), '1 hour ago');
    assert.equal(formatLastIndexed(ago(5 * DAY), NOW), '5 days ago');
    assert.equal(formatLastIndexed(ago(1 * DAY), NOW), '1 day ago');
  });

  it('falls back to an absolute date once a relative age stops being useful', () => {
    // "47 days ago" answers "is this stale?" worse than a real date does.
    const old = formatLastIndexed(ago(47 * DAY), NOW);
    assert.doesNotMatch(old, /ago/);
    assert.equal(old, new Date(NOW - 47 * DAY).toLocaleDateString());
  });

  it('reports a missing timestamp as unknown, never as "never indexed"', () => {
    // semidex only began recording this in Phase 5 S3a. A collection
    // indexed before then is fully indexed and searchable — calling it
    // "never indexed" would be a confident lie.
    assert.equal(formatLastIndexed(null, NOW), 'unknown');
    assert.equal(formatLastIndexed(undefined, NOW), 'unknown');
    assert.equal(formatLastIndexed('', NOW), 'unknown');
  });

  it('reports a malformed timestamp as unknown rather than "Invalid Date"', () => {
    assert.equal(formatLastIndexed('not-a-date', NOW), 'unknown');
  });

  it('never renders a negative age when the clock is skewed ahead', () => {
    const future = new Date(NOW + 10 * MINUTE).toISOString();
    assert.equal(formatLastIndexed(future, NOW), 'just now');
  });
});

describe('exactIndexedAt()', () => {
  it('returns a precise timestamp for the tooltip', () => {
    const iso = ago(3 * HOUR);
    assert.equal(exactIndexedAt(iso), new Date(Date.parse(iso)).toLocaleString());
  });

  it('returns null when there is nothing precise to show', () => {
    assert.equal(exactIndexedAt(null), null);
    assert.equal(exactIndexedAt('not-a-date'), null);
  });
});

describe('formatDocumentCount()', () => {
  it('pluralises and groups', () => {
    assert.equal(formatDocumentCount(0), '0 documents');
    assert.equal(formatDocumentCount(1), '1 document');
    assert.equal(formatDocumentCount(6), '6 documents');
    assert.equal(formatDocumentCount(1234), '1,234 documents');
  });

  it('distinguishes "could not count" from "counted zero"', () => {
    // These are very different states to an operator: one is an empty
    // collection, the other is a failed facet call.
    assert.equal(formatDocumentCount(null), 'documents unknown');
    assert.equal(formatDocumentCount(undefined), 'documents unknown');
    assert.notEqual(formatDocumentCount(null), formatDocumentCount(0));
  });
});
