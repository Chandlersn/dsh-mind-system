import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installGrowthProjection } from '../src/growth-cycle-host.js';
import { initGrowth, applyGrowth } from '../src/growth-cycle-projection.js';
import { setHostRoot, walkUpForDshRoot } from '../src/host.js';

const install = process.env.DSH_INSTALL_DIR;
const key = 'mind-growth-cycle';
const sha = text => createHash('sha256').update(text).digest('hex');

test('installed projection registry invalidates an overflowed old checkpoint and replays the full log', async t => {
  if (!install) return t.skip('DSH_INSTALL_DIR is required');
  const hostRoot = walkUpForDshRoot(install);
  assert.ok(hostRoot, 'Installed DSH root must contain the host marker');
  setHostRoot(hostRoot);
  t.after(() => setHostRoot(undefined));
  const requireHost = createRequire(path.join(install, 'package.json'));
  const projectionPath = requireHost.resolve('@deepseek-ai/dsh-session-projection/package.json');
  const requireProjection = createRequire(projectionPath);
  const { Context } = await import(pathToFileURL(requireProjection.resolve('@deepseek-ai/cordis')).href);
  const { SessionProjectionRegistry } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session-projection')).href);
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(SessionProjectionRegistry);
  const registry = root.get('sessionProjections');
  let projection;
  await root.plugin(Object.assign(ctx => { projection = installGrowthProjection(ctx); }, { inject: ['sessionProjections'] }));
  const header = { id: 'synthetic-migration-session', cwd: 'C:\\synthetic-work', version: 1, createdAt: 1, isSeeded: false };
  const events = [];
  const push = (type, data, extra = {}) => {
    const event = { type, seq: events.length, time: 1, data, ...extra };
    events.push(event);
    return event;
  };
  const call = (id, name, args) => push('tool/call', { turn: 1, step: 1, callId: id, name, arguments: JSON.stringify(args) });
  const result = (id, text, sourceSeq) => push('tool/result', { turn: 1, step: 1, message: { id: `message-${id}`, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [{ type: 'text', text }] } }, { surfaceOp: 'append', sourceEventSeqs: [sourceSeq] });
  const begin = call('begin', 'memory_cycle', { action: 'begin' });
  result('begin', JSON.stringify({ kind: 'growth_begin', begin: true }), begin.seq);
  for (let i = 0; i < 1100; i++) call(`noise-${i}`, 'pwsh', { command: 'noop' });
  const recall = call('recall', 'memory_read', { kind: 'function', name: 'example' });
  result('recall', 'synthetic recall', recall.seq);
  const action = call('action', 'write', { file_path: 'C:\\synthetic-work\\result.md' });
  result('action', 'Written', action.seq);

  // Reproduce the version-2 accounting rule: unrelated calls consumed eventRefs.
  let old = events.slice(0, 2).reduce(applyGrowth, initGrowth(header, 0));
  for (const event of events.slice(2, 1102)) {
    old = structuredClone(old);
    if (old.eventRefs.length >= 1024) {
      old.incomplete = true;
      if (!old.reasons.includes('events_overflow')) old.reasons.push('events_overflow');
    } else {
      old.lastSeq = event.seq;
      old.eventRefs.push({ seq: event.seq, hash: sha(JSON.stringify(event)) });
    }
  }
  assert.equal(old.eventRefs.length, 1024);
  assert.deepEqual(old.reasons, ['events_overflow']);
  assert.equal(old.incomplete, true);
  const checkpoint = { [key]: { ver: 2, seq: 1101, val: old } };
  await new Promise(resolve => setImmediate(resolve));
  if (projection.status() === 'failed') await projection.stateOf({});
  assert.equal(projection.status(), 'available');
  assert.equal(registry.restoreFloor(checkpoint), 0);
  const restored = registry.restore(checkpoint, events, 0, header, 0);
  const row = restored.checkpoint[key];
  assert.equal(row.ver, 3);
  assert.equal(row.seq, events.length - 1);
  assert.equal(row.val.incomplete, false);
  assert.deepEqual(row.val.reasons, []);
  assert.deepEqual(row.val.calls.map(item => item.callId), ['begin', 'recall', 'action']);
  assert.equal(row.val.calls.find(item => item.callId === 'recall').finished, true);
  assert.deepEqual(row.val, events.reduce(applyGrowth, initGrowth(header, 0)));
  assert.throws(() => registry.restore(checkpoint, events.slice(1), 1, header, 0), /re-read from seq 0/);
  const missing = events.filter(event => event.seq !== 500);
  assert.throws(() => registry.restore(checkpoint, missing, 0, header, 0), /missing seq 500/);
  assert.equal(projection.status(), 'available');
});
