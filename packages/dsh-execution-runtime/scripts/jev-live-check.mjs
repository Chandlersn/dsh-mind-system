// One-shot READ-ONLY live Jev probe using the real profile config and the
// endpoint-bound credential. Prints counts and latency only; never prints the
// endpoint, model, key, request/response bodies, or any provider text.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DecisionClient } from '../src/decision-client.js';

const HOME = process.env.DSH_HOME ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
const PATCH = process.env.DSH_PROFILE_PATCH ?? `${HOME}/.dsh/profiles/${process.env.DSH_PROFILE ?? 'web'}/cordis.patch.yml`;
const CREDS = process.env.DSH_CREDENTIALS ?? `${HOME}/.dsh/.credentials.yaml`;
const CREDENTIALS_LOCAL = process.env.DSH_CREDENTIALS_LOCAL ?? 'D:/dsh/node_modules/@deepseek-ai/dsh-credentials-local/lib/index.js';
const YAML = process.env.DSH_YAML_MODULE ?? 'D:/dsh/node_modules/yaml/dist/index.js';
const { parse } = await import(pathToFileURL(YAML).href);

function decisionFromPatch(text) {
  const doc = parse(text);
  const entries = Array.isArray(doc) ? doc : (doc?.entries ?? []);
  for (const entry of entries) {
    if (entry?.config?.decision) return entry.config.decision;
  }
  // Some patches nest under a plugin id.
  const walk = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.decision && typeof node.decision === 'object') return node.decision;
    for (const value of Object.values(node)) {
      const found = walk(value);
      if (found) return found;
    }
    return null;
  };
  return walk(doc);
}

let decision;
try {
  decision = decisionFromPatch(readFileSync(PATCH, 'utf8'));
} catch {
  console.log(JSON.stringify({ status: 'config_unreadable', liveRequests: 0 }, null, 2));
  process.exit(1);
}
if (!decision || decision.enabled !== true || !decision.endpoint || !decision.model || !decision.credentialId) {
  console.log(JSON.stringify({ status: 'decision_not_enabled_or_incomplete', liveRequests: 0,
    enabled: decision?.enabled === true, hasEndpoint: Boolean(decision?.endpoint), hasModel: Boolean(decision?.model),
    hasCredentialId: Boolean(decision?.credentialId) }, null, 2));
  process.exit(1);
}

const { parseCredentialsDocument } = await import(pathToFileURL(CREDENTIALS_LOCAL).href);
let apiKey;
try {
  const creds = parseCredentialsDocument(readFileSync(CREDS, 'utf8'), CREDS);
  const record = creds.records.get(`execution-runtime/jev-${decision.credentialId}`);
  if (record?.kind === 'grant' && record.payload?.endpoint === decision.endpoint && typeof record.payload?.apiKey === 'string') {
    apiKey = record.payload.apiKey;
  }
} catch { /* reported below as credential_unavailable */ }
if (!apiKey) {
  console.log(JSON.stringify({ status: 'credential_unavailable_for_endpoint', liveRequests: 0 }, null, 2));
  process.exit(1);
}

const client = new DecisionClient({ provider: 'jev', endpoint: decision.endpoint, model: decision.model,
  auth: { type: 'bearer', token: apiKey }, timeoutMs: 8000 });
const candidates = [
  { candidateId: 'probe_read_a', toolName: 'read_file', arguments: { path: 'a.txt' }, effect: 'read', source: { recipeId: 'jev-live-probe', version: '1' } },
  { candidateId: 'probe_read_b', toolName: 'read_file', arguments: { path: 'b.txt' }, effect: 'read', source: { recipeId: 'jev-live-probe', version: '1' } },
];
let attempted = 0, succeeded = 0;
const latencies = [];
let lastReason = 'not_set';
try {
  attempted = 1;
  const t0 = performance.now();
  const result = await client.query({ state: { goal: 'Choose which read-only probe candidate to run; nothing will be dispatched.' }, candidates });
  latencies.push(Math.round(performance.now() - t0));
  succeeded = 1;
  lastReason = result?.reason ?? result?.status ?? 'ok';
} catch (error) {
  lastReason = error?.code ?? 'probe_error';
}
const sorted = [...latencies].sort((a, b) => a - b);
console.log(JSON.stringify({
  status: succeeded ? 'live_request_succeeded' : 'live_request_failed',
  attemptedRequests: attempted, successfulRequests: succeeded,
  latencyMs: sorted,
  resultReason: lastReason,
  scope: 'One real batch scoring request. No tool executed; no endpoint, model, key or body printed.',
}, null, 2));
if (!succeeded) process.exitCode = 1;
