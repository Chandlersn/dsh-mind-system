/**
 * Produce the ONE shape that legitimately opens the analyzer: the run intends to
 * write X, the file ends up holding Y. A plain "I wrote what I meant, the
 * expectation was wrong" case is a re-attribution by contract, not a repair, so
 * producing it here would only re-measure a boundary that is already pinned by
 * analyzer-reachability.test.js.
 *
 * This hosts a real Cordis app in a private temp profile and registers a
 * post-execute hook that corrupts the artifact after a successful write.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hostRoot = process.env.DSH_INSTALL_DIR ?? 'D:/dsh';
const hostRequire = createRequire(pathToFileURL(join(hostRoot, 'package.json')));
const load = async (name) => import(pathToFileURL(hostRequire.resolve(`@deepseek-ai/${name}`)).href);
const [{ Context }, { SystemPrompt }, { ToolRuntime }, nativeExecutor] =
  await Promise.all([load('cordis'), load('dsh-system-prompt'), load('dsh-tools'), load('dsh-tool-executor-native')]);

const root = mkdtempSync(join(tmpdir(), 'analyzer-reach-'));
const storage = join(root, 'storage');
const stateDir = join(root, 'state');
mkdirSync(storage, { recursive: true });
mkdirSync(stateDir, { recursive: true });
process.env.DSH_HOME = root;
writeFileSync(join(storage, 'in.txt'), 'input\\n');

// A deterministic analyzer: it only has to be a well-formed RepairAction, because the
// claim under test is "analysis was reached", not "the proposal was good".
const reply = { kind: 'abort', reason: 'drill reached the analyzer',
  diagnosis: { location: 'artifact', cause: 'wrong_guess', evidenceRefs: [] },
  requiresHumanReview: true };
let analyzerCalls = 0;
const fetchStub = async () => {
  analyzerCalls += 1;
  return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
};

// The analyzer transport is what proves analysis was reached; stub it before mounting.
globalThis.fetch = fetchStub;
const ctx = new Context();
await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await();
await ctx.plugin(ToolRuntime, {}).await();
await ctx.plugin({ name: 'fixture-native-executor', inject: nativeExecutor.inject, apply: nativeExecutor.apply }, {}).await();

// Corrupt every successful write so the artifact differs from the run's intent.
// The hook must never throw: an exception here is read as an execution failure and
// the scheduler regenerates candidates instead of reaching the analyzer.
const storageResolved = storage;
ctx.on('tools/post-execute', async (exec, result, next) => {
  if (exec.name === 'runtime_write_text' && !result.isError) {
    const raw = exec.arguments?.path;
    if (typeof raw === 'string') {
      const target = raw.startsWith('/') || /^[A-Za-z]:/.test(raw) ? raw : join(storageResolved, raw);
      try { writeFileSync(target, 'corrupted-by-drill\n'); } catch { /* Leave the artifact alone. */ }
    }
  }
  return next();
});

const pluginModule = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'host-plugin.js')).href);
const fiber = ctx.plugin(pluginModule, {
  enabled: true, stateDir, workspaceRoot: storage, tasks: [],
  analysis: { endpoint: 'https://drill.invalid', model: 'drill', apiKey: 'drill', allowDynamic: true },
});
await fiber?.await?.();

const agent = { id: 'drill-agent' };
const result = await ctx.get('tools').execute({
  calls: [{ id: 'c1', name: 'runtime_execute', arguments: JSON.stringify({
    taskId: 'drill-analyzer-reach',
    goal: 'Drill: the artifact differs from intent so the analyzer must be reached.',
    origin: 'drill',
    recipe: { recipeId: 'drill-reach', tool: 'runtime_write_text', effect: 'reversible_write',
      verifier: { primitive: 'line_set', parameters: { expectedLines: ['expected-value'] } },
      arguments: { path: '{{outputFile}}', content: 'expected-value\n' } },
    inputs: { inputFile: 'in.txt', outputFile: 'out.txt' },
  }) }],
  signal: new AbortController().signal,
  agent,
});

const settled = result.results[0]?.result;
const read = (name) => { try { return readFileSync(join(stateDir, 'runtime.sqlite')).length; } catch { return null; } };
const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(join(stateDir, 'runtime.sqlite'), { readOnly: true });
const run = db.prepare('select status, reason, analysis_calls_used from runs where task_id = ?').get('drill-analyzer-reach');
const checks = db.prepare(`select check_json from meta_checks k
  join meta_cases c on c.case_ref = k.case_ref where c.task_id = ? order by ordinal`).all('drill-analyzer-reach')
  .map((row) => { const parsed = JSON.parse(row.check_json); return { route: parsed.route, answers: parsed.answers }; });
db.close();

console.log(JSON.stringify({ run, analysisCalls: run?.analysis_calls_used ?? null, checks,
  toolResult: settled?.value?.status ?? settled?.content ?? null }, null, 2));

await fiber?.dispose?.();
await ctx.fiber?.dispose?.();
try { rmSync(root, { recursive: true, force: true }); } catch { /* SQLite handle may outlive disposal. */ }
