import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { classifyProblem } from './index.js';
import { classifyProblem as classifyComponent } from './clis-classifier.js';

const host = createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json'));
const { Context } = host('@deepseek-ai/cordis');

async function mount(t) {
  const home = await mkdtemp(join(tmpdir(), 'clis-entry-'));
  const prior = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    if (prior === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prior;
    await rm(home, { recursive: true, force: true });
  });
  const tools = new Map();
  const sections = [];
  ctx.provide('tools', { register(tool) { tools.set(tool.name, tool); } });
  ctx.provide('systemPrompt', { section(section) { sections.push(section.name); } });
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  const [{ insert }] = host('yaml').parse(patch);
  const bundle = createRequire(new URL('../package.json', import.meta.url));
  const { pathToFileURL } = await import('node:url');
  for (const entry of insert.filter(item => /^dsh-mind-system\/clis(?:-|$)/u.test(item.name))) {
    await ctx.plugin(await import(pathToFileURL(bundle.resolve(entry.name)).href), entry.config);
  }
  return { ctx, tools, sections };
}

test('patch entries register services, prompt and bridge exploration; classification agrees through both public entries', async t => {
  const { ctx, tools, sections } = await mount(t);
  for (const service of ['causalClassifier', 'causalStrategy', 'causalFeedback', 'causalOrchestrator']) {
    assert.ok(ctx.get(`clis.${service}`), service);
  }
  assert.deepEqual(sections, ['clis-causal-reasoning']);
  assert.deepEqual([...tools.keys()].sort(), ['clis_bridge_explore', 'clis_classify', 'clis_event_feedback', 'clis_metrics', 'clis_plan', 'clis_probe', 'clis_run']);
  assert.equal(classifyComponent, classifyProblem);
  const empty = await tools.get('clis_bridge_explore').execute({
    hypotheses: [{ id: 'lag', axis: 'delay' }, { id: 'gain', axis: 'gain' }], cases: []
  });
  assert.equal(empty.status, 'needs_evidence');
  assert.equal(empty.reason, 'missing_source_contrast');
  for (const [q1, q2, q3, q4, expected] of [
    ['yes', 'no', 'no', 'no', 'structural_duality'], ['no', 'yes', 'no', 'no', 'cyclic'],
    ['no', 'no', 'yes', 'no', 'unidirectional'], ['yes', 'yes', 'no', 'no', 'nested'],
    ['no', 'no', 'no', 'yes', 'nested'], ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']
  ]) {
    const result = await tools.get('clis_classify').execute({ description: 'fixture', q1, q2, q3, q4 });
    assert.equal(result.causal_type, expected);
    if (expected === 'unknown') assert.ok(result.candidate_hypotheses.length > 0);
  }
});

test('bridge exploration publishes an optional observation frame and baseline for held-out comparisons', async t => {
  const { tools } = await mount(t);
  const { parameters, description } = tools.get('clis_bridge_explore');
  assert.deepEqual(new Set(parameters.required), new Set(['hypotheses', 'cases']));
  const { frame, baseline_id } = parameters.properties;
  assert.equal(frame.type, 'object');
  assert.equal(frame.additionalProperties, false);
  assert.deepEqual(new Set(frame.required), new Set(['observer', 'criterion']));
  assert.equal(frame.properties.observer.type, 'string');
  assert.equal(frame.properties.criterion.type, 'string');
  assert.equal(baseline_id.type, 'string');
  assert.match(baseline_id.description, /existing hypothesis/i);
  assert.deepEqual(parameters.properties.cases.items.properties.phase.enum, ['discovery', 'selection', 'validation']);
  assert.match(description, /predictions.*case outcomes/i);
  assert.match(description, /baseline.*held-out/i);
  assert.match(description, /actual intervention effects remain unknown/i);
});

test('probe uses scoped package ownership and keeps loader entry IDs for filtering and attribution', async t => {
  const { ctx, tools } = await mount(t);
  const entry = (id, name) => ({
    options: { id, name }, fiber: { state: 2 }, moduleNamespace: {
      apply() {}, healthProbe: { probe: () => ({ status: 'degraded', findings: [{ code: 'fixture.warning', severity: 'warn', message: 'fixture' }] }) }
    }
  });
  const entries = [entry('tool-fixture', '@example/tools'), entry('fixture-internal', '@deepseek-ai/dsh-internal')];
  ctx.provide('loader', { entries: () => entries });
  const result = await tools.get('clis_probe').execute({ only: entries.map(item => item.options.id) });
  assert.deepEqual(result.probed, ['tool-fixture']);
  assert.deepEqual(result.evidence, [{ code: 'fixture.warning', count: 1, plugins: ['tool-fixture'] }]);
  assert.equal(result.analysis.causalType, 'unknown');
});

test('structural probes check resolved fiber dependencies in the owning context', async t => {
  const { ctx, tools } = await mount(t);
  ctx.provide('fixtureShared', {});
  const isolated = ctx.isolate('fixtureShared').isolate('fixturePrivate');
  isolated.provide('fixturePrivate', {});
  const entry = {
    options: { id: 'dsh-fixture', name: 'fixture', inject: ['fixturePrivate'] },
    moduleNamespace: { apply() {}, inject: ['fixtureShared'] },
    fiber: { state: 0, ctx: isolated, inject: { fixturePrivate: null, fixtureShared: null } }
  };
  ctx.provide('loader', { entries: () => [entry] });
  const run = () => tools.get('clis_probe').execute({ only: ['dsh-fixture'] });
  assert.ok((await run()).evidence.some(item => item.code === 'auto.missing-dependency'));
  isolated.provide('fixtureShared', {});
  assert.ok(!(await run()).evidence.some(item => item.code === 'auto.missing-dependency'));
});

test('broadcast probes retain source identity and isolate malformed reports', async t => {
  const { ctx, tools } = await mount(t);
  ctx.emit('clis/register-probe', { plugin: 'source', probe: () => ({ plugin: 'other', status: 'degraded', findings: [{ code: 'reported', severity: 'warn', message: 'warning' }] }) });
  ctx.emit('clis/register-probe', { plugin: 'invalid', probe: () => ({ status: 'ok', findings: null }) });
  const result = await tools.get('clis_probe').execute({ only: ['source', 'invalid'] });
  assert.equal(result.status, 'failing');
  assert.deepEqual(result.evidence, [{ code: 'reported', count: 1, plugins: ['source'] }]);
  assert.deepEqual(result.probe_errors.map(item => item.plugin), ['invalid']);
});
