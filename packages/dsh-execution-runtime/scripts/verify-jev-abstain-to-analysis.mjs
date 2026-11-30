// When Jev abstains (score below threshold), the runtime should hand the
// decision to the HOST reasoning path: run lands in waiting_analysis, the
// dynamic analysis hook calls the host LLM analyzer, which proposes a repair.
// This script proves the WIRING with a stub host LLM (it proves the abstain
// actually reaches host reasoning; it does NOT prove reasoning quality).
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proposeScriptedRetry } from '../test/helpers/phase1-analysis.js';

const HOME = process.env.USERPROFILE ?? process.env.HOME;
const PATCH = process.env.DSH_PROFILE_PATCH ?? `${HOME}/.dsh/profiles/web/cordis.patch.yml`;
const CREDS = process.env.DSH_CREDENTIALS ?? `${HOME}/.dsh/.credentials.yaml`;
const HOST_ROOT = process.env.DSH_INSTALL_DIR ?? 'D:/dsh';
const YAML = process.env.DSH_YAML_MODULE ?? `${HOST_ROOT}/node_modules/yaml/dist/index.js`;
const CREDENTIALS_LOCAL = process.env.DSH_CREDENTIALS_LOCAL ?? `${HOST_ROOT}/node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js`;
const { parse } = await import(pathToFileURL(YAML).href);
const { parseCredentialsDocument } = await import(pathToFileURL(CREDENTIALS_LOCAL).href);

function readDecision() {
  const doc = parse(readFileSync(PATCH, 'utf8'));
  const walk = n => { if (!n || typeof n !== 'object') return null; if (n.decision && typeof n.decision === 'object') return n.decision;
    for (const v of Object.values(n)) { const f = walk(v); if (f) return f; } return null; };
  return walk(doc);
}
const decision = readDecision();
const creds = parseCredentialsDocument(readFileSync(CREDS, 'utf8'), CREDS);
const grant = creds.records.get(`execution-runtime/jev-${decision?.credentialId}`);
const key = grant?.kind === 'grant' && grant.payload?.endpoint === decision?.endpoint ? grant.payload.apiKey : null;
if (!decision?.enabled || !key) { console.log(JSON.stringify({ status: 'config_or_credential_unavailable' })); process.exit(1); }

const cordis = await (async () => { try { const require = createRequire(pathToFileURL(join(HOST_ROOT, 'package.json')));
  return await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href); } catch { return null; } })();
if (!cordis) { console.log(JSON.stringify({ status: 'cordis_unavailable' })); process.exit(1); }
const pm = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'host-plugin.js')).href);
const plugin = pm.default ?? pm.plugin ?? pm;

const registered = new Map();
const app = new cordis.Context();
const toolsService = {
  register(t) { registered.set(t.name, t); return () => registered.delete(t.name); },
  get(n) { return registered.get(n) ?? null; },
  list() { return [...registered.keys()]; },
  async execute(input) {
    const tool = registered.get(input?.name);
    if (!tool) return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
    await app.waterfall('tools/pre-execute', input, () => Promise.resolve({ kind: 'allow' }));
    let out;
    await app.waterfall('tools/execute', input, async () => {
      try { out = { isError: false, value: await tool.execute(input.arguments, input) }; }
      catch (e) { out = { isError: true, content: [{ type: 'text', text: e?.message ?? String(e) }] }; }
      return out;
    });
    return out;
  },
};
app.provide?.('tools'); app.set('tools', toolsService);
app.provide('credentials', { readRecord: async k => k === `execution-runtime/jev-${decision.credentialId}`
  ? { kind: 'grant', payload: { endpoint: decision.endpoint, apiKey: key } } : undefined });

// Stub host LLM: counts calls and returns a well-formed repair proposal from the packet.
const llmState = { calls: 0 };
app.provide('llm', {
  async prepareCall(config) {
    llmState.calls++;
    return { config, async *stream(options) {
      const packet = JSON.parse(options.messages[0].content[0].text);
      const proposal = proposeScriptedRetry(packet);
      yield { text: JSON.stringify({ choices: [{ message: { content: JSON.stringify(proposal) } }] }) };
    } };
  },
});

const stateDir = mkdtempSync(join(tmpdir(), 'jev-abstain-state-'));
const work = mkdtempSync(join(tmpdir(), 'jev-abstain-work-'));
const fiber = app.plugin(plugin, { enabled: true, stateDir, workspaceRoot: work, scopeRef: 'jev-abstain',
  decision: { enabled: true, endpoint: decision.endpoint, model: decision.model, credentialId: decision.credentialId },
  analysis: { allowDynamic: true } });
await fiber.await?.();
const result = { hostLlmCalls: 0, decisionRequests: null, runStatus: null, runReason: null, analysis: null };
try {
  writeFileSync(join(work, 'input.txt'), 'cherry\napple\nbanana\n');
  const agent = { id: 'jev-abstain-caller', options: { provider: 'stub-provider', model: 'stub-model' } };
  const taskId = 'jev-abstain-probe';
  const run = await registered.get('runtime_execute').execute({
    taskId,
    goal: 'Write the input lines in alphabetical order.',
    recipe: { recipeId: 'jev-abstain-sort', tool: 'runtime_write_text', effect: 'reversible_write',
      verifier: { primitive: 'sorted_lines', parameters: { expectAscending: true } },
      arguments: { path: '{{workspaceRoot}}/sorted.txt', content: 'apple\nbanana\ncherry\n', createOnly: true } },
    inputs: { inputFile: 'input.txt', outputFile: 'sorted.txt' },
  }, { agent });
  result.hostLlmCalls = llmState.calls;
  result.decisionRequests = run.budgetUsage?.decisionRequests ?? null;
  result.runStatus = run.status;
  result.runReason = run.reason;
  result.analysis = run.analysis ?? null;
  result.probe = { analysisEnabled: pm.healthProbe?.probe?.().facts?.analysis ?? null,
    mountedLlm: typeof app.get('llm')?.prepareCall === 'function' };
  try {
    const inspect = new (await import('../src/store.js')).RuntimeStore(join(stateDir, 'runtime.sqlite'));
    result.events = inspect.readEvents(taskId)
      .filter(e => ['step_decision','step_decision_effective','run_stopped'].includes(e.kind))
      .map(e => ({ kind: e.kind, q: e.payload?.answer?.questionId ?? e.payload?.stepRef ?? null,
        status: e.payload?.answer?.status ?? null, reason: e.payload?.answer?.reason ?? e.payload?.reason ?? null }));
    inspect.close();
  } catch (e) { result.events = ['inspect_failed:' + (e?.code ?? 'x')]; }
} finally {
  await fiber?.dispose?.();
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
const ok = result.decisionRequests > 0 && result.hostLlmCalls > 0 && result.analysis?.status === 'proposed';
console.log(JSON.stringify({
  status: ok ? 'abstain_reached_host_reasoning' : 'abstain_did_not_reach_host_reasoning',
  result,
  interpretation: {
    jevAutoCalled: result.decisionRequests > 0,
    hostReasoningInvoked: result.hostLlmCalls > 0,
    repairProposed: result.analysis?.status === 'proposed',
  },
  scope: 'Stub host LLM proves the abstain->host-reasoning WIRING only; not reasoning quality or real-model effect.',
}, null, 2));
if (!ok) process.exitCode = 1;
