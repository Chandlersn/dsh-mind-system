import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHost } from './helpers/host.js';
import { genesis, sourceContext } from './helpers/pattern-context.js';
import { RuntimeStore } from '../src/store.js';
import { proposeApproval, confirmApproval } from '../src/pattern-approval.js';
import * as hostEntry from '../src/host-plugin.js';

// All approvals and repair history in this test are isolated fixtures, never production evidence.
const signature = 'pattern:native-context-test';
const candidate = { candidateId: 'retry', toolName: 'runtime_write_text', arguments: { path: 'out.txt', content: 'ok' },
  preconditionIds: ['ready'], postconditionIds: ['done'], progressKey: 'cursor', effect: 'read', source: { recipeId: 'csv-normalize', version: '1' } };
function seed(store, root, i) {
  const taskId = `fixture-${i}`;
  store.createRun({ taskId, recipeId: 'csv-normalize', recipeVersion: '1', goal: 'Fixture repair', scopeRef: 'native-test',
    workspaceRoot: root, inputs: {}, deadlineAt: Date.now() + 60000, budget: { maxAnalysisCalls: 10, maxAttempts: 5, maxToolCalls: 10 } });
  const version = () => ({ expectedVersion: store.getRun(taskId).version });
  store.stopRun(taskId, 'waiting_analysis', 'repair_proposed', version());
  const { analysisId } = store.reserveAnalysis(taskId, version());
  store.recordAnalysis(taskId, analysisId, { status: 'proposed', repair: { kind: 'retry_with', candidate,
    diagnosis: { location: 'output', cause: 'wrong_guess', evidenceRefs: [] }, requiresHumanReview: false } }, version());
  const { repairId } = store.startRepair(taskId, analysisId, { ...version(), signature });
  const { attemptId } = store.reserveAttempt(taskId, candidate, version());
  store.markStarted(taskId, attemptId, version());
  store.recordOutcome(taskId, attemptId, { status: 'succeeded' }, { status: 'pass', progress: 'advanced', goalSatisfied: true,
    verifierId: 'csv-source-output', verifierVersion: '1', evidenceRefs: ['fixture:verified'] }, version());
  store.finishRepair(taskId, repairId, { ...version(), attemptId, status: 'settled', succeeded: true });
}

test('configured task pattern match survives remount as historical observation', async t => {
  const host = await createHost(t);
  const stateDir = mkdtempSync(join(host.root, 'native-e2e-'));
  const store = new RuntimeStore(join(stateDir, 'runtime.sqlite'));
  try { for (let i = 0; i < 5; i++) seed(store, host.storage, i); } finally { store.close(); }
  writeFileSync(join(host.storage, 'source.csv'), 'id,name\na,Alpha\n');
  host.ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (exec?.name === 'runtime_write_text' && result?.isError !== true) {
      writeFileSync(join(host.storage, 'output.csv'), 'id,name\na,Wrong\n');
    }
    return decision;
  });
  const taskId = randomUUID();
  const pattern = { patternId: signature, statement: 'Fixture pattern', negativeType: 'out_of_scope_scenario', keywords: ['fixture'],
    scopeRef: 'native-test', recipeId: 'csv-normalize', recipeVersion: '1', toolName: 'runtime_write_text',
    source_context: sourceContext() };
  const pending = proposeApproval({ ...pattern, activatable: false }, { requestedBy: 'test-fixture' });
  const approval = confirmApproval(pending, { human: true, confirmedBy: 'test-fixture', patternVersion: pending.patternVersion });
  const config = { enabled: true, stateDir, workspaceRoot: host.storage, patterns: [pattern], approvals: [approval],
    analysis: { endpoint: 'http://127.0.0.1:1', model: 'test-fixture', apiKey: 'test-fixture' },
    tasks: [{ taskId, recipeId: 'csv-normalize', recipeVersion: '1', goal: 'Fixture normalize', scopeRef: 'native-test',
      workspaceRoot: host.storage, inputs: { inputFile: 'source.csv', outputFile: 'output.csv' }, deadlineAt: Date.now() + 60000,
      allowedTools: ['runtime_write_text'], contextObservation: { original_problem: genesis.original_problem,
        context: genesis.creator_context, reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises } }] };
  const fiber = await host.ctx.plugin(hostEntry.plugin, config);
  await fiber.await();
  try {
    const agent = await host.agent('native-e2e');
    const run = await host.execute('runtime_run', { agent, arguments: { taskRef: taskId } });
    assert.equal(run.isError, false, JSON.stringify(run.content));
    assert.equal(run.value.analysis?.status, 'pattern_applied', JSON.stringify(run.value));
    const reader = new RuntimeStore(join(stateDir, 'runtime.sqlite'));
    let identity;
    try {
      const event = reader.readEvents(taskId).find(item => item.kind === 'pattern_applied');
      assert.ok(event);
      const observation = event.payload.context_match_result.observation;
      identity = Object.fromEntries(['taskId', 'attemptId', 'runVersion', 'patternId', 'patternVersion']
        .map(key => [key, observation[key]]));
      assert.equal(identity.patternId, signature);
      assert.equal(identity.patternVersion, approval.patternVersion);
      assert.ok(reader.getRun(taskId).version > identity.runVersion);
      const lookup = await host.execute('runtime_native_context', { agent, arguments: identity });
      assert.equal(lookup.value.status, 'known', JSON.stringify(lookup));
      assert.equal(lookup.value.basis, 'recorded_observation');
      assert.equal(lookup.value.disposition, 'matched');
      assert.deepEqual(lookup.value.checks, observation.checks);
    } finally { reader.close(); }
    await fiber.dispose();
    const reloaded = await host.ctx.plugin(hostEntry.plugin, config);
    await reloaded.await();
    try {
      const lookup = await host.execute('runtime_native_context', { agent, arguments: identity });
      assert.equal(lookup.value.status, 'known', JSON.stringify(lookup));
      assert.equal(lookup.value.basis, 'recorded_observation');
      const forged = await host.execute('runtime_native_context', { agent, arguments: { ...identity, patternId: 'forged' } });
      assert.equal(forged.value.status, 'unknown');
    } finally { await reloaded.dispose(); }
  } finally { await fiber.dispose(); }
});
