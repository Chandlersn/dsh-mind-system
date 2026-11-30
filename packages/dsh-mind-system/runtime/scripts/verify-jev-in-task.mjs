// Does the scheduler AUTOMATICALLY call Jev in a real task, and what is the
// effect? Two paired arms in a live Cordis host: Jev enabled with the real
// endpoint-bound credential vs. decision disabled. Reports decisionRequests,
// four-question outcomes, task result and latency. No endpoint/model/key/body
// is printed. This uses the real DecisionClient through the real host plugin.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DecisionClient } from '../src/decision-client.js';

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
  const walk = node => {
    if (!node || typeof node !== 'object') return null;
    if (node.decision && typeof node.decision === 'object') return node.decision;
    for (const v of Object.values(node)) { const f = walk(v); if (f) return f; }
    return null;
  };
  return walk(doc);
}
function readGrant(decision) {
  const creds = parseCredentialsDocument(readFileSync(CREDS, 'utf8'), CREDS);
  const rec = creds.records.get(`execution-runtime/jev-${decision.credentialId}`);
  if (rec?.kind !== 'grant' || rec.payload?.endpoint !== decision.endpoint || typeof rec.payload?.apiKey !== 'string') return null;
  return rec.payload.apiKey;
}

const cordis = await (async () => {
  try {
    const require = createRequire(pathToFileURL(join(HOST_ROOT, 'package.json')));
    return await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href);
  } catch { return null; }
})();
if (!cordis) { console.log(JSON.stringify({ status: 'cordis_unavailable' })); process.exit(1); }
const pluginModule = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'host-plugin.js')).href);
const plugin = pluginModule.default ?? pluginModule.plugin ?? pluginModule;

const decision = readDecision();
const key = decision ? readGrant(decision) : null;
if (!decision?.enabled || !key) {
  console.log(JSON.stringify({ status: 'decision_or_credential_unavailable',
    enabled: decision?.enabled === true, hasGrant: Boolean(key) }));
  process.exit(1);
}

const observed = [];
async function arm(enabled) {
  const registered = new Map();
  const app = new cordis.Context();
  const toolsService = {
    register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name); },
    get(name) { return registered.get(name) ?? null; },
    list() { return [...registered.keys()]; },
    async execute(input) {
      const tool = registered.get(input?.name);
      if (!tool) return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
      await app.waterfall('tools/pre-execute', input, () => Promise.resolve({ kind: 'allow' }));
      let outcome;
      await app.waterfall('tools/execute', input, async () => {
        try { outcome = { isError: false, value: await tool.execute(input.arguments, input) }; }
        catch (error) { outcome = { isError: true, content: [{ type: 'text', text: error?.message ?? String(error) }] }; }
        return outcome;
      });
      return outcome;
    },
  };
  app.provide?.('tools');
  app.set('tools', toolsService);
  // Real grant credential, exposed through the service the host plugin reads.
  app.provide('credentials', {
    readRecord: async k => k === `execution-runtime/jev-${decision.credentialId}`
      ? { kind: 'grant', payload: { endpoint: decision.endpoint, apiKey: key } } : undefined,
  });
  const stateDir = mkdtempSync(join(tmpdir(), 'jev-arm-state-'));
  const work = mkdtempSync(join(tmpdir(), 'jev-arm-work-'));
  const config = enabled
    ? { decision: { enabled: true, endpoint: decision.endpoint, model: decision.model, credentialId: decision.credentialId } }
    : { decision: { enabled: false } };
  const fiber = app.plugin(plugin, { enabled: true, stateDir, workspaceRoot: work, scopeRef: 'jev-arm', ...config });
  await fiber.await?.();
  const result = { enabled, status: null, reason: null, decisionRequests: null, questionIds: [], artifact: null, elapsedMs: 0 };
  try {
    writeFileSync(join(work, 'input.txt'), 'cherry\napple\nbanana\n');
    const agent = { id: 'jev-arm-caller' };
    const t0 = performance.now();
    const run = await registered.get('runtime_execute').execute({
      goal: 'Write the input lines in alphabetical order.',
      recipe: { recipeId: `jev-arm-${enabled ? 'on' : 'off'}`, tool: 'runtime_write_text', effect: 'reversible_write',
        verifier: { primitive: 'sorted_lines', parameters: { expectAscending: true } },
        arguments: { path: '{{workspaceRoot}}/sorted.txt', content: 'apple\nbanana\ncherry\n', createOnly: true } },
      inputs: { inputFile: 'input.txt', outputFile: 'sorted.txt' },
    }, { agent });
    result.elapsedMs = Math.round(performance.now() - t0);
    result.status = run.status;
    result.reason = run.reason;
    result.decisionRequests = run.budgetUsage?.decisionRequests ?? null;
    try { result.artifact = readFileSync(join(work, 'sorted.txt'), 'utf8').trim(); } catch { result.artifact = null; }
  } finally {
    await fiber?.dispose?.();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
  return result;
}

const on = await arm(true);
const off = await arm(false);
console.log(JSON.stringify({
  status: 'paired_arms_complete',
  jevEnabled: on,
  jevDisabled: off,
  interpretation: {
    autoCalledInTask: on.decisionRequests > 0,
    disabledMakesZeroRequests: off.decisionRequests === 0,
    bothCompleted: on.status === 'completed' && off.status === 'completed',
  },
  scope: 'Isolated Cordis host, real DecisionClient and real endpoint-bound credential. One synthetic sort task per arm; not a production task distribution or a benefit claim.',
}, null, 2));
