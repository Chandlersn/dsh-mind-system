import { createHash } from 'node:crypto';

const boundedText = (value, limit) => typeof value === 'string' && value.length > 0
  && value.length <= limit && value.trim() === value;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => record(value) && Object.keys(value).length === fields.length
  && fields.every(field => Object.hasOwn(value, field));
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Bind the host's full exploration plan to every participating goal before any run. */
export function registerDistillationExplorations(config = {}, goals) {
  const invalid = () => { throw new TypeError('Invalid host distillation exploration.'); };
  if (!record(config)) invalid();
  const plans = new Map();
  for (const [explorationId, entry] of Object.entries(config)) {
    if (!boundedText(explorationId, 64) || !exact(entry, ['candidate', 'hypotheses', 'cases'])) invalid();
    const { candidate, hypotheses, cases } = entry;
    if (!Array.isArray(hypotheses) || hypotheses.length < 2 || hypotheses.length > 4
      || !Array.isArray(cases) || cases.length < 3 || cases.length > 24) invalid();
    const hypothesisIds = new Set();
    const definitions = hypotheses.map(hypothesis => {
      if (!exact(hypothesis, ['id', 'axis']) || !boundedText(hypothesis.id, 64) || !boundedText(hypothesis.axis, 256)
        || hypothesisIds.has(hypothesis.id)) invalid();
      hypothesisIds.add(hypothesis.id);
      return Object.freeze({ id: hypothesis.id, axis: hypothesis.axis });
    });
    const caseIds = new Set(), taskIds = new Set();
    const registeredCases = cases.map(item => {
      if (!exact(item, ['id', 'phase', 'taskId', 'predictions']) || !boundedText(item.id, 64)
        || caseIds.has(item.id) || !['discovery', 'validation'].includes(item.phase)
        || !boundedText(item.taskId, 256) || taskIds.has(item.taskId)
        || !exact(item.predictions, [...hypothesisIds])) invalid();
      const goal = goals.get(item.taskId);
      if (!goal || goal.candidate !== candidate || goal.exploration) invalid();
      const predictions = Object.fromEntries([...hypothesisIds].map(id => {
        const value = item.predictions[id];
        if (!['accept', 'reject'].includes(value)) invalid();
        return [id, value];
      }));
      caseIds.add(item.id);
      taskIds.add(item.taskId);
      return Object.freeze({ id: item.id, phase: item.phase, taskId: item.taskId, predictions: Object.freeze(predictions) });
    });
    if (registeredCases.filter(item => item.phase === 'discovery').length < 2
      || !registeredCases.some(item => item.phase === 'validation')) invalid();
    const plan = { explorationId, candidate, hypotheses: Object.freeze(definitions), cases: Object.freeze(registeredCases) };
    const goalContracts = registeredCases.map(({ taskId }) => goals.get(taskId).contract);
    const planSha256 = createHash('sha256').update(JSON.stringify({ ...plan, goalContracts })).digest('hex');
    plans.set(explorationId, Object.freeze({ ...plan, planSha256 }));
    const receipt = Object.freeze({ explorationId, planSha256 });
    for (const taskId of taskIds) goals.get(taskId).exploration = receipt;
  }
  return plans;
}

/** Review observed outcomes only after every task and both input groups can be verified. */
export function verifyDistillationExploration(plans, { binding, explorationId, acceptance }, assessCase) {
  const unknown = reason => ({ status: 'unknown', reason });
  const plan = plans.get(explorationId);
  if (!plan || plan.candidate !== binding?.candidate) return unknown('exploration_not_registered');
  const anchor = plan.cases.find(item => item.taskId === acceptance?.taskId);
  if (anchor?.phase !== 'validation') return unknown('exploration_validation_anchor_mismatch');
  const evidence = [];
  const attempts = new Set();
  const criteriaByInput = new Map();
  for (const item of plan.cases) {
    const observation = assessCase(item.taskId, binding, { exploration: plan });
    if (!['pass', 'fail'].includes(observation.status) || !boundedText(observation.attemptId, 256)
      || !sha(observation.inputSha256) || !sha(observation.criterionSha256)
      || attempts.has(observation.attemptId)) {
      return unknown('exploration_task_unverified');
    }
    if (item === anchor && (observation.status !== 'pass' || observation.attemptId !== acceptance.attemptId
      || observation.runVersion !== acceptance.runVersion)) return unknown('exploration_validation_anchor_mismatch');
    const priorCriterion = criteriaByInput.get(observation.inputSha256);
    if (priorCriterion && priorCriterion !== observation.criterionSha256) return unknown('exploration_criterion_mismatch');
    criteriaByInput.set(observation.inputSha256, observation.criterionSha256);
    attempts.add(observation.attemptId);
    evidence.push({ caseId: item.id, phase: item.phase, taskId: item.taskId, attemptId: observation.attemptId,
      inputSha256: observation.inputSha256, criterionSha256: observation.criterionSha256,
      outcome: observation.status === 'pass' ? 'accept' : 'reject' });
  }
  const discoveryInputs = new Set(evidence.filter(item => item.phase === 'discovery').map(item => item.inputSha256));
  if (evidence.some(item => item.phase === 'validation' && discoveryInputs.has(item.inputSha256))) {
    return unknown('exploration_input_reused');
  }
  const cases = plan.cases.map(({ id, phase, predictions }, index) => ({ id, phase, predictions,
    source_state: `sha256:${evidence[index].inputSha256}`, observed_outcome: evidence[index].outcome,
    evidence_ref: `runtime:${evidence[index].attemptId}` }));
  return { status: 'verified', explorationId, planSha256: plan.planSha256, hypotheses: plan.hypotheses, cases, evidence };
}
