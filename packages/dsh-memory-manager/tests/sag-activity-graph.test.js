import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordSagActivity, readSagActivity, summarizeSagActivity, sagActivityPath, writeSagActivityForTest } from '../src/sag-activity.js';
import { collectFacts, classifyEdges, collectRuntimeFacts } from '../src/graph-runtime.js';

const iso = (offsetMs = 0) => new Date(Date.now() - offsetMs).toISOString();

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sag-activity-'));
  t.after(async () => { await writeFile(join(dir, '.keep'), ''); });
  return dir;
}

test('a missing ledger reports missing, not zero dispatches', async (t) => {
  const root = await home(t);
  const read = readSagActivity(root);
  assert.equal(read.status, 'missing');
  assert.deepEqual(read.rows, []);
  const summary = summarizeSagActivity(root);
  assert.equal(summary.status, 'missing');
  assert.equal(summary.explicit, 0);
});

test('each observation is appended and read back with its source kept apart', async (t) => {
  const root = await home(t);
  assert.equal(recordSagActivity(root, { kind: 'dispatch', source: 'automatic', t: iso(), outcome: 'unknown' }), true);
  assert.equal(recordSagActivity(root, { kind: 'result', source: 'automatic', t: iso(), outcome: 'success' }), true);
  assert.equal(recordSagActivity(root, { kind: 'recall_join', source: 'automatic', t: iso(), outcome: 'success' }), true);
  assert.equal(recordSagActivity(root, { kind: 'dispatch', source: 'explicit', t: iso(), outcome: 'success' }), true);
  const read = readSagActivity(root);
  assert.equal(read.status, 'available');
  assert.equal(read.rows.length, 4);
  const summary = summarizeSagActivity(root);
  // Only dispatch rows count as searches; the result row describes the same call.
  assert.equal(summary.automatic, 1);
  assert.equal(summary.explicit, 1);
  assert.equal(summary.joined, 1);
  assert.equal(summary.recent, 4);
});

test('invalid rows are refused instead of being written', async (t) => {
  const root = await home(t);
  for (const row of [null, [], {}, { kind: 'bogus', source: 'automatic', t: iso() },
    { kind: 'dispatch', source: 'automatic', t: 'not-a-date', outcome: 'unknown' },
    { kind: 'dispatch', source: 'unknown-source', t: iso(), outcome: 'unknown' },
    { kind: 'dispatch', source: 'automatic', t: iso(), outcome: 'bogus' }]) {
    assert.equal(recordSagActivity(root, row), false, JSON.stringify(row));
  }
  assert.equal(readSagActivity(root).status, 'missing');
});

test('a corrupt line is skipped and counted rather than failing the whole read', async (t) => {
  const root = await home(t);
  await mkdir(join(root, 'storages'), { recursive: true });
  const valid = JSON.stringify({ kind: 'result', source: 'automatic', t: iso(), outcome: 'success' });
  await writeFile(sagActivityPath(root), `{not json}\n${valid}\n`);
  const read = readSagActivity(root);
  assert.equal(read.status, 'available');
  assert.equal(read.rows.length, 1);
  assert.equal(read.skipped, 1);
});

test('stale observations do not count as recent activity', async (t) => {
  const root = await home(t);
  writeSagActivityForTest(root, [
    { kind: 'dispatch', source: 'automatic', t: iso(48 * 3600 * 1000), outcome: 'unknown' },
    { kind: 'result', source: 'automatic', t: iso(48 * 3600 * 1000), outcome: 'success' },
  ]);
  const summary = summarizeSagActivity(root);
  assert.equal(summary.automatic, 1);
  assert.equal(summary.recent, 0);
});

test('the SAG edge reports observed dispatches but never claims agent attribution', () => {
  // classifyEdges is pure: feed the facts directly instead of collecting them,
  // so the ledger's own behaviour cannot mask the verdict under test.
  const missing = classifyEdges({});
  const missingEdge = missing.find((edge) => edge.id === 'agent -> SAG recall');
  assert.equal(missingEdge.status, 'unknown');
  assert.equal(missingEdge.graphEdge, 'A->K');
  assert.match(missingEdge.detail, /dispatches=unavailable/);

  const observed = classifyEdges({ sagSearches: 3, sagJoined: 1, sagRecent: 2, sagLatestAt: iso(),
    sagSource: 'declared activity ledger' });
  const edge = observed.find((item) => item.id === 'agent -> SAG recall');
  // A ledger proves this plugin dispatched a search, which the dashed bridge edge
  // reports as historical correlation — never as "running", because it cannot
  // attribute the CHOICE of channel to the agent.
  assert.equal(edge.status, 'observed');
  assert.equal(edge.evidenceScope, 'historical');
  assert.match(edge.detail, /dispatches=3/);
  assert.match(edge.detail, /joins=1/);
  assert.equal(typeof edge.latestReceiptAt, 'string');
});

test('runtime facts are read from the real store, and a missing store degrades to null', () => {
  const counts = collectRuntimeFacts('D:/dsh/.execution-runtime/runtime.sqlite');
  assert.ok(counts.totalRuns === null || Number.isSafeInteger(counts.totalRuns));
  const missing = collectRuntimeFacts('C:/definitely/not/here.sqlite');
  assert.equal(missing.totalRuns, null);
  assert.equal(missing.repairs, null);
});

test('the design map edge A->K now has a check of its own', () => {
  const edges = classifyEdges({});
  const ids = edges.map((edge) => edge.id);
  assert.equal(new Set(ids).size, ids.length, 'a duplicated check id would double-count an edge');
  assert.ok(ids.includes('agent -> SAG recall'));
  assert.ok(!edges.some((edge) => edge.status === 'running' && edge.id === 'agent -> SAG recall'));
});
