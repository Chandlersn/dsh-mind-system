import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyProblem } from 'dsh-mind-system/clis-classifier';
import { createRuntime } from 'dsh-mind-system/valves';
import { applyBridgeCheck, bridgePolicy, checkInterpretation } from '../runtime/src/meta-evaluation.js';
import { readDecisions } from '../valves/src/store.js';

test('bundled runtime consumes a classifier hint and the valves ledger retains the result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mind-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const classification = classifyProblem({ description: 'Production, buffering and demand',
    answers: { q1_simultaneous_mutual_definition: 'no', q2_delayed_mutual_influence: 'yes',
      q3_strict_irreversible_order: 'no', q4_coexisting_causal_structures: 'no' },
    clis_hints: { leverage_point: 'buffer' } });
  const proposal = { causal_type: classification.causal_type, bridge_context: classification.bridge_context,
    from_axis: 'production', to_axis: 'demand', proposed_bridge: 'production to demand',
    known_axes: ['production', 'demand', 'buffer'], existing_bridges: [],
    bridge_evidence: { path: ['production', 'buffer', 'demand'] } };
  const task = { taskId: 'bridge-members', workspaceRoot: root, scopeRef: 'test', inputs: { bridge: proposal } };
  const attempt = { attemptId: 'attempt', candidate: { effect: 'read' } };
  const context = { run: { task }, attempt, previousCheck: null, caseRef: 'case',
    trigger: 'execution_error', store: { countBridgeFailures: () => 0 }, policy: bridgePolicy() };
  const interpretation = checkInterpretation(context, () => ({ taskId: task.taskId,
    attemptId: attempt.attemptId, version: '1', source: 'fixture', evidenceRef: 'observation',
    frame: 'independent', supportsInterpretation: true }));
  const result = applyBridgeCheck(interpretation, context);
  assert.equal(result.route, 'pass');
  assert.equal(result.action, 'human_review');
  assert.equal(result.bridge_check_result.missing_intermediate, 'buffer');
  assert.equal(result.bridge_check_result.exploration.causal_type, 'cyclic');
  assert.equal(result.bridge_check_result.exploration.review_tool, 'clis_bridge_explore');
  assert.equal(result.bridge_check.result, 'construct_first');
  const valves = createRuntime({ storageDir: root });
  const written = await valves.recordBridgeCheck(result.bridge_check, { from_axis: proposal.from_axis,
    to_axis: proposal.to_axis, taskId: task.taskId, caseRef: 'case', checkId: 'check' });
  assert.equal(written, true);
  const rows = await readDecisions(root);
  assert.deepEqual(rows.find(row => row.kind === 'trace')?.bridge_check, result.bridge_check);
});
