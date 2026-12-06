import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHost } from './helpers/host.js';
import * as hostEntry from '../src/host-plugin.js';
import { RuntimeStore } from '../src/store.js';

test('host dispatch persists its configured context and an unapproved lookup stays unknown', async t => {
  const host = await createHost(t);
  const stateDir = mkdtempSync(join(host.root, 'context-state-'));
  const taskId = randomUUID();
  const contextObservation = { original_problem: 'test problem', context: 'test setting', reference_frame: 'test frame', premises: ['test premise'] };
  writeFileSync(join(host.storage, 'source.csv'), 'id,name\nb,Beta\na,Alpha\n');
  let legacyCalls = 0;
  const config = { enabled: true, stateDir, workspaceRoot: host.storage,
    contextObserver: () => { legacyCalls++; return {}; },
    tasks: [{ taskId, recipeId: 'csv-normalize', recipeVersion: '1', goal: 'Normalize the CSV.', scopeRef: 'host-scope',
      workspaceRoot: host.storage, inputs: { inputFile: 'source.csv', outputFile: 'output.csv' }, deadlineAt: Date.now() + 60000,
      allowedTools: ['runtime_write_text'], contextObservation }] };
  const fiber = await host.ctx.plugin(hostEntry.plugin, config);
  await fiber.await();
  try {
    const agent = await host.agent('context-caller');
    const result = await host.execute('runtime_run', { arguments: { taskRef: taskId }, agent });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.value.status, 'completed');
    const store = new RuntimeStore(join(stateDir, 'runtime.sqlite'));
    try {
      const binding = store.getNativeContextBinding(taskId);
      assert.deepEqual(binding.context, contextObservation);
      const attempt = store.getLatestAttempt(taskId);
      const run = store.getRun(taskId);
      const lookup = await host.execute('runtime_native_context', { agent, arguments: { taskId, attemptId: attempt.attemptId,
        runVersion: run.version, patternId: 'unapproved', patternVersion: '0'.repeat(64) } });
      assert.equal(lookup.isError, false, JSON.stringify(lookup.content));
      assert.equal(lookup.value.status, 'unknown');
      assert.equal(legacyCalls, 0);
    } finally { store.close(); }
  } finally { await fiber.dispose(); }
});
