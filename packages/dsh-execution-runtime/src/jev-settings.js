import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const path = '/api/execution-runtime/jev-settings';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const recordKey = id => `execution-runtime/jev-${id}`;

function endpointOf(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Only a validated endpoint is returned to the browser. */ }
  return '';
}

function legacyKey(decision) {
  const envEndpoint = endpointOf(process.env.DSH_JEV_ENDPOINT);
  return decision.apiKey ?? (envEndpoint && endpoint(decision) === envEndpoint ? process.env.DSH_JEV_API_KEY : '') ?? '';
}
function endpoint(decision) { return endpointOf(decision.endpoint ?? process.env.DSH_JEV_ENDPOINT); }

export async function resolveJevKey(decision, credentials) {
  if (!Object.hasOwn(decision, 'credentialId')) return legacyKey(decision);
  if (decision.credentialId === null) return '';
  if (!uuid.test(decision.credentialId)) throw new Error('Invalid Jev credential reference.');
  const record = await credentials?.readRecord(recordKey(decision.credentialId));
  if (record?.kind !== 'grant' || record.payload?.endpoint !== endpoint(decision) || typeof record.payload.apiKey !== 'string' || !record.payload.apiKey) {
    throw new Error('Jev credential unavailable for this endpoint.');
  }
  return record.payload.apiKey;
}

function respond(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function registerJevSettings(ctx, config) {
  const entry = ctx.fiber?.entry;
  if (!entry || typeof ctx.inject !== 'function') return;
  const revision = randomUUID();
  const decision = config.decision ?? {};
  const original = structuredClone(entry.options.config?.decision);
  ctx.inject(['webServer', 'connection', 'configEditor', 'credentials'], scoped => {
    const { webServer, connection, configEditor, credentials } = scoped;
    const route = async (req, res) => {
      const admission = connection.admit(req);
      if (admission.rejection || admission.peer?.principal?.kind !== 'owner') return respond(res, admission.rejection ?? 403, {});
      try {
        const priorEndpoint = endpoint(decision);
        if (req.method === 'GET') {
          const hasKey = decision.credentialId ? uuid.test(decision.credentialId) && (await credentials.describeRecord(recordKey(decision.credentialId))).configured : !Object.hasOwn(decision, 'credentialId') && Boolean(legacyKey(decision));
          return respond(res, 200, { revision, enabled: decision.enabled === true, endpoint: priorEndpoint, model: decision.model ?? process.env.DSH_JEV_MODEL ?? '', hasKey });
        }
        if (req.method !== 'POST') return respond(res, 405, {});
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return respond(res, 415, {});
        let body, size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16_384) return respond(res, 413, {});
          chunks.push(Buffer.from(chunk));
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return respond(res, 400, {}); }
        if (body?.revision !== revision) return respond(res, 409, {});
        const nextEndpoint = endpointOf(body.endpoint);
        if (!nextEndpoint || typeof body.enabled !== 'boolean' || typeof body.model !== 'string' || !body.model.trim() || body.model.length > 512 || typeof body.apiKey !== 'string' || /[\r\n]/.test(body.apiKey)) return respond(res, 400, {});
        let key = body.apiKey.trim();
        if (!key && nextEndpoint !== priorEndpoint && (decision.credentialId || (!Object.hasOwn(decision, 'credentialId') && legacyKey(decision)))) return respond(res, 422, {});
        let id = decision.credentialId;
        // Migrate literal profile keys. Keep environment-backed keys in their source.
        if (!key && id === undefined && nextEndpoint === priorEndpoint) key = decision.apiKey ?? '';
        if (!key && nextEndpoint !== priorEndpoint) id = null;
        if (key) {
          id = randomUUID();
          await credentials.modifyRecord(recordKey(id), async () => ({ kind: 'grant', payload: { endpoint: nextEndpoint, apiKey: key } }));
        }
        let stale = false;
        try {
          await configEditor.edit(entry, current => {
            if (!isDeepStrictEqual(current.decision, original)) { stale = true; throw new Error('Settings changed.'); }
            const next = { ...current.decision, enabled: body.enabled, endpoint: nextEndpoint, model: body.model.trim() };
            if (id !== undefined) next.credentialId = id;
            delete next.apiKey;
            return { ...current, decision: next };
          });
        } catch {
          if (key) await credentials.deleteRecord(recordKey(id));
          return respond(res, stale ? 409 : 503, {});
        }
        if (uuid.test(decision.credentialId) && decision.credentialId !== id) {
          try { await credentials.deleteRecord(recordKey(decision.credentialId)); }
          catch { return respond(res, 200, { saved: true, cleanupPending: true }); }
        }
        return respond(res, 200, { saved: true });
      } catch { return respond(res, 503, {}); }
    };
    scoped.effect(() => webServer.register({ kind: 'exact', path, handler: route }));
  });
}
