// A run whose effect could not be verified must stay frozen: the contract treats
// "the write may or may not have landed" as genuinely unknown, and 7 safety tests
// depend on that. What was missing is an EXIT from that state, not a looser entry.
//
// Found 2026-11-30 by sweeping the live store: two runs had been sitting in
// `reconciling` for days with no path to a decision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeStore } from '../src/store.js';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'store-fixes-'));
  const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
  return { store, dir, cleanup: () => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

function task(taskId) {
  return { taskId, recipeId: 'recipe-1', recipeVersion: '1', goal: 'drill goal', scopeRef: 'scope-1',
    workspaceRoot: process.cwd(), inputs: { inputFile: 'a.txt', outputFile: 'b.txt' },
    deadlineAt: Date.now() + 60_000, origin: 'drill', allowedTools: [] };
}

const candidate = {
  candidateId: 'candidate-main', toolName: 'runtime_write_text', arguments: { path: 'b.txt', content: 'x' },
  progressKey: 'progress-main', preconditionIds: ['workspace-scope'], postconditionIds: ['goal-verified'],
  effect: 'reversible_write', source: { recipeId: 'recipe-1', version: '1' },
};

function start(store, taskId) {
  store.createRun(task(taskId));
  const reservation = store.reserveAttempt(taskId, candidate, { expectedVersion: store.getRun(taskId).version });
  store.markStarted(taskId, reservation.attemptId, { expectedVersion: store.getRun(taskId).version });
  return reservation.attemptId;
}

function settle(store, taskId, attemptId, outcome, verification) {
  store.recordOutcome(taskId, attemptId, outcome, verification,
    { expectedVersion: store.getRun(taskId).version, attemptId });
}

const unknownVerification = (reason) => ({ status: 'unknown', progress: 'unknown', goalSatisfied: null,
  verifierId: 'builtin:line-set', verifierVersion: '1', evidenceRefs: [], reason });

test('an unverified effect stays reconciling — the safety contract, unchanged', () => {
  const f = fresh();
  try {
    const attemptId = start(f.store, 'unverified-effect');
    settle(f.store, 'unverified-effect', attemptId,
      { status: 'succeeded', output: {} }, unknownVerification('verification_unavailable'));
    // The write may or may not have landed. Freezing is the correct, cautious answer.
    assert.equal(f.store.getRun('unverified-effect').status, 'reconciling');
  } finally { f.cleanup(); }
});

test('a reconciling run can be escalated to a human instead of hanging forever', () => {
  const f = fresh();
  try {
    const attemptId = start(f.store, 'escalate-me');
    settle(f.store, 'escalate-me', attemptId,
      { status: 'outcome_unknown', error: { code: 'crash', message: 'x' } }, unknownVerification('crash'));
    const run = f.store.getRun('escalate-me');
    assert.equal(run.status, 'reconciling');
    const escalated = f.store.escalateUnreconcilable('escalate-me',
      { expectedVersion: run.version, reason: 'unreconcilable_without_host_evidence' });
    assert.equal(escalated.status, 'waiting_human');
    assert.equal(escalated.reason, 'unreconcilable_without_host_evidence');
  } finally { f.cleanup(); }
});

test('escalation records an event so the decision is auditable', () => {
  const f = fresh();
  try {
    const attemptId = start(f.store, 'audit-escalation');
    settle(f.store, 'audit-escalation', attemptId,
      { status: 'outcome_unknown', error: { code: 'crash', message: 'x' } }, unknownVerification('crash'));
    const run = f.store.getRun('audit-escalation');
    f.store.escalateUnreconcilable('audit-escalation', { expectedVersion: run.version, reason: 'no_evidence' });
    const events = f.store.readEvents('audit-escalation');
    assert.ok(events.some((event) => event.kind === 'reconciliation_escalated'),
      'the escalation must leave a trace, not just change a status');
  } finally { f.cleanup(); }
});

test('only a reconciling run may be escalated', () => {
  const f = fresh();
  try {
    f.store.createRun(task('not-reconciling'));
    assert.throws(() => f.store.escalateUnreconcilable('not-reconciling',
      { expectedVersion: f.store.getRun('not-reconciling').version, reason: 'x' }), /reconciling/);
  } finally { f.cleanup(); }
});
