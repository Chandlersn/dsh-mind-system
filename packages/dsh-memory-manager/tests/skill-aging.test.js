/**
 * Skill aging policy: active → stale → archive, and the edges that must NOT move.
 *
 * The policy is a decision function, so it is tested as one. Two of these
 * assertions are borrowed rules that a "cleanup" reflex would break:
 *   · a skill with ZERO recorded uses is never aged (absence of evidence);
 *   · a candidate is never aged (it is a draft awaiting evidence, not neglected).
 * Nothing here deletes: 'archive' means the caller moves the bundle somewhere
 * the host stops scanning, and the body is still recoverable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { skillAging } from '../server.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const entry = (over = {}) => ({ status: 'active', uses: 5, last: NOW - 10 * DAY, ...over });
const policy = { staleAfterDays: 90, archiveAfterDays: 180, enabled: true };

test('recently used active skill stays', () => {
	assert.equal(skillAging(entry(), NOW, policy), 'keep');
});

test('unused past the stale window is labelled stale, not removed', () => {
	assert.equal(skillAging(entry({ last: NOW - 100 * DAY }), NOW, policy), 'stale');
});

test('unused past the archive window is proposed for archive', () => {
	assert.equal(skillAging(entry({ last: NOW - 200 * DAY }), NOW, policy), 'archive');
});

test('exactly on the boundary is already aging (>= not >)', () => {
	assert.equal(skillAging(entry({ last: NOW - 90 * DAY }), NOW, policy), 'stale');
	assert.equal(skillAging(entry({ last: NOW - 180 * DAY }), NOW, policy), 'archive');
});

test('ZERO uses is absence of evidence, never staleness', () => {
	const ancient = entry({ uses: 0, last: NOW - 999 * DAY });
	assert.equal(skillAging(ancient, NOW, policy), 'keep', 'a never-used skill must not be aged out');
});

test('a candidate is never aged', () => {
	assert.equal(skillAging(entry({ status: 'candidate', last: NOW - 999 * DAY }), NOW, policy), 'skip');
});

test('a retired skill is never re-aged', () => {
	assert.equal(skillAging(entry({ status: 'retired', last: NOW - 999 * DAY }), NOW, policy), 'skip');
});

test('disabled policy ages nothing', () => {
	assert.equal(skillAging(entry({ last: NOW - 999 * DAY }), NOW, { ...policy, enabled: false }), 'skip');
});

test('missing or malformed activity stays put instead of guessing', () => {
	assert.equal(skillAging(entry({ last: 0 }), NOW, policy), 'keep');
	assert.equal(skillAging(entry({ last: null }), NOW, policy), 'keep');
	assert.equal(skillAging(entry({ last: NOW + 5 * DAY }), NOW, policy), 'keep', 'a future stamp must not age a skill');
	assert.equal(skillAging(null, NOW, policy), 'skip');
});

test('a stale skill that is used again returns to active (activity wins)', () => {
	// The caller compares the policy result against the CURRENT status; a fresh
	// `last` makes the decision 'keep', which is what flips stale back to active.
	assert.equal(skillAging(entry({ last: NOW - 1 * DAY }), NOW, policy), 'keep');
});
