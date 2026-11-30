import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { plugin as executionRuntime } from '../runtime/src/host-plugin.js';
import { createHost } from '../runtime/test/helpers/host.js';

test('the host checks sorted row multiplicity before persisting task completion', async t => {
  let runtime;
  t.after(async () => runtime?.dispose());
  const host = await createHost(t);
  const input = 'b\r\na\r\na\r\n';
  const sorted = 'a\na\nb\n';
  const expected = [
    { id: 'full', output: sorted, state: 'completed', acceptance: 'pass' },
    { id: 'deduplicated', output: 'a\nb\n', state: 'waiting_human', acceptance: 'verifier_disagreement' },
    { id: 'substituted', output: 'a\nb\nb\n', state: 'waiting_human', acceptance: 'verifier_disagreement' },
    { id: 'out-of-order', output: 'a\nb\na\n', state: 'waiting_human', acceptance: 'verifier_disagreement' },
    { id: 'changed-input', output: sorted, state: 'waiting_human', acceptance: 'unknown', reason: 'independent_goal_input_mismatch' },
    { id: 'different-input-path', output: sorted, state: 'waiting_human', acceptance: 'unknown', reason: 'independent_goal_input_unbound' },
  ];
  const inputSha256 = createHash('sha256').update(input).digest('hex');
  for (const id of ['source', 'changed-source', 'alternate-source']) {
    await writeFile(path.join(host.storage, `${id}.txt`), input);
  }
  const distillationGoals = Object.fromEntries(expected.map(({ id }) => [id, {
    candidate: 'area:sorting', contract: { schemaVersion: 2, output: { path: `${id}.txt` },
      predicate: { id: 'sorted_line_permutation', version: 1,
        spec: { inputPath: id === 'changed-input' ? 'changed-source.txt' : 'source.txt', inputSha256 } } },
  }]));
  runtime = host.ctx.plugin(executionRuntime, { enabled: true, workspaceRoot: host.storage,
    stateDir: path.join(host.storage, 'runtime'), distillationGoals });
  await runtime.await();

  // Reordering the pinned file preserves logical contents but changes the preregistered snapshot.
  await writeFile(path.join(host.storage, 'changed-source.txt'), 'a\r\nb\r\na\r\n');
  const agent = await host.agent('permutation-test');
  for (const { id, output, state, acceptance, reason } of expected) {
    const inputFile = {
      'changed-input': 'changed-source.txt', 'different-input-path': 'alternate-source.txt',
    }[id] ?? 'source.txt';
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId: id, goal: 'Sort the input rows and retain every occurrence.',
      inputs: { inputFile, outputFile: `${id}.txt` },
      recipe: { recipeId: id, tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'line_set', parameters: { expectedLines: ['a', 'b'] } },
        arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content: output, createOnly: true } },
    } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.value.status, state, id);
    assert.equal(result.value.independentAcceptance.status, acceptance, id);
    if (acceptance === 'verifier_disagreement') {
      assert.equal(result.value.reason, 'independent_acceptance_false_accept', id);
      assert.equal(result.value.independentAcceptance.reason, 'false_accept', id);
      assert.equal(result.value.independentAcceptance.selected, 'pass', id);
      assert.equal(result.value.independentAcceptance.independent, 'fail', id);
    }
    if (reason) {
      assert.equal(result.value.reason, 'independent_acceptance_unavailable', id);
      assert.equal(result.value.independentAcceptance.reason, reason, id);
    }
    const persisted = await host.execute('runtime_status', { agent, arguments: { taskId: id } });
    assert.equal(persisted.isError, false, JSON.stringify(persisted.content));
    assert.equal(persisted.value.run.status, state, id);
    assert.equal(persisted.value.run.reason, result.value.reason, id);
  }
});
