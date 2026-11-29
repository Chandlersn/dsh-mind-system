import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { checkInterpretation } from '../src/meta-evaluation.js';
import { createHash, randomUUID } from 'node:crypto';
import { createHost } from './helpers/host.js';
import { RuntimeStore } from '../src/store.js';
import { RuntimeScheduler } from '../src/scheduler.js';
import { HostExecutor } from '../src/executor.js';
import { AnalysisCoordinator } from '../src/exceptions.js';
import { Analyzer } from '../src/analyzer.js';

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
  const scheduler = new RuntimeScheduler({ store, executor, recipes: [recipe], tools: host.tools, validateArguments: () => [] });
  const authority = { agent, scopeRef: 'integer-reader', workspaceRoot: host.storage, allowedTools: [name] };
  const inputs = [];
  analyzer = new Analyzer({ async invoke({ input }) {
    inputs.push(input);
    return JSON.stringify({ kind: 'abort', diagnosis: { location: 'input', cause: 'wrong_expectation', evidenceRefs: [] },
      requiresHumanReview: false, reason: 'Frozen integer check.' });
  } });
  const taskId = randomUUID();
  const run = await scheduler.run({ taskId, recipeId: recipe.id, recipeVersion: recipe.version, scopeRef: authority.scopeRef,
    workspaceRoot: host.storage, goal: 'Read an integer.', inputs: {}, deadlineAt: Date.now() + 60000 }, { authority });
  assert.equal(run.status, 'waiting_analysis');
  const attempt = store.getLatestAttempt(taskId);
  assert.equal(attempt.outcome.status, 'failed');
  const observe = ({ attempt, run }) => ({ taskId: run.task.taskId, attemptId: attempt.attemptId,
    source: 'integer_grammar', version: '1', evidenceRef: 'local:integer-text', frame: 'independent',
    supportsInterpretation: !/^-?\d+$/.test(readFileSync(artifact, 'utf8')) });
  const analyze = (options, call = {}) => new AnalysisCoordinator({ store, agent, analyzer, ...options }).analyze(taskId, { authority, ...call });
  return { taskId, inputs, observe, analyze, attempt, events: () => store.readEvents(taskId),
    reserveRecheck(meta) { return store.reserveMetaReassessment(taskId, meta, { expectedVersion: store.getRun(taskId).version }); },
    restart() { store.close(); store = new RuntimeStore(filename); } };
}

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

test('only the host resolver can return an already-matched decision; replay consumes no second hit', async t => {
  const env = await setup(t);
  let resolutions = 0;
  const options = { metaObserver: env.observe, resolvePattern() {
    resolutions++;
    return { decision: { hit: true, reason: 'approved_pattern_hit', patternId: 'owned', patternVersion: 'v1' } };
  } };
  assert.equal((await env.analyze(options)).status, 'pattern_applied');
  env.restart();
  assert.equal((await env.analyze(options)).status, 'pattern_applied');
  assert.equal(resolutions, 1);
  assert.equal(env.inputs.length, 0);
  assert.deepEqual(env.events().filter(event => ['meta_checked','pattern_applied'].includes(event.kind)).map(e => e.kind),
    ['meta_checked','pattern_applied']);
});
