// Phase 1 F11 acceptance: the three real L0 write entries must refuse an
// untrusted promotion and leave the official dao/ bytes unchanged.
//   - memory_dao with explicit status=active
//   - memory_dao with status omitted (writes a CANDIDATE, never official)
// The omitted case no longer reaches the ticket gate at all: since 2026-12-01 a
// missing status means "candidate", so the bypass it used to represent is gone.
// It is kept here as the assertion that the default can never create official
// bytes without saying status:active out loud.
//   - panel POST /api/memory-org/axiom-action action=confirm
// A trusted issuer is configured in the fixture; no ticket is supplied, so
// every write must be refused with a stable f11 reason and zero side effects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { contextSection, versionsSection } from '../src/source-context.js';

const VALID_DAO_BODY = [
	'## 三种形态', '',
	'- 一种：自证。',
	'- 两种：外物。', '',
	'## 依据展开', '',
	'这几条法共同指向同一件事，因此合起来成为一条道。', '',
	'## 边界', '',
	'- 当产出者不在回路之内时，此判据不成立。', '',
].join('\n');
const PROPOSITION = '秩序与混乱会互相转化，各自演化出不同的结构';
const SOURCE_NAMES = ['一', '二', '三', '四', '五'];
const TRUSTED = 'human-gate';
const CONTEXT = { genesis: { original_problem: 'problem', origin_reference_frame: 'frame', explicit_premises: ['premise'], unknown_boundaries: [], creator_context: 'unknown' }, validated_in: [], invalidated_in: [], last_context_check: '2026-12-06T00:00:00Z' };
const hash = text => createHash('sha256').update(text).digest('hex');
const FUNCTION_TEXT = '# function\n';
const FUNCTION_VERSIONS = { alpha: hash(FUNCTION_TEXT), zebra: hash(FUNCTION_TEXT) };
const LAW_TEXT = `# law\n\n> 来源：[functions/alpha.md](../functions/alpha.md)、[functions/zebra.md](../functions/zebra.md)\n\n${contextSection(CONTEXT)}\n${versionsSection(FUNCTION_VERSIONS)}`;
const LAW_VERSIONS = Object.fromEntries(SOURCE_NAMES.map(n => [`法${n}`, hash(LAW_TEXT)]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));

async function snapshot(root) {
	const files = new Map();
	const dirs = [];
	const walk = async (current) => {
		for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
			const full = path.join(current, entry.name);
			const rel = path.relative(root, full).split(path.sep).join('/');
			if (entry.isDirectory()) { dirs.push(rel); await walk(full); }
			else files.set(rel, await readFile(full));
		}
	};
	await walk(root);
	return { dirs: dirs.sort(), files: [...files.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1) };
}

async function fixture(t, gateOverrides = {}) {
	const home = await mkdtemp(path.join(tmpdir(), 'f11-entry-gate-'));
	const root = path.join(home, 'memory');
	const skills = path.join(home, 'skills');
	// Do not touch process.env.DSH_HOME: the combined suite runs test files in
	// one process, and other fixtures patch global builtins concurrently.
	await mkdir(path.join(root, 'functions'), { recursive: true });
	await mkdir(path.join(root, 'insights'), { recursive: true });
	await mkdir(path.join(root, 'dao', '_candidates'), { recursive: true });
	await mkdir(skills, { recursive: true });
	await writeFile(path.join(root, 'MEMORY.md'), '# 隔离测试索引\n', 'utf8');
	for (const n of ['alpha', 'zebra']) await writeFile(path.join(root, 'functions', `${n}.md`), FUNCTION_TEXT, 'utf8');
	for (const n of SOURCE_NAMES) await writeFile(path.join(root, 'insights', `法${n}.md`), LAW_TEXT, 'utf8');
	t.after(async () => {
		assert.ok(path.basename(home).startsWith('f11-entry-gate-'));
		await rm(home, { recursive: true, force: true });
	});

	const tools = new Map();
	let route;
	const noop = () => {};
	const ctx = {
		tools: { register: (def) => { tools.set(def.name, def); return noop; } },
		on: () => noop,
		get: name => name === 'valves' ? { validateGenesis: () => ({ ok: true, missing_fields: [] }) } : undefined,
		systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
		inject(_names, cb) {
			cb({
				webServer: { register(r) { if (r.path === '/api/memory-org') route = r.handler; return noop; } },
				connection: { requestRejection() { return undefined; } },
				effect: (f) => f(),
			});
		},
	};
	const mod = await import('../server.js');
	const config = {
		memoryRoot: root, skillRoot: skills,
		dshRoot: process.env.DSH_INSTALL_DIR,
		// F11 gate: a trusted issuer is configured; use a fixed clock so the
		// positive-case ticket stays within its TTL across the test.
		...(gateOverrides === null ? {} : { axiomTicketGate: { enabled: true, trustedIssuers: [TRUSTED], now: () => 1_000_000, ...gateOverrides } }),
	};
	const dispose = mod.apply(ctx, config);
	if (typeof dispose === 'function') t.after(() => dispose());
	assert.equal(typeof route, 'function', 'the real panel route must be registered');
	const dao = tools.get('memory_dao');
	assert.ok(dao?.execute, 'the real memory_dao executor must be registered');

	async function tpost(body) {
		const bytes = Buffer.from(JSON.stringify(body), 'utf8');
		const req = { method: 'POST', url: '/api/memory-org/axiom-action', async *[Symbol.asyncIterator]() { yield bytes; } };
		let status; let payload;
		const res = { writeHead(code) { status = code; }, end(v) { payload = v; } };
		await route(req, res);
		return { status, body: JSON.parse(payload) };
	}
	return { home, root, dao, tpost };
}

const writeArgs = (status) => ({
	name: '测试道', proposition: PROPOSITION, extractedFrom: SOURCE_NAMES.map((n) => `法${n}`),
	body: VALID_DAO_BODY, source_context: CONTEXT, source_versions: LAW_VERSIONS, ...(status ? { status } : {}),
});

async function assertRefused(t, invoke, gateOverrides = {}) {
	const f = await fixture(t, gateOverrides);
	const before = await snapshot(f.root);
	const outcome = await invoke(f).then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: e }));
	const after = await snapshot(f.root);
	assert.deepEqual(after, before, 'the whole memory root must stay byte-identical');
	return outcome;
}

test('F11: memory_dao explicit status=active refuses without a ticket', async (t) => {
	const outcome = await assertRefused(t, (f) => f.dao.execute(writeArgs('active'), {}));
	assert.equal(outcome.ok, false, 'an unticketed official write must reject');
	assert.match(String(outcome.error?.code ?? outcome.error?.reason ?? outcome.error?.message ?? outcome.error), /f11_missing_ticket/);
});

test('memory_dao with status omitted writes a CANDIDATE, never an official entry', async (t) => {
	const f = await fixture(t);
	const result = await f.dao.execute(writeArgs(undefined), {});
	assert.equal(result.status, 'candidate', 'omitting status must default to the candidate layer');
	// The formal file must not exist: the promotion step cannot be skipped by
	// simply not mentioning status (the old default wrote official bytes).
	await assert.rejects(readFile(path.join(f.root, 'dao', '测试道.md'), 'utf8'), { code: 'ENOENT' });
	const cand = await readFile(path.join(f.root, 'dao', '_candidates', '测试道.md'), 'utf8');
	assert.match(cand, /候选公理/, 'the candidate file records that it is not yet in force');
});

// Build a structurally valid ticket for the standard write candidate.
async function validTicket(overrides = {}) {
	const { randomUUID } = await import('node:crypto');
	const { axiomDigest } = await import('../src/f11-gate.js');
	const digest = axiomDigest({ ...writeArgs('active'), body: VALID_DAO_BODY.trim() });
	return {
		ticketId: `axiom-ticket:${randomUUID()}`, issuer: TRUSTED,
		candidateDigest: digest, baseVersion: 'initial', operation: 'activate',
		issuedAt: 1_000_000, expiresAt: 1_000_000 + 300_000,
		...overrides,
	};
}

test('F11: an expired ticket is refused at the memory_dao entry', async (t) => {
	const ticket = await validTicket({ issuedAt: 1, expiresAt: 2 });
	const outcome = await assertRefused(t, (f) => f.dao.execute({ ...writeArgs('active'), ticket }, {}));
	assert.equal(outcome.ok, false);
	assert.match(String(outcome.error?.code ?? outcome.error?.reason ?? outcome.error?.message ?? outcome.error), /f11_expired/);
});

test('F11: a wrong-version ticket is refused at the memory_dao entry', async (t) => {
	const ticket = await validTicket({ baseVersion: 'some-other-version' });
	const outcome = await assertRefused(t, (f) => f.dao.execute({ ...writeArgs('active'), ticket }, {}));
	assert.equal(outcome.ok, false);
	assert.match(String(outcome.error?.code ?? outcome.error?.reason ?? outcome.error?.message ?? outcome.error), /f11_version_mismatch/);
});

test('F11: a self-attested ticket is refused at the memory_dao entry', async (t) => {
	// principal equals issuer -> the candidate claims to be its own approver.
	const ticket = await validTicket({ selfAttested: true });
	const outcome = await assertRefused(t, (f) => f.dao.execute({ ...writeArgs('active'), issuer: TRUSTED, ticket }, {}));
	assert.equal(outcome.ok, false);
	assert.match(String(outcome.error?.code ?? outcome.error?.reason ?? outcome.error?.message ?? outcome.error), /f11_self_attested/);
});

test('F11: no trusted issuer configured refuses even a valid ticket', async (t) => {
	const ticket = await validTicket();
	const outcome = await assertRefused(t, (f) => f.dao.execute({ ...writeArgs('active'), ticket }, {}),
		{ trustedIssuers: [] });
	assert.equal(outcome.ok, false);
	assert.match(String(outcome.error?.code ?? outcome.error?.reason ?? outcome.error?.message ?? outcome.error), /f11_untrusted_issuer/);
});

test('F11: a forged complete ticket cannot authorize an official write', async (t) => {
	const ticket = await validTicket();
	const outcome = await assertRefused(t, (f) => f.dao.execute({ ...writeArgs('active'), ticket }, {}));
	assert.equal(outcome.ok, false);
	assert.equal(outcome.error.code, 'f11_verifier_unavailable');
});

test('F11: gate remains enabled for default and explicitly disabled configurations', async () => {
	const { createAxiomTicketGate } = await import('../src/f11-gate.js');
	assert.equal(createAxiomTicketGate().enabled, true);
	assert.equal(createAxiomTicketGate({ enabled: false }).enabled, true);
});

test('F11: omitted gate configuration cannot authorize an official write', async (t) => {
	const outcome = await assertRefused(t, (f) => f.dao.execute(writeArgs('active'), {}), null);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.error.code, 'f11_untrusted_issuer');
});

test('F11: enabled false cannot authorize an official write with a complete ticket', async (t) => {
	const ticket = await validTicket();
	const outcome = await assertRefused(t, (f) => f.dao.execute({ ...writeArgs('active'), ticket }, {}), { enabled: false });
	assert.equal(outcome.ok, false);
	assert.equal(outcome.error.code, 'f11_verifier_unavailable');
});

test('an explicitly replaced proposition does not compete with its candidate at the Dao limit', async (t) => {
	const f = await fixture(t);
	const { axiomDigest } = await import('../src/f11-gate.js');
	const { MAX_DAO_ENTRIES } = await import('../src/layer-gate.js');
	const old = path.join(f.root, 'dao', 'prior.md');
	const proposition = `${PROPOSITION}，当原有边界发生变化时两者又会相互生成新的形态`;
	const text = `## 命题\n\n${proposition}\n`;
	await writeFile(old, text, 'utf8');
	const other = path.join(f.root, 'dao', 'other-0.md');
	await writeFile(other, text, 'utf8');
	const args = { ...writeArgs('candidate'), proposition, supersedes: 'prior' };
	await assert.rejects(f.dao.execute(args, {}), /dao_proposition_duplicate:.*other-0\.md/);
	for (let i = 0; i < MAX_DAO_ENTRIES - 1; i++) {
		await writeFile(path.join(f.root, 'dao', `other-${i}.md`), `# 独立命题 ${i}\n`, 'utf8');
	}
	const review = await f.dao.execute(args, {});
	assert.equal(review.status, 'candidate');
	assert.equal(review.supersedes, 'prior');
	assert.match(await readFile(review.path, 'utf8'), /拟取代：\[prior\]\(\.\.\/prior\.md\)/);
	assert.equal(await readFile(old, 'utf8'), text);
	const activation = { ...args, status: 'active' };
	await assert.rejects(f.dao.execute(activation, {}), { code: 'f11_missing_ticket' });
	assert.equal(await readFile(old, 'utf8'), text);
	const ticket = await validTicket({ candidateDigest: axiomDigest({ ...activation, body: VALID_DAO_BODY.trim() }) });
	const before = await snapshot(f.root);
	await assert.rejects(f.dao.execute({ ...activation, ticket }, {}), { code: 'f11_verifier_unavailable' });
	assert.deepEqual(await snapshot(f.root), before, 'refused activation must not alter the prior entry or any other bytes');
	assert.equal(await readFile(old, 'utf8'), text);
});

test('F11: panel confirm refuses a forged complete ticket without side effects', async (t) => {
	const f = await fixture(t, { enabled: false });
	await f.dao.execute(writeArgs('candidate'), {});
	const before = await snapshot(f.root);
	const ticket = await validTicket({ operation: 'confirm' });
	const result = await f.tpost({ action: 'confirm', name: '测试道', ticket });
	assert.equal(result.status, 403);
	assert.equal(result.body.error, 'f11_verifier_unavailable');
	assert.deepEqual(await snapshot(f.root), before);
});

test('F11: panel axiom-action confirm refuses without a ticket', async (t) => {
	const f = await fixture(t);
	await f.dao.execute(writeArgs('candidate'), {});
	const before = await snapshot(f.root);
	const result = await f.tpost({ action: 'confirm', name: '测试道' });
	const after = await snapshot(f.root);
	assert.deepEqual(after, before, 'the whole memory root must stay byte-identical');
	assert.equal(result.status, 403, 'the F11 gate must reject before the safe-delete guard');
	assert.match(String(result.body.error), /f11_missing_ticket/, 'the rejection must name the F11 reason, not a generic guard');
});
