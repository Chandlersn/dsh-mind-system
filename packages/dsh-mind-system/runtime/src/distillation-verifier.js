import path from 'node:path';
import { readFileSync } from 'node:fs';
import { ACCEPTANCE_PREDICATES } from './acceptance-predicates.js';
import { readArtifactEvidence } from './artifact-evidence-reader.js';
import { validateAcceptanceContract } from './contracts.js';

const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const source = /^(?:\d{4}-\d{2}-\d{2}|daily\/\d{4}-\d{2})\.md$/;
const feature = value => typeof value === 'string' && value.length > 0 && value.length <= 60 && value === value.trim()
  && !/[\\/:*?"<>|\u0000-\u001f]/u.test(value) && !value.startsWith('.') && !value.includes('..');

function verifyArtifacts({ root, binding }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || !feature(binding?.feature)
    || binding.candidate !== `area:${binding.feature}`
    || binding.artifact?.path !== `functions/${binding.feature}.md` || !sha(binding.artifact.sha256)
    || !sha(binding.materialVersion) || !Array.isArray(binding.sources) || !binding.sources.length
    || binding.sources.length > 31 || !binding.sources.every(item => typeof item?.path === 'string'
      && source.test(item.path) && sha(item.sha256))) return { status: 'unknown', reason: 'invalid_distillation_binding' };
  const evidenceRefs = [binding.artifact, ...binding.sources]
    .map(item => `file:${path.join(root, item.path)}#sha256:${item.sha256}`);
  const checked = readArtifactEvidence({ workspaceRoot: root, evidenceRefs });
  return { status: checked.status, reason: checked.reason };
}

const shortText = value => typeof value === 'string' && value.trim() && value.length <= 256;
const candidateName = value => typeof value === 'string' && value.startsWith('area:') && feature(value.slice(5));
const outcome = (status, reason) => ({ status, reason });

/** Only host configuration can register the objective for a task ID. */
export function registerDistillationGoals(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('Invalid distillation goals.');
  return new Map(Object.entries(config).map(([taskId, entry]) => {
    if (!shortText(taskId) || !candidateName(entry?.candidate)) throw new TypeError('Invalid distillation goal identity.');
    return [taskId, { candidate: entry.candidate, contract: validateAcceptanceContract(entry.contract) }];
  }));
}

/** Compare the host's expected output with the artifact from this exact verification. */
export function assessDistillationOutput(task, goal, verification) {
  try {
    const contract = validateAcceptanceContract(goal.contract);
    const { output } = contract;
    const { workspaceRoot } = task;
    const expectedPath = path.resolve(workspaceRoot, output.path);
    if (typeof task.inputs.outputFile !== 'string'
      || path.relative(expectedPath, path.resolve(workspaceRoot, task.inputs.outputFile)) !== '') {
      return outcome('unknown', 'independent_goal_output_unbound');
    }
    const { status: selected, evidenceRefs } = verification;
    const result = readArtifactEvidence({ workspaceRoot, evidenceRefs });
    if (result.status !== 'match') return outcome('unknown', 'task_artifacts_unverified');
    const outputRefs = evidenceRefs.flatMap((ref, index) => {
      const evidencePath = ref.slice(5, ref.lastIndexOf('#sha256:'));
      return path.relative(expectedPath, path.resolve(evidencePath)) === '' ? [result.refs[index]] : [];
    });
    if (outputRefs.length !== 1) return outcome('unknown', 'independent_goal_output_unobserved');
    // A v1 contract pins the bytes; a v2 contract pins a PROPERTY of them, so a task
    // whose artifact legitimately differs each run can still be judged independently.
    const predicate = ACCEPTANCE_PREDICATES[contract.predicate.id];
    let passed;
    if (contract.schemaVersion === 1) {
      passed = outputRefs[0].actualSha256 === output.sha256;
    } else {
      const bytes = readOutputBytes(expectedPath);
      if (bytes === null) return outcome('unknown', 'independent_goal_output_unreadable');
      try { passed = predicate.check({ bytes, spec: contract.predicate.spec }); }
      catch { return outcome('unknown', 'independent_predicate_unavailable'); }
    }
    const independent = passed ? 'pass' : 'fail';
    if (independent !== selected) {
      return { ...outcome('verifier_disagreement', selected === 'pass' ? 'false_accept' : 'false_reject'), selected, independent };
    }
    return { ...outcome(independent, independent === 'pass' ? 'goal_met' : 'goal_missed'), selected, independent };
  } catch {
    return outcome('unknown', 'task_evidence_unavailable');
  }
}

/**
 * Read the artifact for a property check. The bytes were already hashed by the
 * evidence reader, so this only re-reads what was just verified to exist; a bounded
 * cap keeps a runaway file from exhausting memory during settlement.
 */
function readOutputBytes(file) {
  try {
    const buffer = readFileSync(file);
    return buffer.length > 8 * 1024 * 1024 ? null : buffer;
  } catch { return null; }
}

function assess(store, taskId, binding, fromSettlement = false) {
  if (!shortText(taskId)) return outcome('unknown', 'invalid_task_id');
  try {
    const run = store.getRun(taskId);
    const declared = run.task.inputs.distillationUse;
    if (binding && (declared?.candidate !== binding.candidate || declared?.materialVersion !== binding.materialVersion
      || declared?.artifactSha256 !== binding.artifact.sha256)) return outcome('unknown', 'task_version_unbound');
    const goal = store.getDistillationGoal(taskId);
    if (!goal || (binding && goal.candidate !== binding.candidate)) return outcome('unknown', 'independent_goal_unbound');
    const attempt = store.getLatestAttempt(taskId);
    if (attempt?.status !== 'settled' || attempt.outcome?.status !== 'succeeded'
      || !['pass', 'fail'].includes(attempt.verification?.status)) {
      return outcome('unknown', 'expected_verification_unavailable');
    }
    const assessment = fromSettlement
      ? store.getDistillationAssessment(taskId, attempt.attemptId) ?? outcome('unknown', 'independent_acceptance_not_recorded')
      : assessDistillationOutput(run.task, goal, attempt.verification);
    return { ...assessment, taskId, attemptId: attempt.attemptId, runVersion: run.version,
      selectedCompleted: attempt.verification.goalSatisfied === true, runCompleted: run.status === 'completed' };
  } catch {
    return outcome('unknown', 'task_evidence_unavailable');
  }
}

export function createDistillationVerifier(store, { reviewAttribution } = {}) {
  function verifyAcceptance({ binding, taskId }) {
    const result = assess(store, taskId, binding);
    if (result.status !== 'pass') return result;
    if (!result.selectedCompleted || !result.runCompleted) return outcome('unknown', 'task_not_completed');
    return { ...result, status: 'verified' };
  }

  async function verifyCounterexample({ binding, taskId }) {
    const result = assess(store, taskId, binding);
    if (result.status !== 'fail') return result;
    const identity = { taskId, attemptId: result.attemptId, candidate: binding.candidate,
      materialVersion: binding.materialVersion, artifactSha256: binding.artifact.sha256 };
    let attribution;
    try { attribution = await reviewAttribution?.(Object.freeze(identity)); }
    catch { return outcome('needs_review', 'attribution_unavailable'); }
    if (attribution?.status !== 'confirmed' || !shortText(attribution.claimRef) || !shortText(attribution.evidenceRef)
      || Object.entries(identity).some(([key, value]) => attribution[key] !== value)) {
      return outcome('needs_review', 'independent_failure_unattributed');
    }
    const current = assess(store, taskId, binding);
    if (current.status !== 'fail' || current.attemptId !== result.attemptId || current.runVersion !== result.runVersion) {
      return outcome('needs_review', 'task_evidence_changed');
    }
    return { ...result, status: 'counterexample', attribution: { status: 'confirmed', ...identity,
      claimRef: attribution.claimRef, evidenceRef: attribution.evidenceRef } };
  }

  return Object.freeze({ verifyArtifacts, verifyAcceptance, verifyCounterexample,
    inspectTask: taskId => assess(store, taskId, undefined, true) });
}
