// Layer identifiers are governance coordinates. Object kind and provenance determine evidence eligibility.
export const phase1Objects = Object.freeze({
  execution_attempt: 'L3', verification: 'L3', repair_settlement: 'L3',
  capability_entry: null, retrieval_index: null, daily_material: null, usage: null,
  declared_feedback: null, function_digest: null, skill_candidate: 'L2',
  repair_candidate: 'L2', approved_skill: 'L2', approved_repair: 'L2',
  criterion: 'L1', axiom: 'L0',
});

const id = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_./:-]+$' };
const text = { type: 'string', minLength: 1, maxLength: 256 };
const bool = { type: 'boolean' };
const refs = { type: 'array', items: id, maxItems: 8, uniqueItems: true };
const choices = (...values) => ({ enum: values });
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const closed = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const triggers = choices('execution_error', 'result_out_of_bounds', 'no_progress', 'known_error_pattern');
const risk = choices('low', 'medium', 'high');
const common = { taskRef: id, stepRef: id, policyVersion: id };
const admittedIds = { type: 'array', minItems: 1, maxItems: 32, uniqueItems: true, items: id };
const questions = {
  next_action: [{ admittedIds, parameterDigests: { type: 'object', minProperties: 1, maxProperties: 32, propertyNames: id, additionalProperties: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, subgoal: text, repairRefs: refs, ruleVersion: id }, id],
  result_in_bounds: [{ criterionId: id, expected: text, observed: text, verifierStatus: choices('pass', 'fail', 'unknown') }, bool],
  task_risk_level: [{ effect: choices('read', 'reversible_write', 'irreversible', 'unknown'), feedback: choices('immediate', 'delayed', 'unknown'), scopeRef: id }, risk],
  needs_human_review: [{ actionRef: id, risk, policyRequiresReview: bool, evidenceRefs: refs }, bool],
};
function freezeTree(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}
export const phase1DecisionSchemas = freezeTree(Object.fromEntries(Object.entries(questions).map(([name, [fields, value]]) => {
  const questionId = { const: name };
  const envelope = { questionId, source: choices('provider', 'rules', 'host'), policyVersion: id, elapsedMs: { type: 'number', minimum: 0 }, confidence: { type: 'null' } };
  return [name, { input: closed({ questionId, ...common, ...fields }), output: { oneOf: [
    closed({ ...envelope, status: { const: 'ok' }, value, reason: choices('selected', 'local_verifier', 'unique_read_fallback', 'host_policy') }),
    ...Object.entries({ abstain: ['score_below_threshold', 'insufficient_margin', 'boolean_ambiguous'], timeout: ['deadline'], unavailable: ['provider_unavailable'], invalid: ['protocol_error'], cancelled: ['cancelled'] }).map(([status, reasons]) => closed({ ...envelope, status: { const: status }, value: { type: 'null' }, reason: choices(...reasons) })),
  ] } }];
})));
export const phase1ExceptionSchema = freezeTree(closed({
  caseRef: id, trigger: triggers,
  step: closed({ goalSummary: text, actionKind: id, phase: choices('unexecuted', 'executed') }),
  observed: closed({ status: id, code: id, summary: text }),
  expected: { oneOf: [closed({ criterionRef: id, summary: text }), closed({ criterionRef: { type: 'null' }, summary: { type: 'null' } })] },
  evidence: { type: 'array', maxItems: 8, items: closed({ ref: id, fact: text }) },
}));

// Missing answers never open the analyzer. A frozen case has one shared reassessment allowance.
export function phase1MetaRoute({ lacksEvidence, repeatsFrame, changesAcrossFrames, requiresHuman, reassessed }) {
  const answers = [lacksEvidence, repeatsFrame, changesAcrossFrames];
  if (typeof requiresHuman !== 'boolean' || typeof reassessed !== 'boolean' || answers.some(v => ![true, false, null].includes(v))) throw new TypeError('Invalid meta-evaluation input');
  if (requiresHuman) return 'human_review';
  if (answers.every(v => v === false)) return 'pass';
  if (reassessed) return 'human_review';
  if (repeatsFrame || changesAcrossFrames) return 're_attribution';
  return 'downgrade';
}
