import { isAbsolute } from 'node:path';
import { ACCEPTANCE_PREDICATES, ACCEPTANCE_PREDICATE_IDS } from './acceptance-predicates.js';

export { phase1Objects, phase1MetaRoute, phase1DecisionSchemas, phase1ExceptionSchema } from './phase1-contract.js';
export { axiomCandidateDigest, issueAxiomTicket, verifyAxiomTicket, createAxiomTicketLedger, rejectEmbeddedAxiomTicket, admitAxiomWrite } from './f11-ticket.js';

/**
 * @typedef {object} RuleGenesis
 * @property {string} original_problem
 * @property {string} creator_context
 * @property {string} origin_reference_frame
 * @property {string[]} explicit_premises
 * @property {string[]} unknown_boundaries
 * @typedef {object} RuleSourceContext
 * @property {RuleGenesis} genesis
 * @property {string[]} validated_in
 * @property {string[]} invalidated_in
 * @property {string} last_context_check
 * @typedef {object} RuleUsageRecord
 * @property {string} rule_id
 * @property {string} rule_version
 * @property {string|null} current_context Registered observation digest, or null when unknown.
 * @property {string|null} genesis_context Registered source digest, or null when unknown.
 * @property {string[]|null} context_delta Null means the comparison was not observed.
 * @property {'unknown'|'match'|'mismatch'} [context_status] Explicit comparison status; absent on legacy records.
 * @property {boolean|null} context_mismatch Null means unknown; it is not a match.
 * @property {string} [mismatch_reason]
 */
export class RuntimeContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeContractError';
    this.code = code;
  }
}

export function failureCode(failure, fallback = 'runtime_failed') {
  try {
    const code = failure?.code;
    return typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(code) ? code : fallback;
  } catch { return fallback; }
}

export const DEFAULT_BUDGET = Object.freeze({
  maxAttempts: 50,
  maxToolCalls: 20,
  maxIoOperations: 100,
  maxDecisionRequests: 100,
  maxAnalysisCalls: 5,
  maxRecoveryReads: 3,
  maxCompensations: 1,
  recoveryTimeoutMs: 60_000,
});

export function requireString(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) {
    throw new RuntimeContractError('invalid_contract', `${field} must be a non-empty bounded string.`);
  }
  return value;
}

export function jsonSnapshot(value) {
  const visiting = new Set();
  const visit = (item) => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (typeof item !== 'object' || visiting.has(item)) {
      throw new RuntimeContractError('invalid_json', 'Runtime values must be lossless JSON.');
    }
    const proto = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) {
      throw new RuntimeContractError('invalid_json', 'Runtime objects must be plain JSON objects.');
    }
    visiting.add(item);
    const result = Array.isArray(item)
      ? Array.from(item, (value) => visit(value))
      : Object.fromEntries(Object.entries(item).map(([key, value]) => [key, visit(value)]));
    visiting.delete(item);
    return result;
  };
  return visit(value);
}

export function validateBudget(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RuntimeContractError('invalid_budget', 'Budget limits must be an object.');
  }
  const budget = { ...DEFAULT_BUDGET, ...jsonSnapshot(input) };
  for (const [key, value] of Object.entries(budget)) {
    if (!Object.hasOwn(DEFAULT_BUDGET, key) || !Number.isSafeInteger(value) || value < 0) {
      throw new RuntimeContractError('invalid_budget', `Invalid budget field: ${key}.`);
    }
  }
  return budget;
}

export const TASK_ORIGINS = Object.freeze(['daily', 'verification', 'drill']);
export const MAX_PRINCIPLE_REFS = 32;
export const MAX_PRINCIPLE_REF_LENGTH = 256;

/** Preserve explicit caller declarations; absence carries no origin or principle claim. */
export function validateTaskProvenance(input) {
  const result = {};
  if (Object.hasOwn(input, 'origin')) {
    if (!TASK_ORIGINS.includes(input.origin)) {
      throw new RuntimeContractError('invalid_task_provenance', 'origin must be daily, verification, or drill when supplied.');
    }
    result.origin = input.origin;
  }
  if (Object.hasOwn(input, 'principleRefs')) {
    const refs = input.principleRefs;
    if (!Array.isArray(refs) || refs.length > MAX_PRINCIPLE_REFS) {
      throw new RuntimeContractError('invalid_task_provenance', `principleRefs must be an array of at most ${MAX_PRINCIPLE_REFS} strings.`);
    }
    result.principleRefs = Array.from(refs, (ref) => {
      if (typeof ref !== 'string' || !ref.trim() || ref.length > MAX_PRINCIPLE_REF_LENGTH) {
        throw new RuntimeContractError('invalid_task_provenance', `Each principleRefs entry must be nonblank and at most ${MAX_PRINCIPLE_REF_LENGTH} characters.`);
      }
      return ref;
    });
  }
  return result;
}

const invalidAcceptanceContract = () => { throw new RuntimeContractError('invalid_acceptance_contract', 'Invalid acceptance contract.'); };
const safeAcceptancePath = value => typeof value === 'string' && value.length <= 512
  && /^[a-zA-Z0-9_./-]+$/.test(value)
  && !value.split('/').some(part => !part || part === '.' || part === '..'
    || part.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));

function exactAcceptanceRecord(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(object))) invalidAcceptanceContract();
  const actual = Reflect.ownKeys(object);
  if (actual.length !== keys.length || actual.some(key => typeof key !== 'string' || !keys.includes(key))) invalidAcceptanceContract();
  const result = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) invalidAcceptanceContract();
    result[key] = descriptor.value;
  }
  return result;
}

/** v1 pins output bytes. v2 also supports properties of an output or its relation to a pinned input. */
export function validateAcceptanceContract(input) {
  const contract = exactAcceptanceRecord(input, ['schemaVersion', 'predicate', 'output']);
  if (contract.schemaVersion === 1) {
    const predicate = exactAcceptanceRecord(contract.predicate, ['id', 'version']);
    const output = exactAcceptanceRecord(contract.output, ['path', 'sha256']);
    if (predicate.id !== 'file_sha256' || predicate.version !== 1 || !safeAcceptancePath(output.path)
      || typeof output.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(output.sha256)) invalidAcceptanceContract();
    return { schemaVersion: 1, predicate: { id: 'file_sha256', version: 1 },
      output: { path: output.path, sha256: output.sha256 } };
  }
  if (contract.schemaVersion === 2) {
    const predicate = exactAcceptanceRecord(contract.predicate, ['id', 'version', 'spec']);
    if (!ACCEPTANCE_PREDICATE_IDS.includes(predicate.id)
      || predicate.version !== ACCEPTANCE_PREDICATES[predicate.id].version) invalidAcceptanceContract();
    const output = exactAcceptanceRecord(contract.output, ['path']);
    if (!safeAcceptancePath(output.path)) invalidAcceptanceContract();
    const spec = exactAcceptanceRecord(predicate.spec, Object.keys(validatePredicateSpec(predicate.id, predicate.spec)));
    if (predicate.id === 'sorted_line_permutation') {
      const samePath = process.platform === 'win32' ? spec.inputPath.toLowerCase() === output.path.toLowerCase()
        : spec.inputPath === output.path;
      if (samePath) invalidAcceptanceContract();
    }
    return { schemaVersion: 2, predicate: { id: predicate.id, version: predicate.version, spec },
      output: { path: output.path } };
  }
  return invalidAcceptanceContract();
}

/**
 * Normalise one predicate's own parameters. Each predicate owns a closed shape, so
 * a caller cannot smuggle in a field another predicate would interpret differently.
 */
export function validatePredicateSpec(id, spec) {
  const invalid = () => { throw new RuntimeContractError('invalid_acceptance_contract', 'Invalid acceptance predicate spec.'); };
  const plain = (value) => value && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
  if (id === 'file_sha256') {
    if (!plain(spec) || Reflect.ownKeys(spec).length !== 1 || typeof spec.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(spec.sha256)) invalid();
    return { sha256: spec.sha256 };
  }
  if (id === 'line_set') {
    if (!plain(spec) || Reflect.ownKeys(spec).length !== 1 || !strings(spec.expectedLines)
      || spec.expectedLines.length === 0) invalid();
    return { expectedLines: [...spec.expectedLines] };
  }
  if (id === 'json_fields') {
    if (!plain(spec) || Reflect.ownKeys(spec).length !== 1 || !plain(spec.expected)
      || Reflect.ownKeys(spec.expected).length === 0) invalid();
    return { expected: spec.expected };
  }
  if (id === 'sorted_lines') {
    if (!plain(spec)) invalid();
    const keys = Reflect.ownKeys(spec);
    if (keys.length > 1 || (keys.includes('expectAscending') && typeof spec.expectAscending !== 'boolean')) invalid();
    return keys.includes('expectAscending') ? { expectAscending: spec.expectAscending } : {};
  }
  if (id === 'sorted_line_permutation') {
    if (!plain(spec)) invalid();
    const fields = ['inputPath', 'inputSha256'];
    if (Object.hasOwn(spec, 'expectAscending')) fields.push('expectAscending');
    const value = exactAcceptanceRecord(spec, fields);
    if (!safeAcceptancePath(value.inputPath) || typeof value.inputSha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(value.inputSha256)
      || (fields.length === 3 && typeof value.expectAscending !== 'boolean')) invalid();
    return value;
  }
  if (id === 'structure') {
    if (!plain(spec) || Reflect.ownKeys(spec).length !== 1 || !plain(spec.rule)) invalid();
    const rule = spec.rule;
    const type = rule.type;
    if (!['array', 'object', 'string'].includes(type)) invalid();
    const allowed = {
      array: ['type', 'minItems', 'maxItems', 'uniqueBy', 'nonEmptyStrings'],
      object: ['type', 'requiredKeys'],
      string: ['type'],
    }[type];
    if (Reflect.ownKeys(rule).some((key) => !allowed.includes(key))) invalid();
    if (rule.minItems !== undefined && !(Number.isInteger(rule.minItems) && rule.minItems >= 0)) invalid();
    if (rule.maxItems !== undefined && !(Number.isInteger(rule.maxItems) && rule.maxItems >= 0)) invalid();
    if (rule.uniqueBy !== undefined && typeof rule.uniqueBy !== 'string') invalid();
    if (rule.nonEmptyStrings !== undefined && !strings(rule.nonEmptyStrings)) invalid();
    if (rule.requiredKeys !== undefined && !strings(rule.requiredKeys)) invalid();
    return { rule };
  }
  return invalid();
}

export function validateTask(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RuntimeContractError('invalid_task', 'A task object is required.');
  }
  for (const field of ['taskId', 'recipeId', 'recipeVersion', 'goal', 'scopeRef', 'workspaceRoot']) {
    requireString(input[field], field);
  }
  if (!isAbsolute(input.workspaceRoot)) {
    throw new RuntimeContractError('invalid_scope', 'workspaceRoot must be absolute.');
  }
  if (!Number.isSafeInteger(input.deadlineAt) || input.deadlineAt <= 0) {
    throw new RuntimeContractError('invalid_deadline', 'deadlineAt must be an absolute millisecond timestamp.');
  }
  if (!input.inputs || typeof input.inputs !== 'object' || Array.isArray(input.inputs)) {
    throw new RuntimeContractError('invalid_task', 'inputs must be an object.');
  }
  return jsonSnapshot({
    taskId: input.taskId,
    recipeId: input.recipeId,
    recipeVersion: input.recipeVersion,
    goal: input.goal,
    scopeRef: input.scopeRef,
    workspaceRoot: input.workspaceRoot,
    inputs: input.inputs,
    deadlineAt: input.deadlineAt,
    budget: validateBudget(input.budget),
    ...validateTaskProvenance(input),
  });
}

export function validateCandidate(input) {
  const value = jsonSnapshot(input);
  for (const field of ['candidateId', 'toolName', 'progressKey']) requireString(value?.[field], field);
  if (!value.arguments || typeof value.arguments !== 'object' || Array.isArray(value.arguments)) {
    throw new RuntimeContractError('invalid_candidate', 'Candidate arguments must be an object.');
  }
  for (const field of ['preconditionIds', 'postconditionIds']) {
    if (!Array.isArray(value[field]) || value[field].length === 0) {
      throw new RuntimeContractError('invalid_candidate', `${field} must contain at least one verifier id.`);
    }
    for (const item of value[field]) requireString(item, field);
  }
  if (!['read', 'reversible_write', 'irreversible', 'unknown'].includes(value.effect)) {
    throw new RuntimeContractError('invalid_candidate', 'Candidate effect must be declared.');
  }
  requireString(value.source?.recipeId, 'source.recipeId');
  requireString(value.source?.version, 'source.version');
  return value;
}

export function validateVerification(input) {
  const value = jsonSnapshot(input);
  if (!['pass', 'fail', 'unknown'].includes(value?.status)
    || !['advanced', 'unchanged', 'unknown'].includes(value.progress)
    || ![true, false, null].includes(value.goalSatisfied)) {
    throw new RuntimeContractError('invalid_verification', 'Verification status, progress, and goal state are required.');
  }
  requireString(value.verifierId, 'verifierId');
  requireString(value.verifierVersion, 'verifierVersion');
  if (!Array.isArray(value.evidenceRefs) || value.evidenceRefs.some((ref) => typeof ref !== 'string' || !ref)) {
    throw new RuntimeContractError('invalid_verification', 'Evidence references must be explicit strings.');
  }
  if ((value.status === 'pass' || value.goalSatisfied === true) && value.evidenceRefs.length === 0) {
    throw new RuntimeContractError('invalid_verification', 'Passing verification requires evidence references.');
  }
  if (value.goalSatisfied === true && value.status !== 'pass') {
    throw new RuntimeContractError('invalid_verification', 'Only passing verification may satisfy the goal.');
  }
  return value;
}
