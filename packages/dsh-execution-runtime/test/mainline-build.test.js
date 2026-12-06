import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHost } from './helpers/host.js';
import { plugin } from '../src/host-plugin.js';
import { approvalApplies, confirmApproval, proposeApproval } from '../src/pattern-approval.js';
import { sourceContext } from './helpers/pattern-context.js';

async function setup(t, rootOption = (host) => host.storage) {
  const host = await createHost(t);
  const agent = await host.agent('build-caller');
  const config = { enabled: true, stateDir: host.root, workspaceRoot: host.storage,
    mainlineBuildRoot: rootOption(host) };
  const mount = async (options = {}) => {
    const fiber = host.ctx.plugin(plugin, { ...config, ...options });
    await fiber.await();
    return fiber;
  };
  const fiber = await mount();
  const execute = (tool, args, options = {}) => host.execute(tool, { agent, arguments: args, ...options });
  const run = (options) => execute('runtime_run', { taskRef: 'mainline-build' }, options);
  return { host, execute, run, fiber, mount };
}

test('a managed edit dispatches a native run and persists its source after remount', async (t) => {
  const { host, execute, mount, fiber } = await setup(t, ({ storage }) => {
    for (const dir of ['scripts', 'packages/member', 'packages/dsh-mind-system']) {
      mkdirSync(join(storage, dir), { recursive: true });
    }
    writeFileSync(join(storage, 'packages/dsh-mind-system/build.manifest.json'), JSON.stringify({
      packageRoot: 'packages/dsh-mind-system', members: [{ package: 'member', dir: 'member', exclude: [] }],
    }));
    writeFileSync(join(storage, 'packages/member/source.txt'), 'before');
    writeFileSync(join(storage, 'scripts/mainline-build.mjs'), 'process.exit(0);');
    return storage;
  });
  const status = async () => (await execute('runtime_status', {})).value.mainlineSourceWatch;
  assert.equal((await status()).lastRun, null);
  writeFileSync(join(host.storage, 'packages/member/source.txt'), 'after');
  const deadline = Date.now() + 10000;
  let lastRun;
  while (!(lastRun = (await status()).lastRun)) {
    assert.ok(Date.now() < deadline, 'Source change did not produce a native task');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(lastRun.reason, 'already_current');
  const manual = (await execute('runtime_run', { taskRef: 'mainline-build' })).value;
  assert.equal(manual.trigger, 'runtime_run');
  assert.notEqual(manual.taskId, lastRun.taskId);
  await fiber.dispose();
  await mount({ mainlineSourceWatch: false });
  const restored = await status();
  assert.equal(restored.status, 'disabled');
  assert.deepEqual(restored.lastRun, lastRun);
  const snapshot = host.ctx.get('executionRuntimeStatus').snapshot({ limit: 1 });
  assert.equal(snapshot.lastSourceBuildDetail.taskId, lastRun.taskId);
  assert.equal(snapshot.lastSourceBuildDetail.trigger, 'source_change');
  assert.deepEqual(snapshot.lastSourceBuildDetail.steps, [{ phase: 'initial_check', exitCode: 0 }]);
  assert.equal(snapshot.mainlineBuildLearning.threshold.minRuns, 5);
  const saved = (await execute('runtime_status', { taskId: lastRun.taskId })).value.run;
  assert.equal(saved.trigger, 'source_change');
});

test('native drift selects a guarded repair only for reviewed scoped evidence', async (t) => {
  const { host, execute, run, mount, fiber } = await setup(t);
  const root = host.storage;
  const file = (name) => join(root, name);
  mkdirSync(file('scripts/build'), { recursive: true });
  mkdirSync(file('packages/dsh-mind-system'), { recursive: true });
  for (const name of ['build-combined.mjs', 'verify-combined.mjs', 'build/plan.mjs', 'build/rewrites.mjs']) {
    writeFileSync(file(`scripts/${name}`), '// Fixture implementation.');
  }
  writeFileSync(file('packages/dsh-mind-system/build.manifest.json'), JSON.stringify({ rewritesFile: 'scripts/build/rewrites.mjs' }));
  writeFileSync(file('scripts/mainline-build.mjs'), `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    const [mode, target] = process.argv.slice(2);
    const digest = readFileSync('target', 'utf8');
    const dirty = !existsSync('repaired') || readFileSync('repaired', 'utf8') !== digest;
    if (mode === '--check') {
      console.log('DSH_TARGET_SHA256=' + digest);
      if (existsSync('duplicate')) console.log('DSH_TARGET_SHA256=' + digest);
      process.exitCode = dirty ? 3 : 0;
    } else if (mode === '--repair' || (mode === '--repair-target' && target === digest)) {
      writeFileSync('repaired', digest);
      writeFileSync('dispatch', JSON.stringify(process.argv.slice(2)));
    } else process.exitCode = 2;
  `);
  const changeTarget = (n) => writeFileSync(file('target'), n.toString(16).padStart(64, '0'));
  const learning = async () => (await execute('runtime_status', {})).value.mainlineBuildLearning;
  for (let i = 1; i <= 5; i++) {
    changeTarget(i);
    const result = (await run()).value;
    assert.equal(result.reason, 'repair_verified');
    assert.equal(result.selection.source, 'builtin_fallback');
    assert.equal(result.selection.learning.evidence.distinctInputs, i - 1);
  }
  const { candidate, evidence, storeIdentity } = await learning();
  assert.equal(evidence.distinctInputs, 5);
  assert.equal(evidence.independentTasks, 'unknown');
  assert.equal(candidate.activatable, false);
  assert.deepEqual(candidate.source_context.genesis, { original_problem: 'unknown', creator_context: 'unknown',
    origin_reference_frame: 'unknown', explicit_premises: ['unknown'], unknown_boundaries: ['unknown'] });
  assert.equal(candidate.source_context.last_context_check, 'unknown');
  assert.ok(candidate.scopeRef.includes(storeIdentity.identity));
  changeTarget(6);
  const pending = (await run()).value.selection;
  assert.deepEqual(JSON.parse(readFileSync(file('dispatch'))), ['--repair']);
  assert.equal(pending.nomination.status, 'pending');
  const ticket = confirmApproval(pending.nomination, { human: true, confirmedBy: 'test-reviewer', patternVersion: candidate.patternVersion });
  let mounted = fiber;
  for (const [pattern, approval] of [
    [candidate, { ...ticket, expiresAt: 0 }], [candidate, { ...ticket, confirmedBy: 'automation:policy' }],
    [{ ...candidate, statement: 'changed' }, ticket], [{ ...candidate, recipeVersion: 'other' }, ticket],
    [candidate, { ...ticket, status: 'revoked' }],
  ]) {
    await mounted.dispose();
    mounted = await mount({ patterns: [pattern], approvals: [approval], automation: { enabled: true } });
    writeFileSync(file('repaired'), 'dirty');
    assert.equal((await run()).value.selection.source, 'builtin_fallback');
    assert.deepEqual(JSON.parse(readFileSync(file('dispatch'))), ['--repair']);
  }
  await mounted.dispose();
  const legacy = { ...candidate };
  delete legacy.source_context;
  const legacyRequest = proposeApproval(legacy, { requestedBy: 'test' });
  const legacyTicket = confirmApproval(legacyRequest, { human: true, confirmedBy: 'test-reviewer', patternVersion: legacyRequest.patternVersion });
  assert.notEqual(legacyTicket.patternVersion, ticket.patternVersion);
  assert.equal(approvalApplies(legacyTicket, candidate).reason, 'pattern_version_changed');
  mounted = await mount({ patterns: [legacy], approvals: [legacyTicket] });
  changeTarget(7);
  const selected = (await run()).value;
  assert.equal(selected.selection.source, 'builtin_fallback');
  assert.equal(selected.selection.reason, 'no_genesis');
  assert.equal(selected.selection.rule_usage.rule_version, legacyTicket.patternVersion);
  assert.equal(selected.selection.rule_usage.context_mismatch, null);
  assert.equal(selected.selection.rule_usage.context_status, 'unknown');
  assert.equal(selected.reason, 'repair_verified');
  assert.deepEqual(JSON.parse(readFileSync(file('dispatch'))), ['--repair']);
  await mounted.dispose();
  const incomplete = { ...candidate, source_context: { genesis: {} } };
  const incompleteRequest = proposeApproval(incomplete, { requestedBy: 'test' });
  const incompleteTicket = confirmApproval(incompleteRequest, { human: true, confirmedBy: 'test-reviewer', patternVersion: incompleteRequest.patternVersion });
  mounted = await mount({ patterns: [incomplete], approvals: [incompleteTicket] });
  changeTarget(8);
  const partial = (await run()).value;
  assert.equal(partial.selection.reason, 'incomplete_genesis');
  assert.equal(partial.selection.rule_usage.context_mismatch, null);
  assert.equal(partial.selection.rule_usage.context_status, 'unknown');
  assert.equal(partial.reason, 'repair_verified');
  await mounted.dispose();
  const context = sourceContext();
  const complete = { ...candidate, source_context: { ...context, genesis: { ...context.genesis, creator_context: 'unknown' } } };
  const completeRequest = proposeApproval(complete, { requestedBy: 'test' });
  const completeTicket = confirmApproval(completeRequest, { human: true, confirmedBy: 'test-reviewer', patternVersion: completeRequest.patternVersion });
  mounted = await mount({ patterns: [complete], approvals: [completeTicket] });
  changeTarget(9);
  const unknown = (await run()).value;
  assert.equal(unknown.selection.source, 'builtin_fallback');
  assert.equal(unknown.selection.reason, 'context_unknown');
  assert.equal(unknown.selection.rule_usage.context_mismatch, null);
  assert.equal(unknown.reason, 'repair_verified');
  changeTarget(10);
  writeFileSync(file('duplicate'), '1');
  assert.equal((await run()).value.selection.reason, 'target_unknown');
  assert.deepEqual(JSON.parse(readFileSync(file('dispatch'))), ['--repair']);
  await mounted.dispose();
  await mount();
  assert.deepEqual((await execute('runtime_status', { taskId: selected.taskId })).value.run.selection, selected.selection);
  writeFileSync(file('scripts/build/plan.mjs'), '// Changed implementation.');
  assert.equal((await learning()).evidence.distinctInputs, 0);
});

for (const root of [undefined, '.', 'missing']) {
  test(`build registration requires an existing absolute trusted directory (${root})`, async (t) => {
    const { execute, run } = await setup(t, (host) => root === 'missing' ? join(host.root, 'absent') : root);
    assert.ok(!(await execute('runtime_status', {})).value.tasks.includes('mainline-build'));
    assert.equal((await run()).isError, true);
  });
}

for (const [codes, phases, status, reason] of [
  [[0], ['initial_check'], 'completed', 'already_current'],
  [[3, 0, 0], ['initial_check', 'repair', 'verification'], 'completed', 'repair_verified'],
  [[1], ['initial_check'], 'failed', 'initial_check_failed'],
  [[2], ['initial_check'], 'failed', 'initial_check_failed'],
  [[3, 1], ['initial_check', 'repair'], 'failed', 'repair_failed'],
  [[3, 3, 3], ['initial_check', 'repair', 'verification'], 'failed', 'verification_failed'],
  [[3, 3, 0], ['initial_check', 'repair', 'verification'], 'failed', 'repair_failed'],
  [[3, 0, 3], ['initial_check', 'repair', 'verification'], 'failed', 'verification_failed'],
  [[3, 0, 2], ['initial_check', 'repair', 'verification'], 'failed', 'verification_failed'],
]) {
  test(`native tool persists build phases for exit sequence ${codes}`, async (t) => {
    const { host, execute, run, mount, fiber } = await setup(t);
    const dir = join(host.storage, 'scripts');
    mkdirSync(dir);
    writeFileSync(join(dir, 'mainline-build.mjs'), `
      import fs from 'node:fs';
      const calls = fs.existsSync('calls') ? JSON.parse(fs.readFileSync('calls')) : [];
      calls.push(process.argv.slice(2));
      fs.writeFileSync('calls', JSON.stringify(calls));
      process.exit(${JSON.stringify(codes)}[calls.length - 1] ?? 0);
    `);
    assert.ok((await execute('runtime_status', {})).value.tasks.includes('mainline-build'));
    const first = (await run()).value;
    assert.equal(first?.status, status, JSON.stringify(first));
    assert.equal(first.reason, reason);
    assert.equal(first.trigger, 'runtime_run');
    assert.deepEqual(first.steps.map((step) => step.phase), phases);
    assert.deepEqual(first.steps.map((step) => step.exitCode), codes);
    assert.deepEqual(JSON.parse(readFileSync(join(host.storage, 'calls'))), phases.map((phase) => [phase === 'repair' ? '--repair' : '--check']));
    const second = (await run()).value;
    assert.equal(second.status, 'completed');
    assert.notEqual(first.taskId, second.taskId);
    await fiber.dispose();
    await mount();
    const saved = (await execute('runtime_status', { taskId: first.taskId })).value.run;
    for (const key of Object.keys(first)) assert.deepEqual(saved[key], first[key]);
  });
}

for (const phase of ['initial_check', 'repair']) test(`overlap and cancellation during ${phase}`, async (t) => {
  const { host, run, execute } = await setup(t);
  mkdirSync(join(host.storage, 'scripts'));
  writeFileSync(join(host.storage, 'scripts', 'mainline-build.mjs'), `
    import { writeFileSync } from 'node:fs';
    if (${phase === 'repair'} && process.argv[2] === '--check') process.exit(3);
    writeFileSync('entered', '1');
    setTimeout(() => process.exit(0), 20000);
  `);
  const controller = host.controller();
  const active = run({ signal: controller.signal });
  try {
    const deadline = Date.now() + 5000;
    while (!(await stat(join(host.storage, 'entered')).catch(() => null))) {
      assert.ok(Date.now() < deadline, 'The first child must enter its configured root.');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const duplicate = (await run()).value;
    assert.equal(duplicate.reason, 'repository_busy');
    assert.deepEqual(duplicate.steps, []);
    assert.equal((await execute('runtime_status', { taskId: duplicate.taskId })).value.run.status, 'failed');
  } finally { controller.abort(); }
  await active;
  const rows = host.ctx.get('executionRuntimeStatus').snapshot().runs;
  if (phase === 'initial_check') {
    assert.equal(rows.filter((row) => row.reason === 'initial_check_error').length, 1);
  } else {
    assert.equal(rows.filter((row) => row.status === 'reconciling' && row.reason === 'repair_interrupted_lock_retained').length, 1);
    assert.equal((await run()).value.reason, 'repository_busy');
    const root = realpathSync(host.storage);
    const key = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
    const lock = join(realpathSync(tmpdir()), `dsh-mainline-build-${key}.lock`);
    assert.equal(realpathSync(lock), lock);
    rmdirSync(lock);
  }
});

test('runtime cannot redirect the build or impersonate a host-assigned build ID', async (t) => {
  const { host, execute } = await setup(t);
  const tool = host.tools.get('runtime_run');
  await assert.rejects(() => tool.execute({ taskRef: 'mainline-build', root: host.root, command: 'whoami' },
    { agent: {} }), /Only taskRef/);
  const dynamic = host.tools.get('runtime_execute');
  await assert.rejects(() => dynamic.execute({ goal: 'fixture', taskId: 'mainline-build:forged' },
    { agent: {} }), /assigned by the host/);
  const result = await execute('runtime_run', { taskRef: 'mainline-build' });
  assert.equal(result.value.status, 'failed');
  assert.equal(result.value.steps[0].error, 'ENOENT');
});
