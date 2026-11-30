import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../index.js';
import { ledgerPath } from '../src/store.js';
import { appendTrace, buildTrace, normalizeBridgeCheck, verifyTraceFields } from '../src/trace.js';

const checked = { checked: true, result: 'direct_bridge', causal_type: 'unidirectional',
	causal_type_misjudged: false, policy_version: 'test/1', trigger_reason: 'first_bridge' };
const skipped = { ...checked, checked: false, result: 'skipped', causal_type: 'unknown', trigger_reason: 'skipped' };
const oldPayload = { layerPath: ['L2'], ruleVersions: { rule: '1' }, budgetUsage: { items: 1 },
	gateDecisions: [{ gate: 'lexical', result: 'passed' }] };

async function testLedger(t) {
	const storageDir = await mkdtemp(join(tmpdir(), 'valves-bridge-trace-'));
	t.after(() => rm(storageDir, { recursive: true, force: true }));
	return { storageDir, read: () => readFile(ledgerPath(storageDir), 'utf8') };
}

test('bridge_check preserves each decision and trigger with the declared field types', () => {
	for (const result of ['direct_bridge', 'transfer', 'construct_first', 'blocked']) {
		for (const trigger_reason of ['first_bridge', 'high_risk', 'history_failure', 'manual']) {
			const check = { ...checked, result, trigger_reason };
			if (result === 'construct_first') check.missing_intermediate = 'C';
			assert.deepEqual(normalizeBridgeCheck(check), check);
		}
	}
	assert.deepEqual(normalizeBridgeCheck(skipped), skipped);
});

test('malformed optional evidence is rejected before append and fails verification on read', async t => {
	const { storageDir, read } = await testLedger(t);
	await appendTrace(storageDir, oldPayload);
	const before = await read();
	const old = JSON.parse(before);
	assert.equal(Object.hasOwn(old, 'bridge_check'), false);
	assert.equal(verifyTraceFields(old).ok, true);
	const missing = Object.keys(checked).map(key => Object.fromEntries(Object.entries(checked).filter(([k]) => key !== k)));
	for (const invalid of [undefined, null, [], ...missing, { ...checked, result: 'allow' },
		{ ...checked, trigger_reason: 'always' }, { ...checked, checked: 1 }, { ...checked, causal_type_misjudged: 'false' },
		{ ...checked, causal_type: '  ' }, { ...checked, policy_version: 2 }, { ...checked, missing_intermediate: null },
		{ ...checked, extra: true }, { ...skipped, checked: true }, { ...checked, trigger_reason: 'skipped' },
		{ ...skipped, causal_type_misjudged: true }, { ...skipped, missing_intermediate: 'C' }]) {
		assert.equal(normalizeBridgeCheck(invalid), null);
		assert.equal(await appendTrace(storageDir, { bridge_check: invalid }), false);
		assert.deepEqual(verifyTraceFields({ ...old, bridge_check: invalid }).missing, ['bridge_check']);
	}
	assert.equal(await read(), before);
	assert.deepEqual(buildTrace(oldPayload), Object.fromEntries(Object.entries(old).filter(([k]) => !['t', 'kind'].includes(k))));
});

test('configured service writes directed endpoints and run references in the actual trace ledger', async t => {
	const { storageDir, read } = await testLedger(t);
	const valves = createRuntime({ storageDir });
	const context = { taskId: 'task', caseRef: 'case', checkId: 'check' };
	for (const [from_axis, to_axis] of [['A', 'B'], ['B', 'A']]) {
		assert.equal(await valves.recordBridgeCheck(checked, { ...context, from_axis, to_axis, source: 'spoof' }), true);
	}
	assert.equal(await valves.recordBridgeCheck(skipped, context), true);
	for (const bad of [{ from_axis: 'A' }, { to_axis: 'B' }, { from_axis: 'A', to_axis: 'A' }, { checkId: 42 }]) {
		assert.equal(await valves.recordBridgeCheck(checked, bad), false);
	}
	const rows = (await read()).trimEnd().split('\n').map(line => JSON.parse(line));
	assert.equal(rows.length, 3);
	assert.deepEqual(rows.map(row => [row.from_axis, row.to_axis]), [['A', 'B'], ['B', 'A'], [undefined, undefined]]);
	for (const [i, row] of rows.entries()) {
		assert.equal(row.source, 'causal_chain_integrity');
		assert.equal(row.kind, 'trace');
		assert.deepEqual(row.bridge_check, i === 2 ? skipped : checked);
		for (const [key, value] of Object.entries(context)) assert.equal(row[key], value);
	}
});
