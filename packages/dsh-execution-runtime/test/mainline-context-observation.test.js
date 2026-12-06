import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { diagnoseMainlineContext, mainlineRuleUsage, observeMainlineDecision } from '../src/mainline-build.js';

const valveTrace = [
  new URL('../../valves/src/trace.js', import.meta.url),
  new URL('../../dsh-valves/src/trace.js', import.meta.url),
].find(existsSync);
assert.ok(valveTrace, 'Could not locate the valves trace module');
const { normalizeRuleUsage } = await import(valveTrace.href);

const identity = Object.freeze({ kind: 'mainline_phase_decision', taskId: 'mainline-build:real', runVersion: 4,
  phase: 'repair', implementationSha256: 'a'.repeat(64), targetSha256: 'b'.repeat(64),
  patternId: 'pattern', patternVersion: 'c'.repeat(64) });
const checks = Object.fromEntries(['original_problem', 'context', 'reference_frame', 'premises'].map(key => [key,
  { expected: 'd'.repeat(64), observed: 'e'.repeat(64), evidenceRef: `native-context:${key}` }]));

test('mainline observation is bounded and identity-bound', () => {
  const result = observeMainlineDecision(value => ({ identity: value, checks }), identity);
  assert.equal(result.status, 'observed');
  assert.equal(result.semanticProof, false);
  assert.deepEqual(result.identity, identity);
  assert.deepEqual(result.checks, checks);
  assert.equal(Object.hasOwn(result.identity, 'attemptId'), false);
});

test('declaration comparisons and invalidation are diagnostic only', () => {
  const genesis = { original_problem: 'drift', creator_context: 'build', origin_reference_frame: 'repository',
    explicit_premises: ['checked'], unknown_boundaries: [] };
  const pattern = { scopeRef: 'scope', trigger: 'confirmed_build_drift', toolName: 'repair-target', recipeId: 'mainline-build',
    recipeVersion: 'version', source_context: { genesis, validated_in: [], invalidated_in: [], last_context_check: '2026-12-01T00:00:00Z' } };
  const values = { original_problem: genesis.original_problem, context: genesis.creator_context,
    reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises };
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const observed = { status: 'observed', checks: Object.fromEntries(Object.entries(values).map(([key, value]) =>
    [key, { expected: hash(value), observed: hash(value), evidenceRef: key }])) };
  const match = diagnoseMainlineContext(pattern, observed);
  assert.equal(match.context_status, 'match');
  assert.equal(match.authorization, false);
  assert.equal(match.semanticProof, false);
  const cases = [match, diagnoseMainlineContext(pattern, { status: 'unknown' }),
    diagnoseMainlineContext({ ...pattern, source_context: { ...pattern.source_context,
      invalidated_in: ['toolName:repair-target'] } }, observed)];
  for (const diagnostic of cases) {
    const usage = mainlineRuleUsage('pattern', 'version', diagnostic);
    assert.deepEqual(normalizeRuleUsage(usage), usage);
    assert.equal(Object.hasOwn(usage, 'basis'), false);
    assert.equal(Object.hasOwn(usage, 'boundary_action'), false);
  }
  const changed = structuredClone(observed);
  changed.checks.context.observed = 'f'.repeat(64);
  assert.deepEqual(diagnoseMainlineContext(pattern, changed).context_delta, ['context']);
  assert.equal(diagnoseMainlineContext(pattern, changed).context_status, 'mismatch');
  changed.checks.context.expected = 'f'.repeat(64);
  assert.equal(diagnoseMainlineContext(pattern, changed).context_status, 'unknown');
  assert.equal(diagnoseMainlineContext({ ...pattern, source_context: { ...pattern.source_context,
    invalidated_in: ['toolName:repair-target'] } }, observed).boundary_action, 'human_review');
  assert.equal(diagnoseMainlineContext({ ...pattern, source_context: { ...pattern.source_context,
    invalidated_in: ['natural language'] } }, observed).context_status, 'unknown');
  assert.equal(diagnoseMainlineContext({ ...pattern, source_context: { ...pattern.source_context,
    genesis: { ...genesis, creator_context: 'unknown' } } }, observed).mismatch_reason, 'four_dimensions_unverified');
  assert.equal(diagnoseMainlineContext(pattern, { status: 'unknown' }).context_status, 'unknown');
});

test('missing, throwing, forged, stale and malformed observations remain unknown', () => {
  for (const observer of [null, () => { throw new Error('unavailable'); },
    value => ({ identity: { ...value, taskId: 'forged' }, checks }),
    value => ({ identity: { ...value, runVersion: value.runVersion + 1 }, checks }),
    value => ({ identity: { ...value, targetSha256: 'f'.repeat(64) }, checks }),
    value => ({ identity: { ...value, attemptId: 'forged' }, checks }),
    value => ({ identity: value, checks: { ...checks, context: { ...checks.context, evidenceRef: '' } } }),
    value => ({ identity: value, checks: { ...checks, context: { ...checks.context, expected: 'forged' } } }),
    async value => ({ identity: value, checks })]) {
    assert.equal(observeMainlineDecision(observer, identity).status, 'unknown');
  }
});
