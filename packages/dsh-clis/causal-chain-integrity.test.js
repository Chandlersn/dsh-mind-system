import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { checkCausalChainIntegrity as check, classifyProblem } from 'dsh-clis';
import { checkCausalChainIntegrity as strategyExport } from 'dsh-clis/strategy';
import { checkCausalChainIntegrity as standalone, POLICY_VERSION, reviewBridgeHypotheses } from 'dsh-clis/strategies/causal-chain-integrity';

function segment(causal_type, bridge_evidence = {}, clis_hints = {}) {
  return { causal_type, from_axis: 'a', to_axis: 'b', known_axes: ['x', 'a', 'b', 'other'],
    proposed_bridge: 'a to b', existing_bridges: [], clis_hints,
    bridge_evidence: { path: ['a', 'x', 'b'], ...bridge_evidence } };
}
function pairedLeverage(evaluate) {
  const outcomes = ['x', 'other'].map(leverage_point => {
    const classified = classifyProblem({ description: 'feedback', answers: {
      q1_simultaneous_mutual_definition: 'no', q2_delayed_mutual_influence: 'yes',
      q3_strict_irreversible_order: 'no', q4_coexisting_causal_structures: 'no'
    }, clis_hints: { leverage_point } });
    const decision = evaluate({ ...segment(classified.causal_type), bridge_context: classified.bridge_context });
    return [decision.result, decision.missing_intermediate];
  });
  assert.deepEqual(outcomes, [['construct_first', 'x'], ['direct_bridge', undefined]]);
}
function pairedUnknown(evaluate) {
  const outcomes = ['unknown', 'unidirectional'].map(type => {
    const d = evaluate(segment(type, { irreversible: { status: 'none' } }));
    return [d.result, d.causal_type_misjudged];
  });
  assert.deepEqual(outcomes, [['blocked', true], ['direct_bridge', undefined]]);
}

test('the bridge review distinguishes discovery from new cases and requires different predictions', () => {
  const hypotheses = [{ id: 'delay', axis: 'buffer delay' }, { id: 'demand', axis: 'demand change' }];
  const candidateCase = (id, phase, observed_outcome, delay, demand) => ({
    id, phase, source_state: 'same production', observed_outcome,
    evidence_ref: `observation:${id}`, predictions: { delay, demand }
  });
  const discovery = [
    candidateCase('d1', 'discovery', 'low', 'low', 'low'),
    candidateCase('d2', 'discovery', 'high', 'high', 'low'),
  ];
  const review = (...cases) => reviewBridgeHypotheses({ hypotheses, cases });
  assert.equal(review(discovery[0]).reason, 'missing_source_contrast');
  assert.equal(review(...discovery).reason, 'missing_validation');
  assert.equal(review(...discovery, candidateCase('v', 'validation', 'low', 'low', 'low')).reason, 'validation_does_not_distinguish');
  assert.equal(review(...discovery, candidateCase('v', 'validation', 'high', 'low', 'high')).reason, 'validation_mismatch');
  const confirmed = review(...discovery, candidateCase('v', 'validation', 'high', 'high', 'low'));
  assert.equal(confirmed.status, 'candidate_supported');
  assert.equal(confirmed.candidate_id, 'delay');
  assert.equal(confirmed.basis, 'caller_declared');
  assert.throws(() => review(...discovery, {
    ...candidateCase('v', 'validation', 'high', 'high', 'low'), evidence_ref: discovery[0].evidence_ref
  }), /unique ID, evidence reference/);
});

test('delivery review distinguishes a changed decision, a retained decision and a regression', () => {
  const hypotheses = [{ id: 'catalog', axis: 'directory listing' }, { id: 'approval', axis: 'current approval' }];
  const frame = { observer: 'delivery endpoint', criterion: 'returned the requested revision' };
  const sample = (id, phase, observed_outcome, approval) => ({ id, phase, source_state: 'listed',
    observed_outcome, predictions: { catalog: 'deliver', approval }, evidence_ref: `test:${id}` });
  const cases = [sample('active', 'discovery', 'deliver', 'deliver'), sample('paused', 'discovery', 'deny', 'deny'),
    sample('fresh-active', 'validation', 'deliver', 'deliver'), sample('fresh-paused', 'validation', 'deny', 'deny')];
  const run = (rows, extra = {}) => reviewBridgeHypotheses({ hypotheses, cases: rows, frame, baseline_id: 'catalog', ...extra });
  const report = run(cases);
  assert.equal(report.status, 'candidate_supported');
  assert.deepEqual(report.judgement_frame, frame);
  assert.equal(report.projection.status, 'counterexample_observed');
  assert.deepEqual(report.projection.witness.cases.map(row => row.evidence_ref), ['test:active', 'test:paused']);
  assert.equal(report.behavior_comparison.basis, 'reported_predictions');
  assert.equal(report.behavior_comparison.disagreements[0].classification, 'baseline_counterexample');
  assert.equal(report.behavior_comparison.agreements[0].classification, 'retained');
  assert.equal(run(cases, { baseline_id: 'approval' }).behavior_comparison, null);
  const regression = run([...cases, sample('unexpected-denial', 'validation', 'deliver', 'deny')]);
  assert.equal(regression.reason, 'validation_mismatch');
  assert.equal(regression.behavior_comparison.regression, 'observed');
  const sparse = run([cases[0]], { frame: undefined, baseline_id: undefined });
  assert.equal(sparse.projection.status, 'no_counterexample_observed');
  assert.equal(sparse.judgement_frame, null);
  assert.equal(sparse.behavior_comparison, null);
  assert.throws(() => run(cases, { baseline_id: 'absent' }), TypeError);
  assert.throws(() => run(cases, { frame: { observer: 'endpoint' } }), TypeError);
});

test('frame and baseline comparison break a projection tie that alone stays inconclusive', () => {
  const hypotheses = [{ id: 'old', axis: 'old rule' }, { id: 'new', axis: 'new rule' }];
  const frame = { observer: 'delivery endpoint', criterion: 'matched observed outcome' };
  const sample = (id, phase, outcome, old, fresh) => ({ id, phase, source_state: 'listed',
    observed_outcome: outcome, evidence_ref: `gate:${id}`, predictions: { old, new: fresh } });
  // Both rules fit discovery: projection alone cannot choose between them.
  const discovery = [
    sample('d1', 'discovery', 'deny', 'deny', 'deny'),
    sample('d2', 'discovery', 'deliver', 'deliver', 'deliver'),
  ];
  const selection = [sample('s1', 'selection', 'deny', 'deliver', 'deny')];
  // Independent holdout includes a baseline mistake and a retained result.
  const validation = [
    sample('v1', 'validation', 'deny', 'deliver', 'deny'),
    sample('v2', 'validation', 'deliver', 'deliver', 'deliver'),
  ];
  const cases = [...discovery, ...selection, ...validation];
  const plain = reviewBridgeHypotheses({ hypotheses, cases });
  assert.equal(plain.status, 'inconclusive', 'without a frame the tie must remain');
  assert.equal(plain.reason, 'multiple_discovery_matches');
  assert.equal(plain.behavior_comparison, null);

  const run = rows => reviewBridgeHypotheses({ hypotheses, cases: rows, frame, baseline_id: 'old' });
  assert.equal(run([...discovery, ...validation]).reason, 'multiple_discovery_matches');
  const selectedOnly = run([...discovery, ...selection]);
  assert.equal(selectedOnly.status, 'needs_evidence');
  assert.equal(selectedOnly.reason, 'missing_validation');
  assert.equal(selectedOnly.behavior_comparison.regression, 'unknown');
  assert.throws(() => run([...discovery, ...selection, { ...selection[0], id: 'duplicate', phase: 'validation' }]), /unique ID, evidence reference/);

  const framed = run(cases);
  assert.equal(framed.basis, 'caller_declared_with_frame', 'frame must change the reported basis');
  assert.equal(framed.status, 'candidate_supported', 'frame-enabled comparison breaks the tie');
  assert.equal(framed.candidate_id, 'new');
  assert.equal(framed.tie_broken_by, 'selection_baseline_comparison');
  assert.deepEqual(framed.selection_comparison.disagreements.map(row => row.id), ['s1']);
  assert.deepEqual(framed.behavior_comparison.disagreements.map(row => row.id), ['v1']);
  assert.equal(framed.behavior_comparison.regression, 'not_observed');
  const regression = run([...cases, sample('v3', 'validation', 'deny', 'deny', 'deliver')]);
  assert.equal(regression.candidate_id, 'new');
  assert.equal(regression.reason, 'validation_mismatch');
  assert.equal(regression.behavior_comparison.regression, 'observed');
  // Self-comparison cannot break a tie: no meaningful baseline contrast.
  const self = reviewBridgeHypotheses({ hypotheses, cases, frame, baseline_id: 'new' });
  assert.equal(self.status, 'inconclusive');
  assert.equal(self.behavior_comparison, null);
});

test('frame and baseline do not rewrite a uniquely supported discovery', () => {
  const hypotheses = [{ id: 'old', axis: 'old rule' }, { id: 'new', axis: 'new rule' }];
  const frame = { observer: 'delivery endpoint', criterion: 'matched observed outcome' };
  const sample = (id, phase, outcome, old, fresh) => ({ id, phase, source_state: 'listed',
    observed_outcome: outcome, evidence_ref: `keep:${id}`, predictions: { old, new: fresh } });
  const discovery = [
    sample('d1', 'discovery', 'deny', 'deliver', 'deny'),
    sample('d2', 'discovery', 'deliver', 'deliver', 'deliver'),
  ];
  const validation = [sample('v1', 'validation', 'deliver', 'deny', 'deliver')];
  const framed = reviewBridgeHypotheses({ hypotheses, cases: [...discovery, ...validation], frame, baseline_id: 'old' });
  assert.equal(framed.status, 'candidate_supported');
  assert.equal(framed.candidate_id, 'new');
  assert.equal(framed.tie_broken_by, undefined, 'no tie was broken');
  assert.equal(framed.behavior_comparison.regression, 'not_observed');
});

test('public strategy exports agree and distinguish on-path from off-path leverage', () => {
  assert.equal(check, strategyExport);
  assert.equal(check, standalone);
  pairedLeverage(check);
});
test('unknown type blocks even when one-way evidence could permit a bridge', () => pairedUnknown(check));

test('cyclic endpoints, missing leverage, incomplete paths, and explicit policy overrides', () => {
  const evaluate = (node, facts = {}, options) => check(segment('cyclic', facts, { leverage_point: node }), options);
  assert.equal(evaluate('b').result, 'transfer');
  assert.equal(evaluate('a').result, 'direct_bridge');
  assert.equal(evaluate(undefined).result, 'blocked');
  for (const path of [null, ['a'], ['b', 'x', 'a'], ['a', 'unlisted', 'b'], ['a', 'a', 'b']]) {
    assert.equal(evaluate('x', { path }).result, 'blocked');
  }
  assert.equal(evaluate('x', {}, { maxPathNodes: 2 }).result, 'blocked');
  const result = evaluate('other', {}, { pathPosition: () => 'inside', policyVersion: 'alternate' });
  assert.equal(result.missing_intermediate, 'other');
  assert.equal(result.policy_version, 'alternate');
  assert.equal(evaluate('other', {}, { pathPosition: () => 'invalid' }).result, 'blocked');
});

test('structural duality checks independent existence and prior bridges of the chosen type', () => {
  const dual = (independent, duality_check) => segment('structural_duality', {
    from_independent_without_to: independent, irreversible: { status: 'none' }
  }, { duality_check });
  for (const [observed, hint, expected] of [
    [false, false, 'construct_first'], [undefined, undefined, 'construct_first'],
    [undefined, true, 'direct_bridge'], [false, undefined, 'direct_bridge']
  ]) assert.equal(check(dual(observed, hint)).result, expected);
  const reclassified = check(dual(true, true));
  assert.equal(reclassified.result, 'direct_bridge');
  assert.equal(reclassified.causal_type_misjudged, true);
  const input = { ...dual(false, true), existing_bridges: [{ from: 'a', to: 'other', type: 'dual' }] };
  assert.equal(check(input).result, 'direct_bridge');
  assert.equal(check(input, { dualityBridgeType: 'dual' }).result, 'transfer');
});

test('one-way upstream position and irreversible-step evidence', () => {
  const evaluate = (step, upstream_cause, facts = {}) => check(segment('unidirectional',
    { irreversible: step, ...facts }, { upstream_cause }));
  assert.equal(evaluate({ status: 'none' }, '').result, 'blocked');
  assert.equal(evaluate({ status: 'none' }, 'x', { path: null }).result, 'blocked');
  for (const upstream of ['a', 'x', undefined]) {
    const decision = evaluate({ status: 'none' }, upstream);
    assert.equal(decision.result, 'direct_bridge');
    assert.equal(decision.causal_type_misjudged, undefined);
  }
  const offpath = evaluate({ status: 'identified', axis: 'x' }, 'other');
  assert.equal(offpath.result, 'construct_first');
  assert.equal(offpath.missing_intermediate, 'x');
  assert.equal(offpath.causal_type_misjudged, true);
  for (const step of [{ status: 'unresolved' }, { status: 'identified', axis: 'other' }, {}, undefined]) {
    assert.equal(evaluate(step).result, 'blocked');
  }
});

test('nested branches resolve endpoint ownership and recurse with local evidence', () => {
  const module = (name, axes, causal_type) => ({ name, axes, causal_type });
  const evaluate = (modules, options) => check(segment('nested', { modules }), options);
  const a = module('first', ['a'], 'cyclic');
  const b = module('second', ['b'], 'unidirectional');
  assert.equal(evaluate([a, b]).missing_intermediate, '跨类型接口层');
  for (const modules of [null, [{}], [a, a], [a], [a, { ...b, axes: ['a', 'b'] }],
    [a, { ...b, causal_type: 'cyclic' }], [a, { ...b, causal_type: 'unknown' }]]) {
    assert.equal(evaluate(modules).result, 'blocked');
  }
  const inner = { ...module('inner', ['a', 'b'], 'cyclic'), clis_hints: { leverage_point: 'x' },
    bridge_evidence: { path: ['a', 'x', 'b'] } };
  assert.equal(evaluate([inner]).missing_intermediate, 'x');
  assert.equal(evaluate([module('inner', ['a', 'b'], 'cyclic')]).result, 'blocked');
  const outer = { ...inner, causal_type: 'nested', bridge_evidence: { modules: [inner] } };
  assert.equal(evaluate([outer], { maxDepth: 1 }).result, 'blocked');
  assert.equal(evaluate([outer], { maxDepth: 2 }).missing_intermediate, 'x');
});

test('unresolved context vetoes approval while preserving constructive decisions and explicit hints', () => {
  const unresolved = { has_unresolved_intermediate: true, leverage_point_hint: 'x' };
  for (const node of ['b', 'other', 'x', '']) {
    const input = { ...segment('cyclic', {}, { leverage_point: node }), bridge_context: unresolved };
    const d = check(input);
    assert.equal(d.result, node === 'x' ? 'construct_first' : 'blocked');
    assert.equal(d.evidence.includes('bridge_context.has_unresolved_intermediate=true'), ['b', 'other'].includes(node));
  }
});

function verifyContextAdaptation(evaluate) {
  const base = segment('unidirectional', { irreversible: { status: 'none' } });
  const withContext = context_adaptation => ({ ...base, bridge_evidence: { ...base.bridge_evidence, context_adaptation } });
  const different = { from_context: 'production', to_context: 'delivery' };
  const required = { ...different, adaptation: { status: 'required', evidence_ref: 'case:1', missing_intermediate: 'approval' } };
  const complete = { ...different, adaptation: { status: 'complete', evidence_ref: 'case:2' } };
    assert.equal(evaluate(base).result, 'direct_bridge');
    const result = evaluate(withContext(required));
    assert.equal(result.result, 'context_construct_first');
    assert.equal(result.missing_intermediate, 'approval');
    assert.equal(result.exploration.missing_intermediate, 'approval');
    assert.ok(result.evidence.includes('context_adaptation.evidence_ref=case:1'));
    assert.equal(evaluate(withContext(complete)).result, 'direct_bridge');
    assert.equal(evaluate(withContext({ from_context: 'production', to_context: 'production' })).result, 'direct_bridge');
    for (const invalid of [null, {}, different, { ...different, adaptation: { status: 'complete' } },
      { ...different, adaptation: { status: 'required', evidence_ref: 'case:1', missing_intermediate: ' ' } }]) {
      assert.equal(evaluate(withContext(invalid)).result, 'blocked');
    }
    const blocked = { ...withContext(required), causal_type: 'unknown' };
    assert.equal(evaluate(blocked).result, 'blocked');
    const construct = { ...withContext(required), causal_type: 'cyclic', clis_hints: { leverage_point: 'x' } };
    assert.equal(evaluate(construct).result, 'construct_first');
    const transfer = { ...withContext(required), causal_type: 'cyclic', clis_hints: { leverage_point: 'b' } };
    assert.equal(evaluate(transfer).result, 'context_construct_first');
    assert.equal(evaluate({ ...transfer, bridge_context: { has_unresolved_intermediate: true } }).result, 'blocked');
}

test('public bridge entry checks explicitly reported contextual adaptation', () => {
  for (const evaluate of [check, strategyExport, standalone]) verifyContextAdaptation(evaluate);
});

test('invalid inputs block, invalid policy options fail, and decisions identify their policy', () => {
  const input = segment('cyclic');
  for (const invalid of [null, { ...input, from_axis: 'b' }, { ...input, to_axis: '' },
    { ...input, known_axes: ['other'] }, { ...input, proposed_bridge: null },
    { ...input, existing_bridges: [{}] }, { ...input, bridge_evidence: [] },
    { ...input, clis_hints: [] }, { ...input, causal_type: 'invalid' }]) {
    const decision = check(invalid);
    assert.equal(decision.result, 'blocked');
    assert.equal(decision.policy_version, POLICY_VERSION);
    assert.ok(decision.reason.length > 0 && decision.evidence.length > 0);
  }
  for (const invalid of [{ maxPathNodes: 0 }, { maxDepth: -1 }, { policyVersion: '' },
    { dualityBridgeType: '' }, { pathPosition: false }]) assert.throws(() => check(input, invalid), TypeError);
});

test('the paired regression assertions kill mutations of the shipped strategy', async t => {
  const source = await readFile(new URL(import.meta.resolve('dsh-clis/strategies/causal-chain-integrity')), 'utf8');
  for (const [name, original, mutation, verify] of [
    ['ignore inside leverage', "if (located === 'inside') return construct(node,", 'if (false) return construct(node,', pairedLeverage],
    ['treat off-path leverage as inside', "if (located === 'inside') return construct(node,", 'if (true) return construct(node,', pairedLeverage],
    ['remove the unknown guard', "if (type === 'unknown') return verdict(", 'if (false) return verdict(', pairedUnknown],
    ['permit unknown type', "if (type === 'unknown') return verdict('blocked'", "if (type === 'unknown') return verdict('direct_bridge'", pairedUnknown],
    ['permit bridge without contextual adaptation', "result: 'context_construct_first'", "result: 'direct_bridge'", verifyContextAdaptation]
  ]) {
    await t.test(name, async () => {
      assert.equal(source.split(original).length, 2, 'mutation must target one production statement');
      const changed = source.replace(original, mutation);
      const mutant = await import(`data:text/javascript;base64,${Buffer.from(changed).toString('base64')}`);
      assert.throws(() => verify(mutant.checkCausalChainIntegrity), { code: 'ERR_ASSERTION' });
    });
  }
});
