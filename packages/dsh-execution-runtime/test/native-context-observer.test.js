import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeContextBinding, createNativeContextObserver, createNativeContextTool } from '../src/native-context-observer.js';
import { proposeApproval, confirmApproval } from '../src/pattern-approval.js';

const context = { original_problem: 'problem', context: 'setting', reference_frame: 'frame', premises: ['premise'] };
const task = { taskId: 'task' };
const pattern = { patternId: 'pattern', statement: 'rule', negativeType: 'out_of_scope_scenario', keywords: [], scopeRef: 'scope',
  source_context: { genesis: { original_problem: 'problem', creator_context: 'setting', origin_reference_frame: 'frame', explicit_premises: ['premise'] } } };
const pending = proposeApproval({ ...pattern, activatable: false }, { requestedBy: 'test' });
const approval = confirmApproval(pending, { human: true, confirmedBy: 'test-fixture', patternVersion: pending.patternVersion });
const identity = { taskId: 'task', attemptId: 'attempt', runVersion: 1, patternId: 'pattern', patternVersion: approval.patternVersion };

test('host declaration must agree with current atomic snapshot and approved pattern', async () => {
  const binding = createNativeContextBinding('task', { task, allowedTools: ['tool'] }, context);
  const registrations = new Map([['task', { task, nativeContextBinding: binding }]]);
  let snapshot = { status: 'known', task, binding };
  const store = { getNativeContextSnapshot: () => snapshot };
  const observer = createNativeContextObserver({ store, registrations, patterns: [pattern], approvals: [approval] });
  const result = await createNativeContextTool(observer).execute(identity);
  assert.equal(result.status, 'known');
  assert.equal(JSON.stringify(result).includes('premise'), true); // Dimension name only, never the declared value.
  assert.equal(JSON.stringify(result).includes('setting'), false);
  assert.equal(result.checks.context.expected, result.checks.context.observed);
  assert.equal(observer.observe({ ...identity, patternVersion: 'wrong' }), null);
  snapshot = { status: 'known', task: { taskId: 'forged' }, binding };
  assert.equal(observer.inspect(identity).status, 'unknown');
  const checks = result.checks;
  snapshot = { status: 'unknown' };
  assert.equal(observer.inspect(identity).status, 'unknown');
  store.getConsumedContextObservation = () => ({ status: 'known', task, binding, checks, eventId: 'event', disposition: 'matched' });
  assert.equal(observer.inspect(identity).basis, 'recorded_observation');
  const expired = createNativeContextObserver({ store, registrations, patterns: [pattern], approvals: [{ ...approval, expiresAt: 1 }] });
  assert.equal(expired.inspect(identity).currentApproval, 'expired');
  assert.equal(expired.inspect(identity).status, 'known');
  snapshot = { status: 'known', task, binding };
  assert.equal(expired.observe(identity), null);
  snapshot = { status: 'unknown' };
  assert.equal(observer.observe(identity), null);
  store.getConsumedContextObservation = () => ({ status: 'known', task, binding, checks: {}, eventId: 'event' });
  assert.equal(observer.inspect(identity).status, 'unknown');
  delete store.getConsumedContextObservation;
  store.getNativeContextSnapshot = () => { throw new Error('database failure'); };
  assert.equal(observer.inspect(identity).status, 'unknown');
  const other = createNativeContextBinding('task', { task, allowedTools: ['other'] }, context);
  assert.notEqual(other.registrationVersion, binding.registrationVersion);
  assert.throws(() => createNativeContextBinding('task', { task }, { ...context, premises: [] }));
});
