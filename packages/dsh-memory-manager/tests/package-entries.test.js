import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the publish manifest includes the declared Cordis patch', () => {
	const patch = manifest.dsh.bundle.patch.replace(/^\.\//, '');
	assert.ok(manifest.files.includes(patch), `Missing publish entry for ${patch}`);
});
