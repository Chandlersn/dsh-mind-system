import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { archiveDayRenameFirst as primary } from '../src/daily-archive.js';

async function snapshot(root) {
  const items = {};
  async function visit(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = path.join(prefix, entry.name);
      if (entry.isDirectory()) {
        items[name] = 'directory';
        await visit(path.join(dir, entry.name), name);
      } else {
        items[name] = (await readFile(path.join(dir, entry.name))).toString('base64');
      }
    }
  }
  await visit(root);
  return items;
}

for (const [name, archive] of [['local', primary]]) {
  test(`${name}: rename-first refuses live and staged sources before any write`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'rename-refusal-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, '.stage', 'daily-archive'), { recursive: true });
    await mkdir(path.join(root, 'month'));
    await writeFile(path.join(root, '2026-10-07.md'), 'live bytes\n');
    await writeFile(path.join(root, '.stage', 'daily-archive', '2026-10-07.old.moved'), 'staged bytes\n');
    await writeFile(path.join(root, 'month', '2026-10.md'), 'archive bytes\n');
    await writeFile(path.join(root, '.write-ledger.jsonl'), 'ledger bytes\n');
    const before = await snapshot(root);
    const result = await archive(root, '2026-10-07');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'safe_delete_unavailable');
    assert.equal(result.code, 'safe_delete_unavailable');
    assert.deepEqual(await snapshot(root), before);
    await rm(path.join(root, '.stage'), { recursive: true });
    const withoutStage = await snapshot(root);
    assert.equal((await archive(root, '2026-10-07')).code, 'safe_delete_unavailable');
    assert.deepEqual(await snapshot(root), withoutStage);
  });

  test(`${name}: rename-first retains invalid argument results`, async () => {
    assert.equal((await archive('', '2026-10-07')).reason, 'invalid_root');
    assert.equal((await archive('unused', '../2026-10-07')).reason, 'invalid_date');
    assert.equal((await archive('unused', '2026-02-30')).reason, 'invalid_date');
  });
}
