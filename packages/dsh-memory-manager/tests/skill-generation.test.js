/**
 * Skill generation telemetry: did the CURRENT body get used after it was written?
 *
 * Why this matters (2026-11-30, borrowed from Hermes' patch_generation idea but
 * re-derived from content): a skill can stay `active` while its rewritten
 * procedure is never exercised again. "Approved earlier, body since replaced"
 * is exactly the drift that a status field alone cannot show. We derive the
 * generation from a digest of the body, so a direct edit by the user counts as a
 * new generation too — no stored counter to drift.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { skillGenerationOf } from '../server.js';
import { summarizeUsage } from '../src/usage.js';

const HREF = 'skills/example/SKILL.md';
const at = (minute) => Date.parse(`2026-11-30T10:${String(minute).padStart(2, '0')}:00.000Z`);

test('the generation is derived from content, so identical bodies share it', () => {
	const a = skillGenerationOf('---\nname: x\n---\n\nbody\n');
	const b = skillGenerationOf('---\nname: x\n---\n\nbody\n');
	const c = skillGenerationOf('---\nname: x\n---\n\nDIFFERENT body\n');
	assert.equal(a, b, 'same bytes must produce the same generation');
	assert.notEqual(a, c, 'a changed body must produce a new generation');
	assert.match(a, /^[0-9a-f]{8}$/u);
});

test('CRLF and LF are the same revision', () => {
	assert.equal(skillGenerationOf('a\r\nb\r\n'), skillGenerationOf('a\nb\n'));
});

test('uses recorded AFTER the rewrite count as reuse of the new generation', () => {
	const gen1 = skillGenerationOf('v1');
	const gen2 = skillGenerationOf('v2');
	const items = summarizeUsage([
		{ href: HREF, kind: 'read', ms: at(1) },
		{ href: HREF, kind: 'lifecycle', note: 'crystallize', generation: gen1, ms: at(2) },
		{ href: HREF, kind: 'read', ms: at(3) },
		{ href: HREF, kind: 'lifecycle', note: '重结晶', generation: gen2, ms: at(4) },
		{ href: HREF, kind: 'read', ms: at(5) },
	]);
	const row = items.find((i) => i.href === HREF);
	assert.equal(row.generation, gen2);
	assert.equal(row.reusedAfterRewrite, true, 'a read after the last write must count');
});

test('a rewrite with no later engagement is reported as not reused', () => {
	const gen1 = skillGeneratedForTest('v1');
	const gen2 = skillGeneratedForTest('v2');
	const items = summarizeUsage([
		{ href: HREF, kind: 'read', ms: at(1) },
		{ href: HREF, kind: 'lifecycle', generation: gen1, ms: at(2) },
		{ href: HREF, kind: 'read', ms: at(3) },
		{ href: HREF, kind: 'lifecycle', generation: gen2, ms: at(4) },
	]);
	const row = items.find((i) => i.href === HREF);
	assert.equal(row.generation, gen2);
	assert.equal(row.reusedAfterRewrite, false, 'the drift signal: rewritten, then never used');
});

test('rows with no generation data stay unknown, never a false "not reused"', () => {
	const items = summarizeUsage([
		{ href: HREF, kind: 'read', ms: at(1) },
		{ href: HREF, kind: 'lifecycle', note: 'crystallize', ms: at(2) },
	]);
	const row = items.find((i) => i.href === HREF);
	assert.equal(row.generation, null);
	assert.equal(row.reusedAfterRewrite, null, 'absent evidence must not be reported as zero');
});

test('recall exposure after a rewrite is NOT reuse', () => {
	const gen2 = skillGeneratedForTest('v2');
	const items = summarizeUsage([
		{ href: HREF, kind: 'lifecycle', generation: gen2, ms: at(2) },
		{ href: HREF, kind: 'recall', ms: at(3) },
	]);
	const row = items.find((i) => i.href === HREF);
	assert.equal(row.reusedAfterRewrite, false, 'being injected is not being used');
});

function skillGeneratedForTest(seed) {
	return skillGenerationOf(seed);
}
