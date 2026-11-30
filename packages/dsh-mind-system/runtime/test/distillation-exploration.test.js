import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDistillationExplorations, verifyDistillationExploration } from '../src/distillation-exploration.js';
import { createDistillationVerifier } from '../src/distillation-verifier.js';

const binding = { candidate: 'area:reports', materialVersion: 'a'.repeat(64), artifact: { sha256: 'b'.repeat(64) } };
const caseFor = (id, phase, result) => ({ id, taskId: id, phase, predictions: { preserve: result, unique: 'accept' } });
const setup = () => {
  const plan = { candidate: binding.candidate, hypotheses: [{ id: 'preserve', axis: 'preserve counts' },
    { id: 'unique', axis: 'unique values' }], cases: [caseFor('d-pass', 'discovery', 'accept'),
    caseFor('d-fail', 'discovery', 'reject'), caseFor('v-pass', 'validation', 'accept')] };
  const goals = new Map(plan.cases.map(({ taskId }) => [taskId, { candidate: plan.candidate,
    contract: { schemaVersion: 1, predicate: { id: 'file_sha256', version: 1 },
      output: { path: `${taskId}.txt`, sha256: 'f'.repeat(64) } } }]));
  return { plan, goals };
};

test('host registration pins a detached immutable plan and rejects duplicate task identities', () => {
  const { plan, goals } = setup();
  const registered = registerDistillationExplorations({ review: plan }, goals).get('review');
  plan.cases[0].predictions.preserve = 'reject';
  assert.equal(registered.cases[0].predictions.preserve, 'accept');
  assert.throws(() => { registered.cases[0].predictions.preserve = 'reject'; }, TypeError);
  assert.equal(goals.get('v-pass').exploration.planSha256, registered.planSha256);
  const duplicate = setup();
  duplicate.plan.cases[2].taskId = 'd-pass';
  assert.throws(() => registerDistillationExplorations({ review: duplicate.plan }, duplicate.goals), /Invalid host/);
});

test('verified cases use observed results and decline reused validation input or stale attempts', () => {
  const { plan, goals } = setup();
  const plans = registerDistillationExplorations({ review: plan }, goals);
  const acceptance = { taskId: 'v-pass', attemptId: 'attempt:v-pass', runVersion: 1 };
  const assess = taskId => ({ status: taskId === 'd-fail' ? 'fail' : 'pass', attemptId: `attempt:${taskId}`,
    inputSha256: (taskId === 'v-pass' ? 'e' : 'd').repeat(64), criterionSha256: 'f'.repeat(64), runVersion: 1 });
  const run = (read, anchor = acceptance) => verifyDistillationExploration(plans,
    { binding, explorationId: 'review', acceptance: anchor }, read);
  const result = run(assess);
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.cases.map(item => item.observed_outcome), ['accept', 'reject', 'accept']);
  assert.equal(result.cases[0].source_state, result.cases[1].source_state);
  const differentCriterion = run(taskId => ({ ...assess(taskId), criterionSha256: (taskId === 'd-fail' ? 'a' : 'f').repeat(64) }));
  assert.equal(differentCriterion.reason, 'exploration_criterion_mismatch');
  assert.equal(run(taskId => ({ ...assess(taskId), inputSha256: 'd'.repeat(64) })).reason, 'exploration_input_reused');
  assert.equal(run(assess, { ...acceptance, runVersion: 0 }).reason, 'exploration_validation_anchor_mismatch');
  assert.equal(run(taskId => ({ ...assess(taskId), attemptId: 'duplicate' }),
    { ...acceptance, attemptId: 'duplicate' }).reason, 'exploration_task_unverified');
});

test('a host cannot give an already started run a different exploration after the fact', () => {
  const { plan, goals } = setup();
  const old = registerDistillationExplorations({ review: plan }, goals).get('review');
  const next = setup();
  next.plan.hypotheses[0].axis = 'new hypothesis after seeing results';
  const explorations = registerDistillationExplorations({ review: next.plan }, next.goals);
  assert.notEqual(explorations.get('review').planSha256, old.planSha256);
  const store = {
    getRun: () => ({ task: { inputs: { distillationUse: { candidate: binding.candidate,
      materialVersion: binding.materialVersion, artifactSha256: binding.artifact.sha256 } } } }),
    getDistillationGoal: taskId => goals.get(taskId),
    getLatestAttempt: () => assert.fail('Hindsight changes must stop before attempt lookup.'),
  };
  const changedGoal = setup();
  changedGoal.goals.get('v-pass').contract.output.sha256 = 'a'.repeat(64);
  const goalChanged = registerDistillationExplorations({ review: changedGoal.plan }, changedGoal.goals);
  assert.notEqual(goalChanged.get('review').planSha256, old.planSha256);
  for (const plans of [explorations, goalChanged]) {
    const verifier = createDistillationVerifier(store, { explorations: plans });
    assert.deepEqual(verifier.verifyExploration({ binding, explorationId: 'review', acceptance: { taskId: 'v-pass' } }),
      { status: 'unknown', reason: 'exploration_task_unverified' });
  }
});
