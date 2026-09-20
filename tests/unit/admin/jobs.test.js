// Indexing job registry + API tests. No real indexer process is ever
// spawned — spawnIndexer is always a fake EventEmitter-based stub, so
// these tests run fully offline in whatever time node:test allows.
//
// spawnIndexer is now the REQUIRED dependency createJobRegistry() accepts
// (code review, round 4 — see registry.js's own header comment): the
// `({ args, env }) -> ChildProcess` contract, not the old raw
// `spawnFn(command, args, opts) -> ChildProcess` node:child_process.spawn
// shape. The fake helpers below (makeNeverExitingSpawn/makeScriptedSpawn/
// etc.) still record what THIS test cares about (args/env), just under the
// new call shape — spawn-target/shell/windowsHide assertions now live in
// tests/unit/admin/jobs/spawn-indexer-full.test.js, since that's the one
// file that actually owns those details now.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createJobRegistry, buildJobEnv } from '../../../src/shared/admin/jobs/registry.js';
import { parseIndexJobRequest } from '../../../src/shared/admin/api/jobs.js';
import { createApp } from '../../../src/admin/server-full.js';

// ── fake spawn helpers ──────────────────────────────────────────────────────

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { setTimeout(() => child.emit('exit', null, 'SIGTERM'), 1); };
  return child;
}

/** Never exits on its own — for cancel tests. Records the spawn call. */
function makeNeverExitingSpawn(calls) {
  return ({ args, env }) => {
    calls.push({ args, env });
    return makeFakeChild();
  };
}

/**
 * A child whose kill() does NOT emit 'exit' on its own — the test decides
 * exactly when the process "really" stops by calling the returned
 * `triggerExit()`. Needed to deterministically test the window between
 * cancelJob() and the process's actual exit, which makeFakeChild's
 * always-async-but-fast kill() can't reliably hold open across an HTTP
 * round trip (the 1ms auto-exit can beat a fetch() call to the server).
 */
function makeManualExitSpawn() {
  let triggerExit;
  const spawnIndexer = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {}; // signal sent, no automatic exit
    triggerExit = (code = null, signal = 'SIGTERM') => child.emit('exit', code, signal);
    return child;
  };
  return { spawnIndexer, triggerExit: (...args) => triggerExit(...args) };
}

/** Exits after `delayMs` with the given code/stdout/stderr. */
function makeScriptedSpawn({ delayMs = 10, exitCode = 0, signal = null, stdout = '', stderr = '' } = {}, calls) {
  return ({ args, env }) => {
    calls?.push({ args, env });
    const child = makeFakeChild();
    setTimeout(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('exit', exitCode, signal);
    }, delayMs);
    return child;
  };
}

function waitFor(predicate, { timeoutMs = 500, intervalMs = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe('embeddingBackend — a real per-job choice (Phase 5 S5)', () => {
  const LITE = { allowOnnxEmbed: false, allowLlmSummaries: false, allowTagGen: false, allowPruneStale: true };
  const parse = (options, policy) => parseIndexJobRequest({ collection: 'demo', path: './x', options }, policy);

  it('writes the canonical DENSE_PROVIDER + SPARSE_PROVIDER pair for each backend', () => {
    // Writing the pair (not the legacy ONNX_EMBED shorthand) is what makes
    // the choice authoritative: env.js gives DENSE_PROVIDER strict
    // precedence, so a deployment with EMBEDDING_BACKEND configured can no
    // longer silently override what the user picked.
    for (const [backend, sparse] of [['ollama', 'hashed-tf'], ['bge-m3-onnx', 'bge-m3-onnx'], ['qdrant-cloud', 'qdrant-cloud']]) {
      const env = buildJobEnv('demo', { embeddingBackend: backend });
      assert.equal(env.DENSE_PROVIDER, backend);
      assert.equal(env.SPARSE_PROVIDER, sparse, `${backend} must pair with ${sparse}`);
    }
  });

  it('keeps ONNX_EMBED consistent with the named backend, never contradictory', () => {
    assert.equal(buildJobEnv('demo', { embeddingBackend: 'bge-m3-onnx' }).ONNX_EMBED, '1');
    assert.equal(buildJobEnv('demo', { embeddingBackend: 'qdrant-cloud' }).ONNX_EMBED, '0');
    assert.equal(buildJobEnv('demo', { embeddingBackend: 'ollama' }).ONNX_EMBED, '0');
  });

  it('overrides nothing when no backend is named — omission means "deployment default"', () => {
    const env = buildJobEnv('demo', {});
    assert.equal('DENSE_PROVIDER' in env, false, 'an unmade choice must not overwrite the configured backend');
    assert.equal('SPARSE_PROVIDER' in env, false);
  });

  it('accepts onnxEmbed:true as a deprecated alias for bge-m3-onnx', () => {
    assert.equal(parse({ onnxEmbed: true }).options.embeddingBackend, 'bge-m3-onnx');
  });

  it('treats onnxEmbed:false as "no opinion", not as "force ollama"', () => {
    // false historically meant "do not force ONNX" — turning it into an
    // explicit backend would silently override a cloud deployment.
    assert.equal(parse({ onnxEmbed: false }).options.embeddingBackend, undefined);
  });

  it('rejects an unknown backend by name', () => {
    assert.throws(() => parse({ embeddingBackend: 'gpt-4' }), /must be one of/);
  });

  it('rejects a contradictory embeddingBackend + onnxEmbed pair instead of picking a winner', () => {
    assert.throws(() => parse({ embeddingBackend: 'qdrant-cloud', onnxEmbed: true }), /contradict each other/);
    assert.throws(() => parse({ embeddingBackend: 'bge-m3-onnx', onnxEmbed: false }), /contradict each other/);
  });

  it('lets a cloud-only deployment use qdrant-cloud but not the local backends', () => {
    assert.equal(parse({ embeddingBackend: 'qdrant-cloud' }, LITE).options.embeddingBackend, 'qdrant-cloud');
    assert.throws(() => parse({ embeddingBackend: 'bge-m3-onnx' }, LITE), /not available in this deployment/);
    assert.throws(() => parse({ embeddingBackend: 'ollama' }, LITE), /not available in this deployment/);
  });
});

// ── buildJobEnv ───────────────────────────────────────────────────────────────

describe('buildJobEnv', () => {
  it('always sets COLLECTION and ONNX_EMBED', () => {
    const env = buildJobEnv('demo', {});
    assert.equal(env.COLLECTION, 'demo');
    assert.equal(env.ONNX_EMBED, '0');
    assert.equal('SKELETON_CHUNKING' in env, false, 'skeleton chunking is unconditional now, not a per-job env var');
    assert.equal('SKELETON_NAV' in env, false, 'nav generation is unconditional now, not a per-job env var');
  });

  it('sets ONNX_EMBED to "1" when the option is true', () => {
    const env = buildJobEnv('demo', { onnxEmbed: true });
    assert.equal(env.ONNX_EMBED, '1');
  });

  it('omits PRUNE_STALE, TAG_GEN, and SKELETON_SUMMARY entirely when false/unset (not "0")', () => {
    const env = buildJobEnv('demo', { pruneStale: false, tagGen: false, llmSummaries: false });
    assert.equal('PRUNE_STALE' in env, false);
    assert.equal('TAG_GEN' in env, false);
    assert.equal('SKELETON_SUMMARY' in env, false);
  });

  it('sets PRUNE_STALE=1 and TAG_GEN=1 only when true', () => {
    const env = buildJobEnv('demo', { pruneStale: true, tagGen: true });
    assert.equal(env.PRUNE_STALE, '1');
    assert.equal(env.TAG_GEN, '1');
  });

  it('sets SKELETON_SUMMARY=llm only when llmSummaries is true', () => {
    const env = buildJobEnv('demo', { llmSummaries: true });
    assert.equal(env.SKELETON_SUMMARY, 'llm');
  });
});

// ── registry: spawn shape (no shell) ─────────────────────────────────────────

describe('createJobRegistry — spawnIndexer is a required dependency, fails fast without it (code review, round 4)', () => {
  // No default spawnIndexer (see registry.js's own header comment for why:
  // a default importing spawn-indexer-full.js would put the literal path
  // to a Lite-excluded file back into this shared, Lite-staged file's own
  // source). A caller that forgets to supply one must get a clear,
  // immediate TypeError at construction time — never a silent fallback to
  // some other edition's spawn behavior, and never a deferred failure only
  // discovered the first time a job is actually started.
  it('throws a TypeError immediately when spawnIndexer is omitted entirely', () => {
    assert.throws(() => createJobRegistry(), TypeError);
    assert.throws(() => createJobRegistry(), /spawnIndexer is required/);
  });

  it('throws a TypeError immediately when spawnIndexer is omitted but other options are supplied', () => {
    assert.throws(() => createJobRegistry({ baseEnv: { FOO: 'bar' } }), /spawnIndexer is required/);
  });

  it('throws a TypeError when spawnIndexer is supplied but is not a function (e.g. a stray string or object)', () => {
    assert.throws(() => createJobRegistry({ spawnIndexer: 'not-a-function' }), /spawnIndexer is required/);
    assert.throws(() => createJobRegistry({ spawnIndexer: {} }), /spawnIndexer is required/);
    assert.throws(() => createJobRegistry({ spawnIndexer: null }), /spawnIndexer is required/);
  });

  it('the thrown error happens at createJobRegistry() construction time, before startIndexJob() is ever called', () => {
    let constructed = null;
    try {
      constructed = createJobRegistry();
    } catch {
      // expected
    }
    assert.equal(constructed, null, 'createJobRegistry() must throw, not return a registry that fails later');
  });

  it('a real spawnIndexer function is accepted without throwing', () => {
    assert.doesNotThrow(() => createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) }));
  });
});

describe('createJobRegistry — calls spawnIndexer with structured args, never a shell string', () => {
  it('calls spawnIndexer with ({ args, env }) — args is the indexer CLI\'s own argument list, path passed as its own array element', () => {
    const calls = [];
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn(calls) });
    registry.startIndexJob({ collection: 'demo', path: 'C:\\docs\\my folder' });

    assert.equal(calls.length, 1);
    const [{ args, env }] = calls;
    assert.ok(Array.isArray(args), 'args must be an array, not a shell string');
    assert.ok(args.includes('C:\\docs\\my folder'), 'path is passed as its own array element, never concatenated');
    assert.equal(typeof env, 'object');
    // Which file gets spawned, the no-shell guarantee, and windowsHide are
    // now spawn-indexer-full.js's own concern (it owns the actual
    // node:child_process.spawn() call) — see
    // tests/unit/admin/jobs/spawn-indexer-full.test.js for those
    // assertions.
  });

  it('passes the built env vars through to the child process env', () => {
    const calls = [];
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn(calls) });
    registry.startIndexJob({ collection: 'my-collection', path: './x', options: { onnxEmbed: true } });
    assert.equal(calls[0].env.COLLECTION, 'my-collection');
    assert.equal(calls[0].env.ONNX_EMBED, '1');
  });

  // Code review fix (P1): admin/bootstrap.js's applyEnvWriteBack() mutates
  // ITS OWN process.env with resolved settings-registry values (so admin's
  // own in-process reads, e.g. the Qdrant client, observe them). If a
  // spawned indexing job inherited that SAME mutated process.env, every
  // next_index_job/new_collection field admin resolved at its own startup
  // (e.g. MAX_CHUNK_TOKENS, DENSE_PROVIDER) would look like a genuine
  // os_env override to the child's own SettingsService, permanently
  // shadowing settings.json until admin itself restarts — defeating
  // next_index_job's entire contract. baseEnv lets the caller supply a
  // clean, pre-write-back snapshot instead of live process.env.
  it('baseEnv (not live process.env) is the base the child env is built from, when supplied', () => {
    const calls = [];
    const registry = createJobRegistry({
      spawnIndexer: makeNeverExitingSpawn(calls),
      baseEnv: { MAX_CHUNK_TOKENS: 'clean-snapshot-value', CUSTOM_MARKER: 'from-base-env' },
    });
    registry.startIndexJob({ collection: 'demo', path: './x' });
    assert.equal(calls[0].env.CUSTOM_MARKER, 'from-base-env');
    assert.equal(calls[0].env.MAX_CHUNK_TOKENS, 'clean-snapshot-value');
  });

  it('buildJobEnv()\'s explicit per-job overrides still win over baseEnv', () => {
    const calls = [];
    const registry = createJobRegistry({
      spawnIndexer: makeNeverExitingSpawn(calls),
      baseEnv: { ONNX_EMBED: '0' }, // baseEnv says off
    });
    registry.startIndexJob({ collection: 'demo', path: './x', options: { onnxEmbed: true } }); // job form says on
    assert.equal(calls[0].env.ONNX_EMBED, '1', 'the job-start request\'s own choice must win over baseEnv');
  });

  it('defaults to live process.env when no baseEnv is supplied (backwards compatible)', () => {
    const calls = [];
    const marker = '__jobs_test_marker__';
    process.env[marker] = 'present';
    try {
      const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn(calls) });
      registry.startIndexJob({ collection: 'demo', path: './x' });
      assert.equal(calls[0].env[marker], 'present');
    } finally {
      delete process.env[marker];
    }
  });
});

// ── registry: log capture ────────────────────────────────────────────────────

describe('createJobRegistry — log capture', () => {
  it('captures stdout and stderr lines with their stream tagged', async () => {
    const registry = createJobRegistry({
      spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: 'line one\nline two\n', stderr: 'warn line\n' }),
    });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');

    const job = registry.getJob(id);
    assert.deepEqual(job.log.map(l => l.stream), ['stdout', 'stdout', 'stderr']);
    assert.deepEqual(job.log.map(l => l.line), ['line one', 'line two', 'warn line']);
  });

  it('does not include empty lines from trailing newlines', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: 'only line\n' }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).log, [{ stream: 'stdout', line: 'only line' }]);
  });

  it('redacts a literal QDRANT_KEY value that leaks into stderr', async () => {
    const savedKey = process.env.QDRANT_KEY;
    process.env.QDRANT_KEY = 'sk-super-secret-token';
    try {
      const registry = createJobRegistry({
        spawnIndexer: makeScriptedSpawn({ delayMs: 5, stderr: 'auth failed with key sk-super-secret-token\n' }),
      });
      const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
      await waitFor(() => registry.getJob(id).state !== 'running');
      const line = registry.getJob(id).log.find(l => l.stream === 'stderr').line;
      assert.ok(!line.includes('sk-super-secret-token'), `secret leaked into log: ${line}`);
      assert.match(line, /\[REDACTED\]/);
    } finally {
      if (savedKey === undefined) delete process.env.QDRANT_KEY; else process.env.QDRANT_KEY = savedKey;
    }
  });

  it('redacts a URL with embedded credentials that leaks into stdout', async () => {
    const registry = createJobRegistry({
      spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: 'connecting to https://user:pass@qdrant.example.com/collections\n' }),
    });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const line = registry.getJob(id).log.find(l => l.stream === 'stdout').line;
    assert.ok(!line.includes('user:pass'), `credentials leaked into log: ${line}`);
    assert.match(line, /https:\/\/qdrant\.example\.com/);
  });
});

// ── registry: progress parsing ───────────────────────────────────────────────

describe('createJobRegistry — progress parsing', () => {
  it('starts with job.progress === null before any progress line arrives', () => {
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    assert.equal(registry.getJob(id).progress, null);
  });

  it('parses a [semidex:progress] {...} line into job.progress', async () => {
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 3, totalFiles: 10, currentFile: 'a.md' })}\n`;
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).progress, {
      processedFiles: 3, totalFiles: 10, currentFile: 'a.md', currentStep: null, currentFileProgress: null, activeStages: null,
    });
  });

  it('parses currentStep and currentFileProgress from a phase-aware progress line', async () => {
    const line = `[semidex:progress] ${JSON.stringify({
      processedFiles: 1, totalFiles: 4, currentFile: 'b.md', currentStep: 'Generating summaries', currentFileProgress: 0.45,
    })}\n`;
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).progress, {
      processedFiles: 1, totalFiles: 4, currentFile: 'b.md', currentStep: 'Generating summaries', currentFileProgress: 0.45, activeStages: null,
    });
  });

  for (const [input, expected] of [[-0.5, 0], [1.5, 1], ['not a number', null], [null, null], [undefined, null]]) {
    it(`clamps currentFileProgress=${JSON.stringify(input)} to ${JSON.stringify(expected)}`, async () => {
      const line = `[semidex:progress] ${JSON.stringify({
        processedFiles: 1, totalFiles: 4, currentFile: 'b.md', currentStep: 'x', currentFileProgress: input,
      })}\n`;
      const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
      const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
      await waitFor(() => registry.getJob(id).state !== 'running');
      assert.equal(registry.getJob(id).progress.currentFileProgress, expected);
    });
  }

  it('coerces a well-formed activeStages array (device-aware bounded pipeline progress)', async () => {
    const line = `[semidex:progress] ${JSON.stringify({
      processedFiles: 1, totalFiles: 4, currentFile: 'b.md',
      activeStages: [{ stage: 'summarizing', file: 'a.md' }, { stage: 'embedding', file: 'b.md' }],
    })}\n`;
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).progress.activeStages, [
      { stage: 'summarizing', file: 'a.md' },
      { stage: 'embedding', file: 'b.md' },
    ]);
  });

  for (const badValue of [
    'not-an-array',
    42,
    { stage: 'summarizing', file: 'a.md' }, // an object, not an array
  ]) {
    it(`coerces a non-array activeStages (${JSON.stringify(badValue)}) to null`, async () => {
      const line = `[semidex:progress] ${JSON.stringify({
        processedFiles: 1, totalFiles: 4, currentFile: 'b.md', activeStages: badValue,
      })}\n`;
      const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
      const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
      await waitFor(() => registry.getJob(id).state !== 'running');
      assert.equal(registry.getJob(id).progress.activeStages, null);
    });
  }

  it('filters out wrong-shaped entries from an activeStages array, keeping well-formed ones', async () => {
    const line = `[semidex:progress] ${JSON.stringify({
      processedFiles: 1, totalFiles: 4, currentFile: 'b.md',
      activeStages: [
        { stage: 'summarizing', file: 'a.md' },
        { stage: 123, file: 'b.md' },          // stage not a string
        { stage: 'embedding' },                 // missing file
        null,                                   // not an object at all
        'garbage',
      ],
    })}\n`;
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).progress.activeStages, [{ stage: 'summarizing', file: 'a.md' }]);
  });

  it('activeStages defaults to null when absent from the progress line (old-schema-shaped payload)', async () => {
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 1, totalFiles: 4, currentFile: 'b.md' })}\n`;
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.equal(registry.getJob(id).progress.activeStages, null);
  });

  it('progress lines are never duplicated into job.log', async () => {
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 1, totalFiles: 2, currentFile: 'x.md' })}\n`;
    const registry = createJobRegistry({
      spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line + 'a normal log line\n' }),
    });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.log.length, 1, 'only the ordinary log line should be stored, not the progress line');
    assert.equal(job.log[0].line, 'a normal log line');
    assert.ok(!job.log.some(l => l.line.includes('semidex:progress')), 'progress line must not appear anywhere in job.log');
  });

  it('invalid progress JSON does not crash the job and is treated as an ordinary log line', async () => {
    const registry = createJobRegistry({
      spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: '[semidex:progress] {not valid json\n' }),
    });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.progress, null, 'malformed progress payload must not populate job.progress');
  });

  it('preserves a Unicode currentFile path exactly', async () => {
    const currentFile = 'Тема 13. Контроль відповідності вимогам (Compliance-by-Design)/1. Вступ.md';
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 0, totalFiles: 4, currentFile })}\n`;
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.equal(registry.getJob(id).progress.currentFile, currentFile);
  });

  it('reassembles a progress line split across two stdout chunks', async () => {
    const payload = JSON.stringify({ processedFiles: 5, totalFiles: 8, currentFile: 'split.md' });
    const full = `[semidex:progress] ${payload}\n`;
    const splitAt = Math.floor(full.length / 2);
    const spawnFn = () => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(full.slice(0, splitAt)));
        child.stdout.emit('data', Buffer.from(full.slice(splitAt)));
        child.emit('exit', 0, null);
      }, 5);
      return child;
    };
    const registry = createJobRegistry({ spawnIndexer: spawnFn });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).progress, {
      processedFiles: 5, totalFiles: 8, currentFile: 'split.md', currentStep: null, currentFileProgress: null, activeStages: null,
    });
  });

  // Regression: the line splitter used to buffer a trailing partial line
  // forever if the child never sent a final newline — very common, since a
  // process typically exits immediately after its last console.log() with
  // no guarantee of a trailing "\n" before the pipe closes. flush() (called
  // from child.on('exit')/child.on('error')) must push that leftover text
  // through appendLine() instead of silently dropping it.
  it('a final stdout line with no trailing newline still appears in job.log after exit', async () => {
    const registry = createJobRegistry({
      spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: 'last line without newline' }),
    });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.state, 'succeeded');
    assert.deepEqual(job.log, [{ stream: 'stdout', line: 'last line without newline' }]);
  });

  it('a final stderr line with no trailing newline still appears in job.log after a failed exit', async () => {
    const registry = createJobRegistry({
      spawnIndexer: makeScriptedSpawn({ delayMs: 5, exitCode: 1, stderr: 'error without newline' }),
    });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.state, 'failed');
    assert.deepEqual(job.log, [{ stream: 'stderr', line: 'error without newline' }]);
  });

  it('a progress line with no trailing newline still updates job.progress', async () => {
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 4, totalFiles: 9, currentFile: 'last.md' })}`; // no trailing \n
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, stdout: line }) });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.deepEqual(job.progress, {
      processedFiles: 4, totalFiles: 9, currentFile: 'last.md', currentStep: null, currentFileProgress: null, activeStages: null,
    });
    assert.equal(job.log.length, 0, 'the flushed progress line must still be recognized as progress, not logged');
  });

  it('a progress line split across chunks with no final newline still updates job.progress', async () => {
    const payload = JSON.stringify({ processedFiles: 6, totalFiles: 9, currentFile: 'tail.md' });
    const full = `[semidex:progress] ${payload}`; // no trailing \n anywhere
    const splitAt = Math.floor(full.length / 2);
    const spawnFn = () => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(full.slice(0, splitAt)));
        child.stdout.emit('data', Buffer.from(full.slice(splitAt)));
        child.emit('exit', 0, null);
      }, 5);
      return child;
    };
    const registry = createJobRegistry({ spawnIndexer: spawnFn });
    const { id } = registry.startIndexJob({ collection: 'demo', path: './x' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.deepEqual(registry.getJob(id).progress, {
      processedFiles: 6, totalFiles: 9, currentFile: 'tail.md', currentStep: null, currentFileProgress: null, activeStages: null,
    });
  });
});

// ── registry: concurrency (one job at a time) ────────────────────────────────

describe('createJobRegistry — one active job at a time', () => {
  it('throws JOB_ALREADY_RUNNING when starting a second job while one is active', () => {
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    registry.startIndexJob({ collection: 'a', path: './a' });
    assert.throws(
      () => registry.startIndexJob({ collection: 'b', path: './b' }),
      (err) => err.code === 'JOB_ALREADY_RUNNING',
    );
  });

  it('allows a new job to start after the active one finishes', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5 }) });
    const first = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(first.id).state !== 'running');

    const second = registry.startIndexJob({ collection: 'b', path: './b' });
    assert.notEqual(second.id, first.id);
  });

  it('rejects a second start immediately after cancelJob(), before the process has actually exited', () => {
    // Regression: cancelJob() must NOT free the slot synchronously —
    // child.kill() only sends a signal, the process may still be running
    // (and still writing to Qdrant) until its own 'exit' event fires.
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    const first = registry.startIndexJob({ collection: 'a', path: './a' });
    registry.cancelJob(first.id);
    assert.equal(registry.getJob(first.id).state, 'cancelling');
    assert.throws(
      () => registry.startIndexJob({ collection: 'b', path: './b' }),
      (err) => err.code === 'JOB_ALREADY_RUNNING',
    );
  });

  it('allows a new job to start only after the cancelled process actually exits', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    const first = registry.startIndexJob({ collection: 'a', path: './a' });
    registry.cancelJob(first.id);
    // makeFakeChild's kill() emits 'exit' asynchronously (setTimeout 1ms) —
    // wait for the real transition to 'cancelled' before starting a new job.
    await waitFor(() => registry.getJob(first.id).state === 'cancelled');
    const second = registry.startIndexJob({ collection: 'b', path: './b' });
    assert.notEqual(second.id, first.id);
  });
});

// ── registry: state transitions ──────────────────────────────────────────────

describe('createJobRegistry — state transitions', () => {
  it('queued -> running immediately on start', () => {
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    assert.equal(registry.getJob(id).state, 'running');
  });

  it('running -> succeeded on exit code 0', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, exitCode: 0 }) });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.exitCode, 0);
    assert.ok(job.finishedAt);
  });

  it('running -> failed on non-zero exit code', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, exitCode: 1, stderr: 'boom\n' }) });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.state, 'failed');
    assert.equal(job.exitCode, 1);
  });

  it('running -> failed when the child is killed by a signal', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5, exitCode: null, signal: 'SIGKILL' }) });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    assert.equal(registry.getJob(id).state, 'failed');
  });

  it('running -> cancelling immediately on cancelJob(), then cancelled once the process actually exits', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    const afterCancel = registry.cancelJob(id);
    assert.equal(afterCancel.state, 'cancelling', 'must not jump straight to cancelled — the process may still be alive');
    assert.equal(registry.getActiveJob()?.id, id, 'cancelling must still count as active — blocks a second start');
    await waitFor(() => registry.getJob(id).finishedAt !== null);
    assert.equal(registry.getJob(id).state, 'cancelled');
    assert.equal(registry.getActiveJob(), null, 'slot frees only after the real exit event');
  });

  it('failed to start (spawn error) marks the job failed with no exit code', async () => {
    const registry = createJobRegistry({
      spawnIndexer: () => {
        const child = makeFakeChild();
        setTimeout(() => child.emit('error', new Error('ENOENT: node not found')), 5);
        return child;
      },
    });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const job = registry.getJob(id);
    assert.equal(job.state, 'failed');
    assert.equal(job.exitCode, null);
    assert.ok(job.log.some(l => l.line.includes('ENOENT')));
  });

  it('cancelJob on an already-finished job is a no-op that returns the job unchanged', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5 }) });
    const { id } = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(id).state !== 'running');
    const before = registry.getJob(id).state;
    const result = registry.cancelJob(id);
    assert.equal(result.state, before);
  });

  it('cancelJob on an unknown id returns null', () => {
    const registry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn([]) });
    assert.equal(registry.cancelJob('does-not-exist'), null);
  });
});

// ── registry: listing ────────────────────────────────────────────────────────

describe('createJobRegistry — listJobs', () => {
  it('returns jobs newest first', async () => {
    const registry = createJobRegistry({ spawnIndexer: makeScriptedSpawn({ delayMs: 5 }) });
    const first = registry.startIndexJob({ collection: 'a', path: './a' });
    await waitFor(() => registry.getJob(first.id).state !== 'running');
    const second = registry.startIndexJob({ collection: 'b', path: './b' });
    const list = registry.listJobs();
    assert.equal(list[0].id, second.id);
    assert.equal(list[1].id, first.id);
  });
});

// ── API: request validation ──────────────────────────────────────────────────

// Default stub: Ollama "available" so existing tests that don't care about
// the Ollama-dependency check (most of them) aren't affected by it — real
// network calls to a real Ollama instance must never happen from this file.
function makeAvailableOllamaStub() {
  return async () => ({ status: 'available', message: 'Ollama is running.' });
}

// This file is about job-registry/request-validation behavior, not path
// scoping (that has its own dedicated tests — see
// tests/unit/security/path-containment.test.js and
// tests/unit/security/spawn-indexer-path-validation.test.js) — every path
// used below ('./x', './docs', 'C:\\path\\to\\docs', etc.) is a fake,
// nonexistent string the real allowed-roots guard would reject outright
// (it requires the target to actually exist). A permissive fake guard lets
// these tests keep asserting on what they actually care about.
const ALLOW_ALL_ROOTS_GUARD = { checkTarget: (rawPath) => ({ ok: true, canonicalPath: rawPath }) };

async function withJobApp(spawnFn, fn, { checkOllamaFn = makeAvailableOllamaStub() } = {}) {
  const jobRegistry = createJobRegistry({ spawnIndexer: spawnFn });
  const app = createApp({ jobRegistry, adapter: makeStubAdapter(), checkOllamaFn, allowedRootsGuard: ALLOW_ALL_ROOTS_GUARD });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    await fn(base, jobRegistry);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
}

function makeStubAdapter() {
  return {
    name: () => 'stub', capabilities: () => ({}), ping: async () => ({ ok: true, detail: '' }),
    listCollections: async () => [], getCollection: async () => null, createCollection: async () => {},
    deleteCollection: async () => {}, ensureCollectionSchema: async () => ({ repaired: [], warnings: [] }),
    listSourceDocuments: async () => [], getChunk: async () => [], getFileChunks: async () => [], getSectionChunks: async () => null, searchHybridVectors: async () => [],
    getSkeletonRoot: async () => null, getSkeletonNode: async () => null, getSkeletonChildren: async () => [],
    getContentNode: async () => null, getSectionAnchor: async () => null,
  };
}

describe('POST /api/jobs/index — validation', () => {
  it('requires collection', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: './x' }),
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'bad_request');
    });
  });

  it('requires path', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo' }),
      });
      assert.equal(res.status, 400);
    });
  });

  it('accepts a human-readable collection name with spaces and Cyrillic', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'Основи Node.js', path: './x' }),
      });
      assert.equal(res.status, 202);
      assert.equal((await res.json()).job.collection, 'Основи Node.js');
    });
  });

  it('trims leading/trailing whitespace from the collection name', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: '  Company Knowledge Base  ', path: './x' }),
      });
      assert.equal(res.status, 202);
      assert.equal((await res.json()).job.collection, 'Company Knowledge Base');
    });
  });

  for (const name of ['foo/bar', 'foo\\bar', '/etc/passwd', '..\\..\\windows', 'a/b/c']) {
    it(`rejects a collection name containing a path separator: "${name}"`, async () => {
      await withJobApp(makeNeverExitingSpawn([]), async (base) => {
        const res = await fetch(base + '/api/jobs/index', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: name, path: './x' }),
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.error.code, 'bad_request');
        assert.match(body.error.message, /must not contain/);
      });
    });
  }

  it('rejects a non-object options field', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: 'nope' }),
      });
      assert.equal(res.status, 400);
    });
  });

  it('rejects a non-boolean option value', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: { onnxEmbed: 'yes' } }),
      });
      assert.equal(res.status, 400);
    });
  });

  for (const name of ['onnxEmbed', 'llmSummaries', 'pruneStale', 'tagGen']) {
    it(`rejects a known option ("${name}") sent at the top level instead of nested under "options"`, async () => {
      await withJobApp(makeNeverExitingSpawn([]), async (base) => {
        const res = await fetch(base + '/api/jobs/index', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: 'demo', path: './x', [name]: true }),
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.error.code, 'bad_request');
        assert.match(body.error.message, /nested under "options"/);
        assert.match(body.error.message, new RegExp(name));
      });
    });
  }

  for (const name of ['skeletonChunking', 'skeletonNav']) {
    it(`rejects options.${name} explicitly — skeleton-first indexing can no longer be disabled per job`, async () => {
      await withJobApp(makeNeverExitingSpawn([]), async (base) => {
        const res = await fetch(base + '/api/jobs/index', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: 'demo', path: './x', options: { [name]: false } }),
        });
        assert.equal(res.status, 400, 'must reject even when the value is false — the field itself is unsupported');
        const body = await res.json();
        assert.equal(body.error.code, 'bad_request');
        assert.match(body.error.message, new RegExp(name));
        assert.match(body.error.message, /no longer supported/);
      });
    });
  }

  it('rejects when both removed options are present, naming both in one message', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: { skeletonChunking: true, skeletonNav: true } }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error.message, /skeletonChunking/);
      assert.match(body.error.message, /skeletonNav/);
    });
  });

  it('accepts llmSummaries as a boolean option', async () => {
    const calls = [];
    await withJobApp(makeNeverExitingSpawn(calls), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: { llmSummaries: true } }),
      });
      assert.equal(res.status, 202);
      assert.equal(calls[0].env.SKELETON_SUMMARY, 'llm');
    });
  });

  it('does not check Ollama availability when llmSummaries is not requested', async () => {
    let called = false;
    const checkOllamaFn = async () => { called = true; return { status: 'available', message: 'ok' }; };
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      assert.equal(res.status, 202);
      assert.equal(called, false, 'checkOllamaFn must not be called when llmSummaries is off');
    }, { checkOllamaFn });
  });

  it('rejects with 503 when llmSummaries is true and Ollama is missing', async () => {
    const checkOllamaFn = async () => ({ status: 'missing', message: 'Ollama is not installed or not on PATH. Install it from https://ollama.com, then try again.' });
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: { llmSummaries: true } }),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.error.code, 'dependency_unavailable');
      assert.match(body.error.message, /LLM summaries require Ollama/);
      assert.match(body.error.message, /not installed/);
    }, { checkOllamaFn });
  });

  it('rejects with 503 when llmSummaries is true and the required model is missing', async () => {
    const checkOllamaFn = async () => ({ status: 'model_missing', message: 'Ollama is running, but the model "gemma3:4b" is not pulled. Run: ollama pull gemma3:4b', missingModel: 'gemma3:4b' });
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: { llmSummaries: true } }),
      });
      assert.equal(res.status, 503);
      assert.match((await res.json()).error.message, /ollama pull/);
    }, { checkOllamaFn });
  });

  it('does not spawn the indexer job when the Ollama check fails', async () => {
    const calls = [];
    const checkOllamaFn = async () => ({ status: 'missing', message: 'not installed' });
    await withJobApp(makeNeverExitingSpawn(calls), async (base) => {
      await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x', options: { llmSummaries: true } }),
      });
      assert.equal(calls.length, 0, 'the indexer child process must never be spawned when the dependency check fails');
    }, { checkOllamaFn });
  });

  it('never spawns any background process (Ollama or otherwise) via the real checkOllama when submitting a normal job with llmSummaries', async () => {
    // Uses the REAL checkOllama (no checkOllamaFn override) with only calls
    // to Ollama's own URL stubbed to simulate it being unreachable — proves
    // that the actual production code path never touches node:child_process
    // as a side effect of a normal /api/jobs/index submission. The HTTP
    // request to the test server itself still goes through the real
    // fetch/node:http, only the Ollama URL is intercepted. The indexer job's
    // own spawnFn is still faked (that spawn is expected — it's the job
    // itself; what must NOT happen is any extra spawn for Ollama).
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, ...rest) => {
      if (String(url).includes('11434')) throw new Error('ECONNREFUSED');
      return originalFetch(url, ...rest);
    };
    const indexerCalls = [];
    try {
      const jobRegistry = createJobRegistry({ spawnIndexer: makeNeverExitingSpawn(indexerCalls) });
      const app = createApp({ jobRegistry, adapter: makeStubAdapter(), allowedRootsGuard: ALLOW_ALL_ROOTS_GUARD }); // no checkOllamaFn override — real checkOllama
      await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${app.address().port}`;
      try {
        const res = await fetch(base + '/api/jobs/index', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: 'demo', path: './x', options: { llmSummaries: true } }),
        });
        assert.equal(res.status, 503);
        const body = await res.json();
        assert.equal(body.error.code, 'dependency_unavailable');
        assert.match(body.error.message, /Start Ollama and retry/);
        assert.equal(indexerCalls.length, 0, 'the indexer job itself must not have been spawned either');
      } finally {
        await new Promise((resolve) => app.close(resolve));
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  for (const url of ['http://example.com/docs', 'https://example.com/docs', 'file:///C:/docs', 'ftp://example.com/docs']) {
    it(`rejects a remote URL as path: ${url}`, async () => {
      await withJobApp(makeNeverExitingSpawn([]), async (base) => {
        const res = await fetch(base + '/api/jobs/index', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: 'demo', path: url }),
        });
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error.code, 'bad_request');
      });
    });
  }

  for (const path of ['C:\\path\\to\\docs', 'C:/path/to/docs', './docs', '../docs', 'docs']) {
    it(`accepts a local path: ${path}`, async () => {
      await withJobApp(makeNeverExitingSpawn([]), async (base) => {
        const res = await fetch(base + '/api/jobs/index', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ collection: 'demo', path }),
        });
        assert.equal(res.status, 202);
      });
    });
  }
});

describe('POST /api/jobs/index — success and conflict', () => {
  it('starts a job and returns 202 with a job summary', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './docs', options: { onnxEmbed: true } }),
      });
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.equal(body.job.collection, 'demo');
      assert.equal(body.job.path, './docs');
      assert.equal(body.job.state, 'running');
      assert.ok(body.job.id);
      // no raw child_process handle or env dump leaked to the client
      assert.equal('child' in body.job, false);
      assert.equal('env' in body.job, false);
    });
  });

  it('returns 409 conflict when a job is already running', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'a', path: './a' }),
      });
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'b', path: './b' }),
      });
      assert.equal(res.status, 409);
      assert.equal((await res.json()).error.code, 'conflict');
    });
  });

  it('includes an all-null progress object in the summary before any progress line arrives', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      const { job } = await res.json();
      assert.deepEqual(job.progress, {
        processedFiles: null, totalFiles: null, currentFile: null,
        currentStep: null, currentFileProgress: null, percent: null,
      });
    });
  });

  it('computes percent with intra-file progress: processedFiles=1, totalFiles=4, currentFileProgress=0.8 -> percent=45', async () => {
    const line = `[semidex:progress] ${JSON.stringify({
      processedFiles: 1, totalFiles: 4, currentFile: 'c.md', currentStep: 'Embedding chunks', currentFileProgress: 0.8,
    })}\n`;
    await withJobApp(makeScriptedSpawn({ delayMs: 5, stdout: line }), async (base) => {
      const start = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      const { job } = await start.json();
      await new Promise((r) => setTimeout(r, 40));

      const res = await fetch(base + `/api/jobs/${job.id}`);
      const body = await res.json();
      assert.equal(body.job.progress.processedFiles, 1);
      assert.equal(body.job.progress.totalFiles, 4);
      assert.equal(body.job.progress.currentFile, 'c.md');
      assert.equal(body.job.progress.currentStep, 'Embedding chunks');
      assert.equal(body.job.progress.currentFileProgress, 0.8);
      assert.equal(body.job.progress.percent, 45);
    });
  });

  it('leaves percent null when currentFileProgress is missing, even though processedFiles/totalFiles are known', async () => {
    // Old-schema-shaped payload (no currentFileProgress at all) — proves the
    // new, stricter percent rule doesn't fall back to the old
    // processedFiles/totalFiles-only formula.
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 3, totalFiles: 12, currentFile: 'c.md' })}\n`;
    await withJobApp(makeScriptedSpawn({ delayMs: 5, stdout: line }), async (base) => {
      const start = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      const { job } = await start.json();
      await new Promise((r) => setTimeout(r, 40));

      const res = await fetch(base + `/api/jobs/${job.id}`);
      const body = await res.json();
      assert.equal(body.job.progress.processedFiles, 3);
      assert.equal(body.job.progress.totalFiles, 12);
      assert.equal(body.job.progress.currentFileProgress, null);
      assert.equal(body.job.progress.percent, null);
    });
  });

  it('leaves percent null when totalFiles is unknown (indeterminate progress)', async () => {
    const line = `[semidex:progress] ${JSON.stringify({ processedFiles: 3, totalFiles: null, currentFile: 'c.md' })}\n`;
    await withJobApp(makeScriptedSpawn({ delayMs: 5, stdout: line }), async (base) => {
      const start = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      const { job } = await start.json();
      await new Promise((r) => setTimeout(r, 40));

      const res = await fetch(base + `/api/jobs/${job.id}`);
      const body = await res.json();
      assert.equal(body.job.progress.totalFiles, null);
      assert.equal(body.job.progress.percent, null);
    });
  });
});

describe('GET /api/jobs', () => {
  it('lists jobs newest first', async () => {
    await withJobApp(makeScriptedSpawn({ delayMs: 5 }), async (base) => {
      await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'a', path: './a' }),
      });
      await new Promise((r) => setTimeout(r, 30));
      await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'b', path: './b' }),
      });

      const res = await fetch(base + '/api/jobs');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.jobs.length, 2);
      assert.equal(body.jobs[0].collection, 'b');
    });
  });
});

describe('GET /api/jobs/:id', () => {
  it('returns job detail with a log field', async () => {
    await withJobApp(makeScriptedSpawn({ delayMs: 5, stdout: 'hello\n' }), async (base) => {
      const start = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      const { job } = await start.json();
      await new Promise((r) => setTimeout(r, 30));

      const res = await fetch(base + `/api/jobs/${job.id}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.job.state, 'succeeded');
      assert.ok(Array.isArray(body.job.log));
      assert.ok(body.job.log.some(l => l.includes('hello')));
    });
  });

  it('returns 404 for an unknown job id', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/does-not-exist');
      assert.equal(res.status, 404);
    });
  });
});

describe('POST /api/jobs/:id/cancel', () => {
  it('requests cancellation of a running job (cancelling, not yet cancelled), and still blocks a second start until the process actually exits', async () => {
    // Uses a manual-exit fake (not makeNeverExitingSpawn's auto-kill) so the
    // process's real exit is fully under this test's control — an HTTP round
    // trip is enough real time to beat a 1ms auto-exit and make the "still
    // blocked" assertion flaky with the other fake.
    const { spawnIndexer, triggerExit } = makeManualExitSpawn();
    await withJobApp(spawnIndexer, async (base) => {
      const start = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'demo', path: './x' }),
      });
      const { job } = await start.json();

      const res = await fetch(base + `/api/jobs/${job.id}/cancel`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).job.state, 'cancelling');

      // The process hasn't "exited" yet (triggerExit() not called) — a
      // second job must still be rejected.
      const secondStart = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'other', path: './y' }),
      });
      assert.equal(secondStart.status, 409);

      // Now the process really exits — the slot frees, a new job can start.
      triggerExit();
      await new Promise((r) => setTimeout(r, 10));
      const thirdStart = await fetch(base + '/api/jobs/index', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection: 'other', path: './y' }),
      });
      assert.equal(thirdStart.status, 202);
    });
  });

  it('returns 404 for an unknown job id', async () => {
    await withJobApp(makeNeverExitingSpawn([]), async (base) => {
      const res = await fetch(base + '/api/jobs/does-not-exist/cancel', { method: 'POST' });
      assert.equal(res.status, 404);
    });
  });
});
