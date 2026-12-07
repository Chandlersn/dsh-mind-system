import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from '../server.js';
import { relevantNegativeRules } from '../src/valves-bridge.js';

test('real pre-step uses the one-snapshot matcher with unknown context', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'rule-usage-'));
  const root = path.join(home, 'memory');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'MEMORY.md'), '# index\n');
  t.after(() => rm(home, { recursive: true, force: true }));
  const usage = [];
  const valves = {
    upward() {},
    negativeRules() { throw new Error('second rule read is forbidden'); },
    async matchNegativeDetails(text) {
      if (!text.includes('risky-key')) return [];
      usage.push({ rule_id: 'r1', current_context: 'unknown', context_mismatch: null });
      return [{ id: 'r1', statement: 'Protect this action', keywords: ['risky-key'] }];
    },
  };
  const hooks = new Map();
  const ctx = { tools: { register: () => () => {} }, systemPrompt: { getSectionOrder: () => 2900, section: () => () => {} }, on(name, fn) { hooks.set(name, fn); return () => {}; }, get(name) { return name === 'valves' ? valves : undefined; }, set() {}, inject(_names, fn) { fn({}); } };
  const dispose = apply(ctx, { memoryRoot: root, skillRoot: path.join(home, 'skills'), dshRoot: process.env.DSH_INSTALL_DIR, recallOptionalBudgetBytes: 0 });
  if (typeof dispose === 'function') t.after(dispose);
  const payload = { agent: { id: 'rule-usage' }, turn: 1, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'risky-key' }] }] };
  const result = await hooks.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [] }));
  assert.match(JSON.stringify(result), /Protect this action/);
  assert.deepEqual(usage, [{ rule_id: 'r1', current_context: 'unknown', context_mismatch: null }]);
  assert.deepEqual(await relevantNegativeRules(ctx, 'unrelated'), []);
  assert.equal(usage.length, 1);
  const legacy = await relevantNegativeRules({ get: () => ({ upward() {}, negativeRules() { return []; } }) }, 'risky-key');
  assert.deepEqual(legacy, []);
  assert.equal(legacy.usageUnobserved, true);
});

test('real valves and real recall record usage from the matched snapshot', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'real-rule-usage-'));
  const root = path.join(home, 'memory');
  const storageDir = path.join(home, 'valves');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'MEMORY.md'), '# index\n');
  const valveEntry = [
    new URL('../../valves/index.js', import.meta.url),
    new URL('../../dsh-valves/index.js', import.meta.url),
  ].find((url) => existsSync(url));
  const valveStore = [
    new URL('../../valves/src/store.js', import.meta.url),
    new URL('../../dsh-valves/src/store.js', import.meta.url),
  ].find((url) => existsSync(url));
  assert.ok(valveEntry && valveStore, 'Could not locate the valves module');
  const { createRuntime } = await import(valveEntry.href);
  const { confirmNegativeRule, readDecisions } = await import(valveStore.href);
  const runtime = createRuntime({ storageDir });
  t.after(async () => { runtime.dispose(); await rm(home, { recursive: true, force: true }); });
  await confirmNegativeRule(storageDir, { id: 'real-rule', statement: 'Real rule marker', negative_type: 'forbidden_skill', keywords: ['risk-marker'] }, { human: true });
  const hooks = new Map();
  const ctx = { tools: { register: () => () => {} }, systemPrompt: { getSectionOrder: () => 2900, section: () => () => {} }, on(name, fn) { hooks.set(name, fn); return () => {}; }, get(name) { return name === 'valves' ? runtime : undefined; }, set() {}, inject(_names, fn) { fn({}); } };
  const dispose = apply(ctx, { memoryRoot: root, skillRoot: path.join(home, 'skills'), dshRoot: process.env.DSH_INSTALL_DIR, recallOptionalBudgetBytes: 0 });
  if (typeof dispose === 'function') t.after(dispose);
  const payload = { agent: { id: 'real-rule-usage' }, turn: 1, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'risk-marker' }] }] };
  const result = await hooks.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [] }));
  assert.match(JSON.stringify(result), /Real rule marker/);
  const entries = (await readDecisions(storageDir)).filter(row => row.source === 'negative_rule_match');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].rule_usage.rule_id, 'real-rule');
  assert.equal(entries[0].rule_usage.current_context, 'unknown');
  assert.notEqual(entries[0].rule_usage.context_mismatch, false);
});
