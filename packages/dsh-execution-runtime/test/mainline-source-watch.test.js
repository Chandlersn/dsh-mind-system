import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startMainlineSourceWatch } from '../src/mainline-source-watch.js';

const manifest = 'packages/dsh-mind-system/build.manifest.json';
const src = 'packages/member/';
const config = { packageRoot: 'packages/dsh-mind-system', members: [{ package: 'member', dir: 'copy', exclude: [{ path: 'skip' }] }] };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mainline-source-watch-'));
  let watcher;
  t.after(async () => { await watcher?.close(); rmSync(root, { recursive: true, force: true }); });
  function write(path, text) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  write(manifest, JSON.stringify(config));
  write(src + 'one', 'original');
  return { root, write, start(callback) { watcher = startMainlineSourceWatch(root, callback, { debounceMs: 25 }); return watcher; } };
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for watcher');
    await delay(10);
  }
}

test('batches managed changes, prunes excluded trees, observes new directories and removals', async t => {
  const { root, write, start } = fixture(t);
  const batches = [];
  const watcher = start(paths => { batches.push(paths); });
  write(src + 'skip', 'excluded');
  write(src + 'nested/node_modules/lib/file', 'excluded');
  write(src + '.git/index', 'excluded');
  write('packages/unlisted/new', 'excluded');
  write(config.packageRoot + '/copy/file', 'output');
  await delay(150);
  assert.deepEqual(batches, []);
  write(src + 'nested/new', 'added');
  write(src + 'one', 'changed twice');
  write(src + 'one', 'changed again');
  await until(() => batches.length === 1);
  assert.deepEqual(batches[0], [src + 'nested/new', src + 'one']);
  renameSync(join(root, src, 'nested/new'), join(root, src, 'nested/moved'));
  unlinkSync(join(root, src, 'one'));
  await until(() => batches.length === 2);
  assert.deepEqual(batches[1], [src + 'nested/moved', src + 'nested/new', src + 'one']);
  assert.equal(watcher.snapshot().files, 1);
  assert.equal(watcher.snapshot().failures, 0);
});

test('survives removal of a watched subtree and reports loss of a required member', async t => {
  const { root, write, start } = fixture(t);
  write(src + 'sub/file', 'old');
  const batches = [];
  const watcher = start(paths => { batches.push(paths); });
  rmSync(join(root, src, 'sub'), { recursive: true });
  await until(() => batches.length === 1);
  assert.deepEqual(batches[0], [src + 'sub/file']);
  assert.equal(watcher.snapshot().status, 'watching');
  rmSync(join(root, src), { recursive: true });
  await until(() => watcher.snapshot().status === 'failed');
  assert.equal(watcher.snapshot().lastError.phase, 'watch');
  assert.equal(watcher.snapshot().directories, 0);
  assert.equal(watcher.snapshot().failures, 1);
});

test('queues edits during a callback, reports rejection and waits on close', async t => {
  const { write, start } = fixture(t);
  const batches = [];
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let running = 0;
  let peak = 0;
  const watcher = start(async paths => {
    peak = Math.max(peak, ++running);
    batches.push(paths);
    try { await gates[batches.length - 1].promise; } finally { running--; }
  });
  try {
    write(src + 'one', 'first');
    await until(() => batches.length === 1);
    write(src + 'two', 'second');
    await until(() => watcher.snapshot().pending === 1);
    gates[0].reject(new Error('rejected edit'));
    await until(() => batches.length === 2);
    assert.deepEqual(batches, [[src + 'one'], [src + 'two']]);
    assert.equal(peak, 1);
    assert.deepEqual(watcher.snapshot().lastError, { phase: 'callback', message: 'rejected edit', code: null });
    write(src + 'three', 'queued');
    await until(() => watcher.snapshot().pending === 1);
    let closed = false;
    const closing = watcher.close().then(() => { closed = true; });
    write(src + 'four', 'after close');
    await delay(100);
    assert.equal(closed, false);
    gates[1].resolve();
    await closing;
    await watcher.close();
    assert.equal(batches.length, 2);
    assert.equal(watcher.snapshot().directories, 0);
    assert.equal(watcher.snapshot().status, 'closed');
  } finally { gates.forEach(gate => gate.resolve()); }
});

test('does not retry a failed batch until another source edit arrives', async t => {
  const { write, start } = fixture(t);
  const watcher = start(() => { throw new Error('failed'); });
  write(src + 'one', 'broken');
  await until(() => watcher.snapshot().failures === 1);
  await delay(150);
  assert.equal(watcher.snapshot().batches, 1);
  write(src + 'one', 'next edit');
  await until(() => watcher.snapshot().failures === 2);
});

test('rejects incomplete manifests and missing source roots at startup', t => {
  const { write, start } = fixture(t);
  write(manifest, '{');
  assert.throws(() => start(() => {}), SyntaxError);
  write(manifest, JSON.stringify({ ...config, members: [...config.members, { package: 'missing' }] }));
  assert.throws(() => start(() => {}), { code: 'ENOENT' });
});
