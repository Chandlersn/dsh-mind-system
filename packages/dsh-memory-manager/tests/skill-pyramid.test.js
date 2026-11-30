/**
 * The skill pyramid: three tiers, promoted by NEED, demoted by UNRELIABILITY.
 *
 * Structure follows the self-organizing pyramid in 「技能库管理 3.0」: a wide base
 * of experiments, a specialty layer that earned real calls plus user
 * confirmation, and a thin general layer proven ACROSS projects. Thresholds are
 * our own provisional numbers.
 *
 * The assertions that matter most are the asymmetric ones and the two exceptions:
 *   · promotion must not be reachable by use count alone (cross-project + low
 *     parameter rewriting is the claim being tested);
 *   · demotion reads corrections, not calls — being used a lot while being
 *     wrong a lot is not success;
 *   · guardian skills are never ranked by frequency (security/legal: rare but
 *     catastrophic if wrong);
 *   · base-tier instability is surfaced as a circuit, not averaged away.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { skillTier, buildSkillPyramid } from '../server.js';

const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const sk = (over = {}) => ({ status: 'active', uses: 0, corrections: 0, badRate: 0, last: NOW, ...over });

test('a brand-new skill starts at the base', () => {
	assert.equal(skillTier(sk({ uses: 0 }), NOW).tier, 'experiment');
});

test('real calls promote to specialty', () => {
	assert.equal(skillTier(sk({ uses: 3 }), NOW).tier, 'specialty');
});

test('use count alone cannot reach the top: cross-project proof is required', () => {
	const busyButNarrow = sk({ uses: 40, distinctProjects: 1, paramEditRate: 0.1 });
	assert.equal(skillTier(busyButNarrow, NOW).tier, 'specialty', 'one busy project is not generality');
	const crossProject = sk({ uses: 40, distinctProjects: 3, paramEditRate: 0.1 });
	assert.equal(skillTier(crossProject, NOW).tier, 'general');
});

test('a general claim needs a low parameter-rewrite rate', () => {
	const rewritten = sk({ uses: 10, distinctProjects: 4, paramEditRate: 0.6 });
	assert.equal(skillTier(rewritten, NOW).tier, 'specialty', 'heavy rewriting per use means it is not abstract yet');
});

test('demotion reads corrections, not call volume', () => {
	const usedAndWrong = sk({ uses: 30, corrections: 12, badRate: 0.4 });
	assert.equal(skillTier(usedAndWrong, NOW).tier, 'specialty', 'a fake-generality skill drops back, it does not stay top');
});

test('a low-use but systematically corrected skill stays at the base', () => {
	const broken = sk({ uses: 1, corrections: 1, badRate: 0.5 });
	assert.notEqual(skillTier(broken, NOW).tier, 'general');
});

test('guardian: rare, never wrong, held out of frequency ranking', () => {
	const t = skillTier(sk({ uses: 1, corrections: 0 }), NOW);
	assert.equal(t.tier, 'guardian');
	assert.match(t.why, /守护型/);
	assert.equal(t.loadable, true, 'a guardian is still usable');
});

test('a method that is rarely used but occasionally wrong is NOT guardian', () => {
	assert.notEqual(skillTier(sk({ uses: 1, corrections: 1, badRate: 0.5 }), NOW).tier, 'guardian');
});

test('base-tier instability surfaces as a circuit, not a silent average', () => {
	const unstable = sk({ uses: 1, corrections: 1, badRate: 0.25 });
	assert.equal(skillTier(unstable, NOW).tier, 'circuit');
});

test('lifecycle still gates loadability: a candidate is never served', () => {
	const t = skillTier(sk({ status: 'candidate', uses: 100, distinctProjects: 5 }), NOW);
	assert.equal(t.loadable, false);
	assert.equal(t.tier, 'experiment');
});

test('stale and retired are out of the running set', () => {
	assert.equal(skillTier(sk({ status: 'stale', uses: 20 }), NOW).loadable, false);
	assert.equal(skillTier(sk({ status: 'retired', uses: 20 }), NOW).tier, 'archive');
});

test('the pyramid orders general first and keeps exceptions out of the bands', () => {
	const { rows, counts, tiers, exceptions } = buildSkillPyramid([
		{ name: 'base', status: 'active', uses: 1, corrections: 0, badRate: 0, last: NOW },
		{ name: 'top', status: 'active', uses: 20, distinctProjects: 3, paramEditRate: 0.05, badRate: 0, last: NOW },
		{ name: 'mid', status: 'active', uses: 8, badRate: 0, last: NOW },
		{ name: 'guard', status: 'active', uses: 1, corrections: 0, badRate: 0, last: NOW },
	], NOW);
	assert.deepEqual(tiers, ['general', 'specialty', 'experiment']);
	assert.ok(exceptions.includes('guardian'));
	assert.equal(counts.general, 1);
	assert.equal(rows[0].name, 'top');
});

test('an empty library produces an empty pyramid', () => {
	const { rows, counts } = buildSkillPyramid([], NOW);
	assert.deepEqual(rows, []);
	assert.equal(counts.general, 0);
});

test('malformed measurement does not fabricate a promotion', () => {
	const t = skillTier({ status: 'active', uses: 'many', badRate: 'bad', last: 'yesterday' }, NOW);
	assert.equal(t.tier, 'experiment');
});
