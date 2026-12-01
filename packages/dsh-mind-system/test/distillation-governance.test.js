import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { apply as applyMemory } from '../memory/server.js';
import { readDistillationBinding } from '../memory/src/distillation-governance.js';
import { apply as applyClis } from '../clis/index.js';
import { createRuntime as createValves } from '../valves/index.js';
import * as runtime from '../runtime/src/host-plugin.js';
import { createHost } from '../runtime/test/helpers/host.js';

test('a reviewed draft needs independent runtime and CLIS evidence; a later verified counterexample suspends reuse', async t => {
  let runtimeFiber, valves, dispose, removeAttribution;
  const oldBin = process.env.SAG_BIN;
  t.after(async () => {
    try {
      dispose?.();
      removeAttribution?.();
      await runtimeFiber?.dispose();
    } finally {
      valves?.dispose();
      if (oldBin === undefined) delete process.env.SAG_BIN; else process.env.SAG_BIN = oldBin;
    }
  });
  const host = await createHost(t);
  const memoryRoot = path.join(host.storage, 'memory');
  const skills = path.join(host.storage, 'skills');
  const filenames = ['2026-08-10', '2026-08-11', '2026-08-12'];
  const candidate = 'area:buffer';
  const expectedOutput = 'a\na\nb\n';
  const digest = createHash('sha256').update(expectedOutput).digest('hex');
  const exploration = (discoveryPass, discoveryFail, validationPass, validationFail) => ({ candidate,
    hypotheses: [{ id: 'multiplicity', axis: 'line multiplicity' }, { id: 'distinct_values', axis: 'distinct lines only' }],
    cases: [
      { id: 'd-pass', phase: 'discovery', taskId: discoveryPass, predictions: { multiplicity: 'accept', distinct_values: 'accept' } },
      { id: 'd-fail', phase: 'discovery', taskId: discoveryFail, predictions: { multiplicity: 'reject', distinct_values: 'accept' } },
      { id: 'v-pass', phase: 'validation', taskId: validationPass, predictions: { multiplicity: 'accept', distinct_values: 'accept' } },
      { id: 'v-fail', phase: 'validation', taskId: validationFail, predictions: { multiplicity: 'reject', distinct_values: 'accept' } },
    ],
  });
  const distillationExplorations = {
    initial: exploration('discovery-pass', 'discovery-fail', 'valid', 'validation-fail'),
    revised: exploration('revised-discovery-pass', 'revised-discovery-fail', 'revised', 'revised-validation-fail'),
  };
  const caseTasks = Object.values(distillationExplorations).flatMap(plan => plan.cases.map(row => row.taskId));
  const goals = Object.fromEntries(['valid', 'shadow-only', 'wrong-output', 'no-output-evidence', 'two-steps',
    'false-accept', 'false-reject', 'invalid', 'unrelated', ...caseTasks].map(taskId =>
    [taskId, { candidate, contract: { schemaVersion: 1, predicate: { id: 'file_sha256', version: 1 },
      output: { path: taskId === 'wrong-output' ? 'valid.txt' : `${taskId}.txt`, sha256: digest } } }]));
  for (const taskId of ['valid', 'validation-fail']) {
    goals[taskId] = { candidate, contract: { schemaVersion: 2, output: { path: `${taskId}.txt` },
      predicate: { id: 'file_sha256', version: 1, spec: { sha256: digest } } } };
  }
  goals['property-failure'] = { candidate, contract: { schemaVersion: 2, output: { path: 'property-failure.txt' },
    predicate: { id: 'line_set', version: 1, spec: { expectedLines: ['a', 'b', 'c'] } } } };
  process.env.SAG_BIN = path.join(host.storage, 'disabled-sag.exe');
  await mkdir(path.join(memoryRoot, 'functions'), { recursive: true });
  await mkdir(skills, { recursive: true });
  await writeFile(path.join(memoryRoot, 'functions', 'buffer.md'), '# buffer\n');
  await writeFile(path.join(memoryRoot, 'MEMORY.md'), '# Test memory\n');
  for (const day of filenames) await writeFile(path.join(memoryRoot, day + '.md'),
    '## buffer\n' + 'The buffer changed the delivered result under an otherwise identical input. '.repeat(4) + '\n');

  const tools = new Map(), services = new Map(), hooks = new Map();
  const noop = () => {};
  const requireHost = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { SkillRegistry } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-skill')).href);
  await host.ctx.plugin(SkillRegistry).await();
  services.set('skills', host.ctx.get('skills'));
  let panelHandler;
  const panel = { webServer: { register(route) { panelHandler = route.handler; return noop; } },
    effect: fn => fn(), connection: { requestRejection() {}, browserPeer: { id: 'fixture-browser' },
      admit: () => ({ peer: { id: 'fixture-browser' } }) } };
  const ctx = { tools: { register(tool) { tools.set(tool.name, tool); return noop; } },
    get: key => services.get(key), provide: (key, value) => services.set(key, value),
    on(name, fn) { hooks.set(name, fn); return noop; }, inject(_keys, fn) { fn(panel); },
    systemPrompt: { getSectionOrder: () => 0, section: () => noop } };
  applyClis(ctx);
  runtimeFiber = host.ctx.plugin(runtime.plugin, { enabled: true, workspaceRoot: host.storage,
    stateDir: path.join(host.storage, 'runtime'), distillationGoals: goals, distillationExplorations,
    skillRoot: skills, skillTasks: [{ taskRef: 'verify-buffer-sort', name: 'sort-buffer-lines',
      input: ' b \na\na', expectedOutputSha256: createHash('sha256').update('a\na\nb').digest('hex') }] });
  await runtimeFiber.await();
  const agent = await host.agent('distillation-verifier');
  const valveOptions = { storageDir: path.join(host.storage, 'valves'),
    getDistillationVerifier: () => host.ctx.get('executionDistillationEvidence'),
    getDistillationReview: () => services.get('clisDistillationReview') };
  valves = createValves(valveOptions);
  services.set('valves', valves);
  services.set('executionSkillEvidence', host.ctx.get('executionSkillEvidence'));
  let sagExcerpt = 'Buffer delay needs to be measured.';
  dispose = applyMemory(ctx, { memoryRoot, skillRoot: skills, dshRoot: process.env.DSH_INSTALL_DIR }, {
    sagSearch: async () => ({ ok: true, results: [{ path: path.join(memoryRoot, 'functions', 'buffer.md'), content: sagExcerpt }] }),
  });

  const review = tools.get('memory_distill_review');
  const [row] = (await review.execute({ action: 'list', candidate })).candidates;
  const materialVersion = row.materialVersion;
  const writeInput = { feature: 'buffer', date: '2026-11-30', title: 'Record the buffer relation',
    summary: 'Buffer delay changes the delivered result.', currentState: 'Buffer delay needs to be measured.',
    sources: filenames, sourceReason: 'Three separately recorded observations concern the same functional relation.',
    verification: 'Compare identical inputs under two observed delays.', distillVersion: materialVersion };
  await assert.rejects(tools.get('memory_write').execute(writeInput, {}), /requires_current_review/);
  await review.execute({ action: 'review', candidate, materialVersion, conclusion: 'The three source passages support testing delay.' });
  const draft = await tools.get('memory_write').execute(writeInput, {});
  const binding = await readDistillationBinding(memoryRoot, 'buffer');
  assert.equal(binding.sections.length, 3);
  const artifactSha256 = binding.artifact.sha256;
  assert.deepEqual(draft.distillation, { candidate, materialVersion, artifactSha256 });
  const index = tools.get('memory_index');
  const indexInput = { zone: 'functions', name: 'buffer', summary: writeInput.summary };
  await assert.rejects(index.execute(indexInput, {}), /distillation_publication_pending/);
  await assert.rejects(index.execute({ ...indexInput, summary: 'Arbitrary replacement.' }, {}), /summary_mismatch/);

  await writeFile(path.join(host.storage, 'input.txt'), 'b\na\na\n');
  await writeFile(path.join(host.storage, 'validation-input.txt'), 'a\nb\na\n');
  await writeFile(path.join(host.storage, 'revised-input.txt'), expectedOutput);
  await writeFile(path.join(host.storage, 'windows.txt'), 'b\r\na\r\na\r\n');
  const run = async (taskId, { content = expectedOutput, distillationUse = draft.distillation,
    inputFile = 'input.txt', primitive = 'sorted_lines', targetFile, stages = false } = {}) => {
    const parameters = primitive === 'line_set' ? { expectedLines: ['a', 'b'] } : { expectAscending: true };
    if (targetFile !== undefined) parameters.targetFile = targetFile;
    const writer = { tool: 'runtime_write_text', effect: 'reversible_write', verifier: { primitive, parameters },
      arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content, createOnly: true } };
    const steps = stages ? [{ id: 'prepare', ...writer,
      verifier: { primitive: 'line_set', parameters: { expectedLines: ['seed'], targetFile: 'stage.txt' } },
      arguments: { path: 'stage.txt', content: 'seed\n', createOnly: true } }, { id: 'deliver', ...writer }] : undefined;
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId, goal: 'Sort and preserve every logical line. Use LF output.',
      recipe: { recipeId: taskId, ...writer, ...(steps === undefined ? {} : { steps }) },
      inputs: { inputFile, outputFile: `${taskId}.txt`, distillationUse,
        distillationGoal: goals.valid },
    } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    return result.value;
  };
  const valid = await run('valid', { inputFile: 'validation-input.txt' });
  assert.equal(valid.status, 'completed');
  assert.equal(valid.independentAcceptance.status, 'pass');
  const propertyFailure = await run('property-failure');
  assert.equal(propertyFailure.status, 'waiting_human');
  assert.equal(propertyFailure.independentAcceptance.reason, 'false_accept');
  const staged = await run('two-steps', { stages: true });
  assert.equal(staged.status, 'completed');
  assert.equal(staged.budgetUsage.attempts, 2);
  const persisted = new DatabaseSync(path.join(host.storage, 'runtime', 'runtime.sqlite'), { readOnly: true });
  try {
    const runEvents = persisted.prepare(`SELECT kind, payload_json FROM events WHERE task_id = ?
      AND kind IN ('run_created', 'dispatch_started') ORDER BY sequence`).all(valid.taskId);
    assert.deepEqual(runEvents.map(row => row.kind), ['run_created', 'dispatch_started']);
    const { exploration: receipt, ...storedGoal } = JSON.parse(runEvents[0].payload_json).distillationGoal;
    assert.deepEqual(storedGoal, goals.valid);
    assert.equal(receipt.explorationId, 'initial');
    assert.match(receipt.planSha256, /^[a-f0-9]{64}$/);
  } finally { persisted.close(); }
  const distillEvidence = { candidate, materialVersion, artifactSha256, validationTaskId: valid.taskId, explorationId: 'initial' };
  const publish = (evidence = distillEvidence) => index.execute({ ...indexInput, distillEvidence: evidence }, {});
  const { explorationId, ...withoutPlan } = distillEvidence;
  await assert.rejects(publish(withoutPlan), /exploration_id_required/);
  await assert.rejects(publish({ ...distillEvidence, explorationId: 'unregistered' }), /exploration_not_registered/);
  await assert.rejects(publish({ ...distillEvidence, cases: [], hypotheses: [] }), /exploration_caller_cases_unsupported/);
  await assert.rejects(publish(), /exploration_task_unverified/);
  await assert.rejects(index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, validationTaskId: 'missing' } }, {}), /publication_pending/);
  const unbound = await run('unbound');
  assert.equal(unbound.independentAcceptance, undefined);
  await assert.rejects(index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, validationTaskId: unbound.taskId } }, {}),
    /publication_pending.*independent_goal_unbound/);
  const shadowOnly = await run('shadow-only', { distillationUse: null });
  assert.equal(shadowOnly.independentAcceptance.status, 'pass');
  await assert.rejects(index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, validationTaskId: shadowOnly.taskId } }, {}),
    /publication_pending.*task_version_unbound/);
  const wrongOutput = await run('wrong-output');
  assert.equal(wrongOutput.status, 'waiting_human');
  assert.equal(wrongOutput.independentAcceptance.reason, 'independent_goal_output_unbound');
  const noOutputEvidence = await run('no-output-evidence', { targetFile: 'valid.txt', content: 'a\nb\n' });
  assert.equal(noOutputEvidence.status, 'waiting_human');
  assert.equal(noOutputEvidence.reason, 'independent_acceptance_unavailable');
  assert.equal(noOutputEvidence.independentAcceptance.reason, 'independent_goal_output_unobserved');
  const falseAccept = await run('false-accept', { content: 'a\nb\n', primitive: 'line_set' });
  assert.equal(falseAccept.status, 'waiting_human');
  assert.equal(falseAccept.reason, 'independent_acceptance_false_accept');
  assert.equal(falseAccept.library.succeeded, null);
  assert.equal(falseAccept.independentAcceptance.reason, 'false_accept');
  assert.equal(falseAccept.independentAcceptance.selectedCompleted, true);
  assert.equal(falseAccept.independentAcceptance.runCompleted, false);
  const status = await host.execute('runtime_status', { agent, arguments: { taskId: falseAccept.taskId } });
  assert.equal(status.isError, false, JSON.stringify(status.content));
  assert.equal(status.value.run.status, 'waiting_human');
  const settled = new DatabaseSync(path.join(host.storage, 'runtime', 'runtime.sqlite'), { readOnly: true });
  try {
    const event = settled.prepare(`SELECT payload_json FROM events
      WHERE task_id = ? AND kind = 'outcome_recorded'`).get(falseAccept.taskId);
    assert.equal(JSON.parse(event.payload_json).verification.status, 'pass');
    assert.equal(JSON.parse(event.payload_json).independentAcceptance.status, 'verifier_disagreement');
    assert.equal(settled.prepare('SELECT count(*) AS n FROM checkpoints WHERE task_id = ?').get(falseAccept.taskId).n, 0);
  } finally { settled.close(); }
  await assert.rejects(index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, validationTaskId: falseAccept.taskId } }, {}),
    /publication_pending.*false_accept/);
  const discoveryPass = await run('discovery-pass');
  const discoveryFailure = await run('discovery-fail', { content: 'a\nb\n' });
  const validationFailure = await run('validation-fail', { content: 'a\nb\n', inputFile: 'validation-input.txt' });
  assert.equal(discoveryPass.independentAcceptance.status, 'pass');
  assert.equal(discoveryFailure.independentAcceptance.status, 'fail');
  assert.equal(validationFailure.independentAcceptance.status, 'fail');
  await assert.rejects(publish({ ...distillEvidence, validationTaskId: discoveryPass.taskId }), /exploration_validation_anchor_mismatch/);
  const discoveryOutput = path.join(host.storage, 'discovery-fail.txt');
  await writeFile(discoveryOutput, 'a\nb\nb\n');
  await assert.rejects(publish(), /exploration_task_unverified/);
  await writeFile(discoveryOutput, 'a\nb\n');
  await publish();
  const skill = tools.get('memory_skill');
  const candidateName = 'sort-buffer-lines';
  const revise = program => skill.execute({ action: 'crystallize', name: candidateName, program,
    summary: 'Sort buffered text while retaining repeated rows.', when: 'Use when buffered records need a stable line order.',
    procedure: ['Trim whitespace from every row.', 'Sort all rows while preserving duplicate values.'],
    verification: 'Compare the sorted text with the expected output, including duplicate rows.',
    sources: ['functions/buffer.md'] }, {});
  const assess = async () => JSON.parse((await skill.execute({ action: 'review', name: candidateName }, {})).content);
  const runSkill = () => host.execute('runtime_run', { agent, arguments: { taskRef: 'verify-buffer-sort' } });
  await revise(['trim-lines']);
  const firstRun = await runSkill();
  const firstReview = await assess();
  await revise(['trim-lines', 'sort-lines']);
  const pendingReview = await assess();
  assert.notEqual(pendingReview.version, firstReview.version);
  const secondRun = await runSkill();
  const secondReview = await assess();
  assert.equal(secondReview.version, pendingReview.version);
  assert.deepEqual(secondReview.blockers, []);
  assert.ok(firstReview.blockers.length > 0);
  assert.equal(firstRun.value.status, 'fail');
  assert.equal(firstRun.value.output, 'b\na\na');
  assert.equal(secondRun.value.status, 'pass');
  assert.equal(secondRun.value.output, 'a\na\nb');
  assert.equal(secondRun.value.version, secondReview.version);
  assert.notEqual(firstRun.value.attemptId, secondRun.value.attemptId);
  const http = createServer(panelHandler);
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { http.closeAllConnections(); http.close(resolve); }));
  const postReview = (reviewed, attemptId) => fetch(`http://127.0.0.1:${http.address().port}/api/memory-org/skill-action`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'publish-reviewed',
      name: candidateName, version: reviewed.version, reviewId: reviewed.reviewId, taskRef: 'verify-buffer-sort', attemptId }) });
  assert.equal((await postReview(firstReview, firstRun.value.attemptId)).status, 409);
  const response = await postReview(secondReview, secondRun.value.attemptId);
  const publication = await response.json();
  assert.equal(response.status, 200, JSON.stringify(publication));
  const published = () => host.ctx.get('skills').get(publication.alias);
  const delivered = await published();
  assert.equal(delivered.provider, 'dsh-memory-manager');
  assert.match(delivered.content ?? delivered.body, /sort-lines/);
  let turn = 0;
  const recall = async (text = 'buffer delay') => {
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
    const response = await hooks.get('agent/pre-step')({ agent: { id: 'distillation-user' }, turn: ++turn, messages: [message] },
      async () => ({ kind: 'enter', messages: [message] }));
    return response.messages.filter(item => item.source?.kind === 'memory-manager/recall')
      .flatMap(item => item.content.map(block => block.text)).join('\n');
  };
  assert.match(await recall(), /functions\/buffer\.md/);
  assert.match(await recall('查 buffer delay 正文'), /Buffer delay needs to be measured/);
  sagExcerpt = 'An older buffer delay excerpt.';
  assert.doesNotMatch(await recall('查 buffer delay 全文'), /An older buffer delay excerpt/);
  sagExcerpt = 'Buffer delay needs to be measured.';
  const bindings = path.join(memoryRoot, '.distillation');
  const savedBindings = path.join(host.storage, 'saved-distillation-bindings');
  await rename(bindings, savedBindings);
  assert.doesNotMatch(await recall(), /functions\/buffer\.md/);
  await assert.rejects(index.execute(indexInput, {}), /binding_unavailable/);
  await rename(savedBindings, bindings);
  const source = path.join(memoryRoot, filenames[0] + '.md');
  const original = await readFile(source);
  await writeFile(source, 'Material changed after acceptance.');
  assert.doesNotMatch(await recall(), /functions\/buffer\.md/);
  await writeFile(source, original);
  assert.match(await recall(), /functions\/buffer\.md/);
  const falseReject = await run('false-reject', { inputFile: 'windows.txt' });
  assert.equal(falseReject.status, 'waiting_human');
  assert.equal(falseReject.reason, 'independent_acceptance_false_reject');
  assert.equal(falseReject.analysis, undefined);
  assert.equal(falseReject.independentAcceptance.reason, 'false_reject');
  const failure = await run('invalid', { content: 'a\nb\n' });
  assert.equal(failure.independentAcceptance.status, 'fail');
  const unrelated = await run('unrelated', { content: 'a\nb\n',
    distillationUse: { ...draft.distillation, materialVersion: '0'.repeat(64) } });
  const challenge = taskId => review.execute({ action: 'challenge', candidate, materialVersion, taskId });
  assert.match((await challenge(unrelated.taskId)).note, /task_version_unbound/);
  assert.equal((await challenge(falseAccept.taskId)).note, 'distillation_verifier_disagreement (false_accept)');
  assert.equal((await challenge(falseReject.taskId)).note, 'distillation_verifier_disagreement (false_reject)');
  assert.equal((await challenge(failure.taskId)).note, 'distillation_needs_review (independent_failure_unattributed)');
  assert.match(await recall(), /functions\/buffer\.md/);
  let attributionAttempt = 'different-attempt';
  let changeEvidence = false;
  const failedOutput = path.join(host.storage, 'invalid.txt');
  removeAttribution = host.ctx.provide('executionDistillationAttribution', { async review(identity) {
    if (changeEvidence) await writeFile(failedOutput, expectedOutput);
    return { ...identity, status: 'confirmed', attemptId: attributionAttempt,
      claimRef: 'buffer:counts', evidenceRef: 'review:fixture' };
  } });
  assert.equal((await challenge(failure.taskId)).note, 'distillation_needs_review (independent_failure_unattributed)');
  attributionAttempt = failure.independentAcceptance.attemptId;
  changeEvidence = true;
  assert.equal((await challenge(failure.taskId)).note, 'distillation_needs_review (task_evidence_changed)');
  assert.match(await recall(), /functions\/buffer\.md/);
  changeEvidence = false;
  await writeFile(failedOutput, 'a\nb\n');
  assert.equal((await challenge(failure.taskId)).note, 'distillation_paused');
  assert.ok(!(await published()), 'A suspended source must stop delivery of the published skill.');
  valves.dispose();
  valves = createValves(valveOptions);
  services.set('valves', valves);
  assert.doesNotMatch(await recall(), /functions\/buffer\.md/);
  assert.doesNotMatch(await recall('查 buffer delay 的原文'), /functions\/buffer\.md/);
  await assert.rejects(index.execute({ ...indexInput, distillEvidence }, {}), /publication_paused/);
  const ledger = new DatabaseSync(path.join(valveOptions.storageDir, 'distillation-governance.sqlite'), { readOnly: true });
  try {
    const history = ledger.prepare('SELECT status, evidence_json FROM distillation_events ORDER BY rowid').all();
    assert.deepEqual(history.map(row => row.status), ['approved', 'paused']);
    const published = JSON.parse(history[0].evidence_json);
    assert.equal(published.acceptance.taskId, valid.taskId);
    assert.equal(published.explorationEvidence.basis, 'host_plan_runtime_verified');
    assert.equal(published.explorationEvidence.explorationId, explorationId);
    assert.match(published.explorationEvidence.planSha256, /^[a-f0-9]{64}$/);
    const verifiedCases = published.explorationEvidence.cases;
    assert.deepEqual(verifiedCases.map(row => [row.caseId, row.taskId, row.outcome]), [
      ['d-pass', discoveryPass.taskId, 'accept'], ['d-fail', discoveryFailure.taskId, 'reject'],
      ['v-pass', valid.taskId, 'accept'], ['v-fail', validationFailure.taskId, 'reject'],
    ]);
    assert.deepEqual(verifiedCases.map(row => row.attemptId), [discoveryPass, discoveryFailure, valid, validationFailure]
      .map(row => row.independentAcceptance.attemptId));
    assert.equal(verifiedCases[0].inputSha256, verifiedCases[1].inputSha256);
    assert.equal(verifiedCases[2].inputSha256, verifiedCases[3].inputSha256);
    assert.notEqual(verifiedCases[0].inputSha256, verifiedCases[2].inputSha256);
    const pause = JSON.parse(history[1].evidence_json);
    assert.equal(pause.taskId, failure.taskId);
    assert.equal(pause.attribution.claimRef, 'buffer:counts');
  } finally { ledger.close(); }

  await writeFile(source, Buffer.concat([original, Buffer.from('The buffer was observed again under a wider delay range.\n')]));
  const [nextRow] = (await review.execute({ action: 'list', candidate })).candidates;
  assert.notEqual(nextRow.materialVersion, materialVersion);
  await review.execute({ action: 'review', candidate, materialVersion: nextRow.materialVersion,
    conclusion: 'Confirm the revised observation and test the larger delay range.' });
  const revised = await tools.get('memory_write').execute({ ...writeInput, distillVersion: nextRow.materialVersion,
    title: 'Cover the added buffer case' }, {});
  assert.doesNotMatch(await recall(), /functions\/buffer\.md/);
  const revisedUse = { distillationUse: revised.distillation };
  await run('revised-discovery-pass', revisedUse);
  await run('revised-discovery-fail', { ...revisedUse, content: 'a\nb\n' });
  const revisedTask = await run('revised', { ...revisedUse, inputFile: 'revised-input.txt' });
  await run('revised-validation-fail', { ...revisedUse, inputFile: 'revised-input.txt', content: 'a\nb\n' });
  await index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, ...revised.distillation,
    validationTaskId: revisedTask.taskId, explorationId: 'revised' } }, {});
  assert.match(await recall(), /functions\/buffer\.md/);
});
