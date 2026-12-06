import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RuntimeStore } from '../src/store.js';

const hash = char => char.repeat(64);
function task(root, taskId) { return { taskId, recipeId: 'mainline-build', recipeVersion: '1', goal: 'Build',
  scopeRef: 'mainline-build', workspaceRoot: root, inputs: {}, deadlineAt: Date.now() + 60000 }; }
function selection(taskId, runVersion, target = hash('b')) {
  const identity = { kind: 'mainline_phase_decision', taskId, runVersion, phase: 'repair', implementationSha256: hash('a'),
    targetSha256: target, patternId: 'pattern', patternVersion: hash('c') };
  const checks = Object.fromEntries(['original_problem', 'context', 'reference_frame', 'premises'].map(key =>
    [key, { expected: hash('d'), observed: hash('e'), evidenceRef: `mainline-context:${hash('f')}` }]));
  return { source: 'builtin_fallback', targetSha256: target, rule_usage: { rule_id: 'pattern', rule_version: hash('c') },
    mainline_context_observation: { status: 'observed', identity, checks, declarationSource: 'host_declared', semanticProof: false } };
}
const prior = { phase: 'repair', selection: null, steps: [{ phase: 'initial_check', exitCode: 3, started: true,
  error: null, signal: null, targetSha256: hash('b') }] };

test('mainline history is tied to a native prior-version state transition and survives reopening', () => {
  const root = mkdtempSync(join(tmpdir(), 'mainline-history-'));
  const file = join(root, 'runtime.sqlite');
  let store = new RuntimeStore(file);
  let db;
  try {
    const id = 'mainline-build:native';
    store.createRun(task(root, id), { mainlineBuild: true, implementationSha256: hash('a') });
    const before = store.setState(id, prior, { expectedVersion: 0 });
    const selected = selection(id, before.version);
    const identity = selected.mainline_context_observation.identity;
    assert.equal(store.getMainlineContextHistory(identity).status, 'unknown');
    assert.throws(() => store.setState(id, { ...prior, selection: selected }, { expectedVersion: 0 }), { code: 'stale_run' });
    assert.equal(store.getMainlineContextHistory(identity).status, 'unknown');
    store.setState(id, { ...prior, selection: selected }, { expectedVersion: before.version });
    const history = store.getMainlineContextHistory(identity);
    assert.equal(history.status, 'known');
    assert.equal(history.authentication, 'not_established');
    assert.equal(store.getMainlineContextHistory({ ...identity, targetSha256: hash('c') }).status, 'unknown');
    store.close();
    store = new RuntimeStore(file);
    assert.equal(store.getMainlineContextHistory(identity).status, 'known');
    db = new DatabaseSync(file);
    assert.throws(() => db.prepare('UPDATE mainline_context_history SET prior_version=5').run());
    db.exec('DROP TRIGGER events_no_update');
    db.prepare('UPDATE events SET payload_json=? WHERE event_id=?').run('{}', history.eventId);
    assert.equal(store.getMainlineContextHistory(identity).status, 'unknown');
    const dynamic = 'mainline-build:dynamic';
    store.createRun(task(root, dynamic));
    const dynamicBefore = store.setState(dynamic, prior, { expectedVersion: 0 });
    const spoof = selection(dynamic, dynamicBefore.version);
    store.setState(dynamic, { ...prior, selection: spoof }, { expectedVersion: dynamicBefore.version });
    assert.equal(store.getMainlineContextHistory(spoof.mainline_context_observation.identity).status, 'unknown');
    const wrong = 'mainline-build:wrong';
    store.createRun(task(root, wrong), { mainlineBuild: true, implementationSha256: hash('a') });
    const wrongBefore = store.setState(wrong, prior, { expectedVersion: 0 });
    const bad = selection(wrong, wrongBefore.version, hash('c'));
    store.setState(wrong, { ...prior, selection: bad }, { expectedVersion: wrongBefore.version });
    assert.equal(store.getMainlineContextHistory(bad.mainline_context_observation.identity).status, 'unknown');
  } finally {
    db?.close(); store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('mainline-history-'));
    rmSync(root, { recursive: true, force: true });
  }
});
