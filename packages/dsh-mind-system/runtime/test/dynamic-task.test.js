import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createHost } from './helpers/host.js';
import * as hostEntry from '../src/host-plugin.js';
import { VERIFIER_PRIMITIVES } from '../src/verifier-primitives.js';

/**
 * The general path, driven through the host: a caller describes a task that was never declared anywhere,
 * the runtime generates the recipe, and the run is judged by a built-in primitive.
 *
 * This is the closure the user asked for — "any task can be moved around and passed in" — so the tests
 * here go through `runtime_execute` exactly as a model would, and check both the artifact and the verdict.
 */

async function withRuntime(t, body) {
  const host = await createHost(t);
  writeFileSync(join(host.storage, 'input.txt'), 'c\na\nb\n');
  const fiber = await host.ctx.plugin(hostEntry.plugin, { enabled: true,
    stateDir: mkdtempSync(join(host.root, 'state-')), workspaceRoot: host.storage,
    scopeRef: 'dynamic-scope' });
  await fiber.await();
  try { await body(host); } finally { await fiber.dispose(); }
}

test('a task described at runtime runs and is judged by a built-in primitive', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const taskId = randomUUID();
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId,
      goal: 'Write the three lines in sorted order.',
      recipe: { recipeId: 'sorted-lines', tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'line_set', parameters: { expectedLines: ['a', 'b', 'c'] } },
        arguments: { path: '{{workspaceRoot}}/output.txt', content: 'a\nb\nc\n', createOnly: true } },
      inputs: { inputFile: 'input.txt', outputFile: 'output.txt' },
    } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.value.status, 'completed', JSON.stringify(result.value));
    assert.equal(result.value.recipe, 'sorted-lines@1');
    assert.equal(result.value.verifier, 'builtin:line-set');
    assert.equal(readFileSync(join(host.storage, 'output.txt'), 'utf8'), 'a\nb\nc\n');
  });
});

test('the same specification is reusable across different tasks', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const spec = { recipeId: 'sorted-lines', tool: 'runtime_write_text', effect: 'reversible_write',
      verifier: { primitive: 'line_set', parameters: { expectedLines: ['a', 'b', 'c'] } },
      arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content: 'a\nb\nc\n', createOnly: true } };
    const first = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Sort into one.txt.', recipe: spec,
      inputs: { inputFile: 'input.txt', outputFile: 'one.txt' } } });
    assert.equal(first.isError, false, JSON.stringify(first.content));
    const second = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Sort into two.txt.', recipe: spec,
      inputs: { inputFile: 'input.txt', outputFile: 'two.txt' } } });
    assert.equal(second.isError, false, JSON.stringify(second.content));
    assert.equal(second.value.status, 'completed', JSON.stringify(second.value));
    assert.equal(readFileSync(join(host.storage, 'two.txt'), 'utf8'), 'a\nb\nc\n');
  });
});

test('a runtime task whose output misses its declared primitive does not report success', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(),
      goal: 'Claim sorted output that is not sorted.',
      recipe: { recipeId: 'wrong-lines', tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'line_set', parameters: { expectedLines: ['x', 'y', 'z'] } },
        arguments: { path: '{{workspaceRoot}}/output.txt', content: 'a\nb\nc\n', createOnly: true } },
      inputs: { inputFile: 'input.txt', outputFile: 'output.txt' },
    } });
    // The tool call succeeds, but the run must not be reported as completed.
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.notEqual(result.value.status, 'completed', JSON.stringify(result.value));
    assert.equal(result.value.reason, 'line_sets_differ');
  });
});

test('a runtime task cannot widen the mount\'s tool authority', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Try to use a tool the mount never declared.',
      recipe: { recipeId: 'escape-attempt', tool: 'runtime.delete_everything', effect: 'reversible_write',
        verifier: { primitive: 'structure', parameters: { rule: { type: 'string' } } },
        arguments: {} },
      inputs: { inputFile: 'input.txt', outputFile: 'output.txt' },
    } });
    // Asserting only `isError` would pass for the wrong reason: an unregistered tool fails anyway. The
    // refusal has to come from the mount check, which speaks about what the mount allows.
    assert.equal(result.isError, true, 'A runtime task must not reach beyond the mounted tool set.');
    const text = JSON.stringify(result.content);
    assert.match(text, /mount does not allow/, `The refusal must be an authority check, got: ${text}`);
  });
});

test('an unknown verifier primitive is refused at the tool boundary', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Ask for a verifier that does not exist.',
      recipe: { recipeId: 'no-such-verifier', tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'always_pass' },
        arguments: { path: '{{workspaceRoot}}/output.txt', content: 'x', createOnly: true } },
      inputs: { inputFile: 'input.txt', outputFile: 'output.txt' },
    } });
    assert.equal(result.isError, true, 'Acceptance is a closed vocabulary; it cannot be extended by a request.');
  });
});

test('a verified run is remembered and can be found again', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const recipeSpec = { recipeId: 'remembered-sort', tool: 'runtime_write_text', effect: 'reversible_write',
      verifier: { primitive: 'line_set', parameters: { expectedLines: ['a', 'b', 'c'] } },
      arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content: 'a\nb\nc\n', createOnly: true } };
    const first = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Write the input lines in sorted order.', recipe: recipeSpec,
      inputs: { inputFile: 'input.txt', outputFile: 'sorted.txt' } } });
    assert.equal(first.isError, false, JSON.stringify(first.content));
    assert.equal(first.value.status, 'completed', JSON.stringify(first.value));
    // The run is recorded, and only after it settled.
    assert.equal(first.value.library.succeeded, true, JSON.stringify(first.value.library));
    assert.equal(first.value.library.reused, false, 'The first use is not a reuse.');

    // A later caller can find it by goal instead of re-describing the recipe from scratch.
    const found = await host.execute('runtime_recipes', { agent,
      arguments: { goal: 'sorted order lines', limit: 5 } });
    assert.equal(found.isError, false, JSON.stringify(found.content));
    assert.equal(found.value.available, true);
    assert.ok(found.value.count >= 1, JSON.stringify(found.value));
    assert.equal(found.value.entries[0].spec.recipeId, 'remembered-sort');
    assert.equal(found.value.entries[0].verifiedRuns, 1);

    // Reusing it is a normal case, not a duplicate-id error, and the counter advances.
    const second = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Write the input lines in sorted order.', recipe: recipeSpec,
      inputs: { inputFile: 'input.txt', outputFile: 'again.txt' } } });
    assert.equal(second.isError, false, JSON.stringify(second.content));
    assert.equal(second.value.status, 'completed', JSON.stringify(second.value));
    assert.equal(second.value.library.reused, true);
    const after = await host.execute('runtime_recipes', { agent, arguments: { goal: 'sorted order' } });
    assert.equal(after.value.entries[0].verifiedRuns, 2, 'Each verified task counts once.');
  });
});

test('an unresolved run is neither counted as failed nor suggested as successful', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(), goal: 'Claim a sort that never happened.',
      recipe: { recipeId: 'remembered-wrong', tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'line_set', parameters: { expectedLines: ['x', 'y'] } },
        arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content: 'a\nb\n', createOnly: true } },
      inputs: { inputFile: 'input.txt', outputFile: 'bad.txt' } } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.ok(['running', 'paused', 'waiting_analysis', 'waiting_human', 'reconciling'].includes(result.value.status));
    assert.equal(result.value.library.succeeded, null);
    const all = await host.execute('runtime_recipes', { agent, arguments: { minVerifiedRuns: 0 } });
    const historical = all.value.entries.find((item) => item.spec.recipeId === 'remembered-wrong');
    assert.equal(historical.verifiedRuns, 0);
    assert.equal(historical.failedRuns, 0);
    // It stays out of the "has worked" listing, so a caller looking for a proven recipe will not find it.
    const listed = await host.execute('runtime_recipes', { agent, arguments: { goal: 'sort' } });
    const entry = listed.value.entries.find((item) => item.spec.recipeId === 'remembered-wrong');
    assert.equal(entry, undefined, 'A never-successful recipe must not be suggested as usable.');
  });
});

test('the verifier vocabulary is discoverable before a task is described', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const result = await host.execute('runtime_verifiers', { agent, arguments: {} });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const names = result.value.primitives.map((item) => item.name);
    // Compare against the source list rather than a frozen literal: a hardcoded copy goes stale the moment
    // a primitive is added, and a stale copy fails for the wrong reason while a widened copy proves nothing.
    assert.deepEqual(names, [...VERIFIER_PRIMITIVES]);
    assert.ok(names.length >= 3, 'The vocabulary must stay usable, not shrink to nothing.');
    assert.ok(result.value.primitives.every((item) => typeof item.describe === 'string'));
    // Branching is part of the same closed vocabulary, so it must be discoverable too.
    assert.deepEqual(result.value.conditions.map((item) => item.kind),
      ['file_exists', 'file_sha256', 'step_less_than', 'always']);
    assert.match(result.value.steps, /steps\[\]/);
  });
});

test('discovered verifier parameters and input paths drive all five primitives through runtime_execute', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('discovery-caller');
    const call = (name, args) => host.execute(name, { agent, arguments: args });
    const discovery = await call('runtime_verifiers', {});
    assert.equal(discovery.isError, false);
    const { primitives, inputsSchema, usage } = discovery.value;
    assert.match(usage, /recipe\.verifier/);
    const [inputKey] = inputsSchema.required;
    assert.equal(inputKey, 'inputFile');
    const outputKey = 'outputFile';
    assert.match(inputsSchema.properties[outputKey].description, /targetFile/);
    const cases = {
      exact_bytes: ['expectedSha256', createHash('sha256').update('hello').digest('hex'), 'hello'],
      line_set: ['expectedLines', ['blue', 'red'], 'red\nblue'],
      structure: ['rule', { type: 'object', requiredKeys: ['size'] }, '{"size":2}'],
      sorted_lines: ['expectAscending', false, 'c\nb\na\n'],
      json_fields: ['expected', { ready: true }, '{"ready":true}'],
    };
    for (const { name, parametersSchema } of primitives) {
      const [expectedKey, value, content] = cases[name];
      const { targetFile, ...specific } = parametersSchema.properties;
      const [key] = Object.keys(specific);
      assert.equal(key, expectedKey);
      assert.deepEqual(parametersSchema.required, name === 'sorted_lines' ? [] : [key]);
      if (name === 'sorted_lines') assert.equal(specific[key].default, true);
      assert.match(targetFile.description, /bare workspace filename/);
      const path = `${name}.txt`;
      const inputs = { [inputKey]: 'input.txt' };
      const parameters = { [key]: value };
      if (name === 'json_fields') parameters.targetFile = path;
      else inputs[outputKey] = path;
      const run = await call('runtime_execute', { taskId: randomUUID(), goal: `Verify ${name}.`, inputs,
        recipe: { recipeId: `discover-${name}`, tool: 'runtime_write_text', effect: 'reversible_write',
          verifier: { primitive: name, parameters }, arguments: { path, content } } });
      assert.equal(run.isError, false, JSON.stringify(run.content));
      assert.equal(run.value.status, 'completed', JSON.stringify(run.value));
      assert.equal(readFileSync(join(host.storage, path), 'utf8'), content);
    }
  });
});

test('mistyped verifier parameters and malformed rules are refused before writing', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('invalid-verifier-caller');
    for (const [primitive, parameters, message] of [
      ['sorted_lines', { expectedAscending: true }, /expectedAscending/],
      ['structure', { rule: { type: 'object', minItems: 1 } }, /minItems/],
      ['structure', { rule: { type: 'object', requiredKeys: 'size' } }, /requiredKeys/],
      ['json_fields', { expected: {} }, /non-empty object/],
      ['exact_bytes', { expectedSha256: 'abcd' }, /sha256/],
      ['line_set', {}, /expected lines/],
    ]) {
      const result = await host.execute('runtime_execute', { agent, arguments: {
        goal: 'Check invalid verifier settings.', inputs: { inputFile: 'input.txt', outputFile: 'invalid.txt' },
        recipe: { recipeId: 'invalid-settings', tool: 'runtime_write_text', effect: 'reversible_write',
          verifier: { primitive, parameters }, arguments: { path: 'invalid.txt', content: 'invalid' } },
      } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), message);
      assert.throws(() => readFileSync(join(host.storage, 'invalid.txt')), { code: 'ENOENT' });
    }
  });
});

test('a multi-step task with a branch runs through the dynamic tool', async (t) => {
  await withRuntime(t, async (host) => {
    const agent = await host.agent('dynamic-caller');
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId: randomUUID(),
      goal: 'Write a marker, then follow whichever branch the workspace implies.',
      recipe: { recipeId: 'branching-task', tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'line_set', parameters: { expectedLines: ['final'], targetFile: 'output.txt' } },
        steps: [
          { id: 'seed', tool: 'runtime_write_text', effect: 'reversible_write',
            verifier: { primitive: 'line_set', parameters: { expectedLines: ['seed'], targetFile: 'marker.txt' } },
            arguments: { path: '{{workspaceRoot}}/marker.txt', content: 'seed\n', createOnly: true },
            next: [{ when: { kind: 'file_exists', parameters: { file: 'marker.txt' } }, goto: 'final' }] },
          { id: 'skipped', tool: 'runtime_write_text', effect: 'reversible_write',
            verifier: { primitive: 'line_set', parameters: { expectedLines: ['skipped'], targetFile: 'skipped.txt' } },
            arguments: { path: '{{workspaceRoot}}/skipped.txt', content: 'skipped\n', createOnly: true } },
          { id: 'final', tool: 'runtime_write_text', effect: 'reversible_write',
            verifier: { primitive: 'line_set', parameters: { expectedLines: ['final'], targetFile: 'output.txt' } },
            arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content: 'final\n', createOnly: true } },
        ] },
      inputs: { inputFile: 'input.txt', outputFile: 'output.txt' },
    } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.value.status, 'completed', JSON.stringify(result.value));
    // The branch skipped a step: two attempts, and the skipped artifact is absent.
    assert.equal(result.value.budgetUsage.attempts, 2);
    assert.equal(readFileSync(join(host.storage, 'output.txt'), 'utf8'), 'final\n');
    assert.throws(() => readFileSync(join(host.storage, 'skipped.txt')), { code: 'ENOENT' });
  });
});
