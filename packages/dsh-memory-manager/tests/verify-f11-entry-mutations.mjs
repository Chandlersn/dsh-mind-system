// Mutation check for the F11 entry gate. Removing the gate from each real
// write entry must make f11-entry-gate.test.js fail. The source is restored
// in a finally block so a killed mutation never leaves a dirty tree.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const src = join(root, 'server.js');
const original = readFileSync(src, 'utf8');
const mutations = [
	['disable-tool-gate', 'if (axiomGate?.enabled) {', 'if (false && axiomGate?.enabled) {'],
	['disable-panel-gate', 'if (opts.axiomGate?.enabled) {', 'if (false && opts.axiomGate?.enabled) {'],
];
let killed = 0;
try {
	for (const [name, from, to] of mutations) {
		if (!original.includes(from)) throw new Error(`Mutation target not found: ${name}`);
		writeFileSync(src, original.replace(from, to));
		const run = spawnSync(process.execPath, ['--test', 'tests/f11-entry-gate.test.js'], {
			cwd: root, encoding: 'utf8', env: { ...process.env, DSH_INSTALL_DIR: 'D:/dsh' },
		});
		const failed = run.status !== 0;
		if (failed) killed++;
		console.log(`${name}: ${failed ? 'KILLED' : 'SURVIVED'}`);
	}
} finally {
	writeFileSync(src, original);
}
console.log(`F11 entry mutations killed ${killed}/${mutations.length}`);
if (killed !== mutations.length) process.exitCode = 1;
