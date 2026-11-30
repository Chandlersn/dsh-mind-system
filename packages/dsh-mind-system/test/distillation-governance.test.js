import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  let runtimeFiber, valves, dispose;
  const oldBin = process.env.SAG_BIN;
  t.after(async () => {
    try {
      dispose?.();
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
  process.env.SAG_BIN = path.join(host.storage, 'disabled-sag.exe');
  await mkdir(path.join(memoryRoot, 'functions'), { recursive: true });
  await mkdir(skills, { recursive: true });
  await writeFile(path.join(memoryRoot, 'functions', 'buffer.md'), '# buffer\n');
  await writeFile(path.join(memoryRoot, 'MEMORY.md'), '# Test memory\n');
  for (const day of filenames) await writeFile(path.join(memoryRoot, day + '.md'),
    '## buffer\n' + 'The buffer changed the delivered result under an otherwise identical input. '.repeat(4) + '\n');

  const tools = new Map(), services = new Map(), hooks = new Map();
  const noop = () => {};
  const ctx = { tools: { register(tool) { tools.set(tool.name, tool); return noop; } },
    get: key => services.get(key), provide: (key, value) => services.set(key, value),
    on(name, fn) { hooks.set(name, fn); return noop; }, inject(_keys, fn) { fn({}); },
    systemPrompt: { getSectionOrder: () => 0, section: () => noop } };
  applyClis(ctx);
  runtimeFiber = host.ctx.plugin(runtime.plugin, { enabled: true, workspaceRoot: host.storage,
    stateDir: path.join(host.storage, 'runtime') });
  await runtimeFiber.await();
  const agent = await host.agent('distillation-verifier');
  const valveOptions = { storageDir: path.join(host.storage, 'valves'),
    getDistillationVerifier: () => host.ctx.get('executionDistillationEvidence'),
    getDistillationReview: () => services.get('clisDistillationReview') };
  valves = createValves(valveOptions);
  services.set('valves', valves);
  let sagExcerpt = 'Buffer delay needs to be measured.';
  dispose = applyMemory(ctx, { memoryRoot, skillRoot: skills, dshRoot: process.env.DSH_INSTALL_DIR }, {
    sagSearch: async () => ({ ok: true, results: [{ path: path.join(memoryRoot, 'functions', 'buffer.md'), content: sagExcerpt }] }),
  });

  const review = tools.get('memory_distill_review');
  const candidate = 'area:buffer';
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

  await writeFile(path.join(host.storage, 'input.txt'), 'acceptance fixture\n');
  const recipe = {
    recipeId: 'check-distillation-use', tool: 'runtime_write_text', effect: 'reversible_write',
    verifier: { primitive: 'line_set', parameters: { expectedLines: ['expected'] } },
    arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content: 'expected', createOnly: true },
  };
  const run = async (outputFile, observed, distillationUse = draft.distillation) => {
    const taskId = randomUUID();
    const fixtureRecipe = observed === 'expected' ? recipe : { ...recipe, recipeId: 'check-failed-distillation-use',
      arguments: { ...recipe.arguments, content: observed } };
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId, recipe: fixtureRecipe, goal: 'Verify the fixture result.', inputs: { inputFile: 'input.txt', outputFile,
        distillationUse },
    } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    if (observed === 'expected') assert.equal(result.value.status, 'completed', JSON.stringify(result.value));
    else assert.equal(result.value.reason, 'line_sets_differ', JSON.stringify(result.value));
    return taskId;
  };
  const validationTaskId = await run('valid.txt', 'expected');
  const observation = (id, phase, value) => ({ id, phase, source_state: 'same upstream input',
    observed_outcome: value, evidence_ref: `example:${id}`, predictions: { delay: value, date: 'unchanged' } });
  const distillEvidence = { candidate, materialVersion, artifactSha256, validationTaskId,
    hypotheses: [{ id: 'delay', axis: 'buffer delay' }, { id: 'date', axis: 'record date' }],
    cases: [observation('d1', 'discovery', 'unchanged'), observation('d2', 'discovery', 'changed'),
      observation('v1', 'validation', 'changed')] };
  await assert.rejects(index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, validationTaskId: 'missing' } }, {}), /publication_pending/);
  await assert.rejects(index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, cases: distillEvidence.cases.slice(0, 2) } }, {}),
    /publication_pending.*missing_validation/);
  await index.execute({ ...indexInput, distillEvidence }, {});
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
  const failure = await run('invalid.txt', 'unexpected');
  const unrelated = await run('unrelated.txt', 'unexpected', { ...draft.distillation, materialVersion: '0'.repeat(64) });
  const challenge = taskId => review.execute({ action: 'challenge', candidate, materialVersion, taskId });
  assert.match((await challenge(unrelated)).note, /task_version_unbound/);
  assert.match(await recall(), /functions\/buffer\.md/);
  assert.equal((await challenge(failure)).note, 'distillation_paused');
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
    assert.equal(JSON.parse(history[0].evidence_json).acceptance.taskId, validationTaskId);
    assert.equal(JSON.parse(history[1].evidence_json).taskId, failure);
  } finally { ledger.close(); }

  await writeFile(source, Buffer.concat([original, Buffer.from('The buffer was observed again under a wider delay range.\n')]));
  const [nextRow] = (await review.execute({ action: 'list', candidate })).candidates;
  assert.notEqual(nextRow.materialVersion, materialVersion);
  await review.execute({ action: 'review', candidate, materialVersion: nextRow.materialVersion,
    conclusion: 'Confirm the revised observation and test the larger delay range.' });
  const revised = await tools.get('memory_write').execute({ ...writeInput, distillVersion: nextRow.materialVersion,
    title: 'Cover the added buffer case' }, {});
  assert.doesNotMatch(await recall(), /functions\/buffer\.md/);
  const revisedTask = await run('revised.txt', 'expected', revised.distillation);
  await index.execute({ ...indexInput, distillEvidence: { ...distillEvidence, ...revised.distillation,
    validationTaskId: revisedTask } }, {});
  assert.match(await recall(), /functions\/buffer\.md/);
});
