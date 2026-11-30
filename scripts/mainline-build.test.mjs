import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { loadManifest, repoRoot } from './build/plan.mjs';

function copyBuildInputs(root) {
	const manifest = loadManifest();
	const copy = (rel, options = {}) => cpSync(join(repoRoot, rel), join(root, rel), {
		recursive: true, dereference: true, ...options,
	});
	for (const name of ['build', 'mainline-build.mjs', 'verify-combined.mjs', 'build-combined.mjs']) {
		copy(join('scripts', name));
	}
	copy(join(manifest.packageRoot, 'build.manifest.json'));
	for (const member of manifest.members) {
		copy(join('packages', member.package), { filter: path => !['node_modules', '.git'].includes(basename(path)) });
	}
	copy(join(manifest.packageRoot, 'meta/node_modules/@causal-layers/meta-framework'));
	return join(root, manifest.packageRoot);
}

test('check and repair managed outputs in an independent package copy', t => {
	const root = mkdtempSync(join(tmpdir(), 'mainline-build-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pkg = copyBuildInputs(root);
	const run = (script, args, status) => {
		const r = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], { encoding: 'utf8' });
		assert.ifError(r.error);
		assert.equal(r.status, status, `${r.stdout}\n${r.stderr}`);
		return r.stdout;
	};
	const check = (mode, status) => run('mainline-build.mjs', [mode], status);
	const target = join(pkg, 'clis/package.json');
	const source = join(root, 'packages/dsh-clis/package.json');
	const expected = readFileSync(source);
	const stale = 'stale test bytes';

	run('build-combined.mjs', [], 0);
	check('--check', 0);
	assert.doesNotMatch(check('--repair', 0), /build-combined: OK/);
	writeFileSync(target, stale);
	run('verify-combined.mjs', [], 1);
	check('--check', 3);
	assert.equal(readFileSync(target, 'utf8'), stale);

	const extra = join(pkg, 'clis/unmanaged-test-file.txt');
	writeFileSync(extra, 'keep');
	check('--repair', 2);
	assert.equal(readFileSync(extra, 'utf8'), 'keep');
	assert.equal(readFileSync(target, 'utf8'), stale);
	rmSync(extra);

	const dependency = join(pkg, 'meta/node_modules/@causal-layers/meta-framework/package.json');
	const dependencyBytes = readFileSync(dependency);
	rmSync(dependency);
	check('--repair', 2);
	assert.equal(readFileSync(target, 'utf8'), stale);
	writeFileSync(dependency, dependencyBytes);

	run('mainline-build.mjs', ['--repair', '--prune'], 2);
	assert.equal(readFileSync(target, 'utf8'), stale);
	assert.match(check('--repair', 0), /build-combined: OK[\s\S]*verify-combined: ALL PASS/);
	assert.deepEqual(readFileSync(target), expected);
	assert.deepEqual(readFileSync(source), expected);
	check('--check', 0);

	rmSync(target);
	const targetDigest = check('--check', 3).match(/^DSH_TARGET_SHA256=([a-f0-9]{64})$/m)?.[1];
	assert.ok(targetDigest);
	run('mainline-build.mjs', ['--repair-target', '0'.repeat(64)], 2);
	assert.throws(() => readFileSync(target), { code: 'ENOENT' });
	run('mainline-build.mjs', ['--repair-target', targetDigest], 0);
	assert.deepEqual(readFileSync(target), expected);
	assert.ok(check('--check', 0).includes(`DSH_TARGET_SHA256=${targetDigest}`));
	run('mainline-build.mjs', ['--repair-target', targetDigest], 2);
});
