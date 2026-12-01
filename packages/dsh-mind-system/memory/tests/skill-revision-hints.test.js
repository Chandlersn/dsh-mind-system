/**
 * Use → improve: repeated in-use failures must turn into a DIRECTED hint.
 *
 * Re-crystallizing a skill was always possible; what was missing is a record of
 * WHERE it failed, which made every revision a guess. These assertions cover the
 * rules that keep the hint honest:
 *   · one complaint is noise, three of a kind is a pattern;
 *   · the same complaint on the SAME step groups; on different steps it does not;
 *   · no feedback is reported as "no feedback", never as "fine";
 *   · old complaints age out of the window instead of accumulating forever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { skillRevisionHints } from '../server.js';

const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 86_400_000;
const HREF = 'skills/example/SKILL.md';
const fb = (over = {}) => ({ href: HREF, kind: 'feedback', feedbackKind: 'ambiguous', step: 2, detail: '不知道要不要带项目参数', t: new Date(NOW - DAY).toISOString(), ...over });

test('a single complaint is not yet a pattern', () => {
	const { hints, reason } = skillRevisionHints([fb(), fb()], { now: NOW });
	assert.deepEqual(hints, []);
	assert.equal(reason, 'below-threshold');
});

test('three complaints of the same kind on the same step become a directed hint', () => {
	const { hints, reason } = skillRevisionHints([fb(), fb(), fb()], { now: NOW });
	assert.equal(reason, 'repeated-feedback');
	assert.equal(hints.length, 1);
	assert.equal(hints[0].step, 2);
	assert.equal(hints[0].count, 3);
	assert.match(hints[0].action, /第 2 步/, 'the hint must name the step, not just the skill');
	assert.match(hints[0].action, /表述含糊/);
	assert.equal(hints[0].samples.length, 3);
});

test('the same complaint on DIFFERENT steps does not group into one hint', () => {
	const rows = [fb({ step: 1 }), fb({ step: 2 }), fb({ step: 3 })];
	const { hints } = skillRevisionHints(rows, { now: NOW });
	assert.deepEqual(hints, [], 'three different places are three single complaints, not one pattern');
});

test('different kinds on one step do not merge', () => {
	const rows = [fb({ feedbackKind: 'ambiguous' }), fb({ feedbackKind: 'missing' }), fb({ feedbackKind: 'drift' })];
	assert.deepEqual(skillRevisionHints(rows, { now: NOW }).hints, []);
});

test('a complaint with no step still produces a whole-skill hint', () => {
	const rows = [fb({ step: null }), fb({ step: null }), fb({ step: null })];
	const { hints } = skillRevisionHints(rows, { now: NOW });
	assert.equal(hints.length, 1);
	assert.equal(hints[0].step, null);
	assert.match(hints[0].action, /整体流程/);
});

test('no feedback is reported as missing evidence, not as health', () => {
	const { hints, reason } = skillRevisionHints([], { now: NOW });
	assert.deepEqual(hints, []);
	assert.equal(reason, 'no-feedback', 'silence must not read as "the skill is fine"');
});

test('complaints older than the window age out', () => {
	const old = fb({ t: new Date(NOW - 200 * DAY).toISOString() });
	const { hints, reason } = skillRevisionHints([old, old, old], { now: NOW, windowDays: 60 });
	assert.deepEqual(hints, []);
	assert.equal(reason, 'no-feedback');
});

test('non-feedback usage rows are ignored', () => {
	const rows = [{ href: HREF, kind: 'read', t: new Date(NOW).toISOString() },
		{ href: HREF, kind: 'recall', t: new Date(NOW).toISOString() }];
	assert.deepEqual(skillRevisionHints(rows, { now: NOW }).hints, []);
});

test('two skills are reported separately and sorted by severity', () => {
	const other = 'skills/other/SKILL.md';
	const rows = [
		fb(), fb(), fb(),
		fb({ href: other }), fb({ href: other }), fb({ href: other }), fb({ href: other }),
	];
	const { hints } = skillRevisionHints(rows, { now: NOW });
	assert.equal(hints.length, 2);
	assert.equal(hints[0].href, other, 'the loudest signal sorts first');
	assert.equal(hints[0].count, 4);
});

test('the threshold is configurable but defaults to three', () => {
	const rows = [fb(), fb()];
	assert.deepEqual(skillRevisionHints(rows, { now: NOW }).hints, []);
	assert.equal(skillRevisionHints(rows, { now: NOW, minRepeats: 2 }).hints.length, 1);
});

test('malformed rows do not crash or fabricate a hint', () => {
	const rows = [null, undefined, {}, { kind: 'feedback' }, { kind: 'feedback', href: HREF, t: 'not-a-date' }];
	const { hints } = skillRevisionHints(rows, { now: NOW });
	assert.ok(Array.isArray(hints));
	assert.ok(hints.every((h) => Number.isInteger(h.count) && h.count >= 3));
});
