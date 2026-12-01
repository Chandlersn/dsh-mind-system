/**
 * Panel view test: drives the client half without a browser.
 *
 * No React is installable on a Host-only machine (the Web app bundles its own),
 * so this test supplies a minimal React-compatible shim: createElement plus
 * static hooks. Components are then executed once and serialized to a tiny
 * markup string, which is enough to assert the panel's information
 * architecture, per-kind folding, index tables and in-panel links.
 *
 * `props.__apiFixtures` is the documented test seam that replaces fetch, and
 * `__internalsForTest` exposes the pure parsing/folding logic.
 */
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond, label) => {
	console.log(cond ? `  PASS ${label}` : `  FAIL ${label}`);
	if (!cond) failures++;
};

// --- minimal React shim -----------------------------------------------------
const FakeReact = {
	createElement(type, props, ...children) {
		const flat = children.length === 1 ? children[0] : children.length ? children : undefined;
		return { type, props: { ...(props ?? {}), children: flat } };
	},
	useState(init) {
		return [typeof init === 'function' ? init() : init, () => {}];
	},
	useEffect() {},
	useRef(value) {
		return { current: value };
	},
};

globalThis.window = { __ModuleLoader__: { load: (m) => (globalThis.__clientModule = m) } };
await import(new URL('./client.js', import.meta.url).href);
const mod = globalThis.__clientModule;
ok(Boolean(mod) && typeof mod.factory === 'function', 'client module registers a factory');

/**
 * 注册 id 必须等于「宿主会为哪个包校验 factories.has(id)」—— 不能写死。
 *
 * 同一份面板在合成包里服务 `dsh-mind-system` 这条客户端行，在独立包里服务
 * `dsh-memory-manager` 那条；聚合包那份的 id 由 scripts/build/rewrites.mjs 在构建时替换。
 * 写死任一个，都会在换一种装法后变成假绿或假红。
 *
 * 为什么取**最外层**那个声明：`memory/package.json` 和合成包根的 package.json
 * 都把本文件当 exports["./client"]。宿主按"被装载的那个包"建客户端行 ——
 * 合成包装的是根包、独立包装的是它自己，两种情况下根都是最外层那个。
 */
function expectedClientId() {
	const self = fileURLToPath(new URL('./client.js', import.meta.url));
	let found;
	let dir = dirname(self);
	for (;;) {
		const pkgFile = join(dir, 'package.json');
		if (existsSync(pkgFile)) {
			const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
			const target = pkg.exports?.['./client'];
			if (typeof target === 'string' && resolve(dir, target) === self) found = pkg.name;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	if (found === undefined) throw new Error('没有任何 package.json 把本文件当 exports["./client"]');
	return found;
}

const wantId = expectedClientId();
ok(mod?.id === wantId, `module id = ${mod?.id}（宿主该行期望 ${wantId}）`);

const instance = mod.factory((name) => (name === 'react' ? FakeReact : undefined));
const T = instance.__internalsForTest;

// --- slot registration ------------------------------------------------------
const registered = [];
const fakeCtx = {
	slots: {
		inject: (slot, fn) => fn(),
		register: (opts, component) => registered.push({ opts, component }),
	},
};
instance.apply(fakeCtx);
ok(registered.length === 2, `apply registers 2 slots (${registered.length})`);
ok(
	registered.some((r) => r.opts.name === 'sidebar.panellist' && r.opts.id === 'memory-panel'),
	'sidebar.panellist id = memory-panel',
);
ok(registered.some((r) => r.opts.name === 'main' && r.opts.key === 'memory-panel'), 'main panel key = memory-panel');
const MemoryPanel = registered.find((r) => r.opts.name === 'main').component;

// --- fixtures ---------------------------------------------------------------
const now = Date.now();
const iso = (minsAgo) => new Date(now - minsAgo * 60_000).toISOString();
const longBlock = (n) => Array.from({ length: 8 }, (_, i) => `- 第 ${n} 块的要点 ${i + 1}：${'细节说明'.repeat(48)}`).join('\n');
const fnText = [
	'# 功能域：alpha',
	'',
	'> 当前状态摘要：alpha 已稳定，等待上线验证。',
	'',
	'## [2026-09-01] 第一次迭代',
	'',
	longBlock(1),
	'',
	'## [2026-09-20] 第二次迭代',
	'',
	longBlock(2),
	'',
	'## [2026-10-10] 第三次迭代',
	'',
	longBlock(3),
	'',
	'## [2026-10-18补] 第四次迭代',
	'',
	longBlock(4),
	'',
	'相关：[beta.md](beta.md)',
].join('\n');
const indexText = [
	'# 记忆管理（索引 + 纪律）',
	'',
	'> 读取纪律：先查索引。',
	'',
	'## 功能模块索引（functions/）',
	'',
	'| 功能域 | 一句话状态 / 待验证 |',
	'|---|---|',
	'| [alpha](functions/alpha.md) | alpha 已稳定，等待上线验证。 |',
	'| [beta](functions/beta.md) | beta 的状态摘要。 |',
	'',
	'## 创新优化思想索引（insights/）',
	'',
	'| 思想主题 | 一句话内涵 / 解决的权衡 |',
	'|---|---|',
	'| [gamma](insights/gamma.md) | gamma 的思想内涵。（来源：[alpha.md](functions/alpha.md)） |',
	'| [可观测性先于修 bug](insights/可观测性先于修 bug.md) | 带空格的主题名也必须渲染成链接。 |',
	'',
	'## 技能台账（可复用操作程序）（skills/）',
	'',
	'| 技能 | 一句话用途 | 状态 |',
	'|---|---|---|',
	'| [分离延迟重启](skills/分离延迟重启.md) | 会话跑在宿主内时用分离进程延迟杀旧起新 | active |',
	'',
	// 道层与真实 MEMORY.md 同形：**引用块散文 + 内联链接**，不是 bullet 列表。
	// （此前 fixture 写成 bullet，掩盖了"散文块计数为 0"的真 bug。）
	'## 道层（`dao/`）',
	'',
	'> **当前 1 条**：[静默失效](dao/静默失效.md) —— 失败被伪装成成功，比失败本身更危险。',
	'> **判据在真实路径上**：[判据](dao/判据在真实路径上.md) —— 只在能被外部观测的地方下结论。',
	'',
	'## 能力台账 细节子目录（可用工具 / MCP / CLI）',
	'',
	'| 工具 | 一句话用途 |',
	'|---|---|',
	'| [sag-cli](capabilities/sag-cli.md) | 本地知识库检索与写入 |',
	'',
	'## 决策共识 / 规范（跨功能、约束级）',
	'',
	'- 索引行摘要只说「这是什么」，不写推导过程。',
	'',
	'## 环境常量（易忘）',
	'',
	'- 记忆根：`C:/x/memory`',
	'',
	'## 细节指针（跨功能的详细论证存放处）',
	'',
	'- ',
].join('\n');
const fixtures = {
	// 候选公理（2026-11-10 用户要求）：道层面板要能筛出待决策候选并给确认/删除按钮。
	'/api/memory-org/axiom-candidates?v=0': { data: { count: 2, candidates: [
		{ name: '测试候选甲', proposition: '判据要落在被测者控制不了的那一面。', source_count: 5, status: 'candidate', decision_needed: true, file: 'dao/_candidates/测试候选甲.md' },
		{ name: '测试候选乙', proposition: '凡信号都需要一条它无法伪造的退路。', source_count: 6, status: 'candidate', decision_needed: true, file: 'dao/_candidates/测试候选乙.md' },
	] }, loading: false, error: null },
	'/api/memory-org/overview?v=0': { data: [{ root: 'C:/x/memory', initialized: true, failCount: 0, warnCount: 1, results: [{ level: 'WARN', rule: 'TEMP', message: 'functions/beta.md 冷记忆' }], title: '全局记忆', path: 'C:/x/.dsh', counts: { functions: 2, insights: 1, dao: 0, capabilities: 0, skills: 1, daily: 4, archived: 1 }, env: { version: '5.26.0', canReload: true, hotReloadRunning: false, memoryRoot: 'C:/x/memory', skillRoot: 'C:/x/.dsh/skills', indexBytes: 6000, indexComfortBytes: 8000, indexHardBytes: 16000 } }], loading: false, error: null },
	'/api/memory-org/list?zone=functions&v=0': { data: { files: [{ name: 'alpha.md', bytes: fnText.length, mtime: iso(30) }, { name: 'beta.md', bytes: 900, mtime: iso(2000) }] }, loading: false, error: null },
	'/api/memory-org/list?zone=insights&v=0': { data: { files: [{ name: 'gamma.md', bytes: 500, mtime: iso(120) }] }, loading: false, error: null },
	'/api/memory-org/list?zone=dao&v=0': { data: { files: [] }, loading: false, error: null },
	// Agent 洞察面板：collide 列表（服务端解析 root，的一条数组）。
	'/api/memory-org/insights?v=0': { data: [{ root: 'D:/x/SAG-wiki/collide', available: true, items: [
		{ name: '测试输入不是生产输入.md', title: '测试输入不是生产输入', bytes: 2560, mtime: iso(10), preview: '夹具与生产输入的差异', text: '夹具与生产输入的差异\n\n这是随列表一次返回的全文，用于同步展开。' },
		{ name: '存在被当成了运行.md', title: '存在被当成了运行', bytes: 1390, mtime: iso(2000), preview: '存在被当成了运行', text: '存在被当成了运行\n\n第二篇全文。' },
	] }], loading: false, error: null },
	'/api/memory-org/list?zone=skills&v=0': { data: { files: [{ name: '分离延迟重启.md', bytes: 700, mtime: iso(60) }] }, loading: false, error: null },
	// Skill library payload — 5.20.0 storage scan: the host side lists what is
	// ON DISK (bundle dirs with their file trees); no registry fields, no
	// hostDegraded (a missing root just means no bundles there).
	// 5.24.0: ONE store — every row is a host bundle; the split is provenance
	// (agent_created ⇒ crystallized, else system), never storage.
	'/api/memory-org/skills?v=0': {
		data: {
			// activation is a backend fact: available=true makes activate usable.
			// The false/unknown variants are rendered by overriding this fixture.
			activation: { available: true, reason: '', detail: '' },
			memory: [
				{ name: 'detached-restart', description: '会话跑在宿主内时用分离进程延迟重启', status: 'active', scope: 'global', scopeProject: '', kind: 'memory', tier: 'general', why: '通用：跨 3 个项目使用、参数改写率 5%', uses: 12, last: Date.now() - 86400000, reusedAfterRewrite: true, dir: 'C:/x/.dsh/skills/detached-restart', files: [{ rel: '', name: 'SKILL.md', bytes: 4056 }, { rel: 'scripts/restart-relay.mjs', name: 'restart-relay.mjs', bytes: 5127 }] },
				{ name: 'draft-skill', description: '一个还没转正的候选', status: 'candidate', scope: 'project', scopeProject: 'demo', kind: 'memory', tier: 'experiment', why: '候选：尚未通过质量闸门，使用次数不能替代批准', uses: 0, last: 0, dir: 'C:/x/.dsh/skills/draft-skill', files: [{ rel: '', name: 'SKILL.md', bytes: 300 }] },
			],
			host: [
				{ name: 'skill-creator', description: 'Guide for creating effective skills.', source: 'user-dsh', kind: 'host', dir: 'C:/x/.dsh/skills/skill-creator', files: [{ rel: '', name: 'SKILL.md', bytes: 17957 }, { rel: 'scripts/init_skill.py', name: 'init_skill.py', bytes: 11627 }, { rel: 'scripts/quick_validate.py', name: 'quick_validate.py', bytes: 2165 }] },
			],
		},
		loading: false,
		error: null,
	},
	'/api/memory-org/skill?name=skill-creator': { data: { name: 'skill-creator', kind: 'host', text: '---\nname: skill-creator\ndescription: Guide\n---\n\n# Skill Creator\n\n先看 provider 契约。', files: [{ rel: '', name: 'SKILL.md', bytes: 60 }, { rel: 'scripts/init_skill.py', name: 'init_skill.py', bytes: 11627 }, { rel: 'scripts/quick_validate.py', name: 'quick_validate.py', bytes: 2165 }] }, loading: false, error: null },
	'/api/memory-org/skill?name=detached-restart': { data: { name: 'detached-restart', kind: 'memory', status: 'active', scope: 'global', text: '---\nname: detached-restart\nstatus: active\nagent_created: true\n---\n\n# Detached Restart\n\n## Procedure\n\n1. 锁真 PID\n2. 触发继电器', files: [{ rel: '', name: 'SKILL.md', bytes: 4056 }, { rel: 'scripts/restart-relay.mjs', name: 'restart-relay.mjs', bytes: 5127 }] }, loading: false, error: null },
	'/api/memory-org/skillfile?name=skill-creator&file=scripts%2Fquick_validate.py': { data: { name: 'skill-creator', file: 'scripts/quick_validate.py', text: '#!/usr/bin/env python3\nimport sys\n' }, loading: false, error: null },
	'/api/memory-org/skillfile?name=detached-restart&file=scripts%2Frestart-relay.mjs': { data: { name: 'detached-restart', file: 'scripts/restart-relay.mjs', text: 'import { spawn } from "node:child_process";\n' }, loading: false, error: null },
	// 月/周折叠方案（2026-11）：daily 列表带 archive 月归档数组（形状对齐
	// server.js /list?zone=daily 的两布局兼容契约），并加第 3 个日文件让
	// 周子组能被断言（2026-10-05 属 W41，2026-10-18 属 W42，同月跨两周）。
	'/api/memory-org/list?zone=daily&v=0': { data: { files: [{ name: '2026-10-18.md', bytes: 400, mtime: iso(5) }, { name: '2026-10-05.md', bytes: 300, mtime: iso(12_000) }, { name: '2026-09-30.md', bytes: 800, mtime: iso(18_000) }], archive: [{ name: '2026-09.md', bytes: 2500, mtime: iso(18_100) }] }, loading: false, error: null },
	'/api/memory-org/file?zone=daily&name=2026-09.md': { data: { name: '2026-09.md', text: '# 周 2026-W40（09-28 ~ 10-04）\n\n### [2026-09-30]\n\n- 归档月里的一天' }, loading: false, error: null },
	'/api/memory-org/file?name=MEMORY.md&v=0': { data: { name: 'MEMORY.md', text: indexText }, loading: false, error: null },
	'/api/memory-org/file?zone=functions&name=alpha.md': { data: { name: 'alpha.md', text: fnText }, loading: false, error: null },
	'/api/memory-org/file?zone=insights&name=gamma.md': { data: { name: 'gamma.md', text: '> 性质：可重套的原则。\n\n## 核心原则\n\n- 原则本体。\n\n## 思想演进\n\n- 2026-10-18 首次沉淀。\n\n## 适用面（超出来源功能的部分）\n\n- 适用面正文。\n\n## 待观察\n\n- 待观察正文。' }, loading: false, error: null },
	'/api/memory-org/file?zone=daily&name=2026-10-18.md': { data: { name: '2026-10-18.md', text: '## 今日线索\n\n- 功能：alpha → [functions/alpha.md](functions/alpha.md)（✅ 2026-10-19 已解决 → [functions/alpha.md](functions/alpha.md)）\n\n## 今日待观察\n\n- 待验证项' }, loading: false, error: null },
	// Shapes below mirror the live API byte for byte (see the contract block in
	// api-test.mjs): overview carries `results`, search hits carry `snippet` +
	// `heading`. Fixtures that invent field names hide exactly the mismatch a user
	// sees as "the panel and the system don't agree".
	'/api/memory-org/search?q=%E5%86%B7%E8%AE%B0%E5%BF%86': { data: { hits: [{ zone: 'functions', name: 'beta.md', line: 3, heading: '今日待观察', snippet: '…冷记忆相关命中…' }] }, loading: false, error: null },
	// 收件箱（2026-10-26）：形状对齐 /inbox 路由 —— counts 三个状态 + items。
	// from 是"谁报的"，code 是问题代号，times 是重复次数（去重合并后 >1）。
	'/api/memory-org/inbox?v=0': {
		data: {
			path: 'C:/x/.dsh/storages/memory-inbox.json',
			counts: { open: 1, acknowledged: 1, resolved: 1 },
			total: 3,
			items: [
				{ fingerprint: 'aaa11111', from: 'dsh-clis', code: 'memory.R14', severity: 'warn', message: '迭代块超长未蒸馏', hint: '在写入时限制篇幅', status: 'open', times: 2, receivedAt: iso(600), lastSeenAt: iso(60) },
				{ fingerprint: 'bbb22222', from: 'agent', code: 'clis.service-missing', severity: 'error', message: '反馈服务不可用', status: 'acknowledged', times: 1, receivedAt: iso(1200), lastSeenAt: iso(300) },
				{ fingerprint: 'ccc33333', from: 'dsh-clis', code: 'memory.R3', severity: 'warn', message: '头部摘要过期', status: 'resolved', times: 1, receivedAt: iso(3000), lastSeenAt: iso(2000) },
			],
		},
		loading: false,
		error: null,
	},
};

// --- tiny renderer ----------------------------------------------------------
function serialize(node) {
	if (node === null || node === undefined || node === false || node === true) return '';
	if (typeof node === 'string') return node;
	if (typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(serialize).join('');
	const { type, props } = node;
	if (typeof type === 'function') {
		if (!type.name) return '';
		return serialize(type(props ?? {}));
	}
	// The component-local <style> sheet would otherwise pollute substring counts.
	if (type === 'style') return '<style/>';
	const attrs = [];
	if (props?.className) attrs.push(`class="${props.className}"`);
	if (props?.['data-dmo']) attrs.push(`data-dmo="${props['data-dmo']}"`);
	if (props?.title) attrs.push(`title="${String(props.title).slice(0, 40)}"`);
	if (props?.placeholder) attrs.push(`placeholder="${props.placeholder}"`);
	// ACCESSIBILITY / AFFORDANCE attributes. `role` is how the diagram says "this
	// node is a button"; without it here, a test cannot tell a navigable node from
	// a decorative one — which is exactly the class of bug that produced the blank
	// page on click (2026-11-16).
	if (props?.role) attrs.push(`role="${props.role}"`);
	if (props?.tabIndex !== undefined) attrs.push(`tabindex="${props.tabIndex}"`);
	// SVG geometry/stroke attributes: the architecture diagram is a real <svg>
	// drawing, so the test must see its edges and arrowheads (an assertion that
	// silently sees none of them would pass on an empty canvas).
	for (const k of ['x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'viewBox', 'd', 'fill', 'stroke',
		'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'fill-rule', 'cx', 'cy', 'r', 'rx', 'points',
		'marker-end', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'textAnchor', 'dx', 'dy']) {
		const v = props?.[k];
		if (v === undefined || v === null) continue;
		attrs.push(`${k}="${v}"`);
	}
	// React spells SVG attrs camelCase (markerEnd / textAnchor); the serializer has
	// to emit the DOM spelling so an assertion about arrowheads can see them.
	if (props?.markerEnd) attrs.push(`marker-end="${props.markerEnd}"`);
	if (props?.textAnchor) attrs.push(`text-anchor="${props.textAnchor}"`);
	if (typeof props?.onClick === 'function') attrs.push('clickable');
	const inner = serialize(props?.children);
	return `<${type}${attrs.length ? ` ${attrs.join(' ')}` : ''}>${inner}</${type}>`;
}

const render = (initialView) => serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: fixtures, initialView }));
const count = (s, needle) => s.split(needle).length - 1;

// Expand the actual component tree so assertions can invoke the registered
// callbacks, not merely check that buttons happen to be present in markup.
function elements(node) {
	if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return [];
	if (Array.isArray(node)) return node.flatMap(elements);
	if (typeof node.type === 'function') return elements(node.type(node.props ?? {}));
	return [node, ...elements(node.props?.children)];
}
// Slot numbers of the panel's hooks, by name. panelWithState injects state by
// CALL ORDER, so every assertion that overrides state must say WHICH hook it
// means; a bare number is a promise that the order never changes, and it did.
const HOOKS = { view: 0, diagnosticsOpen: 1, sort: 2, filter: 3, tierFilter: 4, query: 5, live: 6, searchZone: 7, inboxFilter: 8 };
function panelWithState(initialView, fixtureMap, overrides = {}) {
	let index = 0;
	const changes = [];
	const react = { ...FakeReact, useState(init) {
		const slot = index++;
		return [Object.prototype.hasOwnProperty.call(overrides, slot) ? overrides[slot] : (typeof init === 'function' ? init() : init), (value) => changes.push({ slot, value })];
	} };
	const panelInstance = mod.factory((name) => name === 'react' ? react : undefined);
	const registrations = [];
	panelInstance.apply({ slots: { inject: (_slot, fn) => fn(), register: (opts, component) => registrations.push({ opts, component }) } });
	const Panel = registrations.find((entry) => entry.opts.name === 'main').component;
	return { nodes: elements(Panel({ initialView, __apiFixtures: fixtureMap })), changes };
}
const textOf = (node) => serialize(node?.props?.children);
const clickByText = (nodes, text) => nodes.find((node) => node.type === 'button' && textOf(node) === text);
{
	const overview = panelWithState({ kind: 'arch' }, fixtures);
	overview.nodes.find(node => node.type === 'button' && textOf(node).includes('执行运行时'))?.props.onClick();
	const runtimeView = overview.changes.find(change => change.value?.kind === 'runtime')?.value;
	ok(Boolean(runtimeView), 'runtime tab navigates to the runtime page');
	const runtime = panelWithState(runtimeView, fixtures);
	clickByText(runtime.nodes, 'Jev 设置')?.props.onClick();
	const settingsView = runtime.changes.find(change => change.value?.kind === 'jev-settings')?.value;
	ok(Boolean(settingsView), 'runtime settings button navigates to Jev settings');
	const page = panelWithState(settingsView, { ...fixtures, '/api/execution-runtime/jev-settings?v=0': { data: { revision: 'one', enabled: false, endpoint: '', model: '', hasKey: true } } });
	for (const state of [{ loading: true }, { error: 'HTTP 404' }, { error: 'HTTP 403' }]) {
		const pending = panelWithState(settingsView, { ...fixtures, '/api/execution-runtime/jev-settings?v=0': state });
		ok(['endpoint', 'model', 'apiKey'].every(name => pending.nodes.some(node => node.type === 'input' && node.props.name === name && !node.props.disabled)), 'Jev fields remain editable before configuration loads');
		ok(clickByText(pending.nodes, '保存设置')?.props.disabled === true, 'saving requires a loaded settings revision');
	}
	const secret = page.nodes.find(node => node.props?.name === 'apiKey');
	ok(secret?.props.type === 'password' && !secret.props.defaultValue && !secret.props.value, 'stored key is never prefilled');
	const prior = globalThis.fetch;
	let sent;
	globalThis.fetch = async (url, options) => { sent = { url, ...options }; return Response.json({ saved: true }); };
	try {
		const fields = { enabled: { checked: true }, endpoint: { value: 'https://example.invalid/' }, model: { value: 'fixture' }, apiKey: { value: 'fixture-value' } };
		await page.nodes.find(node => node.type === 'form').props.onSubmit({ preventDefault() {}, currentTarget: { elements: fields } });
		ok(sent.url === '/api/execution-runtime/jev-settings' && sent.method === 'POST' && JSON.parse(sent.body).apiKey === 'fixture-value' && fields.apiKey.value === '', 'form submits the entered key in the request body and clears its input');
	} finally { globalThis.fetch = prior; }
}
// --- 候选公理层（2026-11-10 用户要求）----------------------------------------
// 用户在道层要求：候选筛选标签 + 确认/删除按钮。候选**未生效**，
// 所以必须与正式道分开呈现，否则分不清哪些已在参与判断。
{
	const daoActive = render({ kind: 'zone', zone: 'dao' });
	ok(count(daoActive, 'data-dmo="dao-cand-tab"') === 1, '道层有候选筛选标签');
	ok(daoActive.includes('候选 2'), `候选标签带待决策数量（应显示 候选 2）`);
	ok(!daoActive.includes('data-dmo="dao-confirm"'), '正式道视图里不出现候选操作按钮（两者不混）');

	// 切到候选视图：真实组件把 daoView 作为 props 传入；这里直接渲染 ZoneList
	// 的受控形态，验证候选行与三个动作按钮都在。
	const ZL = T.ZoneList;
	if (ZL) {
		const candView = serialize(FakeReact.createElement(ZL, {
			zone: 'dao', rows: [], sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
			onOpen: () => {}, daoView: 'candidates', setDaoView: () => {},
			candidates: fixtures['/api/memory-org/axiom-candidates?v=0'].data.candidates,
			candidateAction: () => {}, candBusy: '', actMsg: '',
		}));
		ok(candView.includes('测试候选甲') && candView.includes('测试候选乙'), '候选视图列出全部候选');
		ok(candView.includes('5 条法') && candView.includes('6 条法'), '每条候选标出来源法数量');
		ok(candView.includes('判据要落在被测者控制不了的那一面'), '候选命题完整呈现');
		ok(count(candView, 'data-dmo="dao-confirm"') === 2, `每个候选都有确认按钮（${count(candView, 'data-dmo="dao-confirm"')}）`);
		ok(count(candView, 'data-dmo="dao-reject"') === 2, `每个候选都有否决按钮（${count(candView, 'data-dmo="dao-reject"')}）`);
		ok(count(candView, 'data-dmo="dao-delete"') === 2, `每个候选都有删除按钮（${count(candView, 'data-dmo="dao-delete"')}）`);
		// 正式道的删除按钮（2026-11-10 用户要求：道里面也要增加删除按钮）。
		// 关键结构：行本身是 <button>，删除按钮必须放在行外面——button 不能嵌 button。
		const daoRows = serialize(FakeReact.createElement(ZL, {
			zone: 'dao', rows: [{ name: '真道甲.md', bytes: 100, mtime: Date.now() }], sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
			onOpen: () => {}, daoView: 'active', setDaoView: () => {}, candidates: [], candidateAction: () => {}, candBusy: '', actMsg: '',
			onDeleteDao: () => {},
		}));
		ok(daoRows.includes('data-dmo="row"'), '正式道行本身可点开');
		ok(count(daoRows, 'data-dmo="dao-del"') === 1, `正式道有删除按钮（${count(daoRows, 'data-dmo="dao-del"')}）`);
		const fnRows = serialize(FakeReact.createElement(ZL, {
			zone: 'functions', rows: [{ name: 'x.md', bytes: 10, mtime: Date.now() }], sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
			onOpen: () => {}, daoView: 'active', setDaoView: () => {}, candidates: [], candidateAction: () => {}, candBusy: '', actMsg: '',
			onDeleteDao: () => {},
		}));
		ok(count(fnRows, 'data-dmo="dao-del"') === 0, '非道层不出现道删除按钮');
	} else {
		ok(false, 'ZoneList 需要经 __internalsForTest 暴露（候选视图无法验证）');
	}
}

// Candidate interaction, filtering and mutually exclusive empty/error states.
{
	const base = { zone: 'dao', rows: [], sort: 'time', setSort() {}, filter: '', setFilter() {}, onOpen() {}, daoView: 'candidates', setDaoView() {}, candidates: fixtures['/api/memory-org/axiom-candidates?v=0'].data.candidates, candidateAction() {}, candBusy: '', actMsg: '', onRetry() {} };
	const opened = [];
	const candidateNodes = elements(FakeReact.createElement(T.ZoneList, { ...base, onOpenCandidate: (name) => opened.push(name) }));
	const openButtons = candidateNodes.filter((node) => node.type === 'button' && textOf(node) === '查看正文');
	if (openButtons[1]?.props?.onClick) openButtons[1].props.onClick();
	ok(opened.length === 1 && opened[0] === '测试候选乙', 'candidate body button opens the selected candidate');
	const filtered = serialize(FakeReact.createElement(T.ZoneList, { ...base, filter: '被测者' }));
	ok(filtered.includes('测试候选甲') && !filtered.includes('测试候选乙') && filtered.includes('1 项'), 'candidate filter searches proposition and updates displayed count');
	const noMatch = serialize(FakeReact.createElement(T.ZoneList, { ...base, filter: '不存在' }));
	ok(noMatch.includes('没有匹配的候选') && !noMatch.includes('道区还没有文件') && !noMatch.includes('没有待决策的候选公理'), 'candidate no-match shows only its own empty state');
	const none = serialize(FakeReact.createElement(T.ZoneList, { ...base, candidates: [] }));
	ok(none.includes('没有待决策的候选公理') && !none.includes('道区还没有文件'), 'empty candidates are not mistaken for an empty active dao list');
	const err = serialize(FakeReact.createElement(T.ZoneList, { ...base, candidates: [], candidateState: { error: '候选断网', loading: false, data: null } }));
	ok(err.includes('候选读取失败') && err.includes('候选断网') && !err.includes('没有待决策的候选公理'), 'candidate list error is visible and not presented as empty');
}
{
	const candidateName = '测试候选甲';
	const candidateUrl = `/api/memory-org/axiom-candidates?name=${encodeURIComponent(candidateName)}&v=0`;
	const detailFixtures = { ...fixtures, [candidateUrl]: { data: { name: candidateName, text: '# 候选标题\n\n## 依据展开\n\n独有的候选正文。' }, loading: false, error: null } };
	const detail = serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: detailFixtures, initialView: { kind: 'candidate', name: candidateName } }));
	ok(detail.includes('独有的候选正文') && detail.includes('依据展开'), 'candidate detail renders body returned by the candidate API');
	const errorFixtures = { ...fixtures, '/api/memory-org/list?zone=functions&v=0': { data: null, loading: false, error: '分区断网' } };
	const view = serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: errorFixtures, initialView: { kind: 'zone', zone: 'functions' } }));
	ok(view.includes('读取分区失败') && view.includes('分区断网') && !view.includes('功能区还没有文件'), 'zone list errors are visible rather than reported as empty');
	const inboxFixtures = { ...fixtures, '/api/memory-org/inbox?v=0': { data: null, loading: false, error: '收件箱断网' } };
	const inbox = serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: inboxFixtures, initialView: { kind: 'inbox' } }));
	ok(inbox.includes('收件箱断网') && !inbox.includes('暂无问题'), 'inbox errors remain visible instead of claiming an empty inbox');
	// Agent 洞察页：打开「洞察」后渲染 collide 列表与移除按钮，不把错误当空列表。
	const insView = serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: fixtures, initialView: { kind: 'insights' } }));
	ok(insView.includes('Agent 洞察') && insView.includes('测试输入不是生产输入') && insView.includes('存在被当成了运行'), 'insights pane lists collide notes');
	ok(insView.includes('移除') && insView.includes('归档到 _deleted/'), 'insights pane shows retire control and archive note');
	const insErrFixtures = { ...fixtures, '/api/memory-org/insights?v=0': { data: null, loading: false, error: '洞察断网' } };
	const insErr = serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: insErrFixtures, initialView: { kind: 'insights' } }));
	ok(insErr.includes('洞察断网') && !insErr.includes('还没有洞察笔记'), 'insights errors stay visible instead of claiming no notes');
	// 空列表曾经崩溃：rows 的空分支是单个元素对象，被 `...rows` 展开时抛
	// "object is not iterable"。用零条 fixture 钉住它必须渲染为空提示。
	const insEmptyFixtures = { ...fixtures, '/api/memory-org/insights?v=0': { data: [{ root: 'D:/x/collide', available: true, items: [] }], loading: false, error: null } };
	let insEmpty = null;
	try {
		insEmpty = serialize(FakeReact.createElement(MemoryPanel, { __apiFixtures: insEmptyFixtures, initialView: { kind: 'insights' } }));
	} catch (e) {
		insEmpty = `THREW: ${e?.message ?? e}`;
	}
	ok(insEmpty.includes('还没有洞察笔记') && !insEmpty.includes('THREW'), 'empty insights list renders without crashing');
}

// Weekly evidence is rendered from the overview payload without inferring a cycle.
{
	const arch = (cycleCoverage, runtimeSnapshot, patrolDelivery) => serialize(FakeReact.createElement(MemoryPanel, {
		__apiFixtures: { ...fixtures, '/api/memory-org/overview?v=0': { data: [{ ...fixtures['/api/memory-org/overview?v=0'].data[0], cycleCoverage, runtimeSnapshot, patrolDelivery }], loading: false, error: null } },
		initialView: { kind: 'arch' },
	}));
	for (const [state, label] of [
		['starting', '正在启动'], ['unavailable', '投递服务不可用'], ['unknown', '未知：数据缺失或无法读取'],
		['unsupported_report', '报告格式不受支持'], ['no_candidates', '没有待投递的候选'],
		['delivered', '已写入收件箱，不代表已读或已确认'], ['retrying', '投递失败，正在重试'],
	]) {
		const rendered = arch({ status: 'unavailable' }, undefined, { status: state, reason: 'reason-code', error: 'delivery-error', reportId: 'report-123' });
		const delivery = rendered.slice(rendered.indexOf('data-dmo="patrol-delivery"'), rendered.indexOf('周检时间：'));
		ok([label, 'reason-code', 'delivery-error', 'report-123'].every((text) => delivery.includes(text)), `patrol delivery ${state} and details are rendered`);
	}
	for (const delivery of [undefined, null, {}, { status: 'future_state' }]) {
		ok(arch({ status: 'missing' }, undefined, delivery).includes('未知：数据缺失或无法读取'), 'missing or unrecognized patrol delivery remains unknown');
	}
	ok(arch({ status: 'unavailable' }).includes('周检服务不可用'), 'unavailable weekly service is visible');
	ok(arch({ status: 'unknown' }).includes('覆盖报告状态未知或无法读取'), 'unknown weekly report is visible');
	const missing = arch({ status: 'missing', at: '2026-11-19T00:00:00Z', ok: false });
	ok(missing.includes('最近一次周检没有覆盖报告') && missing.includes('周检失败') && missing.includes('2026-11-19T00:00:00Z'), 'missing report retains failed weekly result and timestamp');
	const available = arch({ status: 'available', at: '2026-11-19T00:00:00Z', ok: false, report: {
		micro_execution: { schedule_delivery: { status: 'unknown', reason: 'no_delivery_source_connected' }, outcome: { status: 'error', reason: 'EACCES' } },
		memory: { distillation: { status: 'unknown', reason: 'generic_tracked_write_does_not_identify_distillation', tracked_function_write_observed: true }, index: { status: 'observed', scope: 'index_file_only' }, recall: { status: 'incomplete', observed: true, reason: 'invalid_records' } },
		governance: { decisions: { status: 'observed' } },
		cross_step_correlation: { status: 'unknown', reason: 'no_shared_cycle_identity_established', note: 'Individual observations do not establish a cycle.' },
	} });
	ok(['定时投递', '执行结果', '记忆蒸馏', '记忆索引', '记忆召回', '治理决策', '跨步骤关联'].every((s) => available.includes(s)), 'available report renders all evidence stages');
	ok(['no_delivery_source_connected', 'EACCES', 'generic_tracked_write_does_not_identify_distillation', 'index_file_only', 'invalid_records', 'no_shared_cycle_identity_established'].every((s) => available.includes(s)), 'report retains reasons, scope and errors');
	ok(available.includes('周检失败') && available.includes('已观察到历史证据') && available.includes('单项证据不证明同一工作完成闭环') && available.includes('受追踪的功能域写入：是'), 'observations and tracked writes do not claim cycle proof');
	ok(arch({ status: 'available', report: {} }).includes('状态：未知'), 'missing evidence fields remain unknown');
	// 2026-11-24 (boss): the architecture page shows NO runtime snapshot —
	// neither the live one nor the one stored inside the weekly report. Keep
	// these as negative regressions (task/attempt/timestamp/truncation ids must
	// stay absent) while proving loop evidence and weekly status remain visible.
	const snapshot = (runtime_snapshot) => arch({ status: 'available', report: { micro_execution: { runtime_snapshot } } });
	const loopAndWeekly = (html) => html.includes('data-dmo="cycle-coverage"')
		&& html.includes('data-dmo="cycle-loop-verdict"') && html.includes('闭环未验证')
		&& html.includes('周检时间：') && html.includes('定时投递')
		&& html.includes('记忆召回') && html.includes('跨步骤关联');
	const ready = snapshot({ state: 'ready', runs: [{ taskId: 'task-one', status: 'running', reason: 'waiting', createdAt: 'created-time', updatedAt: 'updated-time', unresolved: { count: 2, first: { attemptId: 'attempt-one', status: 'pending' } }, registered: true }], truncated: true, registeredTasks: { taskIds: ['task-one', 'task-two'], truncated: false } });
	ok(!ready.includes('data-dmo="runtime-snapshot"') && !['task-one', 'task-two', 'attempt-one', 'created-time', 'updated-time', 'waiting', 'pending', '运行记录截断', '已注册任务截断'].some((s) => ready.includes(s)) && loopAndWeekly(ready), 'runtime snapshot task evidence is not rendered; loop evidence and weekly status remain');
	const numericTime = snapshot({ state: 'ready', runs: [{ taskId: 'dated', createdAt: 0, updatedAt: 1000 }], truncated: false, registeredTasks: { taskIds: [], truncated: false } });
	ok(!numericTime.includes('dated') && !numericTime.includes('1970-01-01T00:00:00.000Z') && loopAndWeekly(numericTime), 'runtime snapshot timestamps are not rendered on the architecture page');
	const empty = snapshot({ state: 'ready', runs: [], truncated: false, registeredTasks: { taskIds: [], truncated: false } });
	ok(!empty.includes('快照中无运行记录') && !empty.includes('已注册任务：快照中无') && !empty.includes('任务已完成') && loopAndWeekly(empty), 'empty runtime snapshot leaves no card and infers no completion');
	const unavailable = snapshot({ state: 'unavailable' });
	ok(!unavailable.includes('状态：不可用') && !unavailable.includes('状态：已禁用') && !unavailable.includes('状态：读取错误') && loopAndWeekly(unavailable), 'runtime snapshot state labels are not rendered on the architecture page');
	const partial = snapshot({ state: 'partial', runs: [{ taskId: 'partial-task', unresolved: { count: 0, first: null }, registered: false }], truncated: false, registeredTasks: { taskIds: [], truncated: true } });
	ok(!partial.includes('partial-task') && !partial.includes('已注册任务截断：已截断') && !partial.includes('任务已完成') && loopAndWeekly(partial), 'partial snapshot identifiers stay hidden without inferring completion');
	const bounded = snapshot({ state: 'ready', runs: Array.from({ length: 51 }, (_, i) => ({ taskId: `run-${i}` })), truncated: false, registeredTasks: { taskIds: Array.from({ length: 51 }, (_, i) => `registered-${i}`), truncated: false } });
	ok(!bounded.includes('run-50') && !bounded.includes('registered-50') && !bounded.includes('运行记录截断') && !bounded.includes('已注册任务截断') && loopAndWeekly(bounded), 'no runtime task list renders, so no truncation label appears');
	const weekly = { status: 'available', at: 'weekly-date', report: { micro_execution: { runtime_snapshot: { state: 'unavailable', runs: [{ taskId: 'weekly-task' }] } } } };
	const noCurrent = arch(weekly);
	ok(!noCurrent.includes('data-dmo="current-runtime"') && !noCurrent.includes('当前运行时快照'), 'architecture page no longer renders a current runtime snapshot card');
	const withCurrent = arch(weekly, { state: 'ready', runs: [{ taskId: 'current-task', updatedAt: 'current-date', unresolved: { count: 1, first: { attemptId: 'current-attempt', status: 'started' } } }], truncated: true, registeredTasks: { taskIds: ['current-task'], truncated: false } });
	ok(!withCurrent.includes('current-task') && !withCurrent.includes('current-attempt') && withCurrent.includes('weekly-date'), 'current runtime task evidence stays hidden while weekly status survives');
	const historical = withCurrent.slice(withCurrent.indexOf('data-dmo="cycle-coverage"'));
	ok(!historical.includes('weekly-task') && !historical.includes('current-task') && !historical.includes('周检历史运行时快照') && historical.includes('周检时间：weekly-date'), 'weekly report runtime snapshot identifiers are not rendered');
	ok(historical.includes('data-dmo="cycle-loop-verdict"') && historical.includes('闭环未验证'), 'loop verdict is stated from evidence, not from patrol success');
	ok(!historical.includes('任务已完成') && !historical.includes('停滞'), 'evidence does not assert success or a stall');
}

// --- architecture and diagnostics -------------------------------------------
const overview = render({ kind: 'overview' });
// Ten destinations: architecture, index, six zones, inbox and agent insights.
// 「道」是 5.29.6 加的（能写不能看等于半个功能）；「架构」是 2026-11-16 加的
// （用户要求：真实架构 + 数据流 + 闭环，不是插图）。
// 断言写成"每一项都在"而不是只数个数：数量变了要能说清多了哪一项。
const NAV_KEYS = ['arch', 'runtime', 'index', 'functions', 'insights', 'dao', 'capabilities', 'skills', 'daily', 'inbox', 'insights-agent'];
ok(count(overview, 'data-dmo="nav-item"') === NAV_KEYS.length, `rail has ${NAV_KEYS.length} destinations (${count(overview, 'data-dmo="nav-item"')})`);
ok(overview.includes('功能') && overview.includes('思想') && overview.includes('每日') && overview.includes('索引') && overview.includes('能力') && overview.includes('技能') && overview.includes('道') && overview.includes('架构'), 'rail labels for every zone (including 道 and 架构)');
ok(overview.includes('data-dmo="arch-canvas"') && !overview.includes('data-dmo="growth-card"'), 'architecture replaces duplicate overview stock cards');
ok(overview.includes('能力台账') && overview.includes('技能库'), 'the added capability/skill cards label their zones');
ok(overview.includes('WARN 1') && overview.includes('体检有提示'), 'health warning remains actionable');
ok(overview.includes('[WARN] TEMP: functions/beta.md 冷记忆'), 'the health list renders every problem from overview.results');
// 月/周折叠口径变更（2026-11）：counts.daily 含归档月（3 日 + 1 月归档 = 4）。
ok(overview.includes('2 功能 · 1 思想 · 0 道 · 0 能力 · 1 技能 · 4 日线索'), 'header summarises every zone (daily count includes archive months)');
// Consensus + environment constants (5.28.0): the two prose blocks of MEMORY.md
// that the index tables do not carry are surfaced on the overview.
const indexPage = render({ kind: 'file', zone: '', name: null });
ok(indexPage.includes('决策共识') && indexPage.includes('环境常量'), 'the index surfaces consensus and environment constants');
ok(indexPage.includes('索引行摘要只说「这是什么」') && indexPage.includes('C:/x/memory'), 'index prose renders from MEMORY.md');
ok(!overview.includes('data-dmo="env-card"'), 'diagnostics omit the separate environment card');
ok(['diagnostic-tools', 'review-notes', 'capture-status', 'usage-diagnostics', 'preview-input'].every(id => !overview.includes(`data-dmo="${id}"`)), 'architecture omits all removed diagnostic tools');
ok(overview.includes('记忆根') && overview.includes('技能库') && overview.includes('C:/x/.dsh/skills'), 'the architecture view names both roots');
ok(overview.includes('dmo-meter') && overview.includes('索引容量'), 'the architecture index fill meter renders');
// Hot reload (5.25.0): the header offers the in-place server-half swap button.
ok(overview.includes('热重启'), 'the header offers a 热重启 button');
// Recent changes show the five newest files across zones.
ok(count(overview, 'data-dmo="timeline-row"') === 5, `recent changes cap the merged timeline (${count(overview, 'data-dmo="timeline-row"')})`);
const tl = overview.slice(overview.indexOf('data-dmo="timeline-row"'));
ok(tl.indexOf('2026-10-18') < tl.indexOf('beta'), 'timeline is newest-first');
ok(overview.includes('alpha 已稳定'), 'timeline rows carry the index one-line summary');
ok(overview.includes('刚刚') || overview.includes('分钟前'), 'timeline shows relative time');
ok(!overview.includes('data-dmo="daily-trend"'), 'compact diagnostics omit the separate volume chart');
// Verify the complete panel header and health card with missing versus zero data.
{
	const panel = (workspace) => serialize(FakeReact.createElement(MemoryPanel, {
		__apiFixtures: { ...fixtures, '/api/memory-org/overview?v=0': { data: [workspace], loading: false, error: null } },
		initialView: { kind: 'overview' },
	}));
	const missing = panel({ initialized: true });
	const zero = panel({ initialized: true, counts: { functions: 0, insights: 0, dao: 0, capabilities: 0, skills: 0, daily: 0 }, failCount: 0, warnCount: 0, results: [] });
	ok(missing.includes('未知 功能 · 未知 思想') && missing.includes('FAIL 未知') && missing.includes('WARN 未知') && missing.includes('体检状态未知') && !missing.includes('体检全通过'), 'missing panel counts and health remain unknown in header and card');
	ok(zero.includes('0 功能 · 0 思想') && zero.includes('无 FAIL') && zero.includes('无警告') && zero.includes('体检正常'), 'explicit zero panel counts and health render as zero and healthy');
}

// --- zone list --------------------------------------------------------------
const funList = render({ kind: 'zone', zone: 'functions' });
ok(count(funList, 'data-dmo="row"') === 2, 'functions list renders one row per file');
ok(funList.includes('alpha 已稳定，等待上线验证。'), 'list rows show the index summary (no need to open the file)');
ok(funList.includes('按时间 ↓') && funList.includes('切换排序'), 'sort toggle offered for named zones');
ok(funList.includes('按名称或摘要过滤'), 'filter input offered');
ok(funList.indexOf('alpha') < funList.indexOf('beta'), 'newest file first by default');
// --- daily zone: 月组 → 周子组 → 日叶子（2026-11 月/周折叠方案） ---------------
// 分组由 dailyMonthGroups 产出，折叠由 DailyMonthList 管理（today 注入锚点）。
// 「今天」固定为 2026-11-13（fixture 日文件里最新的一天），不依赖本机时区。
{
	// 纯分组逻辑：月倒序、周倒序、归档行不进周组。
	const gm = T.dailyMonthGroups([
		{ name: '2026-10-18.md', mtime: 'x' },
		{ name: '2026-10-05.md', mtime: 'x' },
		{ name: '2026-09-30.md', mtime: 'x' },
		{ name: '2026-09.md', mtime: 'x', isArchive: true },
	]);
	ok(gm.length === 2 && gm[0].month === '2026-10' && gm[1].month === '2026-09', 'months run newest-first');
	ok(gm[1].archive?.name === '2026-09.md' && gm[0].archive === null, 'archive rows attach to their month, not to a week');
	ok(gm[0].weeks.length === 2 && gm[0].weeks[0].key > gm[0].weeks[1].key, 'a month with two ISO weeks splits newest-first into week subgroups');
	// 周标签口径：ISO 周（周一为一周之始），节内日标题 ### [YYYY-MM-DD] 不变。
	ok(T.weekLabelOf('2026-11-13') === '周 2026-W46（11-09 ~ 11-15）', `week label = 周 YYYY-Www（MM-DD ~ MM-DD）(${T.weekLabelOf('2026-11-13')})`);
	ok(T.weekLabelOf('2026-01-01') === '周 2026-W01（12-29 ~ 01-04）', 'an ISO year boundary keeps the ISO year in the label');
	const zoneRes = T.dailyMonthGroups([{ name: '2026-10-18.md' }, { name: '2026-10-12.md' }]);
	// 渲染断言：走 ZoneList 的 daily 视图（today 注入，不依赖本机时区）。
	const ZL = T.ZoneList;
	const dailyRender = (rows2, today) => serialize(FakeReact.createElement(ZL, {
		zone: 'daily', rows: rows2, sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
		onOpen: () => {}, daoView: 'active', setDaoView: () => {}, candidates: [], candidateState: null,
		candidateAction: () => {}, candBusy: '', actMsg: '', today,
	}));
	// rowsOf 形状（与 MemoryPanel 传入的行一致）：归档行带 isArchive。
	const panelRows = [
		{ name: '2026-10-18.md', bytes: 400, mtime: iso(5) },
		{ name: '2026-10-05.md', bytes: 300, mtime: iso(12_000) },
		{ name: '2026-09-30.md', bytes: 800, mtime: iso(18_000) },
		{ name: '2026-09.md', bytes: 2500, mtime: iso(18_100), isArchive: true },
	];
	const dailyList = dailyRender(panelRows, '2026-10-18');
	ok(count(dailyList, 'data-dmo="month-fold"') === 2, `one fold toggle per month (${count(dailyList, 'data-dmo="month-fold"')})`);
	ok(count(dailyList, 'data-dmo="week-fold"') === 2, `one fold toggle per week subgroup (${count(dailyList, 'data-dmo="week-fold"')})`);
	ok(count(dailyList, 'data-dmo="month-archive"') === 1, 'the month carrying an archive shows the 月归档 button');
	ok(dailyList.includes('周 2026-W42（10-12 ~ 10-18）') && dailyList.includes('周 2026-W41（10-05 ~ 10-11）'), 'week subgroup labels follow 周 YYYY-Www（MM-DD ~ MM-DD）');
	// 折叠默认值：当月展开、非当月收起；当月内当周展开、其它周收起。
	// 2026-10-05 属 W41，2026-10-18 属 W42 —— 锚在 10-18 时只应看到 W42 的日行。
	ok(dailyList.includes('data-dmo="row"'), 'day rows render inside the expanded month');
	ok(count(dailyList, 'data-dmo="row"') === 1, `only the current week's days start visible (${count(dailyList, 'data-dmo="row"')} rows)`);
	ok(dailyList.includes('1 日'), 'week/month headers carry day counts');
	// 锚移到当月另一周（10-05 属 W41）：默认展开的就是那一周的日行。
	const dailyW41 = dailyRender(panelRows, '2026-10-05');
	ok(count(dailyW41, 'data-dmo="row"') === 1 && dailyW41.includes('周 2026-W41'), 'the anchor week follows the injected today');
	// 当月无日文件时（锚 11 月）：月全收、无日行。
	const dailyNov = dailyRender(panelRows, '2026-11-01');
	ok(count(dailyNov, 'data-dmo="row"') === 0, 'a month without days keeps its weeks folded by default');
	// 非每日分区不受影响：functions 列表仍是直线行。
	const fnRows2 = serialize(FakeReact.createElement(ZL, {
		zone: 'functions', rows: [{ name: 'x.md', bytes: 10, mtime: Date.now() }], sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
		onOpen: () => {}, daoView: 'active', setDaoView: () => {}, candidates: [], candidateState: null, candidateAction: () => {}, candBusy: '', actMsg: '',
	}));
	ok(count(fnRows2, 'data-dmo="month-fold"') === 0 && count(fnRows2, 'data-dmo="row"') === 1, 'non-daily zones keep the flat list');
	// —— 月归档展开与日线索（2026-11 方案第 2 条）——
	// 归档按钮是展开开关：未展开时不渲染日线索；展开且线索已取到时列出每一天。
	const archiveRender = (props) => serialize(FakeReact.createElement(T.DailyMonthList, {
		rows: panelRows, onOpen: () => {}, filter: '', today: '2026-10-18', ...props,
	}));
	const closedArchive = archiveRender({ openArchive: null, onToggleArchive: () => {}, archiveDays: null });
	ok(count(closedArchive, 'data-dmo="archive-days"') === 0, 'the archive stays closed until toggled');
	ok(closedArchive.includes('▸ 月归档'), 'the closed archive toggle points right');
	const openLoading = archiveRender({ openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: null, loading: true, error: null } });
	ok(openLoading.includes('读取归档日线索…'), 'an expanding archive shows its loading state before clues arrive');
	const dayClues = [
		{ date: '2026-09-30', title: '归档月的最后一天' },
		{ date: '2026-09-12', title: '' },
	];
	const openArchive = archiveRender({ openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: { name: '2026-09.md', days: dayClues }, loading: false, error: null } });
	ok(count(openArchive, 'data-dmo="archive-days"') === 1 && count(openArchive, 'data-dmo="archive-day"') === 2, `the expanded archive lists its day clues (${count(openArchive, 'data-dmo="archive-day"')})`);
	ok(openArchive.includes('2026-09-30') && openArchive.includes('归档月的最后一天'), 'each clue row carries its date and heading title');
	ok(openArchive.includes('▾ 月归档'), 'the expanded archive toggle points down');
	// 请求错位防护：展开的是 A 归档、线索还是 B 归档的旧数据时不渲染。
	const staleArchive = archiveRender({ openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: { name: '2026-08.md', days: dayClues }, loading: false, error: null } });
	ok(!staleArchive.includes('data-dmo="archive-day"') && !staleArchive.includes('2026-09-30'), 'stale clues from another archive are not rendered');
	// 展开请求失败要可见，不能无声折叠。
	const archiveError = archiveRender({ openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: null, loading: false, error: '归档断网' } });
	ok(archiveError.includes('归档日线索读取失败') && archiveError.includes('归档断网'), 'archive clue errors stay visible');
	// 空归档（没有 ### [日期] 标题）如实说明，不渲染假列表。
	const archiveEmpty = archiveRender({ openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: { name: '2026-09.md', days: [] }, loading: false, error: null } });
	ok(archiveEmpty.includes('没有 ### [日期] 日标题'), 'an archive without day headings says so');
	// 点击某一天按需请求内容：线索行点击打开归档正文（/file?zone=daily 通道）。
	const openedNames = [];
	const clickArchive = serialize(FakeReact.createElement(T.DailyMonthList, {
		rows: panelRows, filter: '', today: '2026-10-18', openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: { name: '2026-09.md', days: dayClues }, loading: false, error: null },
		onOpen: (zone, name) => openedNames.push(name),
	}));
	const clueNodes = elements(FakeReact.createElement(T.DailyMonthList, {
		rows: panelRows, filter: '', today: '2026-10-18', openArchive: '2026-09.md', onToggleArchive: () => {}, archiveDays: { data: { name: '2026-09.md', days: dayClues }, loading: false, error: null },
		onOpen: (zone, name) => openedNames.push(name),
	}));
	const clueBtn = clueNodes.find((node) => node.type === 'button' && node.props?.['data-dmo'] === 'archive-day');
	clueBtn?.props?.onClick?.();
	ok(openedNames.length === 1 && openedNames[0] === '2026-09.md', 'clicking a day clue requests the archive content through the daily reader');
	ok(clickArchive.length > 0, 'archive clue rows serialize');
	// —— 旧布局兼容（方案第 3 条）——服务端没有归档时 /list 只回 files（旧形状），
	// 前端不得因缺 archive 字段崩或显示归档 UI。
	{
		const legacyRows = [{ name: '2026-10-18.md', bytes: 400, mtime: iso(5) }, { name: '2026-09-30.md', bytes: 800, mtime: iso(18_000) }];
		const legacy = serialize(FakeReact.createElement(ZL, {
			zone: 'daily', rows: legacyRows.map((f) => ({ ...f })), sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
			onOpen: () => {}, daoView: 'active', setDaoView: () => {}, candidates: [], candidateState: null,
			candidateAction: () => {}, candBusy: '', actMsg: '', today: '2026-10-18', openArchive: null, onToggleArchive: () => {}, archiveDays: null,
		}));
		ok(count(legacy, 'data-dmo="month-fold"') === 2 && count(legacy, 'data-dmo="month-archive"') === 0, 'a legacy root (no archives) renders month groups without archive buttons');
		ok(count(legacy, 'data-dmo="row"') === 1, 'the legacy layout still folds weeks and shows its current week');
		// 空分区空态：无文件时如实提示，而不是渲染空组。
		const emptyDaily = serialize(FakeReact.createElement(ZL, {
			zone: 'daily', rows: [], sort: 'time', setSort: () => {}, filter: '', setFilter: () => {},
			onOpen: () => {}, daoView: 'active', setDaoView: () => {}, candidates: [], candidateState: null,
			candidateAction: () => {}, candBusy: '', actMsg: '', today: '2026-10-18',
		}));
		ok(emptyDaily.includes('每日区还没有文件。'), 'an empty daily zone explains itself');
	}
}

// --- skill library: one destination, two sides behind a toggle ---------------
// The tab is NAVIGATION state (view.tab), so each side renders deterministically
// without a live useState — exactly why the panel test can assert both halves.
// 5.20.0: the payload is a STORAGE scan — rows carry their file lists, the
// detail view renders SKILL.md plus a clickable file tree (scripts/...).
// Action feedback must be additive: both success and failure keep rows visible.
if (T.SkillLibrary) {
	for (const message of ['已启用', '操作失败：网络错误']) {
		const feedback = serialize(FakeReact.createElement(T.SkillLibrary, { data: fixtures['/api/memory-org/skills?v=0'].data, loading: false, error: null, tab: 'memory', onTab() {}, onOpenMemory() {}, onOpenHost() {}, onToggle() {}, onDelete() {}, actMsg: message, toggleBusy: '', filter: '', setFilter() {} }));
		ok(feedback.includes(message) && feedback.includes('detached-restart') && feedback.includes('draft-skill'), `skill action feedback keeps the library visible: ${message}`);
	}
} else ok(false, 'SkillLibrary is exposed through __internalsForTest for action-feedback regression');
const skillMem = render({ kind: 'zone', zone: 'skills', tab: 'memory' });
ok(count(skillMem, 'data-dmo="skill-tab"') === 2, 'the library offers two toggle tabs');
ok(skillMem.includes('结晶技能 2') && skillMem.includes('系统技能 1'), 'tabs carry per-side counts');
ok(skillMem.includes('detached-restart') && skillMem.includes('draft-skill'), 'crystallized tab lists every lifecycle state');
// 5.24.0: active IS published (one store, one lifecycle) — the redundant
// "已发布宿主" badge is gone, the status chip carries it.
ok(!skillMem.includes('已发布宿主'), 'no redundant publish badge beside the status chip');
ok(skillMem.includes('active') && skillMem.includes('candidate'), 'lifecycle statuses render');
ok(skillMem.includes('global') && skillMem.includes('project:demo'), 'scope renders, project keeps its key');
ok(!skillMem.includes('skill-creator'), 'the crystallized tab does not leak system rows');
const skillHost = render({ kind: 'zone', zone: 'skills', tab: 'host' });
ok(skillHost.includes('skill-creator') && skillHost.includes('user-dsh'), 'system tab lists stored bundles with their root source');
ok(skillHost.includes('3 文件'), 'a bundle row shows its stored file count');
ok(!skillHost.includes('detached-restart'), 'the system tab does not leak crystallized rows');
ok(count(skillHost, 'data-dmo="skill-row"') === 1, `system tab rows == payload length (${count(skillHost, 'data-dmo="skill-row"')})`);
// ONE renderer for ONE store: a detail view is a bundle from either tab —
// SKILL.md + clickable file tree, navigation identical.
const hostRead = render({ kind: 'bundle', name: 'skill-creator', tab: 'host' });
ok(hostRead.includes('先看 provider 契约') && hostRead.includes('存储内容 · 只读'), 'the stored SKILL.md renders, read-only');
ok(hostRead.includes('文件 3') && hostRead.includes('scripts/init_skill.py') && hostRead.includes('scripts/quick_validate.py'), 'the bundle file tree is listed (SKILL.md + scripts)');
const hostFile = render({ kind: 'bundle', name: 'skill-creator', tab: 'host', file: 'scripts/quick_validate.py' });
ok(hostFile.includes('#!/usr/bin/env python3'), 'a stored resource file renders its raw text');
ok(hostFile.includes('scripts/quick_validate.py'), 'the file view titles the selected resource');
// Lifecycle controls on the crystallized side (5.21.0): an enable switch per
// row (state reflects the lifecycle) and a delete button — the host side has
// none (bundles are managed in their own repos).
ok(count(skillMem, 'data-dmo="skill-toggle"') === 2, 'every crystallized row carries an enable switch');
// The shim's serializer does not carry aria-*, so switch state is asserted via
// the class the renderer derives it from: exactly one switch is ON (active),
// the other stays default (candidate).
ok(count(skillMem, 'dmo-switch on') === 1, 'exactly one switch renders ON (the active skill)');
// Switch titles reflect lifecycle AND the backend activation fact (not a
// client-side guess). Default fixture has available:true → normal titles.
ok(count(skillMem, 'title="停用（retire）"') === 1 && count(skillMem, 'title="启用（activate）"') === 1, 'with available:true, switch titles reflect each row\'s lifecycle');
{
	const skillsData = fixtures['/api/memory-org/skills?v=0'].data;
	const renderSkills = (activation) => {
		const data = activation === undefined
			? { ...skillsData, activation: undefined }
			: { ...skillsData, activation };
		return serialize(FakeReact.createElement(T.SkillLibrary, {
			data, loading: false, error: null, tab: 'memory', onTab() {}, onOpenMemory() {}, onOpenHost() {},
			onToggle() {}, onDelete() {}, actMsg: '', toggleBusy: '', filter: '', setFilter() {},
		}));
	};
	const detail = '宿主尚无绑定技能版本和任务的独立执行验收证据';
	const falseView = renderSkills({ available: false, reason: 'verified_skill_execution_unavailable', detail });
	ok(falseView.includes(`title="${detail}`) && falseView.includes(detail) && falseView.includes('data-dmo="skill-activation-note"'), 'available:false disables activate with the backend detail as title and visible reason');
	ok(falseView.includes('title="停用（retire）"'), 'available:false keeps the active row\'s retire title');
	const unknownView = renderSkills(undefined);
	ok(unknownView.includes('title="可用性状态未知') && unknownView.includes('data-dmo="skill-activation-note"'), 'missing activation renders an explicit unknown title and note, never a fake "启用" affordance');
	const nonBoolView = renderSkills({ available: 'yes', reason: '', detail: '不可信文案' });
	ok(nonBoolView.includes('title="可用性状态未知') && !nonBoolView.includes('不可信文案'), 'non-boolean availability stays unknown and does not show untrusted detail');
}
ok(count(skillMem, 'data-dmo="skill-delete"') === 2, 'every crystallized row carries a delete button');

// --- the pyramid is STACKED BARS that filter (2026-12-01) -------------------
// Full-width colour blocks were too tall; a flat chip row lost the shape. Bars
// keep both: wide base, narrow apex, and each bar is the control for its tier.
{
	const renderLib = (props = {}) => elements(FakeReact.createElement(T.SkillLibrary, {
		data: fixtures['/api/memory-org/skills?v=0'].data, loading: false, error: null, tab: 'memory',
		onTab() {}, onOpenMemory() {}, onOpenHost() {}, onToggle() {}, onDelete() {},
		actMsg: '', toggleBusy: '', filter: '', setFilter() {}, tierFilter: '', setTierFilter() {}, ...props,
	}));
	const lib = renderLib();
	const barOf = (tier) => lib.find((n) => n.props?.['data-dmo'] === `skill-band-${tier}`);
	ok(['all', 'general', 'specialty', 'experiment'].every((t) => barOf(t) !== undefined), 'the pyramid draws a bar per tier plus 全部');
	ok(lib.filter((n) => typeof n.props?.['data-dmo'] === 'string' && n.props['data-dmo'].startsWith('skill-band-')).every((n) => n.type === 'button'), 'every pyramid bar is a button (the ranking is the control)');
	// The SHAPE, read from declared widths: the render shim drops inline style, so
	// a shape that lives only in CSS is a shape nobody can verify.
	// The width ratio is declared as DATA on the row (`data-band-width`), for the
	// same reason the rest of this panel does it: the render shim drops inline
	// style, so a shape that exists only in CSS cannot be verified.
	const barWidth = (tier) => {
		const raw = barOf(tier)?.props?.['data-band-width'];
		return typeof raw === 'number' && Number.isFinite(raw) ? raw : NaN;
	};
	const apexToBase = ['general', 'specialty', 'experiment'].map(barWidth);
	ok(apexToBase.every((w) => Number.isFinite(w)), `bars declare widths (${apexToBase.join(',')})`);
	ok(apexToBase[0] < apexToBase[1] && apexToBase[1] < apexToBase[2], `apex narrowest, base widest — a pyramid, not inverted (${apexToBase.join(' < ')})`);
	ok(skillMem.includes('dmo-pyramid-stack'), 'the shelf is a stacked pyramid, not a banner row');
	// The filter must actually narrow the list.
	const rowsOf = (nodes) => nodes.filter((n) => n.props?.['data-dmo'] === 'skill-row').length;
	ok(rowsOf(renderLib()) === 2, 'no tier selected lists every crystallized skill');
	ok(rowsOf(renderLib({ tierFilter: 'general' })) === 1, 'selecting 通用 narrows the list to that tier');
	ok(rowsOf(renderLib({ tierFilter: 'specialty' })) === 0, 'a tier with no skills lists none (not "all")');
	const pressed = renderLib({ tierFilter: 'general' }).filter((n) => n.props?.['aria-pressed'] === true).map((n) => n.props?.['data-dmo']);
	ok(pressed.includes('skill-band-general'), `the selected bar reports pressed (${pressed.join(',')})`);
	// Exceptions stay exceptions: no extra bar, no fourth tier.
	const withException = { ...fixtures['/api/memory-org/skills?v=0'].data, memory: [
		...fixtures['/api/memory-org/skills?v=0'].data.memory,
		{ name: 'sec-audit', description: '守护型', status: 'active', kind: 'memory', tier: 'guardian', why: '守护型：低频且零纠正', uses: 1, last: Date.now(), dir: 'C:/x/security', files: [] },
	] };
	const exceptHtml = serialize(FakeReact.createElement(T.SkillLibrary, { data: withException, loading: false, error: null, tab: 'memory', onTab() {}, onOpenMemory() {}, onOpenHost() {}, onToggle() {}, onDelete() {}, actMsg: '', toggleBusy: '', filter: '', setFilter() {} }));
	ok(exceptHtml.includes('sec-audit') && exceptHtml.includes('例外'), 'guardian skills are shown as exceptions');
	ok(count(exceptHtml, 'dmo-pyramid-row') === 4, 'an exception adds no extra bar (all + tiers)');
	// Two defects found on the LIVE page, not in these tests — both worth a guard:
	// 1) selecting a tier that matches nothing unmounted the shelf, stranding the
	//    user with no way back to the full list;
	// 2) counts were computed from the FILTERED list, so selecting a tier zeroed
	//    every number, including the ones describing other tiers.
	const emptyTier = renderLib({ tierFilter: 'specialty' });
	ok(emptyTier.some((n) => n.props?.['data-dmo'] === 'skill-pyramid'), 'the shelf stays mounted while a filter is active');
	ok(rowsOf(emptyTier) === 0, 'a filter with no matches shows no rows (but keeps the control)');
	// The numbers must describe the WHOLE library. Selecting a tier used to zero
	// every count, because they were computed from the filtered list.
	const countOf = (nodes, tier) => {
		const row = nodes.find((n) => n.props?.['data-dmo'] === `skill-band-${tier}`);
		const kids = Array.isArray(row?.props?.children) ? row.props.children : [];
		const countNode = kids.find((c) => String(c?.props?.className ?? '').includes('dmo-pyramid-count'));
		return String(countNode?.props?.children ?? '');
	};
	ok(countOf(emptyTier, 'experiment') === '1', `实验 count survives a 专项 filter (${countOf(emptyTier, 'experiment')})`);
	ok(countOf(emptyTier, 'all') === '2', `全部 total survives a 专项 filter (${countOf(emptyTier, 'all')})`);
	// The reset row is a control, not a selection: it must not claim pressed state
	// on load, or the default looks like an applied filter.
	const allBar = renderLib().find((n) => n.props?.['data-dmo'] === 'skill-band-all');
	ok(allBar && allBar.props?.['aria-pressed'] === undefined, '全部 is a reset control, never a selection');
	// A bar with no outline is invisible — the base shipped that way once.
	for (const tone of ['ok', 'info', 'muted']) {
		ok(new RegExp(`dmo-pyramid-(fill|row)\\.tone-${tone}\\{[^}]*(border-color|background):`).test(String(T.css ?? '')), `bar tone-${tone} declares a visible colour`);
	}
}
ok(count(skillHost, 'data-dmo="skill-toggle"') === 0 && count(skillHost, 'data-dmo="skill-delete"') === 0, 'system rows carry no lifecycle controls');
// ONE renderer for ONE store: opening a bundle from either tab gives the same
// view — SKILL.md body, clickable file tree, and the way back lands the reader
// where they came from (view.tab), which only holds if the views are the same.
const memRead = render({ kind: 'bundle', name: 'detached-restart', tab: 'memory' });
ok(memRead.includes('锁真 PID') && memRead.includes('存储内容 · 只读'), 'the crystallized detail renders its stored bundle body');
ok(memRead.includes('文件 2') && memRead.includes('scripts/restart-relay.mjs'), 'the crystallized detail lists its own bundle file tree');
// The merge's payoff: a crystallized skill gets the SAME resource browser the
// system side always had — click scripts/restart-relay.mjs, read its source.
const memFile = render({ kind: 'bundle', name: 'detached-restart', tab: 'memory', file: 'scripts/restart-relay.mjs' });
ok(memFile.includes('import { spawn } from "node:child_process"'), 'a crystallized bundle opens its script through /skillfile too');
ok(hostRead.includes('返回技能库'), 'the detail view offers the way back');

// --- markdown preview mode: code blocks and tables are READER-grade ----------
// A fenced block renders as a framed unit: language badge, copy button, and a
// pre that keeps its own scroll (a long line never stretches the panel). The
// index fixture carries no fence, so build the view from a body that does.
const mdProbe = serialize(FakeReact.createElement(T.SearchPane, {
	res: { data: { hits: [] }, loading: false, error: null },
	q: 'x', zone: 'all', setZone: () => {}, onOpen() {},
}));
ok(mdProbe.includes('这个分区没有命中') || mdProbe.includes('搜索'), 'search probe renders');
const codeFixture = {
	'/api/memory-org/file?zone=functions&name=alpha.md': {
		data: {
			name: 'alpha.md',
			text: [
				'# 功能域：alpha',
				'',
				'> 当前状态摘要：预览断言。',
				'',
				'## [2026-10-01] 带代码与表格的块',
				'',
				'```js',
				'const x = 1;',
				'```',
				'',
				'| 列一 | 列二 |',
				'|---|---|',
				'| a | b |',
				'| c | d |',
			].join('\n'),
		},
		loading: false,
		error: null,
	},
};
const mdView = serialize(FakeReact.createElement(MemoryPanel, {
	__apiFixtures: { ...fixtures, ...codeFixture },
	initialView: { kind: 'file', zone: 'functions', name: 'alpha.md' },
}));
ok(count(mdView, 'class="dmo-code"') === 1, 'a fenced block renders as one framed code unit');
ok(mdView.includes('dmo-code-lang') && mdView.includes('js'), 'the language badge shows the fence tag');
ok(count(mdView, 'data-dmo="code-copy"') === 1, 'the code block carries a copy button');
ok(mdView.includes('const') && mdView.includes('x = ') && mdView.includes('1'), 'the code body renders');
// Coloring (5.29.0): a known-language fence becomes token spans; the raw text
// must survive the split intact (concatenation equals the source, no loss).
ok(mdView.includes('dmo-t-kw') && mdView.includes('>const<'), 'js keyword renders as a colored span');
ok(mdView.replace(/<[^>]+>/g, '').includes('const x = 1;'), 'token spans concatenate back to the exact source');
// Tokenizer edge guards: the judgment calls that a naive highlighter gets wrong.
const T_classes = (text, lang) => T.tokenizeCode(text, lang).filter(([c]) => c);
ok(!T_classes('---\ny: 1\n# n', 'yaml').some(([c]) => c.startsWith('diff')), 'yaml doc marker never reads as a diff');
ok(!T_classes('let x = u32', 'rust').some(([c, v]) => c === 'num' && v.includes('32')), 'identifier u32 is not half a number');
ok(T_classes('echo "abc', 'sh').every(([c]) => c !== 'str'), 'unterminated string stays plain');
ok(T_classes('just prose', '').length === 0, 'unknown language is never colored');
ok(T.tokenizeCode('const s = "x" // c', 'js').map(([, v]) => v).join('') === 'const s = "x" // c', 'tokens rejoin losslessly');
ok(count(mdView, 'dmo-table-wrap') === 1, 'a table renders inside its own scroll box');
ok(count(mdView, 'class="dmo-table"') === 1 && mdView.includes('列一') && mdView.includes('列二'), 'the table keeps its header cells');
ok(mdView.includes('odd'), 'zebra striping marks alternate rows');
// Heading levels 1-4 must ALL render as elements, never as literal hashes: a
// body whose sections are `## `-style printed raw markdown until this level
// range was covered (found on the real page, hence the `## ` body here).
const hFixture = {
	'/api/memory-org/file?zone=functions&name=alpha.md': {
		data: { name: 'alpha.md', text: '## 程序体（唯一来源）\n\n正文行。\n\n### 三级\n\n#### 四级\n' },
		loading: false,
		error: null,
	},
};
const hView = serialize(FakeReact.createElement(MemoryPanel, {
	__apiFixtures: { ...fixtures, ...hFixture },
	initialView: { kind: 'file', zone: 'functions', name: 'alpha.md' },
}));
ok(hView.includes('程序体（唯一来源）') && !hView.includes('## 程序体'), 'a ## heading renders as an element, not literal hashes');
ok(hView.includes('三级') && !hView.includes('### 三级'), 'a ### heading renders as an element');
ok(hView.includes('四级') && !hView.includes('#### 四级'), 'a #### heading renders as an element');

// --- reader: long function file folds to the newest block -------------------
// Sections render newest-first (the file is append-only oldest-first; the
// reader flips the order so the top card is always the latest state).
const fnRead = render({ kind: 'file', zone: 'functions', name: 'alpha.md' });
ok(count(fnRead, 'data-dmo="section"') === 4, `function file shows 4 iteration blocks (${count(fnRead, 'data-dmo="section"')})`);
ok(count(fnRead, 'dmo-sec-body') === 1, 'only the newest block is expanded by default');
ok(fnRead.indexOf('第四次迭代') < fnRead.indexOf('第一次迭代'), 'blocks render newest-first');

// Pinned sections (2026-11-19, reported from the live panel): a blind reverse put
// 「当前状态摘要」 at the BOTTOM. The head summary describes the CURRENT state and
// belongs above the history, so it must render before every iteration block, and
// 「早期演化」 (the collapsed remainder) must render after them.
//
// Rendered through the real MemoryPanel by planting the file text in the fixture
// the panel fetches (render()'s second arg is fixtures, not a text override).
const pinnedText = [
	'# 功能域：gamma',
	'',
	'## 当前状态摘要（截至 2026-11-19）',
	'',
	'当前状态在这里。',
	'',
	'## [2026-09-01] 最早的块',
	'',
	'旧内容。',
	'',
	'## [2026-11-13] 最新的块',
	'',
	'新内容。',
	'',
	'## 早期演化（25 块已折叠）',
	'',
	'折叠内容。',
].join('\n');
const pinnedFixtures = {
	...fixtures,
	[`/api/memory-org/file?zone=functions&name=gamma.md`]: { data: { name: 'gamma.md', text: pinnedText } },
};
const pinnedRead = serialize(
	FakeReact.createElement(MemoryPanel, {
		__apiFixtures: pinnedFixtures,
		initialView: { kind: 'file', zone: 'functions', name: 'gamma.md' },
	}),
);
ok(pinnedRead.indexOf('当前状态在这里') < pinnedRead.indexOf('新内容'), 'head summary renders ABOVE the newest block (it is current state, not history)');
ok(pinnedRead.indexOf('新内容') < pinnedRead.indexOf('旧内容'), 'iteration blocks still render newest-first');
ok(pinnedRead.indexOf('旧内容') < pinnedRead.indexOf('折叠内容'), '早期演化 stays at the bottom (it is the collapsed remainder)');
ok(count(fnRead, 'data-dmo="toc-chip"') === 4, 'jump strip lists every block');
ok(fnRead.indexOf('2026-10-18') < fnRead.indexOf('2026-09-01'), 'jump strip is newest-first');
ok(fnRead.includes('当前状态摘要'), 'head summary stays visible above the blocks');
ok(fnRead.includes('返回') && fnRead.includes('展开全部') && fnRead.includes('复制路径'), 'reader toolbar complete');
ok(count(fnRead, 'clickable') > 4, 'rows and chips are interactive');

// --- reader: index renders navigation tables instead of raw text ------------
const idxRead = render({ kind: 'file', zone: '', name: null });
ok(count(idxRead, 'dmo-idx-row') === 4, `index renders 4 clickable navigation rows (${count(idxRead, 'dmo-idx-row')})`);
ok(idxRead.includes('alpha 已稳定') && idxRead.includes('gamma 的思想内涵'), 'both index tables render');
// A theme slug with a space (「可观测性先于修 bug」) is a legal filename: its
// link must render as a button, not degrade to raw `[text](href)` text —
// the old [^)\s] href pattern made the path appear twice and read as a dupe.
ok(idxRead.includes('带空格的主题名也必须渲染成链接。'), 'spaced theme row renders its summary');
ok(count(idxRead, 'title="insights/可观测性先于修 bug.md"') >= 1, 'spaced theme link renders as a button (not raw markdown)');
ok(!/\[insights\/[^\]]*\]\(insights\//.test(idxRead), 'no raw markdown link survives inside the index tables');
ok(count(idxRead, 'data-dmo="section"') === 0, 'index tables are not duplicated as section cards');
// 索引页改版（2026-11-16）：MEMORY.md 的七个小节各自成块（功能/思想/道/能力/
// 技能/共识/环境常量），所以「共识与环境常量」现在**作为区块出现在索引页**。
// 原来那条"索引不重复总览"的断言因此换了口径：验证的不再是"不出现"，而是
// "以独立区块出现、带条数、且不与表格块混淆"。
ok(idxRead.includes('决策共识') && idxRead.includes('环境常量'), 'consensus + env constants render as their own index blocks');
ok(count(idxRead, 'data-dmo="index-block-') === 7, `the index splits into seven blocks (${count(idxRead, 'data-dmo="index-block-')})`);
ok(idxRead.includes('data-dmo="index-summary"'), 'the index leads with a per-block summary strip');
ok(idxRead.includes('data-dmo="index-pill-dao"') && idxRead.includes('data-dmo="index-block-dao"'), '道 is a block of its own (bullet list, not a table)');
// 道层在真实 MEMORY.md 里是**引用块散文 + 内联链接**，不是 bullet 列表。
// 只数 bullet 会报 0 条，而导航徽标同时显示有内容——区块与事实相反是硬伤。
// 这里钉住：散文块按 `.md` 链接计数，道块不能是 0。
{
	const daoBlock = /data-dmo="index-block-dao"[\s\S]*?dmo-idx-block-n">([^<]+)</.exec(idxRead);
	ok(Boolean(daoBlock), 'the dao block renders a count');
	ok(daoBlock && !/^0\b/.test(daoBlock[1].trim()), `dao count is not zero for a prose block with links (${daoBlock?.[1]})`);
}
ok(idxRead.includes('细节指针'), 'the detail-pointer section still renders on the index');
ok(idxRead.includes('clickable'), 'index rows open their target file in-panel');

// --- sub-tables: a zone section split by `### 索引·<域>` ----------------------
// Once a zone grows past ~40 rows the server writes `### 索引·<域>` sub-tables
// (R5 nags until it does), each with its OWN header row. Rendering the whole
// `##` section as one table therefore printed the column header twice and glued
// two tables together — the real duplication the panel showed for 功能域 and
// 思想主题. One sub-table per `###`, one header each.
const groupedSection = {
	heading: '功能模块索引（functions/）',
	body: [
		'| 功能域 | 一句话状态 |', '|---|---|',
		'| [甲](functions/甲.md) | 主表行 |',
		'', '### 索引·业务功能', '',
		'| 功能域 | 一句话状态 |', '|---|---|',
		'| [乙](functions/乙.md) | 分组行 |',
	].join('\n'),
};
const grouped = T.subTablesOf(groupedSection);
ok(grouped.length === 2, `a grouped section yields one table per sub-heading (${grouped.length})`);
ok(grouped[0].title === '功能模块索引（functions/）' && grouped[1].title === '功能模块索引（functions/） · 业务功能', `each sub-table carries a distinct title (${grouped.map((t) => t.title).join(' / ')})`);
ok(grouped.every((t) => t.rows[0][0] === '功能域'), 'each sub-table keeps its own header row');
ok(grouped.reduce((n, t) => n + t.rows.length - 1, 0) === 2, 'data rows are split across sub-tables, not concatenated');
// A heading containing a space keeps its whole name: the old
// `replace(/^[^ ]*\s*/, '')` ate "能力台账 " and titled the table "细节子目录（…）".
const capSection = {
	heading: '能力台账 细节子目录（可用工具 / MCP / CLI）',
	body: ['| 能力 | 一句话用途 |', '|---|---|', '| [x](capabilities/x.md) | 用途 |'].join('\n'),
};
ok(T.subTablesOf(capSection)[0].title === '能力台账 细节子目录（可用工具 / MCP / CLI）', 'a spaced heading keeps its leading name');
// An empty section (the dao list is bullets, not a table) renders no table at
// all, instead of a headerless empty grid.
ok(T.subTablesOf({ heading: '道层（最抽象的指导思想）', body: '- 一条\n- 两条' }).length === 0, 'a bullet-only section yields no table');

// --- heading COLLISION: 道层（最抽象的指导思想）contains 「思想」 ---------------
// The panel used `includes('思想')` to pick the insight section, so the dao
// section — whose title literally contains 思想 — was parsed as insights and its
// rows were silently dropped (no error, just an empty zone list). Substring
// keyword matching breaks the moment two headings share a word; the fix is an
// ordered exact-prefix table.
const collisionIndex = [
	'## 道层（最抽象的指导思想）', '',
	'- **静默失效** — 失败多数不是做错了，而是做不成却不告诉你（[正文](dao/静默失效.md)）', '',
	'## 创新优化思想索引（insights/）', '',
	'| 思想主题 | 一句话内涵 |', '|---|---|',
	'| [某思想](insights/某思想.md) | 内涵 |', '',
].join('\n');
const ct = T.parseIndexTables(collisionIndex);
ok(Object.keys(ct.dao).length === 1 && ct.dao['静默失效'], `道层 is parsed as dao, not insights (dao=${Object.keys(ct.dao).join(',')})`);
ok(ct.dao['静默失效'].href === 'dao/静默失效.md', 'a dao bullet keeps its target href');
ok(ct.insights['某思想']?.summary === '内涵' && Object.keys(ct.insights).length === 1, `insight rows stay in insights (${Object.keys(ct.insights).join(',')})`);
// defaultOpen must also treat the dao section as an index section (it contains
// 思想, so the old substring rule matched it as an insight index — harmless there
// but a sign the same bug class was copied around).
{
	const secs = [{ heading: '道层（最抽象的指导思想）' }, { heading: '细节指针' }];
	const open = T.defaultOpen('index', secs, 'x'.repeat(5000));
	ok(open[0] === true, 'the dao section starts expanded on the index page');
	ok(open[1] === false, 'a non-index section stays collapsed');
}

// --- reader: insight + daily open every section ----------------------------
const insRead = render({ kind: 'file', zone: 'insights', name: 'gamma.md' });
ok(count(insRead, 'data-dmo="section"') === 4 && count(insRead, 'dmo-sec-body') === 4, 'insight sections all open (short file)');
ok(insRead.includes('核心原则') && insRead.includes('适用面'), 'insight section titles render');
const dayRead = render({ kind: 'file', zone: 'daily', name: '2026-10-18.md' });
ok(dayRead.includes('今日线索') && dayRead.includes('今日待观察'), 'daily threads render their sections');
ok(dayRead.includes('clickable'), 'daily bullet links navigate in-panel');
// The ✅ resolution stamp collapses into one compact chip (not a second inline
// pointer), and a repeated pointer to the same target degrades to plain text.
ok(count(dayRead, 'dmo-resolve') === 1, `resolution stamp renders as one chip (${count(dayRead, 'dmo-resolve')})`);
ok(!dayRead.includes('（✅ 2026-10-19 已解决 →'), 'raw stamp text is gone');
const raiseIdx = dayRead.indexOf('功能：alpha');
const dupIdx = dayRead.indexOf('功能：alpha', raiseIdx + 1);
ok(raiseIdx !== -1, 'raise-site link present');
const linkBtns = dayRead.split('class="dmo-link"').length - 1;
ok(linkBtns === 1, `alpha is a clickable link exactly once in the row (buttons=${linkBtns}, secondTextIdx=${dupIdx})`);
// Daily bullet lines flip to newest-first inside the reader (the file is an
// append-only audit trail; the latest situation must sit on top). The fixture
// body has alpha's bullet before 待观察's; after the flip 待观察 must come first.
const dayBody = dayRead.slice(dayRead.indexOf('今日线索'));
ok(dayBody.indexOf('待验证项') < dayBody.lastIndexOf('alpha'), `daily bullets render newest-first (${dayBody.indexOf('待验证项')} < ${dayBody.lastIndexOf('alpha')})`);
ok(dayBody.indexOf('今日待观察') < dayBody.lastIndexOf('功能：alpha'), 'daily section order unchanged, only bullet order flips');

// --- search results use the API's snippet + heading --------------------------
let searchZoneCalls = 0;
const searchView = serialize(
	FakeReact.createElement(T.SearchPane, {
		res: fixtures['/api/memory-org/search?q=%E5%86%B7%E8%AE%B0%E5%BF%86'],
		q: '冷记忆',
		zone: 'all',
		setZone: () => searchZoneCalls++,
		onOpen() {},
	}),
);
ok(searchView.includes('相关命中'), 'search hits render the API snippet text');
ok(searchView.includes('dmo-mark') && searchView.includes('冷记忆'), 'the query is highlighted inside the snippet');
ok(searchView.includes('今日待观察'), 'search hits show their section heading');
ok(searchView.includes('第 3 行'), 'search hits show the line number');
ok(count(searchView, 'data-dmo="search-zone"') === 8, `search includes all eight zone filters (${count(searchView, 'data-dmo="search-zone"')} chips)`);
{
	const selected = [];
	const pane = elements(FakeReact.createElement(T.SearchPane, { res: { data: { hits: [] }, loading: false, error: null }, q: '测试', zone: 'all', setZone: (z) => selected.push(z), onOpen() {} }));
	clickByText(pane, '道')?.props?.onClick?.();
	ok(selected.length === 1 && selected[0] === 'dao', 'clicking 道 sends the dao filter key');
}
{
	const searchFixtures = { ...fixtures, '/api/memory-org/search?q=%E6%8A%80%E8%83%BD': { data: { hits: [{ zone: 'skills', name: 'detached-restart/SKILL.md', line: 2, snippet: '技能' }] }, loading: false, error: null } };
	// Inject the search box by ROLE, not by a hard-coded slot number: adding any
	// hook to MemoryPanel shifts every number after it (a new filter did exactly
	// that, 2026-12-01), and a test that silently feeds the wrong state is worse
	// than one that fails. HOOKS is derived from the component's own hook list.
	const searchOverrides = {};
	// Scope is left at its default 'all': the fixture answers the unfiltered
	// query, so overriding the zone would request a URL nothing serves and the
	// view would (correctly) show no hits.
	searchOverrides[HOOKS.live] = '技能';
	const { nodes, changes } = panelWithState({ kind: 'overview' }, searchFixtures, searchOverrides);
	const hit = nodes.find((node) => node.type === 'button' && node.props?.['data-dmo'] === 'row' && textOf(node).includes('detached-restart'));
	hit?.props?.onClick?.();
	const nav = changes.find((c) => c.slot === 0)?.value;
	ok(nav?.kind === 'bundle' && nav?.name === 'detached-restart', 'opening a skill search result navigates to its bundle');
}
ok(searchView.includes('技能'), 'the search zone chips include the skills zone');
ok(searchView.includes('dmo-chip btn active'), 'the active zone chip is marked');
// a filtered empty result explains itself instead of looking broken
const emptyFiltered = serialize(
	FakeReact.createElement(T.SearchPane, {
		res: { data: { hits: [] }, loading: false, error: null },
		q: '冷记忆',
		zone: 'insights',
		setZone: () => {},
		onOpen() {},
	}),
);
ok(emptyFiltered.includes('这个分区没有命中'), 'empty zone-filtered result explains the filter');
// highlight() splits the text around the match and marks it
const hl = T.highlight('abc冷记忆def', '冷记忆');
ok(hl.length === 3 && hl[0] === 'abc' && hl[1]?.type === 'mark' && hl[1].props.children === '冷记忆' && hl[2] === 'def', 'highlight marks the matched span');
const noQ = T.highlight('纯文本', '');
ok(noQ.length === 1 && noQ[0] === '纯文本', 'highlight is a no-op without a query');

// --- 问题收件箱（2026-10-26）-------------------------------------------------
// 用户要求能在面板里自己掌控全局：看到有哪些问题、谁报的、修了没，
// 并且能把状态从 open 推到 acknowledged/resolved。
const inboxView = render({ kind: 'inbox' });
const inboxRows = count(inboxView, 'data-dmo="inbox-row"');
ok(inboxRows === 3, `inbox renders every tracked item (${inboxRows})`);
ok(inboxView.includes('memory.R14') && inboxView.includes('memory.R3'), 'inbox shows the problem codes');
ok(inboxView.includes('dsh-clis') && inboxView.includes('agent'), 'inbox shows who reported each item');
// 计数徽标：三个状态各 1 条，用户一眼看到分布
ok(inboxView.includes('未处理 1') && inboxView.includes('处理中 1') && inboxView.includes('已解决 1'), 'inbox chips carry per-status counts');
// 重复次数可见：同一问题反复投递时不该被当成新问题
ok(inboxView.includes('重复 2 次'), 'inbox surfaces how many times a problem recurred');
// 方向提示要显示 —— 这是"该怎么看"而不只是"有问题"
ok(inboxView.includes('在写入时限制篇幅'), 'inbox surfaces the hint');
// 状态操作按钮：open 可认领+解决，acknowledged 可解决，resolved 可重开
ok(inboxView.includes('认领') && inboxView.includes('标记已解决') && inboxView.includes('重新打开'), 'inbox offers status transitions');
const inboxFilters = count(inboxView, 'data-dmo="inbox-filter"');
ok(inboxFilters === 4 && inboxView.includes('待办 2'), `inbox offers pending work and three individual statuses (${inboxFilters})`);

// 删除（2026-10-26）：与"标记已解决"是两回事 —— 解决保留记录，删除抹掉记录。
// 渲染是一次性的（无交互），故这里只钉"删除入口存在且默认不在确认态"；
// 真正的删除行为由 api-test 走 HTTP 路由验证。
const inboxDeletes = count(inboxView, 'data-dmo="inbox-delete"');
ok(inboxDeletes === 3, `every inbox row offers a delete button (${inboxDeletes})`);
ok(inboxView.includes('>删除<'), 'the delete button is labelled 删除');
ok(!inboxView.includes('确认删除'), 'delete is not in the confirm state until clicked (destructive needs two steps)');
ok(!inboxView.includes('删除后无法恢复'), 'the irreversible warning stays hidden until the user asks to delete');

// 侧边栏数值：收件箱的徽标取**未处理**数（fixture 里 open=1），
// 且它来自 /inbox 接口而不是 zone 计数 —— 早先 counts[n.key] 拿不到它，徽标恒不显示。
ok(count(overview, 'data-dmo="nav-count-inbox"') === 1, 'the rail shows a count badge on the inbox entry');
ok(overview.includes('data-dmo="nav-count-inbox">1<'), 'the inbox badge carries the open count (1)');
// 已解决的不该让徽标一直亮着：fixture 里 acknowledged=1 / resolved=1 都不计入。
ok(!overview.includes('data-dmo="nav-count-inbox">3<'), 'the badge counts only unhandled items, not all of them');

// 导航接线（2026-10-26 真 bug）：早期 click 处理器只认 overview/index，
// 其余一律 setView({kind:'zone'}) —— 点「收件箱」会落到 zone 分支渲染空白。
// 这里钉住 rail 确实带收件箱项且标签正确，防止再被塞回 zone 分支。
// 数量与 NAV_KEYS 同源：新增分区时两处一起改，这里仍会提醒。
ok(count(overview, 'data-dmo="nav-item"') === NAV_KEYS.length, `rail renders ${NAV_KEYS.length} items so the inbox entry exists`);
ok(overview.includes('收件箱'), 'the rail labels the inbox entry');
ok(overview.includes('洞察'), 'the rail labels the agent-insights entry');

// --- pure logic -------------------------------------------------------------
const tables = T.parseIndexTables(indexText);
ok(tables.functions.alpha?.summary === 'alpha 已稳定，等待上线验证。', 'parseIndexTables maps slug -> summary');
ok(tables.insights.gamma?.href === 'insights/gamma.md', 'parseIndexTables keeps the target href');
// 5.15.0 dropped the link column, so a row is now name+summary (2 cells) — the
// nav panel must not skip those (the old 3-cell floor silently dropped them).
const mixed = [
	'## 功能模块索引（functions/）',
	'',
	'| 功能域 | 一句话状态 / 待验证 |',
	'|---|---|',
	'| [新版行](functions/新版行.md) | 两列的当前形态。 |',
	'| 旧版行 | 四列的历史形态。 | [functions/旧版行.md](functions/旧版行.md) |',
].join('\n');
const mixedTables = T.parseIndexTables(mixed);
ok(mixedTables.functions['新版行']?.summary === '两列的当前形态。' && mixedTables.functions['新版行']?.href === 'functions/新版行.md', 'parseIndexTables reads 2-column rows');
ok(mixedTables.functions['旧版行']?.href === 'functions/旧版行.md', 'parseIndexTables still reads legacy 4-column rows');
ok(T.parseIndexTables('| [孤儿](functions/孤儿.md) | 没有标题的行 |').functions['孤儿'] === undefined, 'rows outside a table heading are ignored');
const split = T.splitSections(fnText);
ok(split.sections.length === 4 && split.sections[3].date === '2026-10-18', 'splitSections extracts dated blocks');
ok(split.preamble.includes('当前状态摘要'), 'splitSections keeps the head summary as preamble');
// The newest block is the LAST section index, not index 0. Index 0 was assumed
// newest only because the render order used to be a blind reverse; once the head
// summary is pinned above the history, index 0 can be the summary itself. This
// fixture keeps the summary as a `>` preamble, so the last section (index 3) is
// the newest block and must be the one that opens.
ok(T.defaultOpen('functions', split.sections, fnText)[3] === true && T.defaultOpen('functions', split.sections, fnText)[0] === false, 'fold policy opens the newest block (last section, not index 0)');

// Real files put the head summary in a `## 当前状态摘要` SECTION (measured on
// functions/dsh插件开发.md), where it is not preamble at all. That section must
// stay expanded and must not be treated as the newest block.
const withSummary = T.splitSections(['# 功能域：beta', '', '## 当前状态摘要（截至 2026-11-19）', '', '- 状态 A', '', '## [2026-10-01] 旧块', '', longBlock(9)].join('\n'));
const openWithSummary = T.defaultOpen('functions', withSummary.sections, 'x'.repeat(5000));
ok(openWithSummary[0] === true, 'a 当前状态摘要 section stays expanded (it IS the current state)');
ok(openWithSummary[1] === true, 'the newest iteration block also opens');
ok(withSummary.sections[0].heading.startsWith('当前状态摘要'), 'the summary is a real section, not preamble');
ok(T.defaultOpen('insights', split.sections, 'short')[0] === true, 'fold policy opens everything in short files');
const idxSections = T.splitSections(indexText).sections;
// defaultOpen is still the fold policy for READING a file section-by-section;
// the index page itself now renders its blocks directly (IndexTables), so this
// asserts the policy alone: table sections open, prose sections fold.
// Sections in the fixture: 功能 / 思想 / 技能 / 道 / 能力台账 / 共识 / 环境常量 / 细节指针.
const idxOpen = T.defaultOpen('index', idxSections, indexText);
ok(idxOpen[0] === true, 'index opens the tables (functions block is open)');
ok(idxSections.findIndex((s) => /^决策共识/.test(s.heading)) >= 0, 'fixture carries the consensus block');
ok(idxOpen[idxSections.findIndex((s) => /^决策共识/.test(s.heading))] === false, 'index folds the prose blocks');
ok(T.resolveHref('../functions/alpha.md', 'insights')?.zone === 'functions', 'insight backlinks resolve to functions');
ok(T.resolveHref('insights/gamma.md', 'functions')?.zone === 'insights', 'insights hrefs resolve');
ok(T.resolveHref('2026-10-18.md', 'daily')?.zone === 'daily', 'daily hrefs resolve');
ok(T.resolveHref('MEMORY.md', 'functions')?.zone === '', 'MEMORY.md resolves to the index');
ok(T.resolveHref('beta.md', 'functions')?.zone === 'functions', 'bare sibling links stay in their zone');
ok(T.resolveHref('https://example.com', 'functions') === null, 'external links are not treated as memory files');
ok(T.plain('[x.md](x.md) **状态**') === 'x.md 状态', 'plain() strips markdown for summaries');
ok(T.relTime(new Date(Date.now() - 3600_000).toISOString()) === '1 小时前', 'relTime renders hours');

// --- live architecture (2026-11-16 user request) -----------------------------
// 架构图的契约：每个节点带**后端真实数量**；数据缺失时如实标 0/未知，
// 不许画出不可观测的漂亮图。这里同时钉住"闭环是否闭合"的判定口径。
{
	// Fixture mirrors the REAL shape measured on 2026-11-16: 4372 usage lines,
	// of which 4125 are self-produced recall exposures covering only 46 files,
	// 16 adoption verdicts, and a 56-row index. The four numbers are deliberately
	// very different — that is exactly the trap this test locks down.
	const model = T.buildArchitecture({
		counts: { daily: 58, functions: 26, insights: 18, dao: 4, capabilities: 11, skills: 7, archived: 2 },
		usage: { signalCount: 4372, recallEvents: 4125, readEvents: 230, verdictEvents: 16, distinctHrefs: 46, indexRows: 56 },
		capture: { enabled: false },
		env: { memoryRoot: 'C:/x/memory', skillRoot: 'C:/x/skills', indexBytes: 10231, indexComfortBytes: 12000, version: '5.29.10' },
		health: { failCount: 0, warnCount: 3 },
	});
	ok(model.layers.length === 5, `architecture draws all five layers (${model.layers.length})`);
	ok(model.layers.find((l) => l.key === 'functions')?.count === 26, 'layer counts come from the server, not hardcoded');
	ok(model.activeLayers === 5, `all five layers report content (${model.activeLayers})`);
	ok(model.loop.length === 4 && model.loop.map((s) => s.key).join(',') === 'write,distill,recall,feedback', 'the loop has the four real stages');
	ok(model.loopClosed === null && model.loop.every((stage) => stage.ok === null), 'historical stock and events leave every stage and the loop unverified');
	// 口径纪律（2026-11-16 用户追问后立）：事件数、去重覆盖数、索引规模是三个
	// 不同事实，图上必须分开标；把曝光当规模就是最贵的那种错。
	ok(model.signals === 4372, 'exposure events are carried as events, not as a size');
	ok(model.indexRows === 56, `index size is tracked separately from exposure (${model.indexRows})`);
	ok(model.distinctHrefs === 46, `dedup coverage is reported separately (${model.distinctHrefs})`);
	ok(model.verdicts === 16, 'adoption (verdicts) is its own field, never folded into exposure');
	ok(model.roots.every((r) => r.path), 'both storage roots come from the server');

	// Missing measurements and explicit zeros must remain distinguishable.
	const empty = T.buildArchitecture({});
	ok(empty.layers.every((l) => l.count === null) && empty.indexRows === null && empty.recallEvents === null, 'missing counts remain unknown in the model');
	const zero = T.buildArchitecture({ counts: { daily: 0, functions: 0, insights: 0, dao: 0, capabilities: 0 }, usage: { indexRows: 0, recallEvents: 0 }, health: { failCount: 0, warnCount: 0 }, capture: { enabled: false } });
	ok(zero.layers.every((l) => l.count === 0) && zero.indexRows === 0 && zero.recallEvents === 0, 'explicit zero counts remain zero');
	const zeroHtml = serialize(FakeReact.createElement(T.Architecture, { model: zero }));
	ok(zeroHtml.includes('体检正常') && zeroHtml.includes('采集未启用') && !zeroHtml.includes('采集状态未知'), 'explicit healthy and disabled states render distinctly');
	const configuredHtml = serialize(FakeReact.createElement(T.Architecture, { model: T.buildArchitecture({ capture: { enabled: true } }) }));
	ok(configuredHtml.includes('采集已配置启用') && !configuredHtml.includes('采集运行中'), 'configured capture does not claim it is running');
	ok(empty.loopClosed === null, 'missing data leaves loop state unverified');
	ok(empty.roots.every((r) => r.active === false), 'missing roots are marked inactive, not invented');

	// 无信号 = 反馈段断开（召回命中会记信号，所以这真的是"没转起来"）
	const noSignal = T.buildArchitecture({ counts: { daily: 5, functions: 2, insights: 1 }, usage: { signalCount: 0 }, env: { memoryRoot: 'r', skillRoot: 's' } });
	ok(noSignal.loop.find((s) => s.key === 'feedback')?.ok === null, 'zero historical events do not prove a broken stage');
	ok(noSignal.loopClosed === null, 'zero events leave loop state unverified');

	// 渲染层：这是**画出来的图**，不是卡片行——断言节点、连线和箭头都在
	const archHtml = serialize(FakeReact.createElement(T.Architecture, { model }));
	ok(count(archHtml, 'data-dmo="arch-node-') >= 9, `diagram draws every layer + context node (${count(archHtml, 'data-dmo="arch-node-')})`);
	ok(!archHtml.includes('data-dmo="arch-loop"') && !archHtml.includes('data-dmo="flow-activity"'), 'repetitive loop and flow activity panels are hidden');
	ok(archHtml.includes('dmo-arch-svg') && archHtml.includes('<svg'), 'the diagram is an SVG drawing, not a row of cards');
	ok((archHtml.match(/marker-end=/g) ?? []).length >= 10, `edges carry arrowheads (${(archHtml.match(/marker-end=/g) ?? []).length})`);
	ok(archHtml.includes('dmo-edge'), 'edges are stroked paths');
	ok(archHtml.includes('闭环未验证') && !archHtml.includes('闭环已闭合') && !archHtml.includes('此处断开'), 'populated historical data never claims a verified loop');
	const openHtml = serialize(FakeReact.createElement(T.Architecture, { model: empty }));
	ok(openHtml.includes('闭环未验证') && !openHtml.includes('此处断开'), 'missing data does not claim a broken loop');
	ok(openHtml.includes('体检状态未知') && openHtml.includes('采集状态未知') && !openHtml.includes('体检正常') && !openHtml.includes('采集未启用'), 'missing health and capture render as unknown');
	const missingNode = elements(FakeReact.createElement(T.Architecture, { model: empty })).find((node) => node.props?.['data-dmo'] === 'arch-node-daily');
	const zeroNode = elements(FakeReact.createElement(T.Architecture, { model: zero })).find((node) => node.props?.['data-dmo'] === 'arch-node-daily');
	ok(serialize(missingNode).includes('>未知<') && serialize(zeroNode).includes('>0<'), 'diagram renders missing and explicit-zero layer counts differently');
	const edgeNodes = elements(FakeReact.createElement(T.Architecture, { model })).filter((node) => node.type === 'g' && node.props?.className === 'dmo-edges')[0].props.children.filter((node) => node.type === 'path');
	ok(edgeNodes.slice(0, 14).every((edge) => edge.props.className.includes('muted') && edge.props.markerEnd === 'url(#dmo-ah-m)'), 'all historical stage edges and arrowheads are neutral');
	const signalNode = elements(FakeReact.createElement(T.Architecture, { model })).find((node) => node.props?.['data-dmo'] === 'arch-node-sig');
	const signalText = serialize(signalNode);
	ok(signalText.includes('召回曝光（未去重）') && signalText.includes('4125') && !signalText.includes('采纳'), 'the exposure node uses recallEvents and does not call verdicts adoption');
	ok(archHtml.includes('4372') && archHtml.includes('正向/纠正 16'), 'total events and positive/correction verdicts remain separately labelled');
	ok(archHtml.includes('C:/x/memory') && archHtml.includes('C:/x/skills'), 'real storage roots are shown');
}

// --- second recall channel (SAG) in the diagram (2026-11-16) -----------------
// Service status belongs to the SAG node and card; the edge shows observed flow.
{
	const base = {
		counts: { daily: 4, functions: 2, insights: 1, dao: 1, capabilities: 1, skills: 7 },
		usage: { signalCount: 10, recallEvents: 8, readEvents: 2, verdictEvents: 1, distinctHrefs: 3, indexRows: 5 },
		env: { memoryRoot: 'r', skillRoot: 's' },
		health: { failCount: 0, warnCount: 0 },
	};

	// 1) fully usable
	const usable = T.buildArchitecture({ ...base, sag: { configured: true, online: true, authorized: true, endpoint: 'http://127.0.0.1:24681' } });
	ok(usable.sag.usable === true, 'a configured+online+authorized channel reports usable');
	const usableHtml = serialize(FakeReact.createElement(T.Architecture, { model: usable }));
	ok(usableHtml.includes('arch-node-sag'), 'the SAG node is drawn');
	ok(usableHtml.includes('只读检索 · 可用'), `the SAG node states the channel works (${usableHtml.includes('只读检索 · 可用')})`);
	ok(usableHtml.includes('SAG 搜索调用 · 返回方向') && usableHtml.includes('只读检索 · 可用'), 'the search call and service availability are labelled separately');
	ok(usableHtml.includes('技能包 7 个') && !usableHtml.includes('技能库 7 项') && usableHtml.includes('条台账') && usableHtml.includes('每日线索（含归档）'), 'skill count is its own fact, distinct from the capability ledger, and daily includes archives');
	ok(usableHtml.includes('使用数据匹配') && usableHtml.includes('flow-edge-e13') && !usableHtml.includes('校准阈值'), 'usage matching is a live observation');
	ok(usableHtml.includes('static-edge-e8') && usableHtml.includes('手工登记') && usableHtml.includes('静态关系（无实时观测）') && !usableHtml.includes('flow-edge-e8'), 'manual Dao registration has a static legend and no flow state');
	ok(!usableHtml.includes('M125 228 L125 294'), 'daily records have no direct index route');
	const nowForUsage = Date.now();
	const usageModel = T.buildArchitecture({ ...base, liveFlow: { edges: { e13: { phase: 'finished', at: nowForUsage, expiresAt: nowForUsage + 10000 } } } });
	const usageHtml = serialize(FakeReact.createElement(T.Architecture, { model: usageModel, flowAt: nowForUsage }));
	ok(usageHtml.includes('使用数据 → 召回匹配：匹配时已读取使用数据') && !usableHtml.includes('匹配时已读取使用数据'), 'usage counts alone cannot light the matching edge');
	ok(elements(FakeReact.createElement(T.Architecture, { model: usable })).some((node) => node.type === 'path' && node.props?.d === 'M800 51 L320 51'), 'on-demand SAG connects to the session rather than the automatic gate');
	ok(count(usableHtml, 'data-dmo="sag-configured"') === 1 && count(usableHtml, 'data-dmo="sag-online"') === 1 && count(usableHtml, 'data-dmo="sag-authorized"') === 1,
		'three independent status rows are rendered');
	ok(!usableHtml.includes('<div class="dmo-dot fail"'), 'a usable channel shows no failing dots');

	// 2) online but the key is rejected — degraded, must NOT look usable
	const unauth = T.buildArchitecture({ ...base, sag: { configured: true, online: true, authorized: false } });
	ok(unauth.sag.usable === false, 'online-but-unauthorized is NOT usable');
	const unauthHtml = serialize(FakeReact.createElement(T.Architecture, { model: unauth }));
	ok(unauthHtml.includes('在线但未授权'), 'the node names the degraded state');
	ok(unauthHtml.includes('被拒：重新签发 key'), 'the failing row says how to fix it');

	// Unknown authorization must not be reported as a rejected key.
	const authUnknown = T.buildArchitecture({ ...base, sag: { configured: true, online: true, authorized: null } });
	const authUnknownHtml = serialize(FakeReact.createElement(T.Architecture, { model: authUnknown }));
	ok(authUnknown.sag.authorized === null && authUnknownHtml.includes('在线 · 鉴权未知') && !authUnknownHtml.includes('被拒：重新签发 key'), 'unknown authorization stays unknown without a rejection claim');
	const authUnknownEdge = elements(FakeReact.createElement(T.Architecture, { model: authUnknown })).find((node) => node.type === 'path' && node.props?.d === 'M800 51 L320 51');
	ok(authUnknownEdge?.props.className.includes('muted') && authUnknownEdge.props.markerEnd === 'url(#dmo-ah-m)', 'unknown authorization has a neutral edge and arrowhead');

	// 3) service down
	const down = T.buildArchitecture({ ...base, sag: { configured: true, online: false, authorized: null } });
	ok(down.sag.usable === false, 'a down service is not usable');
	const downHtml = serialize(FakeReact.createElement(T.Architecture, { model: down }));
	ok(downHtml.includes('不可达'), 'the node says unreachable');
	ok(downHtml.includes('不可达：sag api start'), 'the failing row names the start command');

	// 4) server never reported the field — unknown must NOT be drawn as working
	const unknown = T.buildArchitecture(base);
	ok(unknown.sag.known === false, 'a missing sag field is reported as unknown');
	ok(unknown.sag.usable === false, 'unknown is never treated as usable');
	const unknownHtml = serialize(FakeReact.createElement(T.Architecture, { model: unknown }));
	ok(unknownHtml.includes('状态未上报'), 'the node declares the status unknown');
	ok(unknownHtml.includes('服务器未上报 SAG 状态'), 'the card explains why it is unknown');
	ok(unknownHtml.includes('dmo-edge muted'), 'unknown keeps the muted style, not the success style');

	// Service availability alone must never imply that a query is in progress.
	const sagEdgeOf = (model, flowAt) => elements(FakeReact.createElement(T.Architecture, { model, flowAt }))
		.find((n) => n.props?.['data-dmo'] === 'flow-edge-e15');
	for (const service of [usable, unauth, down, unknown]) {
		ok(sagEdgeOf(service)?.props.className.includes('flow-unknown'), 'service state alone leaves query activity unknown');
	}
	const now = Date.now();
	for (const [phase, tone] of [['active', 'business'], ['finished', 'warn'], ['failed', 'danger']]) {
		const flowing = T.buildArchitecture({ ...base, sag: { configured: true, online: false, authorized: false }, liveFlow: { edges: { e15: { phase, at: now, expiresAt: now + 10000 } } } });
		ok(sagEdgeOf(flowing, now)?.props.className.includes(`flow-${phase} ${tone}`), `${phase} query event draws its legend tone regardless of service status`);
		ok(sagEdgeOf(flowing, now - 120_001)?.props.className.includes('flow-unknown'), `${phase} query event becomes unknown when flow data is stale`);
	}
	const legendSwatches = elements(FakeReact.createElement(T.Architecture, { model: usable }))
		.filter((n) => n.type === 'line' && typeof n.props?.className === 'string' && n.props.className.includes('dmo-edge'));
	ok(legendSwatches.length === 5 && legendSwatches.some(n => n.props.className === 'dmo-edge muted') && legendSwatches.some(n => n.props.className === 'dmo-edge muted dashed'), 'the legend distinguishes static relations from unknown live activity');

	// CARD PROP FORWARDING (real-host bug, 2026-11-16): Card used to accept only
	// {children, tight, className} and silently drop everything else, so every
	// `data-dmo` tag on a card vanished from the DOM. The serializer showed the
	// attribute, the browser did not — the test was green while the live panel
	// had no hook to find the card. Assert it on the card element itself.
	ok(usableHtml.includes('data-dmo="arch-sag"'),
		'the SAG card keeps its data-dmo hook through Card (it was dropped before 2026-11-16)');
	// And the same trap on the two pre-existing cards, which lost their hooks too.
	ok(usableHtml.includes('data-dmo="arch-roots"') && usableHtml.includes('data-dmo="arch-caps"'),
		'every card data-dmo hook survives (arch-roots / arch-caps)');

	// ── real-time badge (2026-11-16 "做成监控面板") ──────────────────────────
	// The badge must state the CHANNEL, not the intent: "live" only when a
	// pushed event actually arrived recently; otherwise it must say it fell back
	// to polling, because a monitor that claims realtime while polling lies about
	// its own freshness.
	const liveHtml = serialize(FakeReact.createElement(T.Architecture, { model: usable, live: true, lastEventAt: Date.now() - 3000, fallback: false }));
	ok(liveHtml.includes('data-dmo="arch-live-badge"'), 'the live badge is rendered');
	ok(liveHtml.includes('推送连接正常'), `a recent pushed event reads as live (${liveHtml.includes('推送连接正常')})`);
	ok(!liveHtml.includes('轮询降级'), 'live mode does not claim to be degraded');

	// A stale stream (older than 90s) must NOT read as live even if the flag says so.
	const staleHtml = serialize(FakeReact.createElement(T.Architecture, { model: usable, live: true, lastEventAt: Date.now() - 120_000, fallback: false }));
	ok(staleHtml.includes('推送连接不可用'), 'a stale event turns the badge into the polling fallback');

	// No SSE at all (EventSource unavailable / server without the route).
	const pollHtml = serialize(FakeReact.createElement(T.Architecture, { model: usable, live: false, lastEventAt: null, fallback: true }));
	ok(pollHtml.includes('推送连接不可用 · 轮询（30s）'), 'without a stream the badge states the real cadence');
}

// --- diagram navigation must never dead-end (2026-11-16 user report) ---------
// "功能图块点击跳转空白页": every node was clickable and its key went straight to
// setView({kind:'zone', zone:key}). Nodes that are NOT zones (index/ctx/gate/sig/
// src/sag) looked up an undefined /list source, no branch matched, `main` stayed
// null — a blank page with no message and no way back.
{
	const model = T.buildArchitecture({
		counts: { daily: 3, functions: 2, insights: 1, dao: 1, capabilities: 1 },
		usage: { signalCount: 5, recallEvents: 4, readEvents: 1, verdictEvents: 0, distinctHrefs: 2, indexRows: 3 },
		env: { memoryRoot: 'r', skillRoot: 's' },
		health: { failCount: 0, warnCount: 0 },
	});
	const html = serialize(FakeReact.createElement(T.Architecture, { model, onZone: () => {} }));

	// Read the rendered <g> tags: the attribute set on each node tells us whether
	// it advertises itself as a link. This is the DOM the browser actually gets,
	// which is the level the bug lived at (the React props looked fine).
	const nodeTags = {};
	for (const m of html.matchAll(/<g([^>]*data-dmo="arch-node-([a-z]+)"[^>]*)>/g)) {
		nodeTags[m[2]] = m[1];
	}
	ok(Object.keys(nodeTags).length >= 9, `all diagram nodes render (${Object.keys(nodeTags).length})`);
	ok(html.includes('dmo-node clickable'), 'the zone nodes are still clickable');

	// Zone nodes must be buttons (they have pages).
	for (const key of ['daily', 'functions', 'insights', 'dao', 'capabilities', 'skills']) {
		ok(nodeTags[key] !== undefined, `${key} node renders`);
		ok(/role="button"/.test(nodeTags[key]), `${key} has a page and must be clickable`);
		ok(/clickable/.test(nodeTags[key]), `${key} must look clickable`);
	}
	// The skill ladder must be ON the diagram, not only a number in the storage
	// card: the memory ladder ends at a host bundle, and leaving it out made the
	// picture look like distillation stops at 道 (2026-11-30 review).
	ok(html.includes('结晶技能'), 'the crystallization node is drawn');
	// These are LIVE edges: crystallization/activation are this plugin's own tool
	// writes, so they must render as flow edges (and degrade to unknown without an
	// observation) rather than a permanently static dashed line.
	for (const key of ['e16', 'e17']) {
		ok(html.includes(`flow-edge-${key}`), `${key} is a live flow edge, not a static decoration`);
	}
	ok(/flow-unknown[^>]*flow-edge-e16|flow-edge-e16[^>]*flow-unknown/.test(html), 'the crystallization edge is unknown until a real write is observed');
	// index has a page too (the MEMORY.md registry at zone '').
	ok(/role="button"/.test(nodeTags.index), 'the index node links to the MEMORY.md registry');
	ok(/role="button"/.test(nodeTags.inbox), 'the issue inbox opens its real panel');

	// Structural nodes: no button role, no clickable class — nothing to dead-end on.
	for (const key of ['src', 'sag', 'ctx', 'gate', 'sig']) {
		ok(nodeTags[key] !== undefined, `${key} node renders`);
		ok(!/role="button"/.test(nodeTags[key]), `${key} is structural and must not pose as a link`);
		ok(!/clickable/.test(nodeTags[key]), `${key} must not look clickable`);
	}

	const seen = [];
	const nodes = elements(FakeReact.createElement(T.Architecture, { model, onZone: (target) => seen.push(target) }));
	nodes.find((n) => n.props?.['data-dmo'] === 'arch-node-inbox')?.props.onClick();
	ok(seen[0]?.kind === 'inbox', 'the diagram navigates to the issue inbox');
	for (const key of ['memory-body-read', 'health-file-read', 'issue-posted', 'issue-read', 'issue-disposition', 'issue-recheck-input', 'issue-rechecked']) {
		const edge = nodes.find((n) => n.props?.['data-dmo'] === `flow-edge-${key}`);
		ok(edge?.props.className.includes('flow-unknown'), `${key} stays unknown without an observation`);
	}
}

console.log(failures === 0 ? 'UI ALL PASS' : `${failures} UI FAILURES`);
process.exit(failures === 0 ? 0 : 1);
