import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { plugin } from '../src/host-plugin.js';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHost, hostRoot } from './helpers/host.js';
import { registerJevSettings, resolveJevKey } from '../src/jev-settings.js';

async function mount(t, initial) {
  const entry = { options: { config: structuredClone(initial) } };
  const host = await createHost(t);
  const installed = createRequire(join(hostRoot, 'package.json'));
  const { default: provider } = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-credentials-local')).href);
  await host.ctx.plugin(provider, { path: join(host.storage, 'fixture-credentials.yaml'), watch: false }).await();
  const credentials = host.ctx.get('credentials');
  let route;
  const scoped = {
    effect: setup => setup(), webServer: { register: r => { route = r; } }, credentials,
    connection: { admit(req) { return req.headers['x-test-owner'] ? { peer: { principal: { kind: req.headers['x-test-owner'] } } } : { rejection: 401 }; } },
    configEditor: { async edit(actualEntry, change) {
      assert.equal(actualEntry, entry);
      const next = change(entry.options.config);
      if (next.decision.model === 'reject-edit') throw Error('synthetic conflict');
      entry.options.config = next;
      remount();
    } },
  };
  function remount() {
    registerJevSettings({ fiber: { entry }, inject: (_keys, mount) => mount(scoped) }, entry.options.config);
  }
  remount();
  const server = createServer((req, res) => {
    if (new URL(req.url, 'http://localhost').pathname === route.path) return route.handler(req, res);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function request(body, principal = 'owner') {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/execution-runtime/jev-settings`, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-test-owner': principal }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return { status: res.status, data: await res.json() };
  }
  return { entry, request, credentials, host };
}

test('authenticated HTTP route migrates, rotates and preserves endpoint-bound Jev keys', async t => {
  const a = 'https://first.invalid/noul', b = 'https://second.invalid/noul';
  const host = await mount(t, { enabled: true, tasks: ['existing'], decision: { enabled: true, endpoint: a, model: 'm1', apiKey: 'legacy-fixture', riskFloor: 'medium' } });
  const { request, entry, credentials } = host;
  const decision = () => entry.options.config.decision;
  const { data } = await request();
  assert.deepEqual(Object.keys(data).sort(), ['enabled', 'endpoint', 'hasKey', 'model', 'revision']);
  assert.equal(data.hasKey, true);
  assert.equal(JSON.stringify(data).includes('legacy-fixture'), false);
  assert.equal((await request(null, '')).status, 401);
  assert.equal((await request({ ...data, apiKey: 'denied' }, 'guest')).status, 403);
  assert.equal((await request({ ...data, endpoint: b, apiKey: '' })).status, 422);
  assert.equal((await request({ ...data, model: 'm2', apiKey: '' })).status, 200);
  assert.deepEqual(entry.options.config.tasks, ['existing']);
  assert.equal(decision().riskFloor, 'medium');
  assert.equal(decision().model, 'm2');
  assert.equal(await resolveJevKey(decision(), credentials), 'legacy-fixture');
  assert.equal(JSON.stringify(entry).includes('legacy-fixture'), false);
  assert.equal((await request({ ...data, apiKey: 'stale' })).status, 409);
  const current = (await request()).data;
  assert.equal((await request({ ...current, model: 'reject-edit', apiKey: 'unused' })).status, 503);
  assert.equal((await credentials.listRecords()).length, 1);
  assert.deepEqual(await request({ ...current, endpoint: b, apiKey: 'new-fixture' }), { status: 200, data: { saved: true } });
  assert.equal(await resolveJevKey(decision(), credentials), 'new-fixture');
  assert.equal(JSON.stringify(entry).includes('new-fixture'), false);
  assert.equal((await credentials.listRecords()).length, 1);
  await assert.rejects(resolveJevKey({ ...decision(), endpoint: a }, credentials), /unavailable/);
  assert.equal((await request()).data.endpoint, b);
  assert.equal(JSON.stringify((await request()).data).includes('new-fixture'), false);
});

test('runtime_execute sends the endpoint, model and bearer key saved through the settings route', async t => {
  const { entry, request, credentials, host } = await mount(t, { enabled: true, decision: { enabled: false } });
  const requests = [];
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const { questionId } = JSON.parse(body.state);
    requests.push({ questionId, model: body.model, url: req.url, authorization: req.headers.authorization });
    const answers = Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: 'noul',
      noul: Number(questionId !== 'needs_human_review' && (questionId !== 'task_risk_level' || id === 'medium')) }]));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => new Promise(resolve => provider.close(resolve)));
  const endpoint = `http://127.0.0.1:${provider.address().port}/custom/score`;
  const model = 'saved-test-model';
  const key = randomUUID();
  const { data } = await request();
  assert.deepEqual(await request({ ...data, enabled: true, endpoint, model, apiKey: key }), { status: 200, data: { saved: true } });
  const saved = entry.options.config;
  assert.equal(JSON.stringify(saved).includes(key), false);
  assert.equal(await resolveJevKey(saved.decision, credentials), key);
  await writeFile(join(host.storage, 'in.txt'), 'fixture input\n');
  const fiber = await host.ctx.plugin(plugin, { ...saved, stateDir: join(host.root, 'runtime'), workspaceRoot: host.storage, scopeRef: 'scope' });
  await fiber.await();
  try {
    const taskId = randomUUID();
    const result = await host.execute('runtime_execute', { agent: await host.agent('settings-consumer'), arguments: {
      taskId, goal: 'Write one line.', inputs: { inputFile: 'in.txt', outputFile: 'out.txt' }, recipe: { recipeId: `write-${taskId}`,
        tool: 'runtime_write_text', effect: 'reversible_write', verifier: { primitive: 'line_set', parameters: { expectedLines: ['done'] } },
        arguments: { path: '{{workspaceRoot}}/out.txt', content: 'done\n', createOnly: true } } } });
    assert.equal(result.isError, false);
    assert.equal(result.value.status, 'completed', JSON.stringify({ value: result.value, questions: requests.map(r => r.questionId) }));
    assert.equal(await readFile(join(host.storage, 'out.txt'), 'utf8'), 'done\n');
    assert.deepEqual(requests.map(r => r.questionId), ['next_action', 'task_risk_level', 'needs_human_review', 'result_in_bounds']);
    assert.ok(requests.every(r => r.url === '/custom/score' && r.model === model && r.authorization === `Bearer ${key}`));
    assert.equal(JSON.stringify(result).includes(key), false);
  } finally { await fiber.dispose(); }
});

test('environment key is used only with its associated endpoint', async () => {
  const prior = { endpoint: process.env.DSH_JEV_ENDPOINT, key: process.env.DSH_JEV_API_KEY };
  try {
    process.env.DSH_JEV_ENDPOINT = 'https://env.invalid/'; process.env.DSH_JEV_API_KEY = 'env-fixture';
    assert.equal(await resolveJevKey({}), 'env-fixture');
    assert.equal(await resolveJevKey({ endpoint: 'https://new.invalid' }), '');
    assert.equal(await resolveJevKey({ credentialId: null }), '');
  } finally {
    for (const [k, v] of [['DSH_JEV_ENDPOINT', prior.endpoint], ['DSH_JEV_API_KEY', prior.key]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
