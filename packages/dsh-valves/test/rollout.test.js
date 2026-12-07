/** Test paused automatic promotion and unchanged blocking behavior. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRuntime } from '../index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { confirmNegativeRule, readNegativeRules, promoteStagedRules, matchNegativeRules, rulesPath } = await import('../src/store.js');
const { DEFAULT_THRESHOLDS } = await import('../src/thresholds.js');

const temp = () => mkdtempSync(join(tmpdir(), 'dsh-rollout-'));

test('a newly confirmed rule starts staged, and still BLOCKS', async () => {
	const dir = temp();
	try {
		const r = await confirmNegativeRule(dir, { id: 'r1', statement: '禁止删库', negative_type: 'forbidden_skill', keywords: ['删库'] }, { human: true });
		assert.equal(r.ok, true);
		const rules = await readNegativeRules(dir);
		assert.equal(rules[0].rollout, 'staged', '新规则从 staged 起步');
		assert.equal(rules[0].status, undefined, 'staged 不写进 status（status 是生命周期）');
		// 拦截力不打折：staged 规则照样命中。
		assert.deepEqual(matchNegativeRules(rules, '我要删库'), ['r1'], 'staged 规则必须照常拦截');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('skipStaging confirms straight to full', async () => {
	const dir = temp();
	try {
		await confirmNegativeRule(dir, { id: 'r2', statement: '禁止 rm -rf', negative_type: 'forbidden_skill', keywords: ['rm -rf'] }, { human: true, skipStaging: true });
		const rules = await readNegativeRules(dir);
		assert.equal(rules[0].rollout, 'full');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('promotion needs real hits; below the threshold nothing moves', () => {
	const rules = [{ id: 'r1', rollout: 'staged' }];
	const few = [{ ruleId: 'r1' }, { ruleId: 'r1' }];
	const { promoted, rules: after } = promoteStagedRules(rules, few, { stagedHits: 3 });
	assert.deepEqual(promoted, [], '未达阈值不转正');
	assert.equal(after[0].rollout, 'staged');
});

test('promotion remains paused even when hit counts exceed the threshold', () => {
	const rules = [{ id: 'r1', rollout: 'staged' }];
	const enough = Array.from({ length: 10 }, () => ({ ruleId: 'r1' }));
	const result = promoteStagedRules(rules, enough, { stagedHits: 3 });
	assert.deepEqual(result.promoted, []);
	assert.deepEqual(result.rules, rules);
	assert.equal(result.status, 'paused');
});

test('rules without a rollout field are untouched (old roots keep working)', () => {
	// Pre-IV-1 rules have no `rollout` at all — they are already fully trusted and
	// must never be demoted or rewritten by this mechanism.
	const old = [{ id: 'legacy' }, { id: 'legacy2', status: 'sunk' }];
	const triggers = Array.from({ length: 10 }, () => ({ ruleId: 'legacy' }));
	const { promoted, rules: after } = promoteStagedRules(old, triggers, { stagedHits: 3 });
	assert.deepEqual(promoted, []);
	assert.deepEqual(after, old, '旧规则逐字不变');
});

test('a sunk rule is never resurrected by promotion', () => {
	const rules = [{ id: 'r1', rollout: 'staged', status: 'sunk' }];
	const triggers = Array.from({ length: 10 }, () => ({ ruleId: 'r1' }));
	const { promoted, rules: after } = promoteStagedRules(rules, triggers, { stagedHits: 3 });
	assert.deepEqual(promoted, [], '沉底优先于转正');
	assert.equal(after[0].rollout, 'staged');
});

test('an unreadable trigger log promotes nothing (no evidence, no promotion)', () => {
	const rules = [{ id: 'r1', rollout: 'staged' }];
	const { promoted } = promoteStagedRules(rules, undefined, { stagedHits: 3 });
	assert.deepEqual(promoted, [], '读不到流水 ≠ 没命中，但更不能当命中');
});

test('threshold 0 disables rollout entirely', () => {
	const rules = [{ id: 'r1', rollout: 'staged' }];
	const { promoted } = promoteStagedRules(rules, [{ ruleId: 'r1' }], { stagedHits: 0 });
	assert.deepEqual(promoted, [], '0 = 关闭灰度');
});

test('both match entry points preserve rule bytes and block staged rules', async t => {
	const dir = temp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const rule = { id: 'r1', rollout: 'staged', keywords: ['block'] };
	await writeFile(rulesPath(dir), JSON.stringify({ rules: [rule] }));
	const before = await readFile(rulesPath(dir));
	const rt = createRuntime({ storageDir: dir, thresholds: { negativeRuleStagedHits: 1 } });
	for (let i = 0; i < 5; i++) {
		assert.deepEqual(await rt.matchNegative('block'), ['r1']);
		assert.deepEqual(await rt.matchNegativeDetails('block'), [rule]);
	}
	assert.deepEqual(await readFile(rulesPath(dir)), before);
	assert.equal((await rt.metrics()).automatic_promotion.status, 'paused');
});

test('concurrent matches cannot overwrite a newer rule-store snapshot', async t => {
	const dir = temp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const old = { id: 'r1', rollout: 'staged', keywords: ['block'] };
	await writeFile(rulesPath(dir), JSON.stringify({ rules: [old] }));
	const rt = createRuntime({ storageDir: dir, thresholds: { negativeRuleStagedHits: 1 } });
	const pending = Array.from({ length: 20 }, (_, i) => i % 2 ? rt.matchNegative('block') : rt.matchNegativeDetails('block'));
	const newer = { rules: [{ ...old, statement: 'new revision' }, { id: 'r2', keywords: ['other'] }] };
	await writeFile(rulesPath(dir), JSON.stringify(newer));
	await Promise.all(pending);
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.deepEqual(JSON.parse(await readFile(rulesPath(dir), 'utf8')), newer);
});

test('the default threshold is a real number (not silently off)', () => {
	assert.equal(typeof DEFAULT_THRESHOLDS.negativeRuleStagedHits, 'number');
	assert.ok(DEFAULT_THRESHOLDS.negativeRuleStagedHits > 0, '默认应开启灰度，而不是默默关掉');
});
