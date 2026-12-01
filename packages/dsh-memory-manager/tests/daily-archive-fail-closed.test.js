import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { archiveDailyMonths, setDeleteImplementation } from '../src/daily-archive.js';
import { deleteTrackedFile } from '../server.js';

async function snapshot(root) {
  const result = {};
  async function visit(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = path.join(prefix, entry.name);
      if (entry.isDirectory()) {
        result[name] = 'directory';
        await visit(path.join(dir, entry.name), name);
      } else {
        result[name] = (await readFile(path.join(dir, entry.name))).toString('base64');
      }
    }
  }
  await visit(root);
  return result;
}

test('archive export refuses before creating or changing any file', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'archive-refusal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, '2026-09-15.md');
  await writeFile(source, 'source bytes\n');
  await utimes(source, new Date('2026-09-15T00:00:00Z'), new Date('2026-09-15T00:00:00Z'));
  await mkdir(path.join(root, 'month'));
  await writeFile(path.join(root, 'month', '2026-09.md'), 'archive bytes\n');
  await writeFile(path.join(root, '.write-ledger.jsonl'), 'ledger bytes\n');
  const before = await snapshot(root);
  let deletes = 0;
  setDeleteImplementation(async () => { deletes++; });
  t.after(() => setDeleteImplementation(null));
  await assert.rejects(archiveDailyMonths(root, { today: '2026-11-13' }), { code: 'safe_delete_unavailable' });
  assert.equal(deletes, 0);
  assert.deepEqual(await snapshot(root), before);
});

test('tracked deletion refuses before an intent or filesystem change', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'delete-refusal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, '2026-09-15.md');
  await writeFile(source, 'source bytes\n');
  await writeFile(path.join(root, '.write-ledger.jsonl'), 'ledger bytes\n');
  const before = await snapshot(root);
  let events = 0;
  await assert.rejects(deleteTrackedFile(root, source, 'source bytes\n', {
    writeEvent: async () => { events++; return true; },
  }), { code: 'safe_delete_unavailable' });
  assert.equal(events, 0);
  assert.deepEqual(await snapshot(root), before);
});

test('archive export validates inputs and does not create a missing root', async (t) => {
  const parent = await mkdtemp(path.join(tmpdir(), 'archive-refusal-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'missing');
  await assert.rejects(archiveDailyMonths('', {}), TypeError);
  await assert.rejects(archiveDailyMonths(root, { today: 'invalid' }), TypeError);
  await assert.rejects(archiveDailyMonths(root, { today: '2026-11-13' }), { code: 'safe_delete_unavailable' });
  assert.deepEqual(await readdir(parent), []);
});
