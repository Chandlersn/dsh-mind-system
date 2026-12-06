import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { createMainlineContextObserver, createMainlineContextTool } from '../src/mainline-context-observer.js';
import { proposeApproval, confirmApproval } from '../src/pattern-approval.js';
import { createHash } from 'node:crypto';
import { patternIdentity } from '../src/repair-patterns.js';
import { sourceContext, genesis } from './helpers/pattern-context.js';

const root = realpathSync(tmpdir());
const digest = 'a'.repeat(64), target = 'b'.repeat(64);
const task = { taskId: 'mainline-build:fixture', recipeId: 'mainline-build', recipeVersion: '1', scopeRef: 'mainline-build', workspaceRoot: root };
const workspaceHash = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
const scope = { scopeRef: `mainline-build:${workspaceHash}:fixture-store`, trigger: 'confirmed_build_drift',
  toolName: 'repair-target', recipeId: 'mainline-build', recipeVersion: digest,
  verifierId: 'mainline-build-check', verifierVersion: digest };
const body = { ...scope, patternId: patternIdentity(scope).patternId, statement: 'Fixture rule', negativeType: 'out_of_scope_scenario', keywords: [], source_context: sourceContext() };
const pending = proposeApproval({ ...body, activatable: false }, { requestedBy: 'test-fixture' });
const approval = confirmApproval(pending, { human: true, confirmedBy: 'test-fixture', patternVersion: pending.patternVersion });
const identity = { kind: 'mainline_phase_decision', taskId: task.taskId, runVersion: 3, phase: 'repair',
  implementationSha256: digest, targetSha256: target, patternId: body.patternId, patternVersion: approval.patternVersion };
const context = { original_problem: genesis.original_problem, context: genesis.creator_context,
  reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises };

test('mainline phase observation rejects identity, approval, marker and state drift', async () => {
  let run = { task, status: 'running', version: 3, state: { phase: 'repair', selection: null,
    steps: [{ phase: 'initial_check', started: true, exitCode: 3, error: null, signal: null, targetSha256: target }] } };
  let event = { kind: 'run_created', attemptId: null, payload: { task, nativeMainlineBuild: true, implementationSha256: digest } };
  let implementation = digest;
  const store = { getRun: () => run, readEvents: () => [event], isMainlineBuild: () => true,
    getStoreIdentity: () => ({ status: 'available', identity: 'fixture-store' }) };
  const make = (options = {}) => createMainlineContextObserver({ store, root, context, patterns: [body], approvals: [approval],
    getImplementation: () => implementation, ...options });
  const observer = make();
  assert.equal(observer.inspect(identity).status, 'known');
  for (const [key, value] of Object.entries({ taskId: 'mainline-build:wrong', runVersion: 4, phase: 'initial_check',
    targetSha256: 'c'.repeat(64), implementationSha256: 'd'.repeat(64), patternId: 'other', patternVersion: 'e'.repeat(64) }))
    assert.equal(observer.inspect({ ...identity, [key]: value }).status, 'unknown', key);
  assert.equal(make({ context: undefined }).inspect(identity).status, 'unknown');
  assert.equal(make({ approvals: [{ ...approval, expiresAt: 1 }] }).inspect(identity).status, 'unknown');
  assert.equal(make({ approvals: [approval, approval] }).inspect(identity).status, 'unknown');
  assert.equal(make({ patterns: [{ ...body, statement: 'changed' }] }).inspect(identity).status, 'unknown');
  event = { ...event, payload: { ...event.payload, nativeMainlineBuild: false } };
  assert.equal(observer.inspect(identity).status, 'unknown');
  event = { ...event, payload: { ...event.payload, nativeMainlineBuild: true } };
  run = { ...run, state: { ...run.state, steps: [{ ...run.state.steps[0], targetSha256: 'c'.repeat(64) }] } };
  assert.equal(observer.inspect(identity).status, 'unknown');
  run = { ...run, state: { ...run.state, steps: [{ ...run.state.steps[0], targetSha256: target }] } };
  implementation = 'f'.repeat(64);
  assert.equal((await createMainlineContextTool(observer).execute(identity)).status, 'unknown');
});
