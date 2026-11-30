import path from 'node:path';
import { readArtifactEvidence } from './artifact-evidence-reader.js';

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

/** The task declares the version used. Its verifier supplies separate outcome evidence. */
function verifyTask(store, binding, taskId, expected) {
  if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256) return { status: 'unknown' };
  try {
    const run = store.getRun(taskId);
    const declared = run.task.inputs.distillationUse;
    if (declared?.candidate !== binding.candidate || declared?.materialVersion !== binding.materialVersion
      || declared?.artifactSha256 !== binding.artifact.sha256) return { status: 'unknown', reason: 'task_version_unbound' };
    const attempt = store.getLatestAttempt(taskId);
    if (attempt?.status !== 'settled' || attempt.outcome?.status !== 'succeeded' || attempt.verification?.status !== expected
      || (expected === 'pass' && (run.status !== 'completed' || attempt.verification.goalSatisfied !== true))) {
      return { status: 'unknown', reason: 'expected_verification_unavailable' };
    }
    const result = readArtifactEvidence({ workspaceRoot: run.task.workspaceRoot, evidenceRefs: attempt.verification.evidenceRefs });
    return result.status === 'match' ? { status: expected === 'pass' ? 'verified' : 'counterexample', taskId, attemptId: attempt.attemptId }
      : { status: 'unknown', reason: 'task_artifacts_unverified' };
  } catch {
    return { status: 'unknown', reason: 'task_evidence_unavailable' };
  }
}

export function createDistillationVerifier(store) {
  return Object.freeze({ verifyArtifacts,
    verifyAcceptance: ({ binding, taskId }) => verifyTask(store, binding, taskId, 'pass'),
    verifyCounterexample: ({ binding, taskId }) => verifyTask(store, binding, taskId, 'fail'),
  });
}
