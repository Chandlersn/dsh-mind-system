import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RuntimeStore } from '../src/store.js';

const scope = { workspaceRoot: tmpdir(), implementationSha256: 'a'.repeat(64) };
const native = { mainlineBuild: true, implementationSha256: scope.implementationSha256 };
const target = (i) => i.toString(16).padStart(64, '0');
function phases(input, final = 0) {
  return ['initial_check', 'repair', 'verification'].map((phase, i) => ({ phase, started: true,
    signal: null, error: null, exitCode: [3, 0, final][i], ...(i === 1 ? {} : { targetSha256: target(input) }) }));
}
function settle(store, steps, { marker = native, root = scope.workspaceRoot, status = 'completed', reason = 'repair_verified', version = '1', inputs = {} } = {}) {
  const taskId = `mainline-build:${randomUUID()}`;
  const run = store.createRun({ taskId, recipeId: 'mainline-build', recipeVersion: version,
    scopeRef: 'mainline-build', workspaceRoot: root, goal: 'Verify a native repair.', inputs,
    deadlineAt: Date.now() + 60_000 }, marker);
  store.recordMainlineBuildState(taskId, { phase: null, steps }, status, reason, run.version);
  return taskId;
}

test('persistent evidence counts distinct scoped targets and retains their deterministic failures', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mainline-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'runtime.sqlite');
  let store = new RuntimeStore(filename);
  try {
    for (let i = 0; i < 7; i++) settle(store, phases(1));
    assert.equal(store.getMainlineBuildEvidence(scope).thresholdMet, false);
    settle(store, phases(1, 3), { status: 'failed', reason: 'verification_failed' });
    settle(store, phases(1));
    for (let i = 2; i <= 5; i++) settle(store, phases(i));
    settle(store, phases(9), { marker: { mainlineBuild: true } });
    settle(store, phases(10).map(({ targetSha256, ...step }) => step), { marker: { mainlineBuild: true } });
    settle(store, phases(20), { marker: {}, inputs: { nativeMainlineBuild: true, implementationSha256: scope.implementationSha256 } });
    settle(store, phases(21), { marker: { ...native, implementationSha256: 'b'.repeat(64) } });
    settle(store, phases(22), { root: join(tmpdir(), 'different') });
    settle(store, phases(23), { version: '2' });
  } finally { store.close(); }
  store = new RuntimeStore(filename);
  try {
    assert.deepEqual(store.getMainlineBuildEvidence(scope), { distinctInputs: 5, successes: 4, failures: 1,
      verifiedRuns: 12, failedRuns: 1, duplicateInputRuns: 8, successRate: 0.8, thresholdMet: true,
      excludedRuns: 0, legacyObservedRuns: 2, independentTasks: 'unknown' });
    assert.equal(store.getMainlineBuildEvidence({ ...scope, implementationSha256: null }).distinctInputs, 0);
    settle(store, phases(6, 3), { status: 'failed', reason: 'verification_failed' });
    const afterFailure = store.getMainlineBuildEvidence(scope);
    assert.equal(afterFailure.successRate, 4 / 6);
    assert.equal(afterFailure.thresholdMet, false);
  } finally { store.close(); }
});

test('empty, unknown, malformed, unbound and changing inputs cannot lend threshold evidence', (t) => {
  const store = new RuntimeStore(':memory:');
  t.after(() => store.close());
  settle(store, [], { status: 'failed', reason: 'repository_busy' });
  settle(store, [phases(1)[0]], { reason: 'already_current' });
  settle(store, phases(1, 2), { status: 'failed', reason: 'verification_failed' });
  settle(store, phases(1).slice(0, 2), { status: 'failed', reason: 'repair_failed' });
  for (const mutate of [
    (steps) => { steps[0].targetSha256 = target(2); },
    (steps) => { steps[2].signal = 'SIGTERM'; },
    (steps) => { steps[1].implementationChanged = true; },
    (steps) => { steps[0].started = false; },
    (steps) => { steps[1].error = 'timeout'; },
    (steps) => steps.reverse(),
  ]) {
    const steps = phases(1);
    mutate(steps);
    settle(store, steps);
  }
  const steps = phases(1);
  delete steps[0].targetSha256;
  settle(store, steps);
  assert.deepEqual(store.getMainlineBuildEvidence(scope), { distinctInputs: 0, successes: 0, failures: 0,
    verifiedRuns: 0, failedRuns: 0, duplicateInputRuns: 0, successRate: 0, thresholdMet: false,
    excludedRuns: 10, legacyObservedRuns: 1, independentTasks: 'unknown' });
});

test('duplicate or missing settlement receipts and changed state exclude the whole run', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mainline-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'runtime.sqlite');
  const store = new RuntimeStore(filename);
  const db = new DatabaseSync(filename);
  try {
    const ids = [1, 2].map((i) => settle(store, phases(i)));
    db.prepare(`INSERT INTO events (event_id,task_id,attempt_id,kind,payload_json,created_at)
      SELECT ?,task_id,attempt_id,kind,payload_json,created_at FROM events WHERE task_id=? AND kind='mainline_build_finished'`)
      .run(randomUUID(), ids[0]);
    store.createRun({ taskId: `mainline-build:${randomUUID()}`, goal: 'Unsettled native run.', recipeId: 'mainline-build',
      recipeVersion: '1', scopeRef: 'mainline-build', workspaceRoot: scope.workspaceRoot, inputs: {}, deadlineAt: Date.now() + 60_000 }, native);
    db.prepare("UPDATE runs SET state_json='{}' WHERE task_id=?").run(ids[1]);
    assert.equal(store.getMainlineBuildEvidence(scope).excludedRuns, 3);
    assert.equal(store.getMainlineBuildEvidence(scope).distinctInputs, 0);
  } finally { db.close(); store.close(); }
});
