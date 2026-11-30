import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeStore } from '../src/store.js';
import { RuntimeScheduler } from '../src/scheduler.js';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'decision-step-'));
  const store = new RuntimeStore(join(root, 'runtime.db'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'value'), 'expected');
  const agent = {};
  const calls = [], effects = [];
  const authority = { agent, scopeRef: 'fixture', workspaceRoot: root, allowedTools: ['fixture-tool'] };
  const effect = options.effect ?? 'read';
  const recipe = { id: 'fixture', version: '1', ruleVersion: 'rule-v1', allowedTools: authority.allowedTools,
    requiredPreconditionIds: ['ready'], preconditions: { ready: () => ({ verdict: 'allow' }) },
    postconditionIds: ['fixture-bytes'], verificationIoReserve: 1, toolEffects: { 'fixture-tool': effect },
    fallbackRule: { candidateId: 'a', recipeId: 'fixture', recipeVersion: '1', version: options.ruleVersion ?? 'rule-v1' },
    candidates: () => (options.ids ?? ['a']).map(candidateId => ({ candidateId, toolName: 'fixture-tool', effect,
      arguments: { value: 'expected' }, preconditionIds: ['ready'], postconditionIds: ['fixture-bytes'], progressKey: 'value',
      source: { recipeId: 'fixture', version: '1' } })),
    verifier: { id: 'fixture-bytes', version: '1', verify({ io }) {
      const correct = io.readFileSync(join(root, 'value'), 'utf8') === 'expected';
      return { status: correct ? 'pass' : 'fail', goalSatisfied: correct, progress: correct ? 'advanced' : 'unchanged',
        verifierId: 'fixture-bytes', verifierVersion: '1', evidenceRefs: ['observed-bytes'] };
    } } };
  const executor = { agent, async execute(candidate, { beforeDispatch, finalDispatchGate }) {
    await beforeDispatch(); finalDispatchGate();
    effects.push(candidate.candidateId);
    if (effect === 'reversible_write') writeFileSync(join(root, 'value'), options.bytes ?? 'expected');
    return { status: 'succeeded' };
  } };
  const client = { async decide(input, context) {
    calls.push({ input, deadlineMs: context.deadlineMs });
    const values = { next_action: 'a', task_risk_level: 'low', needs_human_review: false, result_in_bounds: true };
    return { questionId: input.questionId, policyVersion: input.policyVersion, status: 'ok', value: values[input.questionId],
      source: 'provider', reason: 'selected', elapsedMs: 1, confidence: null, ...options.answer?.(input, context) };
  } };
  const scheduler = new RuntimeScheduler({ store, recipes: [recipe], executor, tools: () => ({ name: 'fixture-tool' }),
    validateArguments: () => [], decisionClient: client, decisionPolicy: { version: 'decision.v1', ...options.policy },
    ...(options.now ? { monotonicNow: options.now } : {}) });
  const task = { taskId: 'decision-fixture', recipeId: 'fixture', recipeVersion: '1', workspaceRoot: root,
    goal: 'Inspect fixture bytes.', scopeRef: 'fixture', inputs: {}, deadlineAt: Date.now() + (options.taskMs ?? 60_000),
    budget: options.budget ?? {} };
  const result = await scheduler.run(task, { authority, signal: options.signal });
  return { result, calls, effects, events: store.readEvents(task.taskId), output: readFileSync(join(root, 'value'), 'utf8') };
}
const unavailable = { status: 'unavailable', reason: 'provider_unavailable', value: null };
const timeout = { status: 'timeout', reason: 'deadline', value: null };
const invalid = { status: 'invalid', reason: 'protocol_error', value: null };
const abstain = { status: 'abstain', reason: 'score_below_threshold', value: null };

test('ordinary configured run submits four bound decisions and honors a failed independent verifier', async t => {
  const { result, effects, calls, events, output } = await fixture(t, { effect: 'reversible_write', bytes: 'different' });
  assert.deepEqual(calls.map(c => c.input.questionId), ['next_action', 'task_risk_level', 'needs_human_review', 'result_in_bounds']);
  assert.equal(new Set(calls.map(c => c.input.stepRef)).size, 1);
  assert.match(calls[0].input.parameterDigests.a, /^[a-f0-9]{64}$/);
  assert.equal(calls[2].input.risk, 'medium');
  assert.equal(calls[3].input.verifierStatus, 'fail');
  assert.equal(result.status, 'waiting_analysis');
  assert.deepEqual(effects, ['a']);
  assert.equal(output, 'different');
  assert.equal(result.budgetUsage.decisionRequests, 4);
  assert.equal(events.findLast(e => e.kind === 'step_decision_effective').payload.answer.reason, 'local_verifier');
});

for (const [name, reply, options, expected] of [
  ['unavailable unique read', unavailable, {}, 'completed'], ['timeout unique read', timeout, {}, 'completed'],
  ['unavailable write', unavailable, { effect: 'reversible_write' }, 'waiting_analysis'],
  ['unavailable multiple', unavailable, { ids: ['a', 'b'] }, 'waiting_analysis'],
  ['stale rule', timeout, { ruleVersion: 'stale' }, 'waiting_analysis'],
  ['protocol error', invalid, {}, 'waiting_analysis'], ['abstained', abstain, {}, 'waiting_analysis'],
  ['unadmitted id', { value: 'foreign' }, {}, 'waiting_analysis'],
]) test(`next_action ${name}`, async t => {
  const { result, effects, calls, events } = await fixture(t, { ...options, answer: i => i.questionId === 'next_action' ? reply : undefined });
  assert.equal(result.status, expected);
  assert.equal(calls.length, expected === 'completed' ? 4 : 1);
  assert.equal(effects.length, expected === 'completed' ? 1 : 0);
  assert.equal(events.some(e => e.kind === 'step_decision_effective' && e.payload.answer.reason === 'unique_read_fallback'), expected === 'completed');
});

for (const [name, question, reply, policy] of [
  ['write risk unknown', 'task_risk_level', unavailable, {}], ['write review unknown', 'needs_human_review', invalid, {}],
  ['provider requests review', 'needs_human_review', { value: true }, {}],
  ['host requires review', 'needs_human_review', { value: false }, { policyRequiresReview: true }],
  ['host high risk floor', 'task_risk_level', { value: 'low' }, { riskFloor: 'high' }],
]) test(name, async t => {
  const { result, effects, calls } = await fixture(t, { effect: 'reversible_write', policy, answer: i => i.questionId === question ? reply : undefined });
  assert.equal(result.status, 'waiting_human'); assert.deepEqual(effects, []);
  if (policy.riskFloor) assert.equal(calls.at(-1).input.risk, 'high');
});

test('read with unknown risk and review repeats admission and settles from the local verifier', async t => {
  const { result, effects, events } = await fixture(t, { answer: i => i.questionId === 'next_action' ? undefined : unavailable });
  assert.equal(result.status, 'completed'); assert.equal(effects.length, 1);
  assert.equal(events.filter(e => e.kind === 'admission_decided').length, 2);
  assert.equal(events.findLast(e => e.kind === 'step_decision_effective').payload.answer.reason, 'local_verifier');
});

test('four decisions share one second and each question is capped at the single-decision budget', async t => {
  let clock = 0;
  const { calls, result } = await fixture(t, { now: () => clock, answer() { clock += 280; } });
  // Single-question budget is 400 ms; the four questions still share one second.
  assert.deepEqual(calls.map(c => c.deadlineMs), [400, 400, 400, 160]);
  assert.equal(result.status, 'completed');
});

test('shared deadline exhaustion stops dispatch while the task retains time', async t => {
  let clock = 0;
  const { result, effects } = await fixture(t, { now: () => clock,
    answer(i) { if (i.questionId === 'needs_human_review') clock = 1001; } });
  assert.equal(result.reason, 'budget_exceeded'); assert.deepEqual(effects, []);
});

test('provider rejection of a passing local verification cannot falsify the result', async t => {
  const { result, events } = await fixture(t, { answer: i => i.questionId === 'result_in_bounds' ? { value: false } : undefined });
  assert.equal(result.status, 'completed');
  assert.equal(events.findLast(e => e.kind === 'step_decision_effective').payload.answer.value, true);
});

test('task deadline limits each request and its expiration prevents dispatch', async t => {
  let clock = 0;
  const { result, effects, calls } = await fixture(t, { now: () => clock, taskMs: 250,
    answer(i) { if (i.questionId === 'next_action') clock = 1100; } });
  assert.ok(calls[0].deadlineMs <= 250);
  assert.equal(result.reason, 'budget_exceeded'); assert.deepEqual(effects, []);
});

test('decision request budget exhaustion prevents dispatch', async t => {
  const { result, effects, calls } = await fixture(t, { budget: { maxDecisionRequests: 3 } });
  assert.equal(result.reason, 'budget_exceeded'); assert.deepEqual(effects, []); assert.equal(calls.length, 3);
});

test('caller cancellation after review prevents dispatch', async t => {
  const controller = new AbortController();
  const { result, effects } = await fixture(t, { signal: controller.signal,
    answer(i) { if (i.questionId === 'needs_human_review') controller.abort(); } });
  assert.equal(result.status, 'cancelled'); assert.deepEqual(effects, []);
});
