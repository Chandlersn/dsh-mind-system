import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitUpward, validateGenesis } from '../src/predicates.js';
import { confirmNegativeRule, readNegativeRules, rollbackNegativeRule, readDecisions, writeNegativeRules } from '../src/store.js';
import { writeSnapshot, readLatestSnapshot } from '../src/snapshot.js';
import { createRuntime, apply, getRuntime } from '../index.js';
import { buildTrace, verifyTraceFields } from '../src/trace.js';
import { nominateForbidden } from '../src/nominate.js';

const genesis = { original_problem: 'problem', origin_reference_frame: 'frame', explicit_premises: ['premise'], unknown_boundaries: ['unknown'], creator_context: 'unknown' };
const source_context = { genesis, validated_in: [], invalidated_in: ['unknown'], last_context_check: '2026-12-06T00:00:00.000Z' };
const evidence = { evidence: ['trace'], verifiable_by: 'check trace' };

test('genesis gates both directions of rule polarity only on higher ascents', () => {
  for (const [from, to] of [['L2', 'L1'], ['L1', 'L0']]) {
    for (const candidate of [{kind:'positive', rule_type:'axiom'}, {kind:'negative', negative_type:'forbidden_skill', failure_count: 5}]) {
      assert.equal(admitUpward(from, to, {...candidate, ...evidence}).reason, 'missing_or_incomplete_genesis');
      assert.notEqual(admitUpward(from, to, {...candidate, ...evidence, genesis}).reason, 'missing_or_incomplete_genesis');
    }
  }
  assert.notEqual(admitUpward('L3', 'L2', {...evidence, kind:'positive', rule_type:'skill', repeats: 10, success_rate: 1, success_evidence:'external'}).reason, 'missing_or_incomplete_genesis');
  assert.equal(validateGenesis({...genesis, original_problem:'UNKNOWN'}).ok, false);
  assert.equal(validateGenesis({...genesis, explicit_premises:['unknown']}).ok, false);
  assert.equal(validateGenesis(genesis).ok, true);
});

test('confirmation preserves context and restores the previous snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'valves-genesis-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const rule = {id:'r', layer:'L1', negative_type:'forbidden_skill', statement:'first'};
  assert.equal((await confirmNegativeRule(dir, rule, {human:true})).error, 'missing_or_incomplete_genesis');
  assert.equal((await confirmNegativeRule(dir, {...rule, source_context}, {human:true})).ok, true);
  assert.equal((await confirmNegativeRule(dir, {...rule, layer:'L2', source_context}, {human:true})).error, 'protected_layer_change');
  const next = {...source_context, genesis:{...genesis, original_problem:'second'}};
  assert.equal((await confirmNegativeRule(dir, {...rule, statement:'second', source_context:next}, {human:true})).ok, true);
  assert.deepEqual((await readNegativeRules(dir))[0].source_context, next);
  assert.equal((await rollbackNegativeRule(dir, 'r', {human:true})).ok, true);
  assert.deepEqual((await readNegativeRules(dir))[0].source_context, source_context);
});

test('rollback rejects legacy high-layer snapshots without consuming them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'valves-rollback-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const current = {id:'r', layer:'L1', negative_type:'forbidden_skill', statement:'current', source_context};
  const old = {id:'r', layer:'L1', negative_type:'forbidden_skill', statement:'legacy'};
  await writeNegativeRules(dir, [current]);
  await writeSnapshot(dir, 'r', old);
  const result = await rollbackNegativeRule(dir, 'r', {human:true});
  assert.equal(result.error, 'missing_or_incomplete_genesis');
  assert.deepEqual(await readNegativeRules(dir), [current]);
  assert.deepEqual((await readLatestSnapshot(dir, 'r')).rule, old);
});

test('real lexical hits record usage without claiming context observations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'valves-usage-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const runtime = createRuntime({storageDir:dir});
  t.after(() => runtime.dispose());
  await confirmNegativeRule(dir, {id:'old', negative_type:'forbidden_skill', statement:'old', keywords:['match']}, {human:true});
  await confirmNegativeRule(dir, {id:'new', layer:'L1', negative_type:'forbidden_skill', statement:'new', keywords:['match'], source_context}, {human:true});
  await confirmNegativeRule(dir, {id:'partial', layer:'L2', negative_type:'forbidden_skill', statement:'partial', keywords:['match'], source_context:{...source_context, genesis:{origin_reference_frame:'frame'}}}, {human:true});
  const details = await runtime.matchNegativeDetails('match');
  assert.deepEqual(details.map(rule => rule.id), ['old', 'new', 'partial']);
  const traces = (await readDecisions(dir)).filter(row => row.source === 'negative_rule_match');
  assert.equal(traces.length, 3);
  assert.equal(traces[0].rule_usage.mismatch_reason, 'no_genesis');
  assert.equal(traces[0].rule_usage.context_mismatch, null);
  assert.equal(traces[0].rule_usage.context_status, 'unknown');
  assert.equal(traces[1].rule_usage.context_mismatch, null);
  assert.equal(traces[1].rule_usage.current_context, 'unknown');
  assert.equal(traces[1].rule_usage.context_delta, null);
  assert.equal(traces[2].rule_usage.mismatch_reason, 'incomplete_genesis');
  assert.equal(traces[2].rule_usage.context_mismatch, null);
  assert.equal(traces[2].rule_usage.context_status, 'unknown');
  assert.equal(traces[2].rule_usage.context_delta, null);
  assert.deepEqual(await runtime.matchNegative('nothing'), []);
});

test('trace write failure does not stop lexical admission', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'valves-trace-fail-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await confirmNegativeRule(dir, {id:'r', negative_type:'forbidden_skill', statement:'guard', keywords:['match']}, {human:true});
  await mkdir(join(dir, 'mind-valves.jsonl'));
  const runtime = createRuntime({storageDir:dir});
  t.after(() => runtime.dispose());
  assert.deepEqual(await runtime.matchNegative('match'), ['r']);
});

test('registered tools forward genesis and source context through their actual handlers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'valves-tool-'));
  const services = new Map();
  const tools = [];
  const ctx = {get:key => services.get(key), provide:(key,value) => services.set(key,value), tools:{register:tool => {tools.push(tool); return () => {}; }}, logger:() => ({error(){}, warn(){}})};
  apply(ctx, {storageDir:dir, patrol:{enabled:false}}, {loadDefineTool:() => definition => definition, authorizeMutation:() => true});
  const runtime = getRuntime();
  t.after(async () => { runtime.dispose(); await rm(dir, {recursive:true, force:true}); });
  const check = tools.find(tool => tool.name === 'valve_check');
  const confirm = tools.find(tool => tool.name === 'valve_confirm');
  assert.ok(check.parameters.data.properties.genesis);
  assert.ok(confirm.parameters.source_context);
  const candidate = {kind:'positive', rule_type:'axiom', ...evidence};
  assert.equal((await check.execute({direction:'up', from:'L1', to:'L0', data:candidate})).reason, 'missing_or_incomplete_genesis');
  assert.equal((await check.execute({direction:'up', from:'L1', to:'L0', data:{...candidate, genesis}})).reason, 'axiom_human_only');
  const rule = {id:'tool-rule', layer:'L1', negative_type:'forbidden_skill', statement:'guard'};
  assert.equal((await confirm.execute(rule)).error, 'missing_or_incomplete_genesis');
  assert.equal((await confirm.execute({...rule, source_context})).ok, true);
  assert.deepEqual((await readNegativeRules(dir))[0].source_context, source_context);
});

test('candidate unknown and rule usage stay explicit', () => {
  const candidates = nominateForbidden(Array.from({length:10}, () => ({kind:'hinted', signature:'tool:failure', t:'2026-01-01'})));
  assert.equal(candidates[0].genesis.original_problem, 'unknown');
  const usage = {rule_id:'r', rule_version:'1', current_context:'now', genesis_context:'no_genesis', context_delta:[], context_mismatch:true, mismatch_reason:'no_genesis'};
  const trace = buildTrace({rule_usage:usage});
  assert.deepEqual(trace.rule_usage, {...usage, context_status:'unknown', context_mismatch:null});
  for (const [status, mismatch] of [['unknown', null], ['match', false], ['mismatch', true]]) {
    const record = {...usage, genesis_context:'frame', mismatch_reason:'observed', context_status:status, context_mismatch:mismatch};
    assert.deepEqual(buildTrace({rule_usage:record}).rule_usage, record);
    assert.equal(buildTrace({rule_usage:{...record, context_mismatch: mismatch === null ? false : null}}), null);
    const {context_status, ...legacy} = record;
    assert.equal(buildTrace({rule_usage:legacy}).rule_usage.context_status, status);
  }
  assert.equal(buildTrace({rule_usage:{...usage, context_status:'match', context_mismatch:false}}), null);
  assert.ok(verifyTraceFields({...trace, rule_usage:{...usage, context_status:'unknown', context_mismatch:false}}).missing.includes('rule_usage'));
  const bridge = {checked:true, result:'context_construct_first', causal_type:'unknown', causal_type_misjudged:false, policy_version:'1', trigger_reason:'manual'};
  assert.equal(buildTrace({bridge_check:bridge}).bridge_check.result, 'context_construct_first');
});
