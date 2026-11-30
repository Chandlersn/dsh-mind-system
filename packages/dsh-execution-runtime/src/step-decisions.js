import { createHash } from 'node:crypto';
import { RuntimeContractError } from './contracts.js';
import { selectUniqueRuleFallback, validateDecisionOutput, SINGLE_DECISION_BUDGET_MS } from './decision-client.js';

const levels = ['low', 'medium', 'high'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function validateStepDecisionPolicy(policy, client) {
  if (typeof client?.decide !== 'function' || !levels.includes(policy.riskFloor ?? 'low')
    || typeof (policy.policyRequiresReview ?? false) !== 'boolean') {
    throw new RuntimeContractError('decision_config_error', 'Invalid decision.v1 client or host policy.');
  }
}

export function createStepDecisions({ client, policy, task, stepRef, recipe, history, now, remainingTaskMs,
  signal, charge, observe }) {
  const end = now() + 1000;
  const remaining = () => Math.min(end - now(), remainingTaskMs());
  function checkDispatch() {
    if (signal.aborted) throw new RuntimeContractError('runtime_cancelled', 'The decision was cancelled.');
    if (remaining() <= 0) throw new RuntimeContractError('budget_exceeded', 'The shared step decision deadline elapsed.');
  }
  async function ask(questionId, fields) {
    const request = { questionId, taskRef: `task:${digest(task.taskId)}`, stepRef, policyVersion: policy.version, ...fields };
    const start = now();
    const local = (status, reason) => ({ questionId, policyVersion: policy.version, status, reason,
      value: null, source: 'host', confidence: null, elapsedMs: Math.max(0, now() - start) });
    let answer;
    if (signal.aborted) answer = local('cancelled', 'cancelled');
    else if (remaining() <= 0) answer = local('timeout', 'deadline');
    else {
      try { charge('decisionRequests'); }
      catch (error) {
        if (questionId !== 'result_in_bounds') throw error;
        if (error.code === 'budget_exceeded') answer = local('timeout', 'deadline');
        else if (error.code === 'runtime_cancelled') answer = local('cancelled', 'cancelled');
        else throw error;
      }
      if (!answer) {
        const deadlineMs = Math.max(0, Math.min(SINGLE_DECISION_BUDGET_MS, remaining()));
        try { answer = validateDecisionOutput(request, await client.decide(request, { deadlineMs, signal })); }
        catch { answer = local('invalid', 'protocol_error'); }
      }
      if (signal.aborted) answer = local('cancelled', 'cancelled');
      else if (remaining() <= 0 && answer.status !== 'timeout') answer = local('timeout', 'deadline');
    }
    observe('step_decision', { stepRef, answer });
    return answer;
  }
  const recordEffective = (answer, value, source, reason) => {
    observe('step_decision_effective', { stepRef, answer: { ...answer, value, source, reason, status: 'ok' } });
  };
  const frozen = answer => ({ stop: answer.status === 'cancelled' ? 'cancelled' : 'waiting_analysis',
    reason: `decision_${answer.reason}` });
  async function select(admitted) {
    const next = await ask('next_action', { admittedIds: admitted.map(c => c.candidateId),
      parameterDigests: Object.fromEntries(admitted.map(c => [c.candidateId, digest(c.arguments)])),
      subgoal: [...task.goal].slice(0, 256).join(''), repairRefs: history.slice(-8).map(h => `repair:${digest(h.repairId ?? h)}`),
      ruleVersion: recipe.ruleVersion });
    let id = next.value;
    let source = next.source;
    if (next.status !== 'ok') {
      const rule = recipe.fallbackRule;
      if (!['unavailable', 'timeout'].includes(next.status) || rule?.version !== recipe.ruleVersion
        || rule.recipeId !== recipe.id || rule.recipeVersion !== recipe.version) return frozen(next);
      id = selectUniqueRuleFallback({ candidates: admitted, rule: recipe.fallbackRule, admitted: true }).selectedCandidateId;
      if (!id) return frozen(next);
      source = 'rules';
      recordEffective(next, id, source, 'unique_read_fallback');
    }
    const candidate = admitted.find(c => c.candidateId === id);
    if (!candidate) return { stop: 'waiting_analysis', reason: 'decision_protocol_error' };
    checkDispatch();
    const effect = recipe.toolEffects[candidate.toolName];
    const riskAnswer = await ask('task_risk_level', { effect, feedback: 'unknown', scopeRef: `scope:${digest(task.scopeRef)}` });
    if (riskAnswer.status === 'cancelled') return frozen(riskAnswer);
    const risk = levels[Math.max(levels.indexOf(policy.riskFloor ?? 'low'), effect === 'read' ? 0 : 1,
      levels.indexOf(riskAnswer.value))];
    if (riskAnswer.status !== 'ok' && effect !== 'read') return { stop: 'waiting_human', reason: `decision_${riskAnswer.reason}` };
    if (risk !== riskAnswer.value) recordEffective(riskAnswer, risk, 'host', 'host_policy');
    checkDispatch();
    const policyRequiresReview = policy.policyRequiresReview === true || risk === 'high';
    const review = await ask('needs_human_review', { actionRef: id, risk, policyRequiresReview, evidenceRefs: [] });
    if (review.status === 'cancelled') return frozen(review);
    const required = policyRequiresReview || review.value === true || (review.status !== 'ok' && effect !== 'read');
    if (required !== review.value) recordEffective(review, required, 'host', 'host_policy');
    if (required) return { stop: 'waiting_human', reason: review.status !== 'ok' ? `decision_${review.reason}` : 'human_review_required' };
    return { selectedCandidateId: id, decisionSource: source, policyVersion: policy.version, confidence: null };
  }
  async function result(verification) {
    const answer = await ask('result_in_bounds', { criterionId: recipe.verifier.id,
      expected: 'The registered verifier passes.', observed: `Registered verifier status: ${verification.status}.`,
      verifierStatus: verification.status });
    if (verification.status !== 'unknown' && (answer.status !== 'ok' || answer.value !== (verification.status === 'pass'))) {
      recordEffective(answer, verification.status === 'pass', 'host', 'local_verifier');
    }
    return answer;
  }
  return { select, result, checkDispatch };
}
