/** Quality diagnostics do not replace version-bound independent execution evidence. */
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

test('quality alone and caller notes cannot activate a candidate', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f);
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example', note: 'Verified execution' }), { code: 'verified_skill_execution_unavailable' });
	assert.deepEqual(await snapshot(f), before);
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

test('a resolvable source passes quality but still needs execution evidence', async (t) => {
	const f = await fixture(t);
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }), { code: 'verified_skill_execution_unavailable' });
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
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }), { code: 'verified_skill_execution_unavailable' });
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

for (const variant of ['none', 'reason', 'feedback']) {
	test(`active rewrite rejects ${variant} and preserves published bytes`, async (t) => {
		const f = await fixture(t, { status: 'active' });
		if (variant === 'feedback') {
			for (let i = 0; i < 3; i++) await f.tool.execute({ action: 'feedback', name: 'example', feedbackKind: 'drift', detail: 'Same reported problem', step: 1 });
		}
		const before = await snapshot(f);
		await assert.rejects(f.tool.execute({
			action: 'crystallize', name: 'example', summary: 'Revision', when: 'When needed',
			procedure: ['Read the input', 'Write the output'], verification: 'Read the output', sources: ['functions/example.md'],
			...(variant === 'reason' ? { changeReason: 'A caller claims this revision is necessary.' } : {}),
		}), { code: 'MEMORY_SKILL_ACTIVE_REWRITE_UNAVAILABLE' });
		assert.deepEqual(await snapshot(f), before);
	});
}

test('retire then rewrite cannot activate without version-bound evidence', async (t) => {
	const f = await fixture(t, { status: 'active' });
	await f.tool.execute({ action: 'retire', name: 'example' });
	assert.match(await readFile(f.bundle, 'utf8'), /^status: retired$/m);
	const rewrite = await f.tool.execute({ action: 'crystallize', name: 'example', summary: 'Revision', when: 'When needed', procedure: ['Read the input', 'Write the output'], verification: 'Read the output', sources: ['functions/example.md'] });
	assert.equal(rewrite.status, 'candidate');
	const before = await snapshot(f);
	assert.match(await readFile(f.bundle, 'utf8'), /^status: candidate$/m);
	await assert.rejects(f.tool.execute({ action: 'activate', name: 'example' }));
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
