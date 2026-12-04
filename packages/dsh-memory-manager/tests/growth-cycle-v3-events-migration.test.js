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
const oldLimits = { cycles: 32, calls: 256, events: 1024 };
const sha = text => createHash('sha256').update(text).digest('hex');

async function setup(t) {
  if (!install) { t.skip('DSH_INSTALL_DIR is required'); return null; }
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
  return registry;
}

function fixture(conflict = false) {
  const header = { id: 'v3-events-migration', cwd: 'C:\\work', version: 1, createdAt: 1, isSeeded: false };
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
  const recall = call('recall', 'memory_read', { kind: 'index' });
  result('recall', 'recall', recall.seq);
  const target = 'C:\\work\\target';
  const action = call('action', 'write', { file_path: target });
  result('action', 'written', action.seq);
  const artifact = { path: target, sha256: sha('x'), bytes: 1 };
  const questionId = `growth:${sha(JSON.stringify(['begin', 'checkpoint', target, artifact.sha256, artifact.bytes]))}`;
  const checkpoint = call('checkpoint', 'memory_cycle', { action: 'checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', path: target });
  result('checkpoint', JSON.stringify({ kind: 'growth_checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', artifact, recallArtifact: { path: 'C:\\memory\\MEMORY.md', sha256: sha('recall'), bytes: 6 }, questionId }), checkpoint.seq);
  const ask = call('ask', 'ask_user_question', { questions: [{ id: questionId, question: 'Confirm?', options: [{ label: 'Yes' }] }] });
  result('ask', JSON.stringify({ answers: [{ id: questionId, selected: ['Yes'] }] }), ask.seq);
  if (conflict) call('recall', 'memory_read', { kind: 'index' });
  // Synthetic adversarial records exercise the reducer; these repeats are not established as valid Session events.
  while (events.length < 1035) result('recall', 'recall', recall.seq);
  return { header, events, questionId };
}

function oldCheckpoint(header, events) {
  const old = events.reduce((state, event) => applyGrowthWithLimits(state, event, oldLimits), initGrowth(header, 0));
  assert.equal(old.eventRefs.length, 1024);
  assert.equal(old.incomplete, true);
  assert.ok(old.reasons.includes('events_overflow'));
  assert.ok(!old.reasons.includes('calls_overflow'));
  return { old, checkpoint: { [key]: { ver: 3, seq: events.length - 1, val: old } } };
}

test('installed registry replays synthetic v3-limit event overflow and preserves an answered review', async t => {
  const registry = await setup(t);
  if (!registry) return;
  const { header, events, questionId } = fixture();
  const { old, checkpoint } = oldCheckpoint(header, events);
  assert.deepEqual(old.reasons, ['events_overflow']);
  assert.equal(old.cycles[0].review.reviewObserved, false);
  assert.equal(registry.restoreFloor(checkpoint), 0);
  const row = registry.restore(checkpoint, events, 0, header, 0).checkpoint[key];
  assert.equal(row.ver, 4);
  assert.equal(row.seq, events.length - 1);
  assert.equal(row.val.eventRefs.length, events.length);
  assert.ok(row.val.eventRefs.length < 2048);
  assert.equal(row.val.incomplete, false);
  assert.deepEqual(row.val.reasons, []);
  assert.equal(row.val.cycles[0].checkpoint.questionId, questionId);
  assert.equal(row.val.cycles[0].review.status, 'answered');
  assert.equal(row.val.cycles[0].review.reviewObserved, true);
  assert.deepEqual(row.val, events.reduce(applyGrowth, initGrowth(header, 0)));
  assert.throws(() => registry.restore(checkpoint, events.slice(1), 1, header, 0), /re-read from seq 0/);
  assert.throws(() => registry.restore(checkpoint, events.filter(event => event.seq !== 500), 0, header, 0), /missing seq 500/);
});

test('synthetic v3-limit overflow with duplicate identity remains fail-closed after replay', async t => {
  const registry = await setup(t);
  if (!registry) return;
  const { header, events } = fixture(true);
  const { old, checkpoint } = oldCheckpoint(header, events);
  assert.ok(old.reasons.includes('duplicate_call_id'));
  assert.equal(old.cycles[0].review.reviewObserved, false);
  const row = registry.restore(checkpoint, events, 0, header, 0).checkpoint[key];
  assert.equal(row.ver, 4);
  assert.equal(row.val.incomplete, true);
  assert.ok(row.val.reasons.includes('duplicate_call_id'));
  assert.ok(!row.val.reasons.includes('events_overflow'));
  assert.equal(row.val.cycles[0].review.status, 'unknown');
  assert.equal(row.val.cycles[0].review.reviewObserved, false);
  assert.deepEqual(row.val, events.reduce(applyGrowth, initGrowth(header, 0)));
  assert.throws(() => registry.restore(checkpoint, events.filter(event => event.seq !== 500), 0, header, 0), /missing seq 500/);
});
