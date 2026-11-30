/**
 * sweep: label staleness, move very old bundles out of the host's scan path,
 * and never delete. Runs against a temp skill root, with usage rows planted so
 * the aging windows are reached deterministically.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { apply } from '../server.js';

const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

function bundle(name, status) {
	return `---\nname: ${name}\ndescription: "当需要${name}时使用本技能"\nagent_created: true\nscope: global\nstatus: ${status}\n---\n\n# ${name}\n\n## 何时使用\n\n- 当需要${name}时使用本技能\n\n## 调用步骤\n\n1. 第一步。\n2. 第二步。\n\n## 验证方式\n\n- 回读结果。\n\n## 证据来源\n\n- [functions/x.md](file:///memory/functions/x.md)\n`;
}

async function fixture(t, { skills }) {
	const home = await mkdtemp(path.join(tmpdir(), 'skill-sweep-'));
	const root = path.join(home, 'memory');
	const skillRoot = path.join(home, 'skills');
	await mkdir(root, { recursive: true });
	await writeFile(path.join(root, 'MEMORY.md'), '# index\n');
	for (const [name, { status, lastDays, uses }] of Object.entries(skills)) {
		const dir = path.join(skillRoot, name);
		await mkdir(dir, { recursive: true });
		await writeFile(path.join(dir, 'SKILL.md'), bundle(name, status));
		if (uses > 0) {
			const rows = [];
			for (let i = 0; i < uses; i++) {
				rows.push(JSON.stringify({ href: `skills/${name}/SKILL.md`, kind: 'read', t: ago(lastDays) }));
			}
			await mkdir(path.join(root, '.usage'), { recursive: true });
			const month = new Date().toISOString().slice(0, 7);
			await writeFile(path.join(root, '.usage', `${month}.jsonl`), rows.join('\n') + '\n');
		}
	}
	const oldHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const tools = new Map();
	const noop = () => {};
	const ctx = {
		tools: { register(tool) { tools.set(tool.name, tool); return noop; } },
		systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
		on: () => noop, get: () => undefined, set() {}, emit() {},
		inject(_n, fn) { fn({ webServer: undefined, workspaceRegistry: undefined }); },
	};
	const dispose = apply(ctx, { memoryRoot: root, skillRoot, dshRoot: process.env.DSH_INSTALL_DIR || 'D:/dsh' });
	t.after(async () => {
		dispose?.();
		if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
		await rm(home, { recursive: true, force: true });
	});
	return { skillRoot, tool: tools.get('memory_skill') };
}

test('sweep marks a long-unused active skill stale and keeps it loadable', async (t) => {
	const f = await fixture(t, { skills: { ageing: { status: 'active', lastDays: 100, uses: 4 } } });
	const res = await f.tool.execute({ action: 'sweep' }, {});
	assert.equal(res.changes.find((c) => c.name === 'ageing')?.decision, 'stale');
	const body = await readFile(path.join(f.skillRoot, 'ageing', 'SKILL.md'), 'utf8');
	assert.match(body, /^status: stale$/m);
	assert.ok((await stat(path.join(f.skillRoot, 'ageing', 'SKILL.md'))).isFile(), 'a stale bundle stays on disk and loadable');
});

test('sweep archives a very old bundle by moving it out of the scan path', async (t) => {
	const f = await fixture(t, { skills: { ancient: { status: 'active', lastDays: 200, uses: 3 } } });
	const res = await f.tool.execute({ action: 'sweep' }, {});
	assert.equal(res.changes.find((c) => c.name === 'ancient')?.decision, 'archive');
	await assert.rejects(stat(path.join(f.skillRoot, 'ancient')), { code: 'ENOENT' });
	const moved = await readFile(path.join(f.skillRoot, '.archive', 'ancient', 'SKILL.md'), 'utf8');
	assert.match(moved, /^name: ancient$/m, 'the body is preserved, not deleted');
});

test('sweep never touches a skill that was never used, however old', async (t) => {
	const f = await fixture(t, { skills: { untouched: { status: 'active', lastDays: 999, uses: 0 } } });
	const res = await f.tool.execute({ action: 'sweep' }, {});
	assert.equal(res.changes.length, 0, 'zero uses is absence of evidence, not staleness');
	assert.match(await readFile(path.join(f.skillRoot, 'untouched', 'SKILL.md'), 'utf8'), /^status: active$/m);
});

test('sweep never touches a candidate', async (t) => {
	const f = await fixture(t, { skills: { draft: { status: 'candidate', lastDays: 999, uses: 5 } } });
	const res = await f.tool.execute({ action: 'sweep' }, {});
	assert.equal(res.changes.length, 0, 'a draft awaiting evidence is not neglected');
	assert.match(await readFile(path.join(f.skillRoot, 'draft', 'SKILL.md'), 'utf8'), /^status: candidate$/m);
});

test('dryRun reports the decision without writing or moving anything', async (t) => {
	const f = await fixture(t, { skills: { dry: { status: 'active', lastDays: 200, uses: 3 } } });
	const res = await f.tool.execute({ action: 'sweep', dryRun: true }, {});
	assert.equal(res.changes.find((c) => c.name === 'dry')?.applied, false);
	assert.match(await readFile(path.join(f.skillRoot, 'dry', 'SKILL.md'), 'utf8'), /^status: active$/m, 'dry run must not relabel');
});

test('a recently used skill is left alone', async (t) => {
	const f = await fixture(t, { skills: { fresh: { status: 'active', lastDays: 2, uses: 6 } } });
	const res = await f.tool.execute({ action: 'sweep' }, {});
	assert.equal(res.changes.length, 0);
});
