import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installGrowthProjection } from '../src/growth-cycle-host.js';
import { initGrowth, applyGrowth, applyGrowthWithLimits } from '../src/growth-cycle-projection.js';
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
  assert.equal(row.ver, 4);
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

test('installed registry replays v3 call overflow while preserving identity conflicts', async t => {
  if (!install) return t.skip('DSH_INSTALL_DIR is required');
  const hostRoot = walkUpForDshRoot(install);
  assert.ok(hostRoot);
  setHostRoot(hostRoot);
  t.after(() => setHostRoot(undefined));
  const requireHost = createRequire(path.join(install, 'package.json'));
  const requireProjection = createRequire(requireHost.resolve('@deepseek-ai/dsh-session-projection/package.json'));
  const { Context } = await import(pathToFileURL(requireProjection.resolve('@deepseek-ai/cordis')).href);
  const { SessionProjectionRegistry } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session-projection')).href);
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(SessionProjectionRegistry);
  const registry = root.get('sessionProjections');
  let projection;
  await root.plugin(Object.assign(ctx => { projection = installGrowthProjection(ctx); }, { inject: ['sessionProjections'] }));
  await new Promise(resolve => setImmediate(resolve));
  if (projection.status() === 'failed') await projection.stateOf({});
  assert.equal(projection.status(), 'available');
  const header = { id: 'v3-capacity-migration', cwd: 'C:\\work', version: 1, createdAt: 1, isSeeded: false };
  const events = [];
  const push = (type, data, extra = {}) => {
    const event = { type, seq: events.length, time: 1, data, ...extra };
    events.push(event);
    return event;
  };
  const call = (id, name, args) => push('tool/call', { turn: 1, step: 1, callId: id, name, arguments: JSON.stringify(args) });
  const begin = call('begin', 'memory_cycle', { action: 'begin' });
  push('tool/result', { turn: 1, step: 1, message: { id: 'begin-result', role: 'tool', source: { kind: 'tool', callId: 'begin' }, toolCallId: 'begin', content: [{ type: 'text', text: JSON.stringify({ kind: 'growth_begin', begin: true }) }] } }, { surfaceOp: 'append', sourceEventSeqs: [begin.seq] });
  for (let i = 0; i < 260; i++) call(`read-${i}`, 'memory_read', { kind: 'index' });
  // These synthetic events exercise projection semantics, not actual tool execution.
  const result = (id, text, sourceSeq) => push('tool/result', { turn: 1, step: 1, message: { id: `result-${id}`, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [{ type: 'text', text }] } }, { surfaceOp: 'append', sourceEventSeqs: [sourceSeq] });
  const recall = call('recall', 'memory_read', { kind: 'index' });
  result('recall', 'recall', recall.seq);
  const target = 'C:\\work\\target';
  const action = call('action', 'write', { file_path: target });
  result('action', 'written', action.seq);
  const artifact = { path: target, sha256: sha('x'), bytes: 1 };
  const questionId = `growth:${sha(JSON.stringify(['begin', 'checkpoint', target, artifact.sha256, artifact.bytes]))}`;
  const control = call('checkpoint', 'memory_cycle', { action: 'checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', path: target });
  result('checkpoint', JSON.stringify({ kind: 'growth_checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', artifact, recallArtifact: { path: 'C:\\memory\\MEMORY.md', sha256: sha('recall'), bytes: 6 }, questionId }), control.seq);
  const ask = call('ask', 'ask_user_question', { questions: [{ id: questionId, options: [{ label: 'Yes' }] }] });
  result('ask', JSON.stringify({ answers: [{ id: questionId, selected: ['Yes'] }] }), ask.seq);
  const oldLimits = { cycles: 32, calls: 256, events: 1024 };
  const old = events.reduce((state, event) => applyGrowthWithLimits(state, event, oldLimits), initGrowth(header, 0));
  assert.deepEqual(old.reasons, ['calls_overflow']);
  const checkpoint = { [key]: { ver: 3, seq: events.length - 1, val: old } };
  assert.equal(registry.restoreFloor(checkpoint), 0);
  const restored = registry.restore(checkpoint, events, 0, header, 0).checkpoint[key];
  assert.equal(restored.ver, 4);
  assert.equal(restored.val.incomplete, false);
  assert.equal(restored.val.calls.length, 265);
  assert.equal(restored.val.activeCycleId, 'begin');
  assert.equal(restored.val.cycles[0].checkpoint.questionId, questionId);
  assert.equal(restored.val.cycles[0].review.reviewObserved, true);
  assert.deepEqual(restored.val, events.reduce(applyGrowth, initGrowth(header, 0)));
  assert.throws(() => registry.restore(checkpoint, events.slice(1), 1, header, 0), /re-read from seq 0/);
  assert.throws(() => registry.restore(checkpoint, events.filter(event => event.seq !== 100), 0, header, 0), /missing seq 100/);
  const conflictEvents = [...events, { type: 'tool/call', seq: events.length, time: 1, data: { turn: 1, step: 1, callId: 'read-1', name: 'memory_read', arguments: JSON.stringify({ kind: 'index' }) } }];
  const oldConflict = conflictEvents.reduce((state, event) => applyGrowthWithLimits(state, event, oldLimits), initGrowth(header, 0));
  assert.ok(oldConflict.reasons.includes('calls_overflow'));
  assert.ok(oldConflict.reasons.includes('duplicate_call_id'));
  const conflictCheckpoint = { [key]: { ver: 3, seq: conflictEvents.length - 1, val: oldConflict } };
  const conflict = registry.restore(conflictCheckpoint, conflictEvents, 0, header, 0).checkpoint[key].val;
  assert.equal(conflict.incomplete, true);
  assert.ok(conflict.reasons.includes('duplicate_call_id'));
  assert.ok(!conflict.reasons.includes('calls_overflow'));
});
