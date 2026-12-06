import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHost } from './helpers/host.js';
import { sourceContext, genesis } from './helpers/pattern-context.js';
import { plugin } from '../src/host-plugin.js';
import { proposeApproval, confirmApproval } from '../src/pattern-approval.js';

test('host build records a phase observation and rechecks historical identity', async t => {
  const host = await createHost(t);
  const root = host.storage;
  mkdirSync(join(root, 'scripts/build'), { recursive: true });
  mkdirSync(join(root, 'packages/dsh-mind-system'), { recursive: true });
  for (const name of ['build-combined.mjs', 'verify-combined.mjs', 'build/plan.mjs', 'build/rewrites.mjs'])
    writeFileSync(join(root, 'scripts', name), '// Fixture implementation.');
  writeFileSync(join(root, 'packages/dsh-mind-system/build.manifest.json'), JSON.stringify({ rewritesFile: 'scripts/build/rewrites.mjs' }));
  writeFileSync(join(root, 'scripts/mainline-build.mjs'), `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const [mode] = process.argv.slice(2);
    const digest = readFileSync('target', 'utf8');
    if (mode === '--check') { console.log('DSH_TARGET_SHA256=' + digest); process.exitCode = existsSync('repaired') && readFileSync('repaired', 'utf8') === digest ? 0 : 3; }
    else if (mode === '--repair') { writeFileSync('repaired', digest); writeFileSync('dispatch', mode); }
    else process.exitCode = 2;
  `);
  const agent = await host.agent('mainline-context-test');
  const config = { enabled: true, stateDir: host.root, workspaceRoot: root, mainlineBuildRoot: root, mainlineSourceWatch: false };
  const mount = async options => { const fiber = host.ctx.plugin(plugin, { ...config, ...options }); await fiber.await(); return fiber; };
  const call = (name, args) => host.execute(name, { agent, arguments: args });
  const run = () => call('runtime_run', { taskRef: 'mainline-build' });
  const target = n => writeFileSync(join(root, 'target'), n.toString(16).padStart(64, '0'));
  let fiber = await mount({});
  try {
    for (let i = 1; i <= 5; i++) { target(i); assert.equal((await run()).value.reason, 'repair_verified'); }
    const candidate = (await call('runtime_status', {})).value.mainlineBuildLearning.candidate;
    const body = { ...candidate, source_context: sourceContext() };
    const pending = proposeApproval({ ...body, activatable: false }, { requestedBy: 'test-fixture' });
    const approval = confirmApproval(pending, { human: true, confirmedBy: 'test-fixture', patternVersion: pending.patternVersion });
    await fiber.dispose();
    const context = { original_problem: genesis.original_problem, context: genesis.creator_context,
      reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises };
    fiber = await mount({ patterns: [body], approvals: [approval], mainlineContextObservation: context });
    target(6);
    const receipt = (await run()).value;
    const observation = receipt.selection.mainline_context_observation;
    assert.equal(observation.status, 'observed', JSON.stringify(receipt));
    assert.equal(observation.checks.context.expected, observation.checks.context.observed);
    assert.equal(readFileSync(join(root, 'dispatch'), 'utf8'), '--repair');
    const historical = (await call('runtime_mainline_context', observation.identity)).value;
    assert.equal(historical.status, 'known', JSON.stringify(historical));
    assert.equal(historical.basis, 'recorded_observation');
    assert.equal(historical.authentication, 'not_established');
    assert.deepEqual(historical.checks, observation.checks);
    await fiber.dispose();
    fiber = await mount({ patterns: [body], approvals: [approval], mainlineContextObservation: context });
    assert.equal((await call('runtime_mainline_context', observation.identity)).value.status, 'known');
    await fiber.dispose();
    fiber = await mount({ patterns: [body], approvals: [{ ...approval, expiresAt: 1 }], mainlineContextObservation: context });
    const expired = (await call('runtime_mainline_context', observation.identity)).value;
    assert.equal(expired.status, 'known');
    assert.equal(expired.currentApproval, 'expired');
    target(7);
    assert.equal((await run()).value.selection.mainline_context_observation, undefined);
    await fiber.dispose();
    fiber = await mount({ patterns: [body], approvals: [approval], mainlineContextObservation: { ...context, context: 'changed fixture' } });
    assert.equal((await call('runtime_mainline_context', observation.identity)).value.status, 'unknown');
    await fiber.dispose();
    writeFileSync(join(root, 'scripts/build/plan.mjs'), '// Changed fixture implementation.');
    fiber = await mount({ patterns: [body], approvals: [approval], mainlineContextObservation: context });
    const drifted = (await call('runtime_mainline_context', observation.identity)).value;
    assert.equal(drifted.status, 'known', JSON.stringify(drifted));
    assert.equal(drifted.currentImplementationMatches, false);
    target(8);
    assert.equal((await run()).value.selection.mainline_context_observation, undefined);
  } finally { await fiber.dispose(); }
});
