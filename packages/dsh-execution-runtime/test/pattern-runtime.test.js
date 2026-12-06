import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sourceContext, hostMatch, observeContext } from './helpers/pattern-context.js';
import { proposeApproval, confirmApproval, revokeApproval, patternVersionOf } from '../src/pattern-approval.js';
import { matchPattern, createHostContextMatcher, recordPatternHit, planRollback, applyRollback } from '../src/pattern-runtime.js';

const pattern = (overrides = {}) => ({ patternId: 'pattern:abc', statement: 'Replace only the owned artifact.',
  negativeType: 'out_of_scope_scenario', keywords: ['foreign path'], scopeRef: 'scope-a',
  trigger: 'verification_failed', toolName: 'runtime_replace_json', recipeId: 'json-normalize',
  recipeVersion: '1', source_context: sourceContext(), ...overrides });

const context = (overrides = {}) => ({ scopeRef: 'scope-a', trigger: 'verification_failed',
  toolName: 'runtime_replace_json', recipeId: 'json-normalize', recipeVersion: '1', ...overrides });

const evidence = (overrides = {}) => ({ eligible: true, independentRuns: 5, minRuns: 3, successRate: 0.8, ...overrides });

const approved = (now = () => 2000, overrides = {}) => {
  const candidate = { ...pattern(overrides), activatable: false };
  const request = proposeApproval(candidate, { requestedBy: 'runtime', ttlMs: 600_000, now: () => 1000 });
  return confirmApproval(request, { confirmedBy: 'boss', human: true, patternVersion: request.patternVersion, now });
};

test('context identifiers are explicit, version-bound, and do not infer free text', () => {
  const match = (p, a) => hostMatch({ approval: a, pattern: p, context: context(), evidence: evidence(), now: () => 3000 });
  const legacy = pattern();
  delete legacy.source_context;
  const request = proposeApproval({ ...legacy, activatable: false }, { requestedBy: 'runtime', now: () => 1000 });
  const legacyApproval = confirmApproval(request, { confirmedBy: 'boss', human: true, patternVersion: request.patternVersion, now: () => 2000 });
  assert.equal(match(legacy, legacyApproval).reason, 'no_genesis');
  const unknown = { validated_in: ['similar work'], invalidated_in: [] };
  assert.equal(match(pattern({ source_context: unknown }), approved(() => 2000, { source_context: unknown })).context_match_result.reason, 'no_genesis');
  const invalidated = { validated_in: ['scopeRef:scope-a'], invalidated_in: ['toolName:runtime_replace_json'] };
  assert.equal(match(pattern({ source_context: invalidated }), approved(() => 2000, { source_context: invalidated })).context_match_result.action, 'human_review');
  assert.equal(match(pattern({ source_context: invalidated }), approved()).reason, 'pattern_version_changed');
});

test('deleting invalidated routing is caught by the boundary assertion', async () => {
  const url = new URL('../src/pattern-runtime.js', import.meta.url);
  let source = readFileSync(url, 'utf8');
  source = source.replace("from './contracts.js'", `from '${new URL('../src/contracts.js', import.meta.url).href}'`)
    .replace("from './pattern-approval.js'", `from '${new URL('../src/pattern-approval.js', import.meta.url).href}'`)
    .replace("from './repair-patterns.js'", `from '${new URL('../src/repair-patterns.js', import.meta.url).href}'`);
  const before = source;
  source = source.replace('if (invalidated.length) return Object.freeze', 'if (false && invalidated.length) return Object.freeze');
  assert.notEqual(source, before);
  const mutant = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const sc = { validated_in: ['scopeRef:scope-a'], invalidated_in: ['scopeRef:scope-a'] };
  const result = mutant.matchPattern({ approval: approved(() => 2000, { source_context: sc }),
    pattern: pattern({ source_context: sc }), context: context(), evidence: evidence(), now: () => 3000 });
  assert.throws(() => assert.equal(result.context_match_result.action, 'human_review'));
});

test('deleting the unknown invalidated boundary is detected', async () => {
  let source = readFileSync(new URL('../src/pattern-runtime.js', import.meta.url), 'utf8');
  for (const name of ['contracts', 'pattern-approval', 'repair-patterns'])
    source = source.replace(`from './${name}.js'`, `from '${new URL(`../src/${name}.js`, import.meta.url).href}'`);
  const changed = source.replace('if (source.invalidated_in.some(item =>', 'if (false && source.invalidated_in.some(item =>');
  assert.notEqual(changed, source);
  const mutant = await import(`data:text/javascript;base64,${Buffer.from(changed).toString('base64')}`);
  const sc = { ...sourceContext(), invalidated_in: ['unstructured context'] };
  const result = mutant.createHostContextMatcher(observeContext).match({ taskId: 't', attemptId: 'a', runVersion: 1,
    approval: approved(() => 2000, { source_context: sc }), pattern: pattern({ source_context: sc }),
    context: context(), evidence: evidence(), now: () => 3000 });
  assert.throws(() => assert.equal(result.context_match_result.action, 'downgrade'));
});

test('removing the final observation recheck permits stale evidence', async () => {
  let source = readFileSync(new URL('../src/pattern-runtime.js', import.meta.url), 'utf8');
  for (const name of ['contracts', 'pattern-approval', 'repair-patterns'])
    source = source.replace(`from './${name}.js'`, `from '${new URL(`../src/${name}.js`, import.meta.url).href}'`);
  const changed = source.replace('return JSON.stringify(evidence) === saved.evidence;', 'return true;');
  assert.notEqual(changed, source);
  const mutant = await import(`data:text/javascript;base64,${Buffer.from(changed).toString('base64')}`);
  let changedRef = false;
  const observer = input => {
    const result = observeContext(input);
    if (changedRef) result.checks.context.evidenceRef = 'fixture:changed';
    return result;
  };
  const args = { taskId: 'task', attemptId: 'attempt', runVersion: 1, pattern: pattern(), approval: approved(),
    context: context(), evidence: evidence(), now: () => 3000 };
  const matcher = mutant.createHostContextMatcher(observer);
  const decision = matcher.match(args);
  assert.equal(decision.hit, true);
  changedRef = true;
  assert.throws(() => assert.equal(matcher.verify(decision, { taskId: 'task', attemptId: 'attempt', runVersion: 1 }), false));
});

test('host observations must bind all identities and four separate dimensions', () => {
  const source_context = { validated_in: ['scopeRef:scope-a'], invalidated_in: [], genesis: {
    original_problem: 'problem', origin_reference_frame: 'frame', creator_context: 'context', explicit_premises: ['premise'], unknown_boundaries: [] }, last_context_check: '2026-01-01T00:00:00Z' };
  const p = pattern({ source_context });
  const approval = approved(() => 2000, { source_context });
  const args = { taskId: 'task', attemptId: 'attempt', runVersion: 1, pattern: p, approval,
    context: context(), evidence: evidence(), now: () => 3000 };
  const values = { original_problem: 'problem', context: 'context', reference_frame: 'frame', premises: ['premise'] };
  const checks = Object.fromEntries(Object.entries(values).map(([key, value]) => {
    const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    return [key, { expected: digest, observed: digest, evidenceRef: `host:${key}` }];
  }));
  const observe = input => ({ ...input, checks });
  const matcher = createHostContextMatcher(observe);
  const hit = matcher.match(args);
  assert.equal(hit.hit, true);
  assert.equal(matcher.verify(hit, { taskId: 'task', attemptId: 'attempt', runVersion: 1 }), true);
  assert.equal(matcher.verify(hit, { taskId: 'foreign', attemptId: 'attempt', runVersion: 1 }), false);
  let currentChecks = checks;
  const mutableMatcher = createHostContextMatcher(input => ({ ...input, checks: currentChecks }));
  const beforeChange = mutableMatcher.match(args);
  assert.equal(mutableMatcher.verify(beforeChange, { taskId: 'task', attemptId: 'attempt', runVersion: 1 }), true);
  currentChecks = { ...checks, context: { ...checks.context, evidenceRef: 'host:changed' } };
  assert.equal(mutableMatcher.verify(beforeChange, { taskId: 'task', attemptId: 'attempt', runVersion: 1 }), false);
  for (const key of Object.keys(checks)) {
    const bad = { ...checks, [key]: { ...checks[key], observed: 'different' } };
    assert.equal(createHostContextMatcher(input => ({ ...input, checks: bad })).match(args).reason, 'context_mismatch');
  }
  for (const key of ['taskId', 'attemptId', 'patternVersion', 'runVersion']) {
    assert.equal(createHostContextMatcher(input => ({ ...input, [key]: 'foreign', checks })).match(args).hit, false);
  }
  assert.equal(matchPattern(args).hit, false);
  const mismatchChecks = { ...checks, context: { ...checks.context, observed: 'different' } };
  const mismatchMatcher = createHostContextMatcher(input => ({ ...input, checks: mismatchChecks }));
  const reviewedMismatch = mismatchMatcher.match({ ...args, effect: 'irreversible' });
  assert.equal(reviewedMismatch.context_match_result.action, 'human_review');
  assert.equal(reviewedMismatch.context_match_result.observation.basis, 'host_declared_identifiers');
  assert.equal(reviewedMismatch.context_match_result.observation.checks.context.observed, 'different');
  assert.equal(mismatchMatcher.verify(reviewedMismatch, { taskId: 'task', attemptId: 'attempt', runVersion: 1 }), false);
  assert.equal(mismatchMatcher.match({ ...args, effect: 'read' }).context_match_result.action, 'downgrade');
  const high = { ...p, layer: 'L1' };
  assert.equal(mismatchMatcher.match({ ...args, pattern: high, approval: approved(() => 2000, { source_context, layer: 'L1' }) }).context_match_result.action, 'human_review');
  assert.equal(matchPattern({ ...args, pattern: high }).reason, 'pattern_version_changed');
  for (const key of ['trigger', 'toolName', 'recipeId', 'recipeVersion']) {
    assert.equal(hostMatch({ ...args, pattern: { ...p, [key]: 'changed' } }).reason, 'pattern_version_changed');
  }
  const unknown = { ...source_context, genesis: { ...source_context.genesis, creator_context: 'unknown' } };
  assert.equal(matcher.match({ ...args, pattern: pattern({ source_context: unknown }),
    approval: approved(() => 2000, { source_context: unknown }) }).context_match_result.action, 'downgrade');
  for (const incomplete of [{ ...source_context, last_context_check: 'bad' },
    { ...source_context, genesis: { ...source_context.genesis, unknown_boundaries: null } }]) {
    const result = matcher.match({ ...args, pattern: pattern({ source_context: incomplete }),
      approval: approved(() => 2000, { source_context: incomplete }) }).context_match_result;
    assert.equal(result.action, 'downgrade');
    assert.equal(result.status, 'unknown');
    assert.equal(result.matched, null);
  }
  const unclear = { ...source_context, invalidated_in: ['A previously failed natural language context'] };
  assert.equal(matcher.match({ ...args, pattern: pattern({ source_context: unclear }),
    approval: approved(() => 2000, { source_context: unclear }) }).context_match_result.reason, 'uncomparable_invalidated_context');
  const unrelated = Object.fromEntries(Object.keys(checks).map(key => [key, { expected: 'same', observed: 'same', evidenceRef: 'host:other' }]));
  assert.equal(createHostContextMatcher(input => ({ ...input, checks: unrelated })).match(args).reason, 'context_mismatch');
});

test('the sixth identical case is served by the approved pattern without another analysis', () => {
  const approval = approved();
  const hit = hostMatch({ approval, pattern: pattern(), context: context(), evidence: evidence(), now: () => 3000 });
  assert.equal(hit.hit, true);
  assert.equal(hit.reason, 'approved_pattern_hit');
  assert.equal(hit.analysesSuppressed, true, 'A hit must actually suppress analysis.');
  const recorded = recordPatternHit(hit, { at: () => 3500 });
  assert.equal(recorded.patternId, 'pattern:abc');
  assert.equal(recorded.analysesSuppressed, true);
});

test('an unapproved, pending or revoked pattern abstains instead of acting', () => {
  const request = proposeApproval({ ...pattern(), activatable: false }, { requestedBy: 'runtime', now: () => 1000 });
  for (const approval of [null, request, revokeApproval(approved(), { revokedBy: 'boss', reason: 'too broad', now: () => 2500 })]) {
    const hit = hostMatch({ approval, pattern: pattern(), context: context(), evidence: evidence(), now: () => 3000 });
    assert.equal(hit.hit, false);
    assert.equal(hit.analysesSuppressed, false, 'Abstaining must not suppress analysis.');
  }
});

test('a different scope, trigger or tool is out of scope even with a valid approval', () => {
  const approval = approved();
  for (const [key, value] of [['scopeRef', 'scope-b'], ['trigger', 'execution_error'], ['toolName', 'runtime_write_json']]) {
    const hit = hostMatch({ approval, pattern: pattern(), context: context({ [key]: value }), evidence: evidence(), now: () => 3000 });
    assert.equal(hit.hit, false, key);
    assert.equal(hit.reason, `out_of_scope:${key}`, key);
    assert.equal(hit.analysesSuppressed, false, key);
  }
});

test('a changed template version abstains rather than reusing an old pattern', () => {
  const approval = approved();
  const moved = hostMatch({ approval, pattern: pattern(), context: context({ recipeVersion: '2' }),
    evidence: evidence(), now: () => 3000 });
  assert.equal(moved.hit, false);
  assert.equal(moved.reason, 'out_of_scope:recipeVersion');
});

test('insufficient evidence abstains even when the approval is otherwise valid', () => {
  const approval = approved();
  for (const item of [evidence({ eligible: false }), evidence({ independentRuns: 1 }), null]) {
    const hit = hostMatch({ approval, pattern: pattern(), context: context(), evidence: item, now: () => 3000 });
    assert.equal(hit.hit, false);
    assert.equal(hit.reason, 'evidence_insufficient');
  }
});

test('reuse applies policy thresholds even when the evidence claims to qualify', () => {
  const approval = approved();
  const match = item => hostMatch({ approval, pattern: pattern(), context: context(), evidence: item, now: () => 3000 });
  for (const item of [evidence({ independentRuns: 3, minRuns: 3 }), evidence({ successRate: 0.69 }),
    evidence({ successRate: undefined }), evidence({ minRuns: 6 })]) {
    assert.equal(match(item).reason, 'evidence_insufficient');
  }
  assert.equal(match(evidence({ successRate: 0.70 })).hit, true);
});

test('editing the approved pattern stops the hit without touching the approval record', () => {
  const approval = approved();
  const edited = hostMatch({ approval, pattern: pattern({ statement: 'Replace anything.' }),
    context: context(), evidence: evidence(), now: () => 3000 });
  assert.equal(edited.hit, false);
  assert.equal(edited.reason, 'pattern_version_changed');
  assert.equal(approval.status, 'confirmed', 'The record itself is untouched; only its effect lapses.');
});

test('revocation restores the original behaviour', () => {
  const approval = approved();
  assert.equal(hostMatch({ approval, pattern: pattern(), context: context(), evidence: evidence(), now: () => 3000 }).hit, true);
  const revoked = revokeApproval(approval, { revokedBy: 'boss', reason: 'over-broad', now: () => 3100 });
  const after = hostMatch({ approval: revoked, pattern: pattern(), context: context(), evidence: evidence(), now: () => 3200 });
  assert.equal(after.hit, false);
  assert.equal(after.analysesSuppressed, false);
});

test('a rollback restores the version but demands a fresh review', () => {
  const v1 = approved(() => 2000);
  const v2 = approved(() => 2500, { statement: 'Replace anything.' });
  const plan = planRollback({ approval: v2, history: [v1, v2], targetVersion: v1.patternVersion,
    reason: 'v2 proved too broad' });
  assert.equal(plan.rollbackTo, v1.patternVersion);
  assert.equal(plan.requiresReview, true, 'Restoring content must not restore the ticket.');
  assert.equal(plan.supersededVersion, v2.patternVersion);
  const applied = applyRollback({ approval: v2, plan, now: () => 4000 });
  assert.equal(applied.restored.status, 'pending');
  assert.equal(applied.restored.reviewTicket, undefined, 'A rolled-back version may not keep a live ticket.');
  assert.equal(applied.retired.status, 'superseded');
  assert.equal(applied.requiresReview, true);
  // Until re-confirmed, the rolled-back pattern does not hit.
  const hit = hostMatch({ approval: applied.restored, pattern: pattern(), context: context(),
    evidence: evidence(), now: () => 4100 });
  assert.equal(hit.hit, false);
});

test('rollback refuses unknown targets, the current version, and a dead approval', () => {
  const v1 = approved(() => 2000);
  const v2 = approved(() => 2500, { statement: 'Replace anything.' });
  assert.throws(() => planRollback({ approval: v2, history: [v1], targetVersion: 'f'.repeat(64), reason: 'x' }),
    { code: 'rollback_target_not_found' });
  assert.throws(() => planRollback({ approval: v2, history: [v1, v2], targetVersion: v2.patternVersion, reason: 'x' }),
    { code: 'invalid_rollback' });
  assert.throws(() => planRollback({ approval: v2, history: [], targetVersion: v1.patternVersion, reason: 'x' }),
    { code: 'invalid_rollback' });
  assert.throws(() => applyRollback({ approval: revokeApproval(v2, { revokedBy: 'b', reason: 'r' }),
    plan: { rollbackTo: v1.patternVersion, reason: 'x', requiresReview: true } }), { code: 'invalid_rollback' });
});

test('a hit record cannot be fabricated from an abstention', () => {
  const approval = approved();
  const miss = hostMatch({ approval, pattern: pattern(), context: context({ scopeRef: 'elsewhere' }),
    evidence: evidence(), now: () => 3000 });
  assert.throws(() => recordPatternHit(miss), { code: 'invalid_pattern_hit' });
  assert.throws(() => recordPatternHit(null), { code: 'invalid_pattern_hit' });
});

test('the approved version is the pattern version, so matching and approval cannot drift apart', () => {
  const approval = approved();
  assert.equal(patternVersionOf(pattern()), approval.patternVersion);
});
