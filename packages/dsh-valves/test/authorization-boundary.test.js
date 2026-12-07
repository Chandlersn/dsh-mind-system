import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, createRuntime, loadDefineTool } from '../index.js';

const rule = { id: 'example', negative_type: 'forbidden_skill', statement: 'block example', keywords: ['example'] };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'valve-auth-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('registered tool rejects all writes without a host authority', async t => {
  const { dir, cleanup } = setup(); t.after(cleanup);
  const tools = [];
  const ctx = { get() {}, provide() {}, set() {}, tools: { register: item => tools.push(item) }, logger: () => ({ error() {}, warn() {} }) };
  let define;
  try { define = loadDefineTool(); } catch { define = x => x; }
  apply(ctx, { storageDir: dir, patrol: { enabled: false }, authorizeMutation: () => true }, { loadDefineTool: () => define });
  const tool = tools.find(item => item.name === 'valve_confirm');
  for (const args of [ { ...rule, human: true, source: 'human' }, { action: 'rollback', rollback_rule_id: rule.id, human: true }, { action: 'sink', sink_rule_id: rule.id, human: true } ]) {
    assert.equal((await tool.execute(args)).error, 'trusted_authorization_required');
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('host authorizes the exact immutable request and denies replay', async t => {
  const { dir, cleanup } = setup(); t.after(cleanup);
  let available = true;
  const seen = [];
  const rt = createRuntime({ storageDir: dir, authorizeMutation: request => {
    seen.push(request);
    assert.ok(Object.isFrozen(request));
    if (!available || request.action !== 'confirm' || request.payload.statement !== rule.statement) return false;
    available = false;
    return true;
  } });
  assert.equal((await rt.confirm(rule)).ok, true);
  assert.equal((await rt.confirm(rule)).error, 'trusted_authorization_required');
  assert.equal((await rt.rollback(rule.id)).error, 'trusted_authorization_required');
  assert.equal((await rt.sink([rule.id])).error, 'trusted_authorization_required');
  assert.equal(seen[0].payload.statement, rule.statement);
  await new Promise(resolve => setTimeout(resolve, 50));
  const { readDecisions } = await import('../src/store.js');
  const entry = (await readDecisions(dir)).find(item => item.gate === 'confirm');
  assert.equal(entry.direction, 'host_authorized');
  assert.equal(entry.reason, 'host_authorized_confirmation');
  assert.notEqual(entry.reason, 'human_confirmed');
});

test('authorizer failure is closed and input cannot change while awaiting it', async t => {
  const { dir, cleanup } = setup(); t.after(cleanup);
  let release;
  const rt = createRuntime({ storageDir: dir, authorizeMutation: () => new Promise(resolve => { release = resolve; }) });
  const input = structuredClone(rule);
  const pending = rt.confirm(input);
  input.statement = 'changed';
  release(true);
  assert.equal((await pending).ok, true);
  const { readNegativeRules } = await import('../src/store.js');
  assert.equal((await readNegativeRules(dir))[0].statement, rule.statement);
  const denied = createRuntime({ storageDir: dir, authorizeMutation: () => { throw new Error('unavailable'); } });
  assert.equal((await denied.rollback(rule.id)).error, 'trusted_authorization_required');
});
