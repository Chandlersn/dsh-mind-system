import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { observeGrowthSession } from '../src/growth-cycle-live-observe.js';
import { applyGrowthWithLimits, initGrowth, GROWTH_CAPACITY_LIMITS } from '../src/growth-cycle-projection.js';

const budget = { events: 2000, bytes: 8_000_000, calls: 1000, cycles: 10, retainedEvents: 2000, milliseconds: 30000 };
const sha = text => createHash('sha256').update(text).digest('hex');

async function host(t) {
  const install = process.env.DSH_INSTALL_DIR;
  if (!install) { t.skip('DSH_INSTALL_DIR is required'); return null; }
  const requireHost = createRequire(path.join(install, 'package.json'));
  const load = async name => import(pathToFileURL(requireHost.resolve(name)).href);
  const { Context } = await load('@deepseek-ai/cordis');
  const { SessionStore } = await load('@deepseek-ai/dsh-session');
  const { SessionQueryEngine } = await load('@deepseek-ai/dsh-session-query');
  const root = new Context();
  t.after(async () => root.fiber.dispose());
  await root.plugin(SessionStore);
  await root.plugin(SessionQueryEngine);
  return { sessions: root.get('sessions'), query: root.get('sessionQuery') };
}

function fixture(session) {
  const calls = new Map();
  const call = (id, name, args) => {
    const event = session.append('tool/call', { turn: 1, step: 1, callId: id, name, arguments: JSON.stringify(args) });
    calls.set(id, event.seq);
  };
  const result = (id, value, raw = false) => session.append('tool/result', {
    turn: 1, step: 1,
    message: { id: `message-${id}`, toolCallId: id, source: { kind: 'tool', callId: id }, content: [{ type: 'text', text: raw ? value : JSON.stringify(value) }] },
  }, { surfaceOp: 'append', sourceEventSeqs: [calls.get(id)] });
  return { call, result };
}

function unknown(out) {
  assert.equal(out.sourceVerified, false);
  assert.equal(out.schemaVerified, false);
  assert.equal(out.inputValidity, 'unknown');
  assert.equal(out.authorization, 'unknown');
}

test('installed live session replays a complete cycle beyond the old relevant-call limit', async t => {
  const installed = await host(t);
  if (!installed) return;
  const { sessions, query } = installed;
  const session = sessions.create('growth-overflow-isolated', { meta: { cwd: 'C:\\work' } });
  const { call, result } = fixture(session);
  call('begin', 'memory_cycle', { action: 'begin' });
  result('begin', { kind: 'growth_begin', begin: true });
  for (let i = 0; i < 512; i++) {
    call(`filler-${i}`, 'memory_read', { kind: 'index' });
    result(`filler-${i}`, 'filler', true);
  }
  call('recall', 'memory_read', { kind: 'index' });
  result('recall', 'recall', true);
  const target = 'C:\\work\\target';
  call('action', 'write', { file_path: target });
  result('action', 'written', true);
  const artifact = { path: target, sha256: sha('x'), bytes: 1 };
  const questionId = `growth:${sha(JSON.stringify(['begin', 'checkpoint', target, artifact.sha256, artifact.bytes]))}`;
  call('checkpoint', 'memory_cycle', { action: 'checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', path: target });
  result('checkpoint', { kind: 'growth_checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', artifact, recallArtifact: { path: 'C:\\memory\\MEMORY.md', sha256: sha('recall'), bytes: 6 }, questionId });
  call('ask', 'ask_user_question', { questions: [{ id: questionId, question: 'Confirm?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
  result('ask', { answers: [{ id: questionId, selected: ['Yes'] }] });

  const out = await observeGrowthSession({ sessionQuery: query, sessionId: session.id, budget });
  assert.equal(out.status, 'computed');
  unknown(out);
  assert.equal(out.state.incomplete, false);
  assert.ok(out.state.calls.length > GROWTH_CAPACITY_LIMITS.calls);
  assert.equal(out.state.cycles[0].checkpoint.questionId, questionId);
  assert.equal(out.state.cycles[0].review.status, 'answered');
  assert.equal(out.state.cycles[0].review.reviewObserved, true);
  assert.equal(out.state.cycles[0].review.humanIdentity, 'unknown');
  assert.equal(out.state.cycles[0].review.goalProof, 'unknown');
  const lease = await query.observeSession(session.id, { projectionMode: 'none' });
  try {
    assert.equal(lease.source, 'live');
    const old = lease.events.reduce((state, event) => applyGrowthWithLimits(state, event, { cycles: 32, calls: 256, events: 1024 }), initGrowth(lease.header, lease.inheritedEventCount));
    assert.equal(old.incomplete, true);
    assert.ok(old.reasons.includes('calls_overflow'));
  } finally { lease[Symbol.dispose](); }
});

test('a conflicting call identity from the same live host is rejected without usable state', async t => {
  const installed = await host(t);
  if (!installed) return;
  const { sessions, query } = installed;
  const session = sessions.create('growth-conflict-isolated');
  const { call, result } = fixture(session);
  call('begin', 'memory_cycle', { action: 'begin' });
  result('begin', { kind: 'growth_begin', begin: true });
  call('duplicate', 'memory_read', { kind: 'index' });
  result('duplicate', 'recall', true);
  call('duplicate', 'write', { file_path: 'C:\\work\\target' });
  const out = await observeGrowthSession({ sessionQuery: query, sessionId: session.id, budget });
  assert.equal(out.status, 'incomplete');
  assert.equal(out.reason, 'duplicate_call_id');
  assert.equal(out.state, null);
  unknown(out);
});
