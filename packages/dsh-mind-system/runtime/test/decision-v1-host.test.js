import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHost } from './helpers/host.js';
import { plugin } from '../src/host-plugin.js';

const questions = ['next_action', 'task_risk_level', 'needs_human_review', 'result_in_bounds'];
for (const tool of ['runtime_run', 'runtime_execute']) {
  for (const available of [false, true]) {
    test(`${tool} uses configured Jev with transport available=${available}`, async t => {
      const host = await createHost(t);
      const taskId = randomUUID();
      const inputs = { inputFile: 'in.csv', outputFile: 'out.csv' };
      writeFileSync(join(host.storage, inputs.inputFile), 'id,name\nb, Beta \na, Alpha \n');
      const endpoint = 'https://decision-test.invalid/score';
      const requests = [];
      const credentialId = randomUUID();
      let reads = 0;
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(String(url), endpoint);
        const request = JSON.parse(options.body);
        const { questionId } = JSON.parse(request.state);
        requests.push(questionId);
        if (available) assert.equal(options.headers.authorization, `Bearer fixture-${requests.length}`);
        if (!available) throw new Error('Fixture unavailable');
        const answers = Object.fromEntries(Object.keys(request.questions).map(id => {
          const affirmative = questionId !== 'needs_human_review' && (questionId !== 'task_risk_level' || id === 'medium');
          return [id, { type: 'noul', noul: Number(affirmative) }];
        }));
        return Response.json({ answers });
      });
      const native = tool === 'runtime_run';
      const tasks = native ? [{ taskId, recipeId: 'csv-normalize', recipeVersion: '1', goal: 'Normalize CSV.',
        scopeRef: 'scope', workspaceRoot: host.storage, inputs, deadlineAt: Date.now() + 60_000,
        allowedTools: ['runtime_write_text'] }] : [];
      const fiber = await host.ctx.plugin(plugin, { enabled: true, stateDir: mkdtempSync(join(host.root, 'state-')),
        workspaceRoot: host.storage, scopeRef: 'scope', tasks, decision: { enabled: true, endpoint, model: 'fixture',
          ...(available ? { credentialId } : {}) } });
      await fiber.await();
      try {
        if (available) {
          host.ctx.provide('credentials', { readRecord(key) {
            assert.equal(key, `execution-runtime/jev-${credentialId}`);
            return { kind: 'grant', payload: { endpoint, apiKey: `fixture-${++reads}` } };
          } });
        }
        const agent = await host.agent('decision-caller');
        const args = native ? { taskRef: taskId } : { taskId, goal: 'Write one line.', inputs,
          recipe: { recipeId: `write-${taskId}`, tool: 'runtime_write_text', effect: 'reversible_write',
            verifier: { primitive: 'line_set', parameters: { expectedLines: ['done'] } },
            arguments: { path: '{{workspaceRoot}}/out.csv', content: 'done\n', createOnly: true } } };
        const result = await host.execute(tool, { agent, arguments: args });
        assert.equal(result.isError, false, JSON.stringify(result.content));
        assert.deepEqual(requests, available ? questions : ['next_action']);
        assert.equal(result.value.budgetUsage.toolCalls, available ? 1 : 0);
        const output = join(host.storage, inputs.outputFile);
        if (available) {
          assert.equal(result.value.status, 'completed');
          assert.equal(readFileSync(output, 'utf8'), native ? 'id,name\na,Alpha\nb,Beta\n' : 'done\n');
        } else assert.equal(existsSync(output), false);
      } finally { await fiber.dispose(); }
    });
  }
}
