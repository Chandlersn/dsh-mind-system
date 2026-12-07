import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply, healthProbe } from '../server.js';

function mount(root, skills) {
  const services = new Map();
  const noop = () => {};
  const ctx = {
    tools: { register: () => noop },
    systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
    on: () => noop,
    get: name => services.get(name),
    set: (name, value) => services.set(name, value),
    inject(_names, fn) { fn({ webServer: undefined, workspaceRegistry: undefined }); return noop; },
  };
  return { dispose: apply(ctx, { memoryRoot: root, skillRoot: skills, dshRoot: process.env.DSH_INSTALL_DIR || process.env.DSH_ROOT || 'D:/dsh' }), services };
}

test('external probe tracks a single configured instance and abstains on ambiguity', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'memory-health-roots-'));
  const good = path.join(home, 'good'), bad = path.join(home, 'bad'), skills = path.join(home, 'skills');
  await mkdir(good); await mkdir(bad); await mkdir(skills);
  await writeFile(path.join(good, 'MEMORY.md'), '# Empty index\n');
  const instances = [];
  t.after(async () => { for (const instance of instances) instance.dispose(); await rm(home, { recursive: true, force: true }); });
  assert.equal((await healthProbe.probe()).status, 'unknown');
  const first = mount(bad, skills); instances.push(first);
  assert.ok((await healthProbe.probe()).findings.some(f => f.code === 'memory.R0'));
  assert.ok((await first.services.get('memory.healthProbe').probe()).findings.some(f => f.code === 'memory.R0'));
  const pending = healthProbe.probe();
  const second = mount(good, skills); instances.push(second);
  assert.equal((await pending).status, 'unknown');
  assert.equal((await healthProbe.probe()).status, 'unknown');
  assert.ok(!(await second.services.get('memory.healthProbe').probe()).findings.some(f => f.code === 'memory.R0'));
  first.dispose(); instances.shift();
  assert.ok(!(await healthProbe.probe()).findings.some(f => f.code === 'memory.R0'));
  second.dispose(); instances.shift();
  assert.equal((await healthProbe.probe()).status, 'unknown');
});
