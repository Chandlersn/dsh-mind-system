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
	// The standard fixture cites functions/example.md; create it so "meets the
	// standard" really means every citation resolves. Tests that want a DANGLING
	// source remove it again (see the sources-missing case).
	await mkdir(path.join(root, 'functions'), { recursive: true });
	await writeFile(path.join(root, 'functions', 'example.md'), '# 证据\n', 'utf8');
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

test('a cited source that does not exist blocks promotion', async (t) => {
	const f = await fixture(t);
	// Remove the cited file: a citation nobody can open must block promotion.
	await rm(path.join(f.root, 'functions', 'example.md'));
	// The fixture cites functions/example.md, which was never created: that is
	// exactly the "looks like evidence, is not evidence" shape.
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }), (error) => {
		assert.equal(error.code, 'skill_quality_gate');
		assert.ok(error.failures.some((line) => line.startsWith('sources-missing')), error.failures.join('|'));
		return true;
	});
	assert.match(await readFile(f.bundle, 'utf8'), /^status: candidate$/m, 'the refused bundle is untouched');
});

test('creating the cited source lets the same bundle promote', async (t) => {
	const f = await fixture(t);
	const result = await f.tool.execute({ action: 'activate', name: 'example' });
	assert.equal(result.status, 'active', 'the gate is about resolvable evidence, not about refusing forever');
});

test('a source section naming no file is still refused', async (t) => {
	const f = await fixture(t, { body: GOOD_BODY.replace('- [functions/example.md](file:///memory/functions/example.md)', '- 见上文') });
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }), (error) => {
		// Either check is a correct refusal: text with no `.md` fails the earlier
		// presence check, text with a `.md` that matches nothing fails resolution.
		// What must NOT happen is a pass.
		assert.ok(
			error.failures.some((line) => line.startsWith('sources-unresolvable') || line.startsWith('no-sources')),
			error.failures.join('|'),
		);
		return true;
	});
});

test('a dangling relative link in the body blocks promotion', async (t) => {
	// The source section resolves, but the body points at a file that is not
	// there — the reader gets sent somewhere and stranded.
	const body = `${GOOD_BODY}\n参考 [不存在的笔记](functions/nowhere.md)。\n`;
	const f = await fixture(t, { body });
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }), (error) => {
		assert.equal(error.code, 'skill_quality_gate');
		assert.ok(error.failures.some((line) => line.startsWith('links-dangling')), error.failures.join('|'));
		return true;
	});
});

test('external URLs and anchors are not treated as dangling', async (t) => {
	const body = `${GOOD_BODY}\n见 [上游文档](https://example.com/x) 与 [本节](#调用步骤)。\n`;
	const f = await fixture(t, { body });
	const result = await f.tool.execute({ action: 'activate', name: 'example' });
	assert.equal(result.status, 'active', 'only relative memory links are checked');
});

test('feedback accumulates and turns into a revision hint through the real tool', async (t) => {
	const f = await fixture(t);
	// No hints before anything goes wrong.
	const before = await f.tool.execute({ action: 'candidates' }, {});
	assert.deepEqual(before.revisionHints, []);
	// Record the SAME complaint about the SAME step three times.
	for (let i = 0; i < 3; i++) {
		await f.tool.execute({ action: 'feedback', name: 'example', feedbackKind: 'ambiguous', step: 2, detail: '不知道要不要带项目参数' }, {});
	}
	const after = await f.tool.execute({ action: 'candidates' }, {});
	assert.equal(after.revisionHints.length, 1);
	assert.match(after.revisionHints[0].action, /第 2 步/);
});

test('feedback rejects an unknown kind or empty detail', async (t) => {
	const f = await fixture(t);
	await assert.rejects(f.tool.execute({ action: 'feedback', name: 'example', feedbackKind: 'vibes', detail: 'x' }, {}), /feedbackKind/);
	await assert.rejects(f.tool.execute({ action: 'feedback', name: 'example', feedbackKind: 'drift', detail: '' }, {}), /detail/);
});

test('feedback on a skill that does not exist is refused, not silently stored', async (t) => {
	const f = await fixture(t);
	await assert.rejects(f.tool.execute({ action: 'feedback', name: 'nope', feedbackKind: 'drift', detail: 'x' }, {}), /技能库里没有/);
});

test('rewriting a live skill without a basis demotes it instead of displacing it', async (t) => {
	// "有依才能出据": a proven version may only be replaced against something the
	// caller can point at. No changeReason and no accumulated feedback → the new
	// draft drops to candidate, and the validated bytes stay in .history/.
	const f = await fixture(t, { status: 'active' });
	const before = await readFile(f.bundle, 'utf8');
	const result = await f.tool.execute({
		action: 'crystallize', name: 'example', summary: '改版', when: '需要示例流程时',
		procedure: ['读取输入。', '写出结果。'], verification: '回读确认。', sources: ['functions/example.md'],
	}, {});
	assert.equal(result.status, 'candidate', 'an unbasis-ed rewrite must not stay live');
	assert.ok(result.warnings.some((w) => w.includes('缺少依据')), result.warnings.join('|'));
	// The superseded version is archived for comparison, not silently lost.
	const histDir = path.join(path.dirname(f.bundle), '.history');
	const hist = await readdir(histDir);
	assert.ok(hist.length >= 1, 'the superseded version is archived');
	const archived = await readFile(path.join(histDir, hist[0]), 'utf8');
	assert.equal(archived, before, 'the archive holds the PREVIOUS body byte-for-byte');
});

test('a stated basis lets the rewrite keep the live status', async (t) => {
	const f = await fixture(t, { status: 'active' });
	const result = await f.tool.execute({
		action: 'crystallize', name: 'example', summary: '改版', when: '需要示例流程时',
		procedure: ['读取输入。', '写出结果。'], verification: '回读确认。', sources: ['functions/example.md'],
		changeReason: '真实任务里连续两次卡在第二步，需要把命令写全。',
	}, {});
	assert.equal(result.status, 'active', 'a documented basis keeps the live version live');
});

test('the basis is recorded on the lifecycle event for later inspection', async (t) => {
	const f = await fixture(t, { status: 'active' });
	await f.tool.execute({
		action: 'crystallize', name: 'example', summary: '改版', when: '需要示例流程时',
		procedure: ['读取输入。', '写出结果。'], verification: '回读确认。', sources: ['functions/example.md'],
		changeReason: '真实任务里连续两次卡在第二步，需要把命令写全。',
	}, {});
	const dir = path.join(f.root, '.usage');
	const files = await readdir(dir).catch(() => []);
	let usage = '';
	for (const n of files.filter((x) => x.endsWith('.jsonl'))) usage += await readFile(path.join(dir, n), 'utf8').catch(() => '');
	const rows = usage.split('\n').filter(Boolean).map((line) => JSON.parse(line));
	const row = rows.find((r) => r.kind === 'lifecycle' && typeof r.changeReason === 'string');
	assert.ok(row, 'the lifecycle row carries the reason');
	assert.match(row.changeReason, /第二步/);
	assert.match(String(row.generation), /^[0-9a-f]{8}$/, 'the event is bound to the new content generation');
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
