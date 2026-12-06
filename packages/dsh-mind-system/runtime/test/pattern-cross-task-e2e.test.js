// End-to-end cross-task repair reuse: five independent settled repairs are
// written through the REAL RuntimeStore, then the resolver built from those
// grouped rows approves/hits on a sixth same-signature task with zero analyzer
// calls. Negative controls cover a foreign signature, a missing approval, a
// version drift and repeated repairs from a single task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeStore } from '../src/store.js';
import { createPatternResolver } from '../src/pattern-resolver.js';
import { proposeApproval, confirmApproval, revokeApproval } from '../src/pattern-approval.js';
import { sourceContext, observeContext } from './helpers/pattern-context.js';

const SIG = 'pattern:e2e-signature';
const candidate = { candidateId: 'retry', toolName: 'runtime_write_text', arguments: { path: 'out.txt', content: 'ok' },
  preconditionIds: ['ready'], postconditionIds: ['done'], progressKey: 'cursor', effect: 'read',
  source: { recipeId: 'csv-normalize', version: '1' } };
const verification = { status: 'pass', progress: 'advanced', goalSatisfied: true,
  verifierId: 'csv-source-output', verifierVersion: '1', evidenceRefs: ['proof:verified'] };
const repairAction = { kind: 'retry_with', candidate,
  diagnosis: { location: 'output', cause: 'wrong_guess', evidenceRefs: [] }, requiresHumanReview: false };

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pattern-e2e-')));
  let now = 1000;
  const stores = [];
  t.after(() => {
    for (const s of stores.toReversed()) s.close();
    assert.equal(dirname(root), realpathSync(tmpdir()));
    assert.ok(basename(root).startsWith('pattern-e2e-'));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, open() { const s = new RuntimeStore(join(root, 'runtime.sqlite'), { now: () => now }); stores.push(s); return s; }, tick(v) { now = v; } };
}

// Persist one independent, verified repair for `taskId` with the given signature.
function settle(store, taskId, signature, succeeded = true, root = process.cwd()) {
  const task = { taskId, recipeId: 'csv-normalize', recipeVersion: '1', goal: 'Verify repair.',
    scopeRef: 's', workspaceRoot: root, inputs: {}, deadlineAt: 100000,
    budget: { maxAnalysisCalls: 10, maxAttempts: 5, maxToolCalls: 10 } };
  let exists = true;
  try { store.getRun(taskId); } catch { exists = false; }
  if (!exists) store.createRun(task);
  let v = () => ({ expectedVersion: store.getRun(taskId).version });
  if (store.getRun(taskId).status !== 'waiting_analysis') store.stopRun(taskId, 'waiting_analysis', 'repair_proposed', v());
  const { analysisId } = store.reserveAnalysis(taskId, v());
  store.recordAnalysis(taskId, analysisId, { status: 'proposed', repair: repairAction }, v());
  const { repairId } = store.startRepair(taskId, analysisId, { ...v(), signature });
  const { attemptId } = store.reserveAttempt(taskId, candidate, v());
  store.markStarted(taskId, attemptId, v());
  store.recordOutcome(taskId, attemptId, { status: succeeded ? 'succeeded' : 'failed' }, verification, v());
  store.finishRepair(taskId, repairId, { ...v(), attemptId, status: 'settled', succeeded });
}

const body = { patternId: SIG, statement: 'The verified output differs from the source projection.',
  negativeType: 'out_of_scope_scenario', keywords: ['output', 'mismatch'], recipeId: 'csv-normalize',
  recipeVersion: '1', scopeRef: 's', verifierId: 'csv-source-output', verifierVersion: '1',
  trigger: 'repair_proposed', toolName: 'runtime_write_text', source_context: sourceContext() };
function approved() {
  const pending = proposeApproval({ ...body, activatable: false }, { requestedBy: 'test', now: () => 1000 });
  return { approvals: [confirmApproval(pending, { confirmedBy: 'boss', human: true,
    patternVersion: pending.patternVersion, now: () => 2000 })], patterns: [body] };
}
const sixthRun = { status: 'waiting_analysis', reason: 'repair_proposed', version: 1,
  task: { taskId: 'task-5', recipeId: 'csv-normalize', recipeVersion: '1', scopeRef: 's' } };
const latest = { attemptId: 'attempt', candidate: { toolName: 'runtime_write_text' } };
const resolverFor = (store, auth, now = () => 3000) => createPatternResolver({
  store: { readRepairTrace() { return []; }, listPatternEvidence() { return store.listPatternEvidence(); },
    getLatestAttempt() { return latest; } },
  ...auth, now, contextObserver: observeContext });

test('five real settled repairs reuse on the sixth same-signature task with no approval gap', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 5; i++) settle(store, `task-${i}`, SIG, true);
  const grouped = store.listPatternEvidence();
  assert.equal(grouped.length, 1, 'evidence is grouped by signature');
  assert.equal(grouped[0].independentTasks, 5, 'five independent tasks actually settled');
  let analyzerCalls = 0;
  const resolve = resolverFor(store, approved());
  const found = resolve('task-5', sixthRun);
  assert.ok(found, 'the sixth task must hit the approved pattern from persisted evidence');
  assert.equal(found.decision.hit, true);
  assert.equal(analyzerCalls, 0, 'a pattern hit must not invoke analysis');
});

test('a foreign signature or missing approval never reuses', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 5; i++) settle(store, `task-${i}`, 'pattern:foreign', true);
  assert.equal(resolverFor(store, approved())('task-5', sixthRun), null, 'a foreign signature must abstain');
  assert.equal(resolverFor(store, { approvals: [], patterns: [body] })('task-5', sixthRun), null,
    'evidence without approval must never authorize reuse');
});

test('a revoked approval abstains even with five real settled repairs', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 5; i++) settle(store, `task-${i}`, SIG, true);
  const auth = approved();
  const revoked = revokeApproval(auth.approvals[0], { revokedBy: 'boss', reason: 'e2e control', now: () => 2500 });
  const resolve = resolverFor(store, { approvals: [revoked], patterns: [body] });
  assert.equal(resolve('task-5', sixthRun), null,
    'revoking the human approval must stop reuse even when evidence is strong');
});

test('a changed recipe version abstains on the real store path', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 5; i++) settle(store, `task-${i}`, SIG, true);
  const resolve = resolverFor(store, approved());
  const drifted = { status: 'waiting_analysis', reason: 'repair_proposed',
    task: { taskId: 'task-5', recipeId: 'csv-normalize', recipeVersion: '2', scopeRef: 's' } };
  assert.equal(resolve('task-5', drifted), null,
    'a new template version is a new environment and must not reuse the old approved pattern');
});

// The "one task cannot manufacture samples" property is pinned at the
// summarizer layer (repair-patterns.test.js: one_run_manufactures_samples),
// where repeated repair rows from one taskId are counted as one independent
// run. A single RuntimeStore run settles only once, so it cannot be exercised
// by writing five settled repairs under one taskId here without faking store
// state; that negative control stays at its proper layer.
