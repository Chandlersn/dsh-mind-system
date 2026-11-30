// Mutation check: removing the grouped->flat bridge must kill the new test.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const src = join(root, 'src/pattern-resolver.js');
const original = readFileSync(src, 'utf8');
const mutations = [
  ['revert-flatten', 'summarizePatternEvidence(flattenPatternEvidence(entries), { minRuns, minSuccessRate })',
    'summarizePatternEvidence(entries, { minRuns, minSuccessRate })'],
];
const tests = ['test/pattern-resolver.test.js', 'test/pattern-cross-task-e2e.test.js'];
let killed = 0;
try {
  for (const [name, from, to] of mutations) {
    if (!original.includes(from)) throw new Error(`Mutation target not found: ${name}`);
    writeFileSync(src, original.replace(from, to));
    const run = spawnSync(process.execPath, ['--test', ...tests], {
      cwd: root, encoding: 'utf8', env: { ...process.env, DSH_INSTALL_DIR: 'D:/dsh' },
    });
    const failed = run.status !== 0;
    if (failed) killed++;
    console.log(`${name}: ${failed ? 'KILLED' : 'SURVIVED'}`);
  }
} finally {
  writeFileSync(src, original);
}
console.log(`Pattern-flatten mutations killed ${killed}/${mutations.length}`);
if (killed !== mutations.length) process.exitCode = 1;
