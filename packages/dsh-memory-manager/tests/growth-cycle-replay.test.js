import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { replayGrowth } from '../src/growth-cycle-replay.js';
import { initGrowth, applyGrowth, applyGrowthWithLimits } from '../src/growth-cycle-projection.js';

const header = { id: 'session', cwd: 'C:\\work' };
const budget = { events: 4000, bytes: 8_000_000, calls: 1600, cycles: 100, retainedEvents: 2000, milliseconds: 30000 };
const sha = x => createHash('sha256').update(x).digest('hex');
function fixture() {
  const events = [];
  const push = (type, data, extra = {}) => { const e = { type, seq: events.length, data, ...extra }; events.push(e); return e; };
  const call = (id, name, args = {}) => push('tool/call', { callId: id, name, arguments: JSON.stringify(args), turn: 1, step: 1 });
  const result = (id, value, raw = false) => push('tool/result', { turn: 1, step: 1, message: { id: `m-${id}`, toolCallId: id, source: { kind: 'tool', callId: id }, content: [{ type: 'text', text: raw ? value : JSON.stringify(value) }] } }, { sourceEventSeqs: [events.find(e => e.type === 'tool/call' && e.data.callId === id).seq] });
  const begin = id => { call(id, 'memory_cycle', { action: 'begin' }); result(id, { kind: 'growth_begin', begin: true }); };
  const checkpoint = id => {
    const path = 'C:\\work\\target'; const artifact = { path, sha256: sha('x'), bytes: 1 };
    call(id, 'memory_cycle', { action: 'checkpoint', cycleId: 'begin', recallCallId: 'read', actionCallId: 'write', path });
    result(id, { kind: 'growth_checkpoint', cycleId: 'begin', recallCallId: 'read', actionCallId: 'write', artifact, recallArtifact: { path: 'C:\\memory\\MEMORY.md', sha256: sha('recall'), bytes: 6 }, questionId: `growth:${sha(JSON.stringify(['begin', id, path, artifact.sha256, 1]))}` });
    return `growth:${sha(JSON.stringify(['begin', id, path, artifact.sha256, 1]))}`;
  };
  const ready = () => { begin('begin'); call('read', 'memory_read', { kind: 'index' }); result('read', 'recall', true); call('write', 'write', { file_path: 'C:\\work\\target' }); result('write', 'ok', true); return checkpoint('checkpoint'); };
  const run = (overrides = {}) => replayGrowth({ header, events, headSeq: events.length - 1, budget, ...overrides });
  return { events, push, call, result, begin, checkpoint, ready, run };
}

test('small full replay equals existing reducer and retains review semantics', () => {
  const f = fixture(), q = f.ready();
  f.call('ask', 'ask_user_question', { questions: [{ id: q, options: [{ label: 'Yes' }] }] });
  f.result('ask', { answers: [{ id: q, selected: ['Yes'] }] });
  const replay = f.run();
  assert.equal(replay.status, 'computed');
  assert.equal(replay.sourceVerified, false);
  assert.equal(replay.authorization, 'unknown');
  assert.deepEqual(replay.state, f.events.reduce(applyGrowth, initGrowth(header)));
  assert.equal(replay.state.cycles[0].review.status, 'answered');
});

test('replays over old cycle, call and event limits', () => {
  const f = fixture();
  for (let i = 0; i < 33; i++) f.begin(`cycle-${i}`);
  for (let i = 0; i < 260; i++) { f.call(`read-${i}`, 'memory_read', { kind: 'index' }); f.result(`read-${i}`, 'value', true); }
  for (let i = 0; i < 500; i++) f.result('read-0', 'value', true);
  const replay = f.run();
  assert.equal(replay.status, 'computed');
  assert.equal(replay.state.cycles.length, 33);
  assert.equal(replay.state.calls.length, 293);
  assert.ok(replay.state.eventRefs.length > 1024);
  assert.equal(f.events.reduce((state, event) => applyGrowthWithLimits(state, event, { cycles: 32, calls: 256, events: 1024 }), initGrowth(header)).incomplete, true);
  assert.equal(f.events.reduce(applyGrowth, initGrowth(header)).incomplete, false);
});

test('call identity collisions fail in both directions including pre-cycle calls', () => {
  for (const [first, second] of [['pwsh', 'memory_read'], ['memory_read', 'pwsh'], ['memory_cycle', 'memory_read'], ['pwsh', 'pwsh']]) {
    const f = fixture(); f.begin('begin'); f.call('same', first, { action: 'report' }); f.call('same', second, { kind: 'index' });
    assert.equal(f.run().reason, 'duplicate_call_id');
  }
  const f = fixture(); f.call('same', 'pwsh'); f.begin('begin'); f.call('same', 'memory_read');
  assert.equal(f.run().reason, 'duplicate_call_id');
});

test('fork boundary excludes inherited identities but validates complete sequence', () => {
  const f = fixture(); f.call('same', 'pwsh'); f.begin('begin'); f.call('same', 'memory_read', { kind: 'index' });
  assert.equal(f.run({ inheritedEventCount: 1 }).status, 'computed');
  assert.equal(f.run({ inheritedEventCount: 0 }).reason, 'duplicate_call_id');
  assert.equal(f.run({ inheritedEventCount: 99 }).reason, 'invalid_input');
});

test('rejects gaps, missing tails, conflicts and reordering; last event duplicate is idempotent', () => {
  const f = fixture(); f.begin('begin');
  assert.equal(f.run({ events: [f.events[1]] }).reason, 'event_gap');
  assert.equal(f.run({ events: [f.events[0]] }).reason, 'incomplete_history');
  assert.equal(f.run({ events: [...f.events, f.events[1]] }).status, 'computed');
  const changed = structuredClone(f.events[1]); changed.data.turn = 99;
  assert.equal(f.run({ events: [...f.events, changed] }).reason, 'conflicting_event');
  assert.equal(f.run({ events: [...f.events, f.events[0]] }).reason, 'out_of_order_event');
});

test('late answers settle their original cycle after a later begin', () => {
  const f = fixture(), q = f.ready();
  f.call('ask', 'ask_user_question', { questions: [{ id: q, options: [{ label: 'Yes' }] }] });
  f.result('ask', { pending: true }); f.begin('later');
  f.push('user/message', { source: { kind: 'user-question-reply', callId: 'ask', outcome: 'answered' }, content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId: 'ask', answers: [{ id: q, selected: ['Yes'] }] }) }] });
  const out = f.run();
  assert.equal(out.status, 'computed');
  assert.equal(out.state.cycles[0].review.status, 'answered');
  assert.equal(out.state.cycles[1].review, null);
  assert.deepEqual(out.state, f.events.reduce(applyGrowth, initGrowth(header)));
});

test('malformed and orphan results fail closed and unknown event schema stays unknown', () => {
  const f = fixture();
  f.push('tool/result', {});
  const malformed = f.run();
  assert.equal(malformed.reason, 'invalid_or_orphan_result');
  assert.equal(malformed.state, null);
  const g = fixture();
  g.push('tool/result', { turn: 1, step: 1, message: { toolCallId: 'missing', source: { kind: 'tool', callId: 'missing' }, content: [] } }, { sourceEventSeqs: [0] });
  assert.equal(g.run().reason, 'invalid_or_orphan_result');
  const h = fixture(); h.push('invented/type', {});
  const unknown = h.run();
  assert.equal(unknown.status, 'computed');
  assert.equal(unknown.schemaVerified, false);
  assert.equal(unknown.inputValidity, 'unknown');
  assert.equal(unknown.authorization, 'unknown');
});

test('ordinary result replacements require consistent range and current target', () => {
  const f = fixture(); f.call('shell', 'pwsh'); f.result('shell', 'ok', true);
  const add = target => f.push('tool/result', structuredClone(f.events[1].data), { surfaceOp: { op: 'replace', startSeq: target, endSeq: target }, sourceEventSeqs: [target] });
  add(1); add(2);
  assert.equal(f.run().status, 'computed');
  const changed = structuredClone(f.events); changed[3].surfaceOp.endSeq = 1;
  assert.equal(f.run({ events: changed }).reason, 'invalid_or_orphan_result');
  add(2);
  assert.equal(f.run().reason, 'invalid_or_orphan_result');
});

test('throwing input access returns incomplete without exposing state', () => {
  const event = { get seq() { throw new Error('bad input'); }, type: 'tool/call', data: {} };
  const out = replayGrowth({ header, events: [event], headSeq: 0, budget });
  assert.equal(out.reason, 'input_exception');
  assert.equal(out.state, null);
});

test('reducer exceptions return incomplete without exposing partial state', () => {
  const f = fixture(); f.begin('begin');
  const event = f.events[1]; let accesses = 0;
  const content = { type: 'text', get text() { if (++accesses > 1) throw new Error('changed'); return '{}'; } };
  event.data.message.content = [content];
  const out = f.run();
  assert.equal(out.reason, 'reducer_exception');
  assert.equal(out.state, null);
});

test('resource limits return no usable state', () => {
  const f = fixture(); f.begin('begin');
  for (const change of [{ events: 1 }, { bytes: 1 }, { calls: 0 }, { retainedEvents: 1 }, { cycles: 0 }, { milliseconds: 0 }]) {
    const out = f.run({ budget: { ...budget, ...change } });
    assert.equal(out.status, 'incomplete'); assert.equal(out.state, null); assert.equal(out.authorization, 'unknown');
  }
  assert.equal(f.run({ budget: { ...budget, events: 5001 } }).reason, 'invalid_budget');
});

test('result identity and replacement checkpoint prevent mismatched and late evidence', () => {
  const f = fixture(), q = f.ready();
  f.call('ask', 'ask_user_question', { questions: [{ id: q, options: [{ label: 'Yes' }] }] });
  f.result('ask', { pending: true }); f.checkpoint('next');
  f.push('user/message', { source: { kind: 'user-question-reply', callId: 'ask', outcome: 'answered' }, content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId: 'ask', answers: [{ id: q, selected: ['Yes'] }] }) }] });
  const out = f.run(); assert.equal(out.status, 'computed'); assert.equal(out.state.cycles[0].review, null);
  const bad = structuredClone(f.events); bad[3].data.turn = 2;
  assert.equal(f.run({ events: bad }).reason, 'invalid_or_orphan_result');
});
