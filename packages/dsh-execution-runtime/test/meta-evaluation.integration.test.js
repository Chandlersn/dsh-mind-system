import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { applyBridgeCheck, bridgePolicy, checkInterpretation } from '../src/meta-evaluation.js';
import { createHash, randomUUID } from 'node:crypto';
import { createHost } from './helpers/host.js';
import { RuntimeStore } from '../src/store.js';
import { RuntimeScheduler } from '../src/scheduler.js';
import { HostExecutor } from '../src/executor.js';
import { AnalysisCoordinator, summarizeAnalysis } from '../src/exceptions.js';
import { Analyzer } from '../src/analyzer.js';
import { createHostContextMatcher } from '../src/pattern-runtime.js';
import { proposeApproval, confirmApproval } from '../src/pattern-approval.js';
import { sourceContext, observeContext } from './helpers/pattern-context.js';

async function setup(t) {
  let store, executor, analyzer;
  t.after(async () => { await executor?.dispose(); await analyzer?.dispose(); store?.close(); });
  const host = await createHost(t);
  const agent = await host.agent('meta-gate');
  const filename = join(host.root, 'meta.sqlite');
  store = new RuntimeStore(filename);
  const artifact = join(host.storage, 'number.txt');
  writeFileSync(artifact, 'not-an-integer');
  const name = 'fixture_read_integer';
  host.tools.register({ name, description: 'Read the local integer.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: {}, render: () => [] }, async execute() {
      const value = Number(readFileSync(artifact, 'utf8'));
      if (!Number.isInteger(value)) throw new Error('The input does not encode an integer.');
      return value;
    } });
  const recipe = { id: 'integer-reader', version: '1', ruleVersion: '1',
    allowedTools: [name], toolEffects: { [name]: 'read' }, requiredPreconditionIds: ['workspace'],
    postconditionIds: ['number'], verificationIoReserve: 0,
    preconditions: { workspace: () => ({ verdict: 'allow' }) },
    candidates: () => [{ candidateId: 'read-number', toolName: name, arguments: {}, preconditionIds: ['workspace'],
      postconditionIds: ['number'], progressKey: 'integer', effect: 'read', source: { recipeId: 'integer-reader', version: '1' } }],
    verifier: { id: 'integer', version: '1', verify() { throw new Error('A failed call must skip recipe verification.'); } },
  };
  executor = new HostExecutor({ context: host.ctx, tools: host.tools, agent });
  const schedulerFor = () => new RuntimeScheduler({ store, executor, recipes: [recipe], tools: host.tools, validateArguments: () => [] });
  const authority = { agent, scopeRef: 'integer-reader', workspaceRoot: host.storage, allowedTools: [name] };
  const inputs = [];
  analyzer = new Analyzer({ async invoke({ input }) {
    inputs.push(input);
    return JSON.stringify({ kind: 'abort', diagnosis: { location: 'input', cause: 'wrong_expectation', evidenceRefs: [] },
      requiresHumanReview: false, reason: 'Frozen integer check.' });
  } });
  const taskId = randomUUID();
  const start = (taskId, inputs, caller = authority) => schedulerFor().run({ taskId, recipeId: recipe.id,
    recipeVersion: recipe.version, scopeRef: caller.scopeRef, workspaceRoot: caller.workspaceRoot,
    goal: 'Read an integer.', inputs, deadlineAt: Date.now() + 60000 }, { authority: caller });
  const run = await start(taskId, {});
  assert.equal(run.status, 'waiting_analysis');
  const attempt = store.getLatestAttempt(taskId);
  assert.equal(attempt.outcome.status, 'failed');
  const observe = ({ attempt, run }) => ({ taskId: run.task.taskId, attemptId: attempt.attemptId,
    source: 'integer_grammar', version: '1', evidenceRef: 'local:integer-text', frame: 'independent',
    supportsInterpretation: !/^-?\d+$/.test(readFileSync(artifact, 'utf8')) });
  const analyze = (options, call = {}) => new AnalysisCoordinator({ store, agent, analyzer, ...options }).analyze(taskId, { authority, ...call });
  const newCase = async (inputs, settings, scope = {}) => {
    const id = randomUUID();
    const caller = { ...authority, ...scope };
    await start(id, inputs, caller);
    return new AnalysisCoordinator({ store, agent, analyzer, metaObserver: observe, ...settings }).analyze(id, { authority: caller });
  };
  return { taskId, inputs, newCase, host, observe, analyze, attempt, events: () => store.readEvents(taskId),
    // A run stopped before dispatch has no attempt row; it is the shape a refused decision leaves behind.
    async decisionStop(runInputs, settings = {}) {
      const id = randomUUID();
      const run = store.createRun({ taskId: id, recipeId: recipe.id, recipeVersion: recipe.version,
        scopeRef: authority.scopeRef, workspaceRoot: authority.workspaceRoot, goal: 'Read an integer.',
        inputs: runInputs, deadlineAt: Date.now() + 60_000 });
      store.stopRun(id, 'waiting_analysis', 'decision_score_below_threshold', { expectedVersion: run.version });
      const coordinator = new AnalysisCoordinator({ store, agent, analyzer, ...settings });
      return coordinator.analyze(id, { authority });
    },
    store: () => store,
    readMetaCase(id) { return store.getMetaCase(id, store.getMetaFreeze(id).eventId); },
    reserveRecheck(meta) { return store.reserveMetaReassessment(taskId, meta, { expectedVersion: store.getRun(taskId).version }); },
    restart() { store.close(); store = new RuntimeStore(filename); } };
}

function proposal(from = 'A', to = 'B', existing = false) {
  return { from_axis: from, to_axis: to, known_axes: [from, 'mid', to], proposed_bridge: 'connect',
    causal_type: 'unidirectional', existing_bridges: existing ? [{ from, to, type: 'unidirectional' }] : [],
    bridge_evidence: { path: [from, 'mid', to], irreversible: { status: 'none' } } };
}

test('bridge history reads only checked distinct cases for the ordered pair in the same scope and workspace', async t => {
  const env = await setup(t);
  const both = proposal('A', 'B', true);
  const check = async (bridge, options, scope) => (await env.newCase({ bridge }, options, scope)).meta.checks[0];
  assert.equal((await check(proposal())).bridge_check.trigger_reason, 'first_bridge');
  assert.equal((await check(proposal())).bridge_check.trigger_reason, 'first_bridge');
  const construct = proposal();
  construct.bridge_evidence.irreversible = { status: 'identified', axis: 'mid' };
  const first = await check(construct);
  assert.equal(first.bridge_check.result, 'construct_first');
  assert.equal(first.route, 'pass');
  assert.equal(first.action, 'human_review');
  env.restart();
  const policy = { bridgePolicy: { historyFailureThreshold: 2 } };
  assert.equal((await check(both, policy)).bridge_check.result, 'skipped');
  assert.equal((await check(both)).bridge_check.trigger_reason, 'history_failure');
  const stopped = await check({ ...both, causal_type: 'unknown' });
  assert.equal(stopped.bridge_check.result, 'blocked');
  assert.equal(stopped.action, 'human_review');
  assert.equal((await check(both, policy)).bridge_check.trigger_reason, 'history_failure');
  assert.equal((await check(proposal('B', 'A', true))).bridge_check.trigger_reason, 'skipped');
  assert.equal((await check(both, {}, { workspaceRoot: env.host.root })).bridge_check.trigger_reason, 'skipped');
  assert.equal((await check(both, {}, { scopeRef: 'unrelated' })).bridge_check.trigger_reason, 'skipped');
});

test('construct first persists an exploration request and waits without repair or model calls', async t => {
  const env = await setup(t);
  const bridge = proposal();
  bridge.bridge_evidence.irreversible = { status: 'identified', axis: 'mid' };
  let resolves = 0;
  const result = await env.newCase({ bridge }, { resolvePattern() { resolves++; return null; } });
  const check = result.meta.checks[0];
  const summary = summarizeAnalysis(result);
  assert.equal(result.run.status, 'waiting_human');
  assert.equal(result.status, 'human_review');
  assert.equal(resolves, 0);
  assert.equal(env.inputs.length, 0);
  assert.equal(result.meta.analysisId, null);
  assert.equal(summary.bridgeExploration.checkId, check.checkId);
  assert.equal(summary.bridgeExploration.caseRef, result.meta.caseRef);
  assert.equal(summary.bridgeExploration.missing_intermediate, 'mid');
  assert.equal(summary.bridgeExploration.review_tool, 'clis_bridge_explore');
  env.restart();
  assert.deepEqual(env.readMetaCase(result.run.task.taskId), result.meta);
  assert.equal(env.inputs.length, 0);
});

test('manual and high risk trigger existing pairs; a misjudged direct bridge stops analysis', async t => {
  const env = await setup(t);
  const bridge = proposal('A', 'B', true);
  for (const flags of [{ external_side_effect: true }, { irreversible: true }, { target_layer: 'L0' }, { target_layer: 'L1' }]) {
    const run = await env.newCase({ bridge, ...flags });
    assert.equal(run.meta.checks[0].bridge_check.trigger_reason, 'high_risk');
  }
  assert.equal((await env.newCase({ bridge }, { bridgePolicy: { isHighRisk: () => true } })).meta.checks[0].bridge_check.trigger_reason, 'high_risk');
  for (const inputs of [{ bridge, force_bridge_check: true }, { bridge: { ...bridge, force_bridge_check: true } }]) {
    assert.equal((await env.newCase(inputs)).meta.checks[0].bridge_check.trigger_reason, 'manual');
  }
  const calls = env.inputs.length;
  const halted = await env.newCase({ bridge: { ...bridge, force_bridge_check: true, clis_hints: { upstream_cause: 'outside' } } },
    { bridgePolicy: { policyVersion: 'custom/1', pathPosition: () => 'outside' } });
  assert.equal(halted.meta.checks[0].route, 'pass');
  assert.equal(halted.meta.checks[0].bridge_check_result.result, 'direct_bridge');
  assert.equal(halted.meta.checks[0].bridge_check.causal_type_misjudged, true);
  assert.equal(halted.run.status, 'waiting_human');
  assert.equal(env.inputs.length, calls);
});

test('context adaptation routes both exception and decision freeze to review and counts history', async t => {
  const env = await setup(t);
  const bridge = proposal();
  bridge.bridge_evidence.context_adaptation = { from_context: 'source', to_context: 'target',
    adaptation: { status: 'required', evidence_ref: 'evidence:adapter', missing_intermediate: 'adapter' } };
  const first = await env.newCase({ bridge });
  assert.equal(first.meta.checks[0].bridge_check.result, 'context_construct_first');
  assert.equal(first.meta.checks[0].action, 'human_review');
  assert.equal(first.run.status, 'waiting_human');
  assert.equal(env.inputs.length, 0);
  const later = await env.newCase({ bridge: proposal('A', 'B', true) });
  assert.equal(later.meta.checks[0].bridge_check.trigger_reason, 'history_failure');
  const reused = { ...bridge, existing_bridges: [{ from: 'A', to: 'B', type: 'unidirectional' }] };
  const priorBridge = await env.decisionStop({ bridge: reused });
  assert.equal(priorBridge.meta.checks[0].bridge_check.trigger_reason, 'context_adaptation');
  assert.equal(priorBridge.meta.checks[0].bridge_check.result, 'context_construct_first');
  assert.equal(priorBridge.status, 'human_review');
  const malformed = { ...reused, bridge_evidence: { ...reused.bridge_evidence,
    context_adaptation: { from_context: 'source', to_context: 'target' } } };
  const rejected = await env.decisionStop({ bridge: malformed });
  assert.equal(rejected.meta.checks[0].bridge_check.trigger_reason, 'context_adaptation');
  assert.equal(rejected.meta.checks[0].bridge_check.result, 'blocked');
  assert.equal(rejected.status, 'human_review');
  const stopped = await env.decisionStop({ bridge });
  assert.equal(stopped.meta.checks[0].bridge_check.result, 'context_construct_first');
  assert.equal(stopped.run.status, 'waiting_human');
});

test('ordinary task skips the strategy and history entirely', () => {
  let evaluations = 0;
  const check = applyBridgeCheck({ answers: { requiresHuman: false }, route: 'pass' },
    { run: { task: { inputs: {} } }, attempt: { candidate: { effect: 'read' } }, policy: bridgePolicy() }, () => { evaluations++; });
  assert.equal(evaluations, 0);
  assert.equal(check.bridge_check.checked, false);
  assert.equal(check.bridge_check.result, 'skipped');
  assert.equal(check.action, 'pass');
});

test('unrelated intact bytes and a subsequently repaired output cannot confirm an output mismatch', async t => {
  const host = await createHost(t);
  const file = join(host.storage, 'output.txt');
  const unrelated = join(host.storage, 'other.txt');
  writeFileSync(file, 'wrong');
  writeFileSync(unrelated, 'wrong');
  const hash = createHash('sha256').update('wrong').digest('hex');
  const attempt = { attemptId: 'first', candidate: { effect: 'read', toolName: 'runtime_write_text', arguments: { path: file, content: 'right' } },
    verification: { evidenceRefs: [`file:${unrelated}#sha256:${hash}`] } };
  const context = { run: { task: { taskId: 'owned', inputs: { outputFile: 'output.txt' }, workspaceRoot: host.storage } },
    attempt, trigger: 'result_out_of_bounds', previousCheck: null, store: { getAcceptanceBinding: () => null } };
  assert.equal(checkInterpretation(context).route, 'downgrade');
  attempt.verification.evidenceRefs = [`file:${file}#sha256:${hash}`];
  assert.equal(checkInterpretation(context).route, 'pass');
  writeFileSync(file, 'right');
  assert.equal(checkInterpretation(context).route, 're_attribution');
});

for (const [label, expected] of [['missing', 'downgrade'], ['foreign', 'downgrade'], ['default frame', 're_attribution'],
  ['contradiction', 're_attribution'], ['policy', 'human_review']]) {
  test(`execution_error with ${label} stops before pattern resolution and transport`, async t => {
    const env = await setup(t);
    let resolutions = 0;
    const options = { resolvePattern() { resolutions++; return null; } };
    if (label !== 'missing') options.metaObserver = context => ({ ...env.observe(context),
      ...(label === 'foreign' ? { attemptId: randomUUID() } : {}),
      ...(label === 'default frame' ? { frame: 'default' } : {}),
      ...(label === 'contradiction' ? { supportsInterpretation: false } : {}), requiresHuman: label === 'policy' });
    const first = await env.analyze(options);
    assert.equal(first.status, expected);
    assert.equal(first.meta.trigger, 'execution_error');
    env.restart();
    const replay = await env.analyze(options);
    assert.deepEqual(replay.meta, first.meta);
    const last = await env.analyze(options, { reassess: true });
    assert.equal(last.status, 'human_review');
    const count = label === 'policy' ? 1 : 2;
    assert.equal(last.meta.checks.length, count);
    env.restart();
    assert.deepEqual((await env.analyze(options, { reassess: true })).meta, last.meta);
    assert.equal(env.events().filter(event => event.kind === 'meta_checked').length, count);
    assert.equal(resolutions, 0);
    assert.equal(env.inputs.length, 0);
  });
}

test('a decision-stage freeze still runs the bridge check and escalates a blocked proposal', async t => {
  const env = await setup(t);
  const bridge = proposal();
  bridge.causal_type = 'unknown';
  const result = await env.decisionStop({ bridge });
  const check = result.meta.checks[0];
  // Missing execution evidence is reported as missing, never as a passing interpretation.
  assert.deepEqual(check.answers, { lacksEvidence: true, repeatsFrame: null, changesAcrossFrames: null,
    requiresHuman: false, reassessed: false });
  assert.equal(check.route, 'downgrade');
  assert.equal(check.bridge_check.checked, true);
  assert.equal(check.bridge_check.result, 'blocked');
  assert.equal(check.action, 'human_review');
  assert.equal(result.status, 'human_review');
  assert.equal(result.run.status, 'waiting_human');
  assert.equal(result.run.reason, 'meta_human_review');
  // Nothing executed, so nothing can be analyzed or repaired.
  assert.equal(result.meta.analysisId, null);
  assert.equal(env.inputs.length, 0);
  const frozen = env.store().readEvents(result.run.task.taskId).find(event => event.kind === 'exception_frozen').payload;
  assert.equal(frozen.attemptId, null);
  assert.equal(frozen.trigger, 'decision_abstained');
  env.restart();
  assert.deepEqual(env.readMetaCase(result.run.task.taskId), result.meta);
});

test('a decision-stage freeze without a bridge proposal records the skip and does not analyze', async t => {
  const env = await setup(t);
  const result = await env.decisionStop({});
  const check = result.meta.checks[0];
  assert.equal(check.bridge_check.checked, false);
  assert.equal(check.bridge_check.result, 'skipped');
  assert.equal(check.action, 'downgrade');
  assert.equal(result.status, 'not_required');
  assert.equal(result.run.status, 'waiting_analysis');
  assert.equal(env.inputs.length, 0);
});

test('restart after reassessment reservation preserves the consumed opportunity', async t => {
  const env = await setup(t);
  const { meta } = await env.analyze({});
  const reserved = env.reserveRecheck(meta);
  env.restart();
  let observations = 0;
  const replay = await env.analyze({ metaObserver() { observations++; } }, { reassess: true });
  assert.equal(replay.status, 'human_review');
  assert.equal(replay.meta.checks[1].checkId, reserved.checkId);
  assert.equal(replay.meta.checks[1].reason, 'reassessment_interrupted');
  assert.equal(observations, 0);
  assert.equal(env.inputs.length, 0);
});

test('one remeasurement supports a single analysis across a database reopen', async t => {
  const env = await setup(t);
  const first = await env.analyze({ knownErrorCodes: [env.attempt.outcome.error.code] });
  assert.equal(first.meta.trigger, 'known_error_pattern');
  assert.equal(first.status, 'downgrade');
  env.restart();
  const result = await env.analyze({ metaObserver: env.observe }, { reassess: true });
  assert.equal(result.status, 'proposed');
  assert.equal(result.meta.checks.length, 2);
  assert.equal(result.meta.caseRef, first.meta.caseRef);
  assert.equal(env.inputs.length, 1);
  env.restart();
  assert.equal((await env.analyze({ metaObserver: env.observe })).analysisId, result.analysisId);
  assert.equal(env.inputs.length, 1);
  assert.equal(env.events().filter(event => event.kind === 'analysis_reserved').length, 1);
});

test('a host-bound observation reaches pattern application on the real exception path', async t => {
  const env = await setup(t);
  const pattern = { patternId: 'host-pattern', statement: 'Example', negativeType: 'out_of_scope_scenario',
    keywords: [], scopeRef: 'integer-reader', source_context: { validated_in: [], invalidated_in: [],
      genesis: { original_problem: 'problem', origin_reference_frame: 'frame', creator_context: 'context', explicit_premises: ['premise'], unknown_boundaries: [] }, last_context_check: '2026-01-01T00:00:00Z' } };
  const request = proposeApproval({ ...pattern, activatable: false }, { requestedBy: 'host', now: () => 1000 });
  const approval = confirmApproval(request, { confirmedBy: 'boss', human: true, patternVersion: request.patternVersion, now: () => 2000 });
  const values = { original_problem: 'problem', context: 'context', reference_frame: 'frame', premises: ['premise'] };
  const matcher = createHostContextMatcher(binding => ({ ...binding, checks: Object.fromEntries(
    Object.entries(values).map(([key, value]) => { const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
      return [key, { expected: hash, observed: hash, evidenceRef: `host:${key}` }]; })) }));
  const result = await env.analyze({ metaObserver: env.observe, verifyContextMatch: matcher.verify, resolvePattern(id, run) {
    const attempt = env.store().getLatestAttempt(id);
    const decision = matcher.match({ taskId: id, attemptId: attempt.attemptId, runVersion: run.version, pattern, approval,
      context: { scopeRef: 'integer-reader', trigger: 'execution_error', toolName: attempt.candidate.toolName,
        recipeId: run.task.recipeId, recipeVersion: run.task.recipeVersion },
      evidence: { eligible: true, independentRuns: 5, successRate: 1 }, now: () => 3000 });
    return { patternId: pattern.patternId, patternVersion: approval.patternVersion, decision };
  } });
  assert.equal(result.status, 'pattern_applied');
  assert.equal(result.decision.rule_usage.rule_version, approval.patternVersion);
  assert.equal(result.decision.rule_usage.context_mismatch, false);
  assert.equal(result.decision.rule_usage.context_status, 'match');
  assert.equal(env.inputs.length, 0);
  env.restart();
  assert.equal((await env.analyze({ metaObserver: env.observe })).status, 'pattern_applied');
});

test('exception usage records unknown and observed mismatch through the host matcher', async t => {
  const env = await setup(t);
  for (const [source, expected, mismatch] of [[undefined, 'unknown', null], [{...sourceContext(), genesis:{}}, 'unknown', null], [sourceContext(), 'mismatch', true]]) {
    const pattern = { patternId:'usage-pattern', statement:'Example', negativeType:'out_of_scope_scenario', keywords:[], scopeRef:'integer-reader', ...(source ? {source_context:source} : {}) };
    const request = proposeApproval({...pattern, activatable:false}, {requestedBy:'test', now:() => 1000});
    const approval = confirmApproval(request, {confirmedBy:'boss', human:true, patternVersion:request.patternVersion, now:() => 2000});
    const matcher = createHostContextMatcher(binding => {
      const observed = observeContext(binding);
      if (expected === 'mismatch') observed.checks.context.observed = '0'.repeat(64);
      return observed;
    });
    const result = await env.newCase({}, {verifyContextMatch:matcher.verify, resolvePattern(id, run) {
      const attempt = env.store().getLatestAttempt(id);
      const decision = matcher.match({taskId:id, attemptId:attempt.attemptId, runVersion:run.version, pattern, approval,
        context:{scopeRef:'integer-reader', trigger:'execution_error', toolName:attempt.candidate.toolName, recipeId:run.task.recipeId, recipeVersion:run.task.recipeVersion},
        evidence:{eligible:true, independentRuns:5, successRate:1}, now:() => 3000});
      return {patternId:pattern.patternId, patternVersion:approval.patternVersion, decision};
    }});
    const row = env.store().readEvents(result.run.task.taskId).find(event => event.kind === 'pattern_abstained');
    assert.equal(row.payload.rule_usage.context_status, expected);
    assert.equal(row.payload.rule_usage.context_mismatch, mismatch);
  }
});

test('only the host resolver can return an already-matched decision; replay consumes no second hit', async t => {
  const env = await setup(t);
  let resolutions = 0;
  const pattern = { patternId: 'owned', statement: 'Owned pattern', negativeType: 'out_of_scope_scenario',
    keywords: [], scopeRef: 'integer-reader', source_context: sourceContext() };
  const request = proposeApproval({ ...pattern, activatable: false }, { requestedBy: 'test', now: () => 1000 });
  const approval = confirmApproval(request, { confirmedBy: 'boss', human: true, patternVersion: request.patternVersion, now: () => 2000 });
  const matcher = createHostContextMatcher(observeContext);
  const options = { metaObserver: env.observe, verifyContextMatch: matcher.verify, resolvePattern(id, run) {
    resolutions++;
    const attempt = env.store().getLatestAttempt(id);
    return { patternId: pattern.patternId, patternVersion: approval.patternVersion,
      decision: matcher.match({ taskId: id, attemptId: attempt.attemptId, runVersion: run.version, pattern, approval,
        context: { scopeRef: 'integer-reader', trigger: 'execution_error', toolName: attempt.candidate.toolName,
          recipeId: run.task.recipeId, recipeVersion: run.task.recipeVersion },
        evidence: { eligible: true, independentRuns: 5, successRate: 1 }, now: () => 3000 }) };
  } };
  assert.equal((await env.analyze(options)).status, 'pattern_applied');
  env.restart();
  assert.equal((await env.analyze(options)).status, 'pattern_applied');
  assert.equal(resolutions, 1);
  assert.equal(env.inputs.length, 0);
  assert.deepEqual(env.events().filter(event => ['meta_checked','pattern_applied'].includes(event.kind)).map(e => e.kind),
    ['meta_checked','pattern_applied']);
});
