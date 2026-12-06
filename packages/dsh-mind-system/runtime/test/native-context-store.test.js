import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { RuntimeStore } from '../src/store.js';

const task = id => ({ taskId: id, recipeId: 'fixture', recipeVersion: '1', goal: 'Check fixture',
  scopeRef: 'scope', workspaceRoot: process.cwd(), inputs: {}, deadlineAt: Date.now() + 60000 });
const binding = id => ({ nativeRef: id, registrationVersion: 'a'.repeat(64), context: {
  original_problem: 'problem', context: 'context', reference_frame: 'frame', premises: ['premise'] } });
const candidate = { candidateId: 'write', toolName: 'fixture_write', arguments: {}, preconditionIds: ['scope'],
  postconditionIds: ['file-content'], progressKey: 'output', effect: 'reversible_write',
  source: { recipeId: 'fixture', version: '1' } };

test('native context is atomically bound and checked against the latest attempt and run version', () => {
  const store = new RuntimeStore(':memory:');
  try {
    store.createRun(task('native'), { nativeContextBinding: binding('native') });
    const attempt = store.reserveAttempt('native', candidate, { expectedVersion: 0 });
    const query = { taskId: 'native', attemptId: attempt.attemptId, runVersion: attempt.run.version, registrationVersion: 'a'.repeat(64) };
    assert.deepEqual(store.getNativeContextBinding('native'), binding('native'));
    const snapshot = store.getNativeContextSnapshot(query);
    assert.equal(snapshot.status, 'known');
    assert.deepEqual(snapshot.task, store.getRun('native').task);
    assert.equal(store.getNativeContextSnapshot({ ...query, attemptId: 'foreign' }).status, 'unknown');
    assert.equal(store.getNativeContextSnapshot({ ...query, runVersion: 0 }).status, 'unknown');
    assert.equal(store.getNativeContextSnapshot({ ...query, registrationVersion: 'b'.repeat(64) }).status, 'unknown');
    store.createRun(task('dynamic'));
    assert.throws(() => store.createRun(task('dynamic'), { nativeContextBinding: binding('dynamic') }));
    assert.equal(store.getNativeContextBinding('dynamic'), null);
    assert.equal(store.getNativeContextSnapshot({ ...query, taskId: 'dynamic', runVersion: 0 }).status, 'unknown');
    assert.throws(() => store.createRun(task('bad'), { nativeContextBinding: binding('other') }));
    assert.throws(() => store.getRun('bad'));
    assert.throws(() => store.createRun(task('invalid'), { nativeContextBinding: { ...binding('invalid'), context: {} } }));
    assert.throws(() => store.getRun('invalid'));
  } finally { store.close(); }
});

test('historical consumption is recorded only with an applied decision and checked against the event', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-context-'));
  const file = join(root, 'runtime.sqlite');
  const store = new RuntimeStore(file);
  const db = new DatabaseSync(file);
  try {
    store.createRun(task('native'), { nativeContextBinding: binding('native') });
    const attempt = store.reserveAttempt('native', candidate, { expectedVersion: 0 });
    const runVersion = attempt.run.version;
    const query = { taskId: 'native', attemptId: attempt.attemptId, runVersion,
      patternId: 'pattern', patternVersion: 'version', registrationVersion: 'a'.repeat(64) };
    assert.equal(store.getConsumedContextObservation(query).status, 'unknown');
    const checks = Object.fromEntries(Object.entries(binding('native').context).map(([key, value]) => {
      const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
      return [key, { expected: digest, observed: digest, evidenceRef: `fixture:${key}` }];
    }));
    const observation = { taskId: query.taskId, attemptId: query.attemptId, runVersion, patternId: query.patternId,
      patternVersion: query.patternVersion, checks };
    const freezeId = store.readEvents('native')[0].eventId;
    db.prepare('INSERT INTO meta_cases(case_ref, task_id, freeze_id, trigger) VALUES (?, ?, ?, ?)')
      .run('case', 'native', freezeId, 'fixture');
    store.recordMetaPattern('native', { caseRef: 'case', checks: [{ checkId: 'check' }] },
      { hit: true, patternId: 'pattern', patternVersion: 'version', context_match_result: { matched: true, observation } }, { expectedVersion: runVersion });
    const found = store.getConsumedContextObservation(query);
    assert.equal(found.status, 'known');
    assert.equal(found.disposition, 'matched');
    assert.equal(found.task.taskId, 'native');
    assert.deepEqual(found.checks, checks);
    assert.equal(found.authentication, 'not_established');
    assert.equal(store.getConsumedContextObservation({ ...query, patternId: 'forged' }).status, 'unknown');
    assert.throws(() => db.prepare('UPDATE consumed_context_observations SET pattern_id=?').run('tampered'));
    db.exec('DROP TRIGGER events_no_update');
    db.prepare('UPDATE events SET payload_json=? WHERE event_id=?').run('{}', found.eventId);
    assert.equal(store.getConsumedContextObservation(query).status, 'unknown');
  } finally {
    db.close();
    store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('native-context-'));
    rmSync(root, { recursive: true, force: true });
  }
});

test('review and abstention observations retain distinct historical dispositions', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-context-'));
  const file = join(root, 'runtime.sqlite');
  const store = new RuntimeStore(file);
  const db = new DatabaseSync(file);
  try {
    for (const disposition of ['human_review', 'mismatch']) {
      store.createRun(task(disposition), { nativeContextBinding: binding(disposition) });
      const attempt = store.reserveAttempt(disposition, candidate, { expectedVersion: 0 });
      const query = { taskId: disposition, attemptId: attempt.attemptId, runVersion: attempt.run.version,
        patternId: 'pattern', patternVersion: 'version', registrationVersion: 'a'.repeat(64) };
      const checks = Object.fromEntries(Object.entries(binding(disposition).context).map(([key, value]) => {
        const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
        return [key, { expected: 'different', observed: digest, evidenceRef: `fixture:${key}` }];
      }));
      const { registrationVersion, ...identity } = query;
      const decision = { hit: false, patternId: 'pattern', patternVersion: 'version', context_match_result: {
        matched: false, action: disposition === 'human_review' ? 'human_review' : 'downgrade',
        observation: { ...identity, checks } } };
      if (disposition === 'human_review') {
        const freeze = store.readEvents(disposition)[0].eventId;
        db.prepare('INSERT INTO meta_cases(case_ref, task_id, freeze_id, trigger) VALUES (?, ?, ?, ?)')
          .run('review-case', disposition, freeze, 'fixture');
        db.prepare("UPDATE runs SET status='waiting_analysis' WHERE task_id=?").run(disposition);
        store.recordPatternContextReview(disposition, { caseRef: 'review-case' }, decision, { expectedVersion: query.runVersion });
      } else {
        store.observe(disposition, 'pattern_abstained', { reason: 'context_mismatch', contextDecision: decision }, { expectedVersion: query.runVersion });
      }
      const found = store.getConsumedContextObservation(query);
      assert.equal(found.status, 'known');
      assert.equal(found.disposition, disposition);
      assert.notEqual(found.disposition, 'matched');
      assert.equal(store.getConsumedContextObservation({ ...query, patternVersion: 'forged' }).status, 'unknown');
    }
  } finally {
    db.close(); store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('native-context-'));
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot exposes task tampering and rejects identity and version drift', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-context-'));
  const file = join(root, 'runtime.sqlite');
  const store = new RuntimeStore(file);
  const db = new DatabaseSync(file);
  try {
    const original = task('native');
    store.createRun(original, { nativeContextBinding: binding('native') });
    const attempt = store.reserveAttempt('native', candidate, { expectedVersion: 0 });
    const query = { taskId: 'native', attemptId: attempt.attemptId, runVersion: attempt.run.version, registrationVersion: 'a'.repeat(64) };
    const persisted = store.getNativeContextSnapshot(query).task;
    db.prepare('UPDATE runs SET task_json = ? WHERE task_id = ?').run(JSON.stringify({ ...persisted, goal: 'altered goal' }), 'native');
    const changed = store.getNativeContextSnapshot(query);
    assert.equal(changed.status, 'known');
    assert.equal(changed.task.goal, 'altered goal');
    assert.notDeepEqual(changed.task, persisted);
    db.prepare('UPDATE runs SET task_json = ? WHERE task_id = ?').run(JSON.stringify({ ...persisted, taskId: 'foreign' }), 'native');
    assert.equal(store.getNativeContextSnapshot(query).reason, 'task_identity_changed');
    db.prepare('UPDATE runs SET task_json = ?, version = version + 1 WHERE task_id = ?').run(JSON.stringify(persisted), 'native');
    assert.equal(store.getNativeContextSnapshot(query).reason, 'run_version_changed');
  } finally {
    db.close();
    store.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('native-context-'));
    rmSync(root, { recursive: true, force: true });
  }
});
