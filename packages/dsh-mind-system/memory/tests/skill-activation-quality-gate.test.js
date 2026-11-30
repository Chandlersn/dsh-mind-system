/**
 * Activation is a QUALITY gate, not a proof-of-execution gate.
 *
 * Why this changed (2026-11-30): the previous rule refused every promotion with
 * `verified_skill_execution_unavailable`, waiting for evidence that a skill
 * version ran in a task. This plugin cannot observe that, so the condition was
 * unsatisfiable: candidates could never go live and the learning loop was dead.
 * The gate now checks the authoring standard instead (skill-creator): the bundle
 * must be routable (trigger in description), followable (steps), verifiable and
 * cite resolvable evidence. Content quality is checked mechanically; callers'
 * notes and usage signals still cannot substitute for it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from '../server.js';

const GOOD_BODY = [
	'# 技能：example',
	'',
	'## 何时使用',
	'',
	'- 当需要示例流程时使用本技能',
	'',
	'## 调用步骤',
	'',
	'1. 读取输入文件。',
	'2. 写出结果文件。',
	'',
	'## 验证方式',
	'',
	'- 回读结果文件，确认两行都在。',
	'',
	'## 证据来源',
	'',
	'- [functions/example.md](file:///memory/functions/example.md)',
	'',
].join('\n');

function skillText({ status = 'candidate', owned = true, body = GOOD_BODY, description = '当需要示例流程时使用本技能：演示一个可照做的两步程序' } = {}) {
	return `---\nname: example\ndescription: "${description}"\nstatus: ${status}\nagent_created: ${owned}\nsources: [functions/example.md]\n---\n\n${body}`;
}

async function fixture(t, { status = 'candidate', owned = true, body, description } = {}) {
	const home = await mkdtemp(path.join(tmpdir(), 'skill-activation-quality-'));
	const root = path.join(home, 'memory'),
		skills = path.join(home, 'skills'),
		bundle = path.join(skills, 'example', 'SKILL.md');
	await mkdir(path.dirname(bundle), { recursive: true });
	await mkdir(root, { recursive: true });
	await writeFile(bundle, skillText({ status, owned, body, description }));
	await writeFile(path.join(root, 'MEMORY.md'), '# index\n');
	const oldHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const tools = new Map(),
		noop = () => {};
	const ctx = {
		tools: { register(tool) { tools.set(tool.name, tool); return noop; } },
		systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
		on: () => noop,
		get: () => undefined,
		set() {},
		emit() {},
		inject(_n, fn) { fn({ webServer: undefined, workspaceRegistry: undefined }); },
	};
	const dispose = apply(ctx, {
		memoryRoot: root,
		skillRoot: skills,
		dshRoot: process.env.DSH_INSTALL_DIR || 'D:/dsh',
	});
	t.after(async () => {
		dispose?.();
		if (oldHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = oldHome;
		assert.equal(path.dirname(home), path.resolve(tmpdir()));
		await rm(home, { recursive: true, force: true });
	});
	return { root, bundle, tool: tools.get('memory_skill') };
}

async function snapshot(f) {
	const data = {};
	for (const [key, file] of [
		['skill', f.bundle],
		['index', path.join(f.root, 'MEMORY.md')],
		['usage', path.join(f.root, '.usage.jsonl')],
		['ledger', path.join(f.root, '.write-ledger.jsonl')],
	]) {
		try {
			data[key] = await readFile(file, 'utf8');
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
			data[key] = null;
		}
	}
	try {
		data.shards = await readdir(path.join(f.root, '.usage'));
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		data.shards = [];
	}
	return data;
}

test('a candidate that meets the authoring standard activates', async (t) => {
	const f = await fixture(t);
	const result = await f.tool.execute({ action: 'activate', name: 'example' });
	assert.equal(result.status, 'active');
	assert.match(await readFile(f.bundle, 'utf8'), /^status: active$/m);
});

test('activation is recorded in the usage ledger as a lifecycle event', async (t) => {
	const f = await fixture(t);
	await f.tool.execute({ action: 'activate', name: 'example', note: '质量闸门通过' });
	// Usage rows go into the monthly shard (.usage/YYYY-MM.jsonl); the legacy
	// single file is only read for old roots, never appended to.
	const shardDir = path.join(f.root, '.usage');
	const shards = await readdir(shardDir).catch(() => []);
	let usage = '';
	for (const name of shards.filter((n) => n.endsWith('.jsonl'))) {
		usage += await readFile(path.join(shardDir, name), 'utf8').catch(() => '');
	}
	const rows = usage.split('\n').filter(Boolean).map((line) => JSON.parse(line));
	assert.ok(
		rows.some((row) => row.kind === 'lifecycle' && String(row.note ?? '').includes('activate')),
		`激活必须留痕：${usage}`,
	);
});

const FAILING = [
	['no-when', { body: GOOD_BODY.replace('## 何时使用', '## 别的') }],
	['steps-too-few', { body: GOOD_BODY.replace('1. 读取输入文件。\n2. 写出结果文件。', '1. 只做一步。') }],
	['no-verification', { body: GOOD_BODY.replace('## 验证方式', '## 别的') }],
	['no-sources', { body: GOOD_BODY.replace('## 证据来源', '## 别的') }],
	['description-too-long', { description: `${'当需要示例流程时使用本技能'.repeat(30)}` }],
	['description-no-trigger', { description: '演示一个可照做的两步程序' }],
];

for (const [code, override] of FAILING) {
	test(`quality gate refuses ${code} without touching disk`, async (t) => {
		const f = await fixture(t, override);
		const before = await snapshot(f);
		await assert.rejects(
			f.tool.execute({ action: 'activate', name: 'example' }),
			(error) => error.code === 'skill_quality_gate',
		);
		assert.deepEqual(await snapshot(f), before);
		assert.match(await readFile(f.bundle, 'utf8'), /^status: candidate$/m);
	});
}

test('the refusal names every failing check', async (t) => {
	const f = await fixture(t, { body: GOOD_BODY.replace('## 何时使用', '## 别的').replace('## 验证方式', '## 另一个') });
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }), (error) => {
		assert.equal(error.code, 'skill_quality_gate');
		assert.ok(error.failures.some((line) => line.startsWith('no-when')), error.failures.join('|'));
		assert.ok(error.failures.some((line) => line.startsWith('no-verification')), error.failures.join('|'));
		return true;
	});
});

test('caller signals and notes cannot substitute for quality', async (t) => {
	const f = await fixture(t, { body: GOOD_BODY.replace('## 调用步骤', '## 别的') });
	await writeFile(
		path.join(f.root, '.usage.jsonl'),
		JSON.stringify({ href: 'skills/example/SKILL.md', kind: 'positive', t: new Date().toISOString() }) + '\n',
	);
	const before = await snapshot(f);
	await assert.rejects(
		f.tool.execute({ action: 'activate', name: 'example', note: 'Verified execution on a task' }),
		(error) => error.code === 'skill_quality_gate',
	);
	assert.deepEqual(await snapshot(f), before);
});

test('already active and externally owned skills retain their existing boundaries', async (t) => {
	const active = await fixture(t, { status: 'active' });
	const beforeActive = await snapshot(active);
	await assert.rejects(active.tool.execute({ action: 'activate', name: 'example' }), /已是 active/);
	assert.deepEqual(await snapshot(active), beforeActive);
	const external = await fixture(t, { owned: false });
	const beforeExternal = await snapshot(external);
	await assert.rejects(external.tool.execute({ action: 'activate', name: 'example' }), /不是本插件结晶/);
	assert.deepEqual(await snapshot(external), beforeExternal);
});

test('listing and reading a candidate remain available', async (t) => {
	const f = await fixture(t);
	const list = await f.tool.execute({ action: 'list' });
	assert.ok(list.items.some((item) => item.name === 'example' && item.status === 'candidate'));
	const result = await f.tool.execute({ action: 'read', name: 'example' });
	assert.match(result.content, /^status: candidate$/m);
});

test('retiring an owned active skill remains available', async (t) => {
	const f = await fixture(t, { status: 'active' });
	const result = await f.tool.execute({ action: 'retire', name: 'example' });
	assert.equal(result.status, 'retired');
	assert.match(await readFile(f.bundle, 'utf8'), /^status: retired$/m);
});
