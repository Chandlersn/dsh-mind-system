import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DecisionClient, validateDecisionOutput } from '../src/decision-client.js';

const common = { taskRef: 'task-1', stepRef: 'step-1', policyVersion: 'decision.v1' };
const digest = 'a'.repeat(64);
const action = { ...common, questionId: 'next_action', admittedIds: ['a', 'b'], parameterDigests: { a: digest, b: digest }, subgoal: 'Read input', repairRefs: [], ruleVersion: 'r1' };
const bounds = { ...common, questionId: 'result_in_bounds', criterionId: 'line_count', expected: '3 lines', observed: '3 lines', verifierStatus: 'pass' };
const risk = { ...common, questionId: 'task_risk_level', effect: 'read', feedback: 'immediate', scopeRef: 'workspace' };
const review = { ...common, questionId: 'needs_human_review', actionRef: 'read', risk: 'low', policyRequiresReview: false, evidenceRefs: [] };
const client = new DecisionClient({ provider: 'fixture', endpoint: 'http://localhost/systemone', model: 'fixture', auth: { type: 'none' }, timeoutMs: 1000 });
const protocolError = { code: 'decision_protocol_error' };

function reply(scores) {
  return Response.json({ answers: Object.fromEntries(Object.entries(scores).map(([id, noul]) => [id, { type: 'noul', noul }])) });
}

function envelope(input, output, status, value, reason) {
  assert.ok(Number.isFinite(output.elapsedMs) && output.elapsedMs >= 0);
  assert.deepEqual(output, { questionId: input.questionId, status, value, reason, source: 'provider',
    policyVersion: input.policyVersion, elapsedMs: output.elapsedMs, confidence: null });
}

for (const [input, scores, status, value, reason] of [
  [action, { a: 0.70, b: 0.55 }, 'ok', 'a', 'selected'],
  [action, { a: 0.70, b: 0.5500000000000002 }, 'abstain', null, 'insufficient_margin'],
  [action, { a: 0.69999, b: 0.1 }, 'abstain', null, 'score_below_threshold'],
  [action, { a: 1, b: 1 }, 'abstain', null, 'insufficient_margin'],
  [{ ...action, admittedIds: ['__proto__'], parameterDigests: { ['__proto__']: digest } }, { ['__proto__']: 0.7 }, 'ok', '__proto__', 'selected'],
  [risk, { low: 0.1, medium: 0.85, high: 0.70 }, 'ok', 'medium', 'selected'],
  [risk, { low: 0.81, medium: 0.8, high: 0 }, 'abstain', null, 'insufficient_margin'],
  ...[bounds, review].flatMap(input => [[0.70, true], [0.30, false], [0.69, null], [0.31, null]].map(([score, value]) =>
    [input, { [input.questionId]: score }, value === null ? 'abstain' : 'ok', value, value === null ? 'boolean_ambiguous' : 'selected'])),
]) {
  test(`${input.questionId} ${JSON.stringify(scores)} returns ${reason}`, async t => {
    const send = t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(JSON.parse(body.state), input);
      assert.deepEqual(Object.keys(body.questions).sort(), Object.keys(scores).sort());
      for (const [id, question] of Object.entries(body.questions)) {
        assert.equal(question.type, 'noul');
        assert.equal(question.instructions.candidate.candidateId, id);
        assert.ok(question.instructions.question && question.criteria.true && question.criteria.false);
      }
      return reply(scores);
    });
    envelope(input, await client.decide(input), status, value, reason);
    assert.equal(send.mock.callCount(), 1);
  });
}

test('invalid inputs and mismatched digests make zero transport calls', async t => {
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
  for (const input of [
    { ...action, questionId: '__proto__' }, { ...action, taskRef: '' }, { ...action, extra: false },
    { ...action, admittedIds: [] }, { ...action, admittedIds: Array(33).fill('a') },
    { ...action, admittedIds: ['a', 'a'] }, { ...action, parameterDigests: { a: digest, c: digest } },
    { ...action, parameterDigests: { a: digest } }, { ...action, parameterDigests: { a: digest, b: digest, c: digest } },
    { ...action, parameterDigests: { a: digest, b: 'x'.repeat(64) } }, { ...action, subgoal: '😀'.repeat(257) },
    { ...review, policyRequiresReview: 1 }, { ...review, evidenceRefs: ['duplicate', 'duplicate'] },
    { ...bounds, observed: null }, { ...bounds, verifierStatus: 'pending' }, { ...risk, effect: 'write' },
    Object.fromEntries(Object.entries(bounds).filter(([key]) => key !== 'expected')),
  ]) await assert.rejects(client.decide(input), protocolError);
  assert.equal(send.mock.callCount(), 0);
});

test('closed outputs bind question, policy, value type, candidate identity and status', () => {
  const ok = { questionId: 'next_action', status: 'ok', reason: 'selected', confidence: null, source: 'provider', elapsedMs: 1, policyVersion: common.policyVersion, value: 'a' };
  const snapshot = validateDecisionOutput(action, ok);
  assert.deepEqual(snapshot, ok);
  assert.notEqual(snapshot, ok);
  for (const patch of [{ questionId: 'result_in_bounds' }, { policyVersion: 'other' }, { scores: {} }, { confidence: 0.9 },
    { value: 'other' }, { value: true }, { elapsedMs: NaN }, { elapsedMs: -1 }, { source: 'unavailable' },
    { status: 'abstain' }, { status: 'abstain', reason: 'boolean_ambiguous' }, { status: 'invalid', value: null, reason: 'deadline' }]) {
    assert.throws(() => validateDecisionOutput(action, { ...ok, ...patch }), protocolError);
  }
});

test('provider errors map to closed results without retries or rule fallback', async t => {
  for (const [respond, status, reason] of [
    [() => reply({ a: 1, outside: 0 }), 'invalid', 'protocol_error'],
    [() => new Response('{"answers":{},"answers":{}}'), 'invalid', 'protocol_error'],
    [() => new Response('secret', { status: 503 }), 'unavailable', 'provider_unavailable'],
    [() => { throw new Error('private'); }, 'unavailable', 'provider_unavailable'],
  ]) {
    const send = t.mock.method(globalThis, 'fetch', respond);
    envelope(action, await client.decide(action), status, null, reason);
    assert.equal(send.mock.callCount(), 1);
    send.mock.restore();
  }
});

test('expired budget and pre-cancellation prevent dispatch', async t => {
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
  envelope(review, await client.decide(review, { deadlineMs: 0 }), 'timeout', null, 'deadline');
  envelope(review, await client.decide(review, { signal: AbortSignal.abort() }), 'cancelled', null, 'cancelled');
  assert.equal(send.mock.callCount(), 0);
});

test('deadlines include input preparation and response processing', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  // Response processing must exceed the single-decision budget (400 ms) to prove
  // that processing time is counted inside the deadline, not only transport time.
  const send = t.mock.method(globalThis, 'fetch', () => { now += 401; return reply({ result_in_bounds: 1 }); });
  envelope(bounds, await client.decide(bounds, { deadlineMs: 800 }), 'timeout', null, 'deadline');
  const slowInput = { ...review, get risk() { now += 51; return 'low'; } };
  envelope(review, await client.decide(slowInput, { deadlineMs: 50 }), 'timeout', null, 'deadline');
  assert.equal(send.mock.callCount(), 1);
});

test('credential resolution shares the deadline and never dispatches after failure or cancellation', async t => {
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected request'));
  let resolveToken;
  const secured = new DecisionClient({ provider: 'fixture', endpoint: 'https://fixture.invalid/score', model: 'fixture',
    timeoutMs: 1000, auth: { type: 'bearer', resolveToken: signal => resolveToken(signal) } });
  for (const lookup of [() => '', () => 'bad\r\nheader', () => { throw new Error('sensitive lookup error'); }]) {
    resolveToken = lookup;
    envelope(review, await secured.decide(review), 'unavailable', null, 'provider_unavailable');
  }
  let finishLookup;
  let lookupSignal;
  resolveToken = signal => { lookupSignal = signal; return new Promise(resolve => { finishLookup = resolve; }); };
  envelope(review, await secured.decide(review, { deadlineMs: 20 }), 'timeout', null, 'deadline');
  assert.equal(lookupSignal.aborted, true);
  finishLookup('late-fixture');
  const controller = new AbortController();
  const pending = secured.decide(review, { signal: controller.signal });
  controller.abort();
  envelope(review, await pending, 'cancelled', null, 'cancelled');
  finishLookup('late-fixture');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(send.mock.callCount(), 0);
});

test('remaining parent budget and cancellation abort the pending transport', async t => {
  const send = t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  envelope(review, await client.decide(review, { deadlineMs: 20 }), 'timeout', null, 'deadline');
  const controller = new AbortController();
  const pending = client.decide(review, { signal: controller.signal });
  controller.abort();
  envelope(review, await pending, 'cancelled', null, 'cancelled');
  assert.equal(send.mock.callCount(), 2);
});
