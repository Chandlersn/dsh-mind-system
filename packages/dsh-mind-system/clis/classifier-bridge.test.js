import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply, classifyProblem as classifyRoot } from 'dsh-clis';
import { classifyProblem, ClassifierService } from 'dsh-clis/classifier';

function problem(q1, q2, q3, q4, extras = {}) {
  return {
    description: 'The description mentions a leverage point and an unresolved intermediate.',
    answers: {
      q1_simultaneous_mutual_definition: q1, q2_delayed_mutual_influence: q2,
      q3_strict_irreversible_order: q3, q4_coexisting_causal_structures: q4
    }, ...extras
  };
}

test('every four-question decision has its own policy and ignores prose for bridge facts', () => {
  assert.equal(classifyRoot, classifyProblem);
  for (const [inputs, type, policy] of [
    [['yes', 'no', 'no', 'no'], 'structural_duality', 'verify_mutual_definition'],
    [['no', 'yes', 'no', 'no'], 'cyclic', 'locate_leverage_point'],
    [['no', 'no', 'yes', 'no'], 'unidirectional', 'inspect_irreversible_step'],
    [['no', 'no', 'no', 'yes'], 'nested', 'resolve_module_boundary'],
    [['yes', 'yes', 'no', 'no'], 'nested', 'resolve_module_boundary'],
    [['no', 'no', 'no', 'no'], 'unknown', 'explore_causal_type'],
    [['unknown', 'unknown', 'unknown', 'unknown'], 'unknown', 'explore_causal_type']
  ]) {
    const result = classifyRoot(problem(...inputs));
    assert.equal(result.causal_type, type);
    assert.deepEqual(result.bridge_context, { suggested_policy: policy, has_unresolved_intermediate: false });
  }
});

test('classifications use structured irreversible evidence and local cyclic hints', () => {
  for (const [step, unresolved] of [
    [{ status: 'none' }, false], [{ status: 'identified', axis: 'x' }, false],
    [{ status: 'identified', axis: ' ' }, true], [{ status: 'identified' }, true], [{ status: 'unresolved' }, true]
  ]) {
    const sub = problem('no', 'yes', 'no', 'no', {
      clis_hints: { leverage_point: 'x' }, bridge_evidence: { irreversible: step }
    });
    const result = classifyProblem(problem('no', 'no', 'no', 'yes', {
      clis_hints: { leverage_point: 'other' }, sub_problems: [sub]
    }));
    assert.deepEqual(result.bridge_context, { has_unresolved_intermediate: false, suggested_policy: 'resolve_module_boundary' });
    assert.deepEqual(result.sub_modules[0].classification.bridge_context, {
      has_unresolved_intermediate: unresolved, suggested_policy: 'locate_leverage_point', leverage_point_hint: 'x'
    });
  }
  for (const leverage_point of [null, 2, ' ']) {
    const cyclic = classifyProblem(problem('no', 'yes', 'no', 'no', { clis_hints: { leverage_point } }));
    assert.equal(Object.hasOwn(cyclic.bridge_context, 'leverage_point_hint'), false);
  }
});

test('registered classifier tool projects the service bridge context', async () => {
  const tools = new Map();
  apply({ tools: { register: tool => tools.set(tool.name, tool) }, on: () => () => {},
    'clis.causalClassifier': ClassifierService.prototype });
  const tool = tools.get('clis_classify');
  const result = await tool.execute({ description: 'loop', q1: 'no', q2: 'yes', q3: 'no', q4: 'no',
    bridge_evidence: { irreversible: { status: 'unresolved' } }, clis_hints: { leverage_point: 'x' } });
  assert.deepEqual(result.bridge_context, {
    has_unresolved_intermediate: true, suggested_policy: 'locate_leverage_point', leverage_point_hint: 'x'
  });
});
