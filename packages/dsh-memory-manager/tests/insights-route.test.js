/**
 * Panel route for agent insight notes (collide): list / read / retire.
 * Drives the real HTTP handler against a throwaway collide root so the real
 * SAG-wiki/collide directory is never touched.
 *
 * Contract pinned here:
 *  - only top-level .md files list; subdir (_deleted) and non-md are ignored;
 *  - ?name= cannot escape the root (../ or absolute-like rejected);
 *  - retire archives to _deleted/ (keeps evidence) instead of hard delete;
 *  - without a connection service the write route is 501, reads still work.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, stat } from 'node:fs/promises';

const { resolveDshRoot } = await import(new URL('../src/host.js', import.meta.url).href);
let installed = true;
try { resolveDshRoot(process.env.DSH_INSTALL_DIR); } catch { installed = false; }

const mod = await import(new URL('../server.js', import.meta.url).href);
const noop = () => {};

function makeInstance(conn) {
	let routeHandler = null;
	const ctx = {
		tools: { register: noop },
		on: noop,
		inject(names, fn) {
			fn({
				webServer: { register(route) { if (route.path === '/api/memory-org') routeHandler = route.handler; return noop; } },
				connection: conn,
				effect: (f) => f(),
			});
		},
		systemPrompt: { getSectionOrder: () => 2900, section: noop },
	};
	return { ctx, get handler() { return routeHandler; } };
}

async function call(handler, pathname, body) {
	const url = new URL(pathname, 'http://localhost');
	if (body === undefined) {
		const req = { url: url.pathname + url.search };
		let captured;
		await handler(req, { writeHead(s) { captured = { status: s }; }, end(b) { captured.body = b; } });
		return captured;
	}
	const payload = Buffer.from(JSON.stringify(body), 'utf8');
	const req = { method: 'POST', url: url.pathname + url.search, async *[Symbol.asyncIterator]() { yield payload; } };
	let captured;
	await handler(req, { writeHead(s) { captured = { status: s }; }, end(b) { captured.body = b; } });
	return captured;
}

test('insights routes: list, read-name guard, retire to _deleted, 501 without connection', { skip: !installed && 'host not installed' }, async () => {
	const collide = await mkdtemp(path.join(os.tmpdir(), 'dsh-insights-'));
	const allow = { requestRejection: () => undefined };
	const inst = makeInstance(allow);
	mod.apply(inst.ctx, { collideRoot: collide });
	assert.ok(inst.handler, 'route registered');

	await writeFile(path.join(collide, '两篇洞察之一.md'), '# 两篇洞察之一\n\n第一条真实碰撞。\n', 'utf8');
	await writeFile(path.join(collide, '另一篇.md'), '# 另一篇\n\n第二条。\n', 'utf8');
	await writeFile(path.join(collide, 'notes.txt'), 'ignore me', 'utf8');
	await mkdir(path.join(collide, '_deleted'), { recursive: true });
	await writeFile(path.join(collide, '_deleted', '旧的.md'), '# 旧的\n', 'utf8');

	const list = await call(inst.handler, '/api/memory-org/insights');
	assert.equal(list.status, 200);
	const listBody = JSON.parse(list.body)[0];
	assert.equal(listBody.available, true);
	assert.equal(listBody.root, path.resolve(collide));
	assert.deepEqual(listBody.items.map((x) => x.name).sort(), ['两篇洞察之一.md', '另一篇.md']);
	assert.equal(listBody.items.find((x) => x.name === '两篇洞察之一.md').title, '两篇洞察之一');
	// 全文随列表返回：展开是同步本地渲染，不再二次请求 /insight（避免加载占位态造成闪动）。
	assert.match(listBody.items.find((x) => x.name === '另一篇.md').text, /第二条/);
	assert.equal(listBody.items.find((x) => x.name === '另一篇.md').textTruncated, false);

	const escaped = await call(inst.handler, '/api/memory-org/insight?name=' + encodeURIComponent('../_deleted/旧的.md'));
	assert.equal(escaped.status, 400);
	const read = await call(inst.handler, '/api/memory-org/insight?name=' + encodeURIComponent('另一篇.md'));
	assert.equal(read.status, 200);
	assert.match(JSON.parse(read.body).text, /第二条/);

	const retired = await call(inst.handler, '/api/memory-org/insight-action', { name: '另一篇.md' });
	assert.equal(retired.status, 200);
	assert.equal(JSON.parse(retired.body).to, '_deleted/另一篇.md');
	assert.equal(await stat(path.join(collide, '_deleted', '另一篇.md')).then(() => true).catch(() => false), true, 'archived copy kept');

	const after = await call(inst.handler, '/api/memory-org/insights');
	assert.deepEqual(JSON.parse(after.body)[0].items.map((x) => x.name), ['两篇洞察之一.md']);

	const noConn = makeInstance(undefined);
	mod.apply(noConn.ctx, { collideRoot: collide });
	const blocked = await call(noConn.handler, '/api/memory-org/insight-action', { name: '两篇洞察之一.md' });
	assert.equal(blocked.status, 501, 'write route refused without a connection service');
	const stillRead = await call(noConn.handler, '/api/memory-org/insights');
	assert.equal(stillRead.status, 200, 'reads stay available with no connection');
});
