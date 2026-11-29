import { createHash } from 'node:crypto';
import { buildJsonCandidate, prepareJsonTask } from '../../recipes/json-normalize.js';
import { jsonNormalizeRepairPolicy } from '../../recipes/json-repair.js';
import { OBSERVATION_FACT } from '../../src/exception-projection.js';

export const caseRef = 'c54ee018-58bc-4bd3-9146-50a16e6111cb';
export const evidenceRef = `evidence:${caseRef}:${'a'.repeat(64)}`;
export const context = () => ({ caseRef, trigger: 'execution_error',
  attempt: { attemptId: 'attempt', candidate: { effect: 'read' }, outcome: { status: 'failed' } },
  phase1Evidence: [{ ref: evidenceRef, fact: OBSERVATION_FACT }] });

export function proposeScriptedRetry(packet) {
  return { kind: 'retry_with', requiresHumanReview: false,
    diagnosis: { location: 'recipe', cause: 'wrong_expectation', evidenceRefs: [packet.evidence[0].ref] },
    candidate: { candidateId: 'fixture-retry', toolName: 'runtime_write_text', arguments: { path: 'out.txt', content: 'expected' },
      progressKey: 'retry', effect: 'reversible_write', preconditionIds: ['ready'], postconditionIds: ['verify'],
      source: { recipeId: 'fixture', version: '1' } } };
}

// Prepare the scripted provider's answer from fixture facts before the original tool runs.
export function scriptedReplacement(task) {
  const prepared = prepareJsonTask({ ...task, ...task.inputs });
  const original = buildJsonCandidate(prepared);
  return { ...original, candidateId: 'replace', toolName: 'runtime_replace_json',
    preconditionIds: jsonNormalizeRepairPolicy.requiredPreconditionIds,
    arguments: { path: original.arguments.path, content: original.arguments.content,
      expectedSha256: createHash('sha256').update('[]').digest('hex') } };
}
