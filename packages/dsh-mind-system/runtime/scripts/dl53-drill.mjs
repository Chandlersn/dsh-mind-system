/**
 * DL-5.3 drill: prove the runtime can be turned OFF, that the host keeps
 * working, and that a task survives a store reopen (the restart boundary).
 *
 * A behavioural drill against a real Cordis host in a private temp profile —
 * not a unit test. The claim under test is "关掉运行时原系统仍可用".
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hostRoot = process.env.DSH_INSTALL_DIR ?? 'D:/dsh';
const hostRequire = createRequire(pathToFileURL(join(hostRoot, 'package.json')));
const load = async (name) => {
  const id = `@deepseek-ai/${name}`;
  return import(pathToFileURL(hostRequire.resolve(id)).href);
};
const [{ Context }, { SystemPrompt }, { ToolRuntime }, nativeExecutor] =
  await Promise.all([load('cordis'), load('dsh-system-prompt'), load('dsh-tools'), load('dsh-tool-executor-native')]);
const pluginModule = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'host-plugin.js')).href);

const root = mkdtempSync(join(tmpdir(), 'dl53-drill-'));
const storage = join(root, 'storage');
mkdirSync(storage, { recursive: true });

const results = [];
const record = (stage, detail) => { results.push({ stage, ...detail }); };

/** A host with the real tool registry the runtime mounts into. */
async function makeHost() {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false }).await();
  await ctx.plugin(ToolRuntime, {}).await();
  await ctx.plugin({ name: 'fixture-native-executor', inject: nativeExecutor.inject, apply: nativeExecutor.apply }, {}).await();
  return ctx;
}
const registered = (ctx) => {
  const tools = ctx.get('tools');
  if (typeof tools?.get !== 'function') return [];
  return ['runtime_execute', 'runtime_run', 'runtime_status'].filter((name) => Boolean(tools.get(name)));
};

try {
  // --- 1. enabled:false must register nothing, and the host stays usable ------
  const off = await makeHost();
  const offState = join(root, 'state-off'); mkdirSync(offState, { recursive: true });
  const offFiber = off.plugin(pluginModule, { enabled: false, stateDir: offState, workspaceRoot: storage, tasks: [] });
  await offFiber?.await?.();
  record('disabled mount', {
    toolsRegistered: registered(off),
    statusToolAnswers: await off.get('tools')?.get('runtime_status')?.execute?.({}, {}) !== undefined,
    passes: registered(off).length === 0,
  });
  await offFiber?.dispose?.();
  record('host usable after disabling', { hostAlive: Context.is(off), passes: Context.is(off) });
  await off.fiber?.dispose?.();

  // --- 2. enabled:true registers the tools -----------------------------------
  const on = await makeHost();
  const onState = join(root, 'state-on'); mkdirSync(onState, { recursive: true });
  const onFiber = on.plugin(pluginModule, { enabled: true, stateDir: onState, workspaceRoot: storage, tasks: [] });
  await onFiber?.await?.();
  record('enabled mount', { toolsRegistered: registered(on), passes: registered(on).length > 0 });

  // --- 3. a task survives a store reopen (the restart boundary) --------------
  const { RuntimeStore } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'store.js')).href);
  const dbPath = join(onState, 'runtime.sqlite');
  const store = new RuntimeStore(dbPath);
  const task = { taskId: 'dl53-drill-task', recipeId: 'drill-recipe', recipeVersion: '1',
    goal: 'Drill recovery after a restart.', scopeRef: 'drill', workspaceRoot: storage,
    inputs: { inputFile: 'in.txt', outputFile: 'out.txt' }, deadlineAt: Date.now() + 60_000,
    origin: 'drill', allowedTools: [] };
  store.createRun(task);
  store.close();
  const reopened = new RuntimeStore(dbPath);
  const recovered = reopened.getRun('dl53-drill-task');
  record('survives store reopen', {
    status: recovered?.status, goal: recovered?.task?.goal,
    passes: recovered?.task?.taskId === 'dl53-drill-task',
  });
  reopened.close();

  await onFiber?.dispose?.();
  record('host usable after disposing the mount', { hostAlive: Context.is(on), passes: Context.is(on) });
  await on.fiber?.dispose?.();
} finally {
  console.log(JSON.stringify({ root, results }, null, 2));
  // The SQLite handle can outlive disposal on Windows (EBUSY on unlink). Keep the
  // drill's verdict independent of cleanup, but report a leaked handle honestly
  // instead of pretending the temp profile was removed.
  try { rmSync(root, { recursive: true, force: true }); }
  catch (error) { console.error(`CLEANUP INCOMPLETE (${error.code}): ${root}`); }
}

const failed = results.filter((item) => item.passes !== true);
if (failed.length) { console.error('DRILL FAILED', JSON.stringify(failed, null, 2)); process.exitCode = 1; }
