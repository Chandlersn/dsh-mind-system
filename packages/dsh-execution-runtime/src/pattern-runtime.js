import { createHash } from 'node:crypto';
import { RuntimeContractError, jsonSnapshot, requireString } from './contracts.js';
import { approvalApplies } from './pattern-approval.js';
import { validatePatternEvidenceThreshold } from './repair-patterns.js';

const fail = (code, message) => { throw new RuntimeContractError(code, message); };
const dimensions = ['original_problem', 'context', 'reference_frame', 'premises'];

// The observer is installed by native host code, never supplied in task inputs.
export function createHostContextMatcher(observer) {
  if (typeof observer !== 'function') throw new TypeError('A host context observer is required.');
  const hostMatches = new WeakMap();
  const match = args => {
    let observation;
    try { observation = observer(Object.freeze({ taskId: args.taskId, attemptId: args.attemptId,
      runVersion: args.runVersion, patternId: args.pattern.patternId, patternVersion: args.approval?.patternVersion })); }
    catch { observation = null; }
    const bound = observation && observation.taskId === args.taskId && observation.attemptId === args.attemptId
      && observation.runVersion === args.runVersion && observation.patternId === args.pattern.patternId
      && observation.patternVersion === args.approval?.patternVersion;
    const checks = bound && observation.checks;
    const valid = checks && dimensions.every(key => checks[key] && typeof checks[key].expected === 'string'
      && checks[key].expected.length > 0 && checks[key].expected.length <= 256
      && typeof checks[key].observed === 'string' && checks[key].observed.length > 0 && checks[key].observed.length <= 256
      && typeof checks[key].evidenceRef === 'string' && checks[key].evidenceRef.length > 0 && checks[key].evidenceRef.length <= 512);
    let outcome = matchPatternInternal(args, valid ? checks : null);
    if (valid && outcome.context_match_result?.status === 'known') {
      const evidence = Object.fromEntries(dimensions.map(key => [key, { expected: checks[key].expected,
        observed: checks[key].observed, evidenceRef: checks[key].evidenceRef }]));
      outcome = Object.freeze({ ...outcome, context_match_result: { ...outcome.context_match_result,
        observation: { taskId: args.taskId, attemptId: args.attemptId, runVersion: args.runVersion,
          patternId: args.pattern.patternId, patternVersion: args.approval.patternVersion,
          basis: 'host_declared_identifiers', checks: evidence } } });
      if (outcome.hit === true) hostMatches.set(outcome, { taskId: args.taskId, attemptId: args.attemptId, runVersion: args.runVersion,
        patternId: args.pattern.patternId, patternVersion: args.approval.patternVersion, evidence: JSON.stringify(evidence) });
    }
    return outcome;
  };
  return { match, verify: (value, binding) => {
    const saved = value && hostMatches.get(value);
    if (!saved || saved.taskId !== binding?.taskId || saved.attemptId !== binding?.attemptId || saved.runVersion !== binding?.runVersion) return false;
    try {
      const observed = observer(Object.freeze({ taskId: saved.taskId, attemptId: saved.attemptId, runVersion: saved.runVersion,
        patternId: saved.patternId, patternVersion: saved.patternVersion }));
      if (!observed || observed.taskId !== saved.taskId || observed.attemptId !== saved.attemptId || observed.runVersion !== saved.runVersion
        || observed.patternId !== saved.patternId || observed.patternVersion !== saved.patternVersion) return false;
      const evidence = Object.fromEntries(dimensions.map(key => [key, { expected: observed.checks?.[key]?.expected,
        observed: observed.checks?.[key]?.observed, evidenceRef: observed.checks?.[key]?.evidenceRef }]));
      return JSON.stringify(evidence) === saved.evidence;
    } catch { return false; }
  } };
}

/**
 * Decide whether an approved pattern may replace analysis for this decision. A hit requires an approval
 * that still applies, a matching scope/trigger/tool, an unchanged version, and a pattern that has actually
 * proven itself on several independent runs. Anything short of that abstains and lets analysis run.
 */
export function matchPattern(args = {}) { return matchPatternInternal(args, null); }

function matchPatternInternal({ approval, pattern, context, evidence, threshold, effect, now = Date.now } = {}, checks) {
  requireString(context?.scopeRef, 'context.scopeRef');
  requireString(context?.trigger, 'context.trigger');
  requireString(context?.toolName, 'context.toolName');
  requireString(context?.recipeId, 'context.recipeId');
  requireString(context?.recipeVersion, 'context.recipeVersion');
  const checked = approvalApplies(approval, pattern, { now });
  if (!checked.applies) {
    // An unconfirmed, revoked, expired or re-versioned approval must abstain rather than guess.
    return Object.freeze({ hit: false, reason: checked.reason, analysesSuppressed: false });
  }
  for (const key of ['scopeRef', 'trigger', 'toolName']) {
    const expected = pattern[key];
    if (expected !== undefined && expected !== context[key]) {
      return Object.freeze({ hit: false, reason: `out_of_scope:${key}`, analysesSuppressed: false });
    }
  }
  if (pattern.recipeId !== undefined && pattern.recipeId !== context.recipeId) {
    return Object.freeze({ hit: false, reason: 'out_of_scope:recipeId', analysesSuppressed: false });
  }
  if (pattern.recipeVersion !== undefined && pattern.recipeVersion !== context.recipeVersion) {
    // A new template version is a new environment; an old pattern must not silently keep working.
    return Object.freeze({ hit: false, reason: 'out_of_scope:recipeVersion', analysesSuppressed: false });
  }
  if (!Object.hasOwn(pattern, 'source_context')) return Object.freeze({ hit: false, reason: 'no_genesis', analysesSuppressed: false,
    context_match_result: { status: 'unknown', matched: null, mismatched_items: [], action: 'downgrade', reason: 'no_genesis' } });
  {
    // Only host-derived identity fields are comparable. Free-form context descriptions are unknown.
    const source = pattern.source_context;
    const valid = value => Array.isArray(value) && value.length <= 64 && value.every(item =>
      typeof item === 'string' && item.length > 0 && item.length <= 256);
    const identifiers = new Set(['scopeRef', 'trigger', 'toolName', 'recipeId', 'recipeVersion']
      .map(key => `${key}:${context[key]}`));
    if (!source || !valid(source.validated_in) || !valid(source.invalidated_in)) {
      return Object.freeze({ hit: false, reason: 'context_unknown', analysesSuppressed: false,
        context_match_result: { status: 'unknown', matched: null, mismatched_items: [], action: 'downgrade', reason: 'invalid_context' } });
    }
    const invalidated = source.invalidated_in.filter(item => identifiers.has(item));
    if (invalidated.length) return Object.freeze({ hit: false, reason: 'context_invalidated', analysesSuppressed: false,
      context_match_result: { status: 'known', matched: false, mismatched_items: invalidated, action: 'human_review', reason: 'invalidated_context_identifier' } });
    if (source.invalidated_in.some(item => !/^(scopeRef|trigger|toolName|recipeId|recipeVersion):.+$/.test(item))) {
      return Object.freeze({ hit: false, reason: 'context_unknown', analysesSuppressed: false,
        context_match_result: { status: 'unknown', matched: null, mismatched_items: [], action: 'downgrade', reason: 'uncomparable_invalidated_context' } });
    }
    const genesis = source.genesis;
    const known = item => typeof item === 'string' && item.trim() && item.trim().toLowerCase() !== 'unknown';
    const completeGenesis = genesis && known(genesis.original_problem) && known(genesis.origin_reference_frame)
      && typeof genesis.creator_context === 'string' && !!genesis.creator_context.trim() && Array.isArray(genesis.explicit_premises)
      && genesis.explicit_premises.length > 0 && genesis.explicit_premises.every(known)
      && Array.isArray(genesis.unknown_boundaries) && genesis.unknown_boundaries.every(item => typeof item === 'string' && item.trim())
      && typeof source.last_context_check === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(source.last_context_check)
      && Number.isFinite(Date.parse(source.last_context_check));
    if (!completeGenesis) return Object.freeze({ hit: false, reason: 'context_unknown', analysesSuppressed: false,
      context_match_result: { status: 'unknown', matched: null, mismatched_items: [], action: 'downgrade',
        reason: genesis ? 'incomplete_genesis' : 'no_genesis' } });
    if (!known(genesis.creator_context) || !checks) return Object.freeze({ hit: false, reason: 'context_unknown', analysesSuppressed: false,
      context_match_result: { status: 'unknown', matched: null, mismatched_items: [], action: 'downgrade', reason: 'four_dimensions_unverified' } });
    const expected = { original_problem: genesis.original_problem, context: genesis.creator_context,
      reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises };
    const mismatched = dimensions.filter(key => checks[key].expected !== createHash('sha256').update(JSON.stringify(expected[key])).digest('hex')
      || checks[key].expected !== checks[key].observed);
    if (mismatched.length) return Object.freeze({ hit: false, reason: 'context_mismatch', analysesSuppressed: false,
      context_match_result: { status: 'known', matched: false, mismatched_items: mismatched,
        action: ['L0', 'L1'].includes(pattern.layer) || effect === 'irreversible' ? 'human_review' : 'downgrade',
        reason: 'registered_identifiers_differ' } });
  }
  const { minRuns, minSuccessRate } = validatePatternEvidenceThreshold(threshold, 2);
  // Honor a stricter legacy evidence minimum without letting evidence set a lower policy.
  const reportedMinRuns = evidence?.minRuns ?? minRuns;
  if (evidence?.eligible !== true || !Number.isSafeInteger(evidence.independentRuns)
    || !Number.isSafeInteger(reportedMinRuns) || evidence.independentRuns < Math.max(minRuns, reportedMinRuns)
    || typeof evidence.successRate !== 'number' || !(evidence.successRate >= minSuccessRate && evidence.successRate <= 1)) {
    return Object.freeze({ hit: false, reason: 'evidence_insufficient', analysesSuppressed: false });
  }
  return Object.freeze({ hit: true, reason: 'approved_pattern_hit', analysesSuppressed: true,
    patternId: pattern.patternId, patternVersion: approval.patternVersion,
    context_match_result: { status: 'known', matched: true, mismatched_items: [], action: 'pass',
      reason: 'validated_context_identifier', basis: 'approved_pattern_and_host_run_fields' } });
}

/** Count a real reuse so revocation and rollback can be reasoned about from observed data. */
export function recordPatternHit(hit, { at = Date.now() } = {}) {
  if (!hit || hit.hit !== true) fail('invalid_pattern_hit', 'Only a real hit may be recorded.');
  return Object.freeze({ patternId: hit.patternId, patternVersion: hit.patternVersion, at: at(),
    analysesSuppressed: hit.analysesSuppressed === true });
}

/**
 * Evaluate a rollback request. Rolling back restores the previously confirmed version and demands a fresh
 * review of that exact version; silently restoring the old ticket is not allowed.
 */
export function planRollback({ approval, history, targetVersion, reason } = {}) {
  requireString(reason, 'reason');
  requireString(targetVersion, 'targetVersion');
  if (!Array.isArray(history) || !history.length) fail('invalid_rollback', 'A rollback needs recorded approval history.');
  const previous = history.find((item) => item?.patternVersion === targetVersion && item.status === 'confirmed');
  if (!previous) fail('rollback_target_not_found', 'The requested version was never confirmed.');
  const current = approval?.patternVersion;
  if (current === targetVersion) fail('invalid_rollback', 'The runtime already runs that version.');
  return Object.freeze({ rollbackTo: targetVersion, reason,
    // Restoring the content does not restore the ticket: that version must be reviewed again.
    requiresReview: true, supersededVersion: current ?? null });
}

/**
 * Apply a planned rollback: the target version becomes pending review again, and the retired approval is
 * kept as history rather than deleted.
 */
export function applyRollback({ approval, plan, now = Date.now } = {}) {
  if (!plan || plan.requiresReview !== true) fail('invalid_rollback', 'A rollback must be planned first.');
  if (!approval || approval.status !== 'confirmed') fail('invalid_rollback', 'Only a live approval can be rolled back.');
  return Object.freeze({ restored: Object.freeze({ ...approval, status: 'pending', reviewTicket: undefined,
    rolledBackAt: now(), rollbackReason: plan.reason }),
  retired: Object.freeze({ ...approval, status: 'superseded', supersededAt: now() }),
  requiresReview: true });
}
