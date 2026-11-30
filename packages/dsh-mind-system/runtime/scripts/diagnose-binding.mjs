// Which line raises verifier_binding_mismatch in this drill?
// The two candidates are: candidate postconditions vs recipe (line ~388),
// and the verifier's own reported id/version vs the registered one (line ~501).
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const hostRoot = process.env.DSH_INSTALL_DIR ?? 'D:/dsh';
const hostRequire = createRequire(pathToFileURL(join(hostRoot, 'package.json')));
const load = async (name) => import(pathToFileURL(hostRequire.resolve(`@deepseek-ai/${name}`)).href);

// Build the same recipe the drill builds, then inspect its postconditions and verifier.
const { buildRecipeFromSpec } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'recipe-factory.js')).href);
const spec = {
  recipeId: 'drill-reach', tool: 'runtime_write_text', effect: 'reversible_write',
  verifier: { primitive: 'line_set', parameters: { expectedLines: ['expected-value'] } },
  arguments: { path: 'out.txt', content: 'expected-value\n' },
};
const recipe = buildRecipeFromSpec(spec, { toolEffects: { runtime_write_text: 'reversible_write' } });
console.log('recipe.postconditionIds:', JSON.stringify(recipe.postconditionIds));
const state = { inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } };
const task = { taskId: 't', workspaceRoot: 'D:/tmp/ws', inputs: state.inputs, deadlineAt: Date.now() + 60000 };
const candidates = await recipe.candidates({ task, state, repairHistory: [], io: {} });
console.log('candidate.postconditionIds:', JSON.stringify(candidates.map((c) => c.postconditionIds)));
console.log('recipe.verifier:', recipe.verifier.id, recipe.verifier.version);
const fs = await import('node:fs');
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
const ws = mkdtempSync(join(tmpdir(), 'diag-'));
writeFileSync(join(ws, 'out.txt'), 'expected-value\\n');
writeFileSync(join(ws, 'in.txt'), 'input\\n');
const realTask = { ...task, workspaceRoot: ws };
const verification = await recipe.verifier.verify({ task: realTask, state, candidate: candidates[0],
  io: { readFileSync: (p) => fs.readFileSync(p) } });
console.log('verifier reported:', verification.verifierId, verification.verifierVersion, verification.status, verification.reason);
