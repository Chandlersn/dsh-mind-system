import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { initGrowth, applyGrowth, growthStateSchema } from '../src/growth-cycle-projection.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const target = 'C:\\work\\result.md';
const memory = 'C:\\memory\\functions\\example.md';
const text = 'Recall evidence';

function fixture() {
  let state = initGrowth({ id: 'session', cwd: 'C:\\work' });
  let seq = 0;
  const calls = new Map();
  function push(type, data, extra = {}) {
    const event = { type, seq: seq++, time: 100, data, ...extra };
    state = applyGrowth(state, event);
    return event;
  }
  function call(id, name, args) {
    const event = push('tool/call', { turn: 1, step: 1, callId: id, name, arguments: JSON.stringify(args) });
    calls.set(id, event.seq);
  }
  function result(id, value, raw = false) {
    push('tool/result', { turn: 1, step: 1, message: { id: `message-${id}`, source: { kind: 'tool', callId: id }, toolCallId: id, isError: false, content: [{ type: 'text', text: raw ? value : JSON.stringify(value) }] } }, { sourceEventSeqs: [calls.get(id)] });
  }
  call('begin', 'memory_cycle', { action: 'begin' });
  result('begin', { kind: 'growth_begin', begin: true });
  call('recall', 'memory_read', { kind: 'function', name: 'example' });
  result('recall', text, true);
  call('action', 'write', { file_path: target });
  result('action', 'Written', true);
  call('checkpoint', 'memory_cycle', { action: 'checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', path: target });
  const artifact = { path: target, sha256: sha('artifact'), bytes: 8 };
  const questionId = `growth:${sha(JSON.stringify(['begin', 'checkpoint', target, artifact.sha256, artifact.bytes]))}`;
  result('checkpoint', { kind: 'growth_checkpoint', cycleId: 'begin', recallCallId: 'recall', actionCallId: 'action', artifact, recallArtifact: { path: memory, sha256: sha(text), bytes: Buffer.byteLength(text) }, questionId });
  call('ask', 'ask_user_question', { questions: [{ id: questionId, question: 'Review?', options: [{ label: 'Yes' }] }] });
  result('ask', { answers: [{ id: questionId, selected: ['Yes'] }] });
  assert.equal(state.incomplete, false);
  assert.equal(state.cycles[0].review.status, 'answered');
  return { get state() { return state; }, push, call };
}

test('processed events isolate nested calls, cycles and event references in both directions', () => {
  const f = fixture();
  const old = f.state;
  const snapshot = structuredClone(old);
  f.call('next', 'memory_read', { kind: 'index' });
  const next = f.state;
  assert.notStrictEqual(next, old);
  assert.deepEqual(old, snapshot);
  next.calls[0].args.action = 'new-call';
  next.cycles[0].checkpoint.artifact.path = 'new-path';
  next.cycles[0].review.selected.push('new-answer');
  next.eventRefs[0].hash = 'new-hash';
  assert.deepEqual(old, snapshot);
  const nextSnapshot = structuredClone(next);
  old.calls[0].args.action = 'old-call';
  old.cycles[0].checkpoint.artifact.path = 'old-path';
  old.cycles[0].review.selected.push('old-answer');
  old.eventRefs[0].hash = 'old-hash';
  assert.deepEqual(next, nextSnapshot);
});

test('degradation changes only the new review to unknown', () => {
  const f = fixture();
  const old = f.state;
  const oldReview = structuredClone(old.cycles[0].review);
  f.push('tool/ptc-dispatch', {});
  assert.equal(f.state.incomplete, true);
  assert.ok(f.state.reasons.includes('ptc_unsupported'));
  assert.equal(f.state.cycles[0].review.status, 'unknown');
  assert.equal(f.state.cycles[0].review.reviewObserved, false);
  assert.deepEqual(old.cycles[0].review, oldReview);
  assert.equal(old.cycles[0].review.status, 'answered');
  assert.equal(old.cycles[0].review.reviewObserved, true);
});

test('JSON cloning drops schema-valid optional undefined while structuredClone retains it', t => {
  if (!process.env.DSH_INSTALL_DIR) return t.skip('Host installation is required for the host Zod contract');
  const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const z = createRequire(req.resolve('@deepseek-ai/dsh-session-projection/package.json'))('zod').z;
  const schema = growthStateSchema(z);
  const f = fixture();
  const old = f.state;
  const result = old.calls.find(call => call.callId === 'action').result;
  result.recallCandidate = undefined;
  assert.equal(schema.safeParse(old).success, true);
  const structured = structuredClone(old);
  assert.equal(Object.hasOwn(structured.calls.find(call => call.callId === 'action').result, 'recallCandidate'), true);
  assert.equal(structured.calls.find(call => call.callId === 'action').result.recallCandidate, undefined);
  f.call('next', 'memory_read', { kind: 'index' });
  const clonedResult = f.state.calls.find(call => call.callId === 'action').result;
  assert.equal(Object.hasOwn(clonedResult, 'recallCandidate'), false);
  assert.equal(Object.hasOwn(result, 'recallCandidate'), true);
  assert.equal(schema.safeParse(f.state).success, true);
});
