import { RuntimeContractError, phase1ExceptionSchema } from './contracts.js';

export const PHASE1_EXCEPTION_BYTES = 8192;
export const OBSERVATION_FACT = 'The frozen attempt was checked against an independent local observation.';
const projections = new WeakSet();
const uuid = /^(?:case:)?([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
function reject() { throw new RuntimeContractError('invalid_analysis_package', 'The case cannot be safely projected.'); }

// Evaluate only the vocabulary used by the frozen phase-one exception schema.
function matches(schema, value) {
  if (schema.enum) return schema.enum.includes(value);
  if (schema.oneOf) return schema.oneOf.filter(branch => matches(branch, value)).length === 1;
  switch (schema.type) {
    case 'null': return value === null;
    case 'string': {
      if (typeof value !== 'string' || !value.isWellFormed()) return false;
      const length = [...value].length;
      return length >= schema.minLength && length <= schema.maxLength && (!schema.pattern || new RegExp(schema.pattern).test(value));
    }
    case 'array': return Array.isArray(value) && value.length <= schema.maxItems && value.every(item => matches(schema.items, item));
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === schema.required.length
      && schema.required.every(key => Object.hasOwn(value, key) && matches(schema.properties[key], value[key]));
    default: return false;
  }
}

const publicCodes = new Set(['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'tool_error', 'input_changed',
  'output_mismatch', 'output_invalid_json', 'output_absent', 'invalid_recipe_input']);
const descriptions = Object.freeze({
  execution_error: 'The executor reported a failure for the frozen step.',
  result_out_of_bounds: 'The local verifier rejected the observed result.',
  no_progress: 'The progress check found no advance in the current subgoal.',
  known_error_pattern: 'The current failure matched a registered error pattern.',
});

// The coordinator supplies a local frozen attempt and case-scoped evidence from its store.
// Never copy caller text, paths, error messages, verifier names, tool results, or arguments.
export function projectPhase1Exception(local, { caseRef, trigger, attempt, phase1Evidence, maxBytes = PHASE1_EXCEPTION_BYTES } = {}) {
  const caseId = typeof caseRef === 'string' && uuid.exec(caseRef)?.[1];
  if (!caseId || typeof trigger !== 'string' || !Object.hasOwn(descriptions, trigger)
    || !attempt || attempt.attemptId !== local.attemptId || !Array.isArray(phase1Evidence) || !phase1Evidence.length
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PHASE1_EXCEPTION_BYTES) reject();
  const status = attempt.outcome?.status;
  if (!['failed', 'succeeded', 'not_started'].includes(status)) reject();
  if (trigger === 'execution_error' && status === 'succeeded') reject();
  if (trigger === 'result_out_of_bounds' && (status !== 'succeeded' || attempt.verification?.status !== 'fail')) reject();
  const seen = new Set();
  const evidence = [];
  const refPattern = new RegExp(`^evidence:${caseId}:[a-f0-9]{64}$`);
  for (const { ref, fact } of phase1Evidence) {
    if (typeof ref !== 'string' || !refPattern.test(ref) || !local.evidenceRefs.includes(ref) || seen.has(ref) || fact !== OBSERVATION_FACT) reject();
    seen.add(ref);
    if (evidence.length < phase1ExceptionSchema.properties.evidence.maxItems) evidence.push(Object.freeze({ ref, fact }));
  }
  const effect = attempt.candidate?.effect;
  const knownCriterion = status === 'succeeded' && ['pass', 'fail'].includes(attempt.verification?.status)
    && typeof attempt.verification.verifierId === 'string' && attempt.verification.verifierId.length > 0;
  const localCode = status === 'succeeded' ? attempt.verification?.reason : attempt.outcome.error?.code;
  const packet = { caseRef, trigger,
    step: { goalSummary: 'Satisfy the registered step criterion.', actionKind: ['read', 'reversible_write', 'irreversible'].includes(effect) ? effect : 'unknown',
      phase: status === 'not_started' ? 'unexecuted' : 'executed' },
    observed: { status, code: publicCodes.has(localCode) ? localCode : trigger, summary: descriptions[trigger] },
    expected: knownCriterion ? { criterionRef: `criterion:${caseId}`, summary: 'The registered verifier should accept the step result.' } : { criterionRef: null, summary: null },
    evidence };
  while (bytes(packet) > maxBytes && evidence.length > 1) evidence.pop();
  if (bytes(packet) > maxBytes) {
    packet.step.goalSummary = 'Meet step criterion.';
    packet.observed.summary = trigger.replaceAll('_', ' ');
    if (knownCriterion) packet.expected.summary = 'Verifier pass.';
  }
  if (!matches(phase1ExceptionSchema, packet) || bytes(packet) > maxBytes) reject();
  for (const child of [packet.step, packet.observed, packet.expected, evidence, packet]) Object.freeze(child);
  projections.add(packet);
  return packet;
}

// Only serialize the immutable, reference-bound projection produced above.
export function serializePhase1Exception(packet) {
  if (!projections.has(packet) || !matches(phase1ExceptionSchema, packet)) reject();
  const text = JSON.stringify(packet);
  if (Buffer.byteLength(text, 'utf8') > PHASE1_EXCEPTION_BYTES) reject();
  return text;
}
