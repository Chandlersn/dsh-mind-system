import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from '../server.js';

test('skills route reports the same reason as the actual activation rejection', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'skill-route-'));
  const root = path.join(home, 'memory');
  const skills = path.join(home, 'skills');
  const bundle = path.join(skills, 'example', 'SKILL.md');
  await mkdir(root);
  await mkdir(path.dirname(bundle), { recursive: true });
  await writeFile(path.join(root, 'MEMORY.md'), '# index\n');
  await mkdir(path.join(root, 'functions'));
  await writeFile(path.join(root, 'functions', 'example.md'), '# Evidence\n');
  const source = '---\nname: example\ndescription: "当需要示例流程时使用本技能：演示两步程序"\nstatus: candidate\nagent_created: true\nsources: [functions/example.md]\n---\n\n# Example\n\n## 何时使用\n\n- 当需要示例流程时使用本技能\n\n## 调用步骤\n\n1. 读取输入文件。\n2. 写出结果文件。\n\n## 验证方式\n\n- 回读结果确认。\n\n## 证据来源\n\n- [functions/example.md](file:///memory/functions/example.md)\n';
  await writeFile(bundle, source);
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let handler;
  const tools = new Map();
  const noop = () => {};
  const connection = {
    requestRejection() {},
    browserPeer: { id: 'browser' },
    admit(req) { return { peer: { id: req.headers['x-test-peer'] } }; },
  };
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return noop; } },
    systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
    get: () => undefined, on: () => noop, set() {}, emit() {},
    inject(_names, run) {
      run({ webServer: { register(route) { if (route.path === '/api/memory-org') handler = route.handler; return noop; } }, connection, effect: (fn) => fn() });
    },
  };
  let server;
  let dispose;
  try {
    dispose = apply(ctx, { memoryRoot: root, skillRoot: skills, dshRoot: process.env.DSH_INSTALL_DIR || 'D:/dsh' });
    assert.ok(handler);
    server = createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/memory-org`;
    const response = await fetch(`${base}/skills`);
    assert.equal(response.status, 200);
    const body = await response.json();
    // The panel switch must be live and must name the SAME rule the backend
    // enforces. The reason code is a contract: a mismatch here makes the UI
    // offer an action the backend will always refuse.
    assert.equal(body.activation.available, false);
    assert.equal(body.activation.reason, 'verified_skill_execution_unavailable');
    assert.equal(body.retiredRestoration.available, false);
    assert.ok(typeof body.activation.detail === 'string' && body.activation.detail.length > 0);
    assert.ok(body.memory.some((item) => item.name === 'example' && item.status === 'candidate'));
    assert.ok(Array.isArray(body.host));
    // This fixture body fails the gate (no 何时使用/steps/verification), so the
    // real rejection still happens and still carries the announced reason.
    await assert.rejects(tools.get('memory_skill').execute({ action: 'activate', name: 'example' }), (error) => {
      assert.equal(error.code, body.activation.reason);
      return true;
    });
    assert.equal(await readFile(bundle, 'utf8'), source);
    await assert.rejects(tools.get('memory_skill').execute({ action: 'retire', name: 'example' }), /candidate_retirement_unavailable/);
    assert.equal(await readFile(bundle, 'utf8'), source);
    const restore = peer => fetch(`${base}/skill-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-peer': peer },
      body: JSON.stringify({ action: 'restore-retired', name: 'example' }),
    });
    const candidateResponse = await restore('browser');
    assert.equal(candidateResponse.status, 409);
    assert.equal(await readFile(bundle, 'utf8'), source);
    const retired = source.replace('status: candidate', 'status: retired');
    await writeFile(bundle, retired);
    const untrustedResponse = await restore('other');
    assert.equal(untrustedResponse.status, 403);
    assert.equal((await untrustedResponse.json()).error, 'browser_panel_decision_required');
    assert.equal(await readFile(bundle, 'utf8'), retired);
    await assert.rejects(tools.get('memory_skill').execute({ action: 'activate', name: 'example' }), { code: body.activation.reason });
    assert.equal(await readFile(bundle, 'utf8'), retired);
    const restoreResponse = await restore('browser');
    assert.equal(restoreResponse.status, 409);
    assert.deepEqual(await restoreResponse.json(), { error: body.retiredRestoration.reason, detail: body.retiredRestoration.detail });
    assert.equal(await readFile(bundle, 'utf8'), retired);
    const revision = await tools.get('memory_skill').execute({
      action: 'crystallize', name: 'example', summary: '修订示例流程', when: '处理示例输入',
      procedure: ['读取输入文件', '写出结果文件'], verification: '回读结果', sources: ['example'],
    });
    assert.equal(revision.status, 'candidate');
    assert.match(await readFile(bundle, 'utf8'), /^status: candidate$/m);
    assert.equal((await restore('browser')).status, 409);
  } finally {
    dispose?.();
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    await rm(home, { recursive: true, force: true });
  }
});
