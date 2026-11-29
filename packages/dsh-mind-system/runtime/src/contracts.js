import { isAbsolute } from 'node:path';

export { phase1Objects, phase1MetaRoute, phase1DecisionSchemas, phase1ExceptionSchema } from './phase1-contract.js';
export { axiomCandidateDigest, issueAxiomTicket, verifyAxiomTicket, createAxiomTicketLedger, rejectEmbeddedAxiomTicket, admitAxiomWrite } from './f11-ticket.js';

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

/** Validate the narrow data shape reserved for a future host-owned acceptance binding. */
export function validateAcceptanceContract(input) {
  const invalid = () => { throw new RuntimeContractError('invalid_acceptance_contract', 'Invalid acceptance contract.'); };
  const exact = (object, keys) => {
    if (!object || typeof object !== 'object' || Array.isArray(object)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(object))) invalid();
    const actual = Reflect.ownKeys(object);
    if (actual.length !== keys.length || actual.some((key) => typeof key !== 'string' || !keys.includes(key))) invalid();
    const result = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
      result[key] = descriptor.value;
    }
    return result;
  };
  const contract = exact(input, ['schemaVersion', 'predicate', 'output']);
  const predicate = exact(contract.predicate, ['id', 'version']);
  const output = exact(contract.output, ['path', 'sha256']);
  if (contract.schemaVersion !== 1 || predicate.id !== 'file_sha256' || predicate.version !== 1
    || typeof output.path !== 'string' || output.path.length > 512
    || !/^[a-zA-Z0-9_./-]+$/.test(output.path)
    || output.path.split('/').some((part) => !part || part === '.' || part === '..'
      || part.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
    || typeof output.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(output.sha256)) invalid();
  return { schemaVersion: 1, predicate: { id: 'file_sha256', version: 1 },
    output: { path: output.path, sha256: output.sha256 } };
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
