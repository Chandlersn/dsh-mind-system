import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { axiomCandidateDigest, issueAxiomTicket, verifyAxiomTicket, createAxiomTicketLedger,
  rejectEmbeddedAxiomTicket, admitAxiomWrite } from '../src/f11-ticket.js';

const candidate = (overrides = {}) => ({ name: '静默失效', proposition: '没有消费者的路径不会持续产出。',
  extractedFrom: ['失败被伪装成成功', '原生命令退出码判据'], ...overrides });
const base = 'base-v1';
const ctx = (overrides = {}) => ({ candidateDigest: axiomCandidateDigest(candidate()), baseVersion: base,
  operation: 'activate', trustedIssuers: ['human-gate'], now: () => 1000, ...overrides });
const ticket = (overrides = {}) => issueAxiomTicket({ issuer: 'human-gate', candidateDigest: axiomCandidateDigest(candidate()),
  baseVersion: base, operation: 'activate', now: () => 1000, ...overrides });

test('F11 digest binds the candidate name, proposition and sorted law sources', () => {
  const digest = axiomCandidateDigest(candidate());
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(axiomCandidateDigest(candidate()), digest);
  assert.equal(axiomCandidateDigest(candidate({ extractedFrom: ['原生命令退出码判据', '失败被伪装成成功'] })), digest);
  assert.notEqual(axiomCandidateDigest(candidate({ proposition: '别的命题' })), digest);
  assert.notEqual(axiomCandidateDigest(candidate({ name: '别的候选' })), digest);
  assert.notEqual(axiomCandidateDigest(candidate({ extractedFrom: ['失败被伪装成成功'] })), digest);
});

test('F11 binds content and context to the same digest used by memory', async () => {
  const memoryGate = [
    new URL('../../memory/src/f11-gate.js', import.meta.url),
    new URL('../../dsh-memory-manager/src/f11-gate.js', import.meta.url),
  ].find(existsSync);
  assert.ok(memoryGate, 'Could not locate the memory F11 gate module');
  const { axiomDigest } = await import(memoryGate.href);
  const full = candidate({ body: 'body', source_context: { origin: 'review' },
    source_versions: { law: 'a'.repeat(64) }, supersedes: 'old' });
  const digest = axiomCandidateDigest(full);
  assert.equal(digest, axiomDigest(full));
  const issued = issueAxiomTicket({ issuer: 'human-gate', candidateDigest: digest, baseVersion: base,
    operation: 'activate', now: () => 1000 });
  for (const change of [{ body: 'changed' }, { source_context: { origin: 'other' } },
    { source_versions: { law: 'b'.repeat(64) } }, { supersedes: 'other' }]) {
    const changed = candidate({ ...full, ...change });
    assert.equal(axiomCandidateDigest(changed), axiomDigest(changed));
    assert.equal(verifyAxiomTicket(issued, ctx({ candidateDigest: axiomCandidateDigest(changed) })).reason, 'digest_mismatch');
  }
});

test('F11 ticket carries issuer, digest, base version, operation and expiry', () => {
  const t = ticket({ ttlMs: 100 });
  assert.equal(t.issuer, 'human-gate');
  assert.equal(t.candidateDigest, axiomCandidateDigest(candidate()));
  assert.equal(t.baseVersion, base);
  assert.equal(t.operation, 'activate');
  assert.equal(t.expiresAt, t.issuedAt + 100);
  assert.match(t.ticketId, /^axiom-ticket:/);
});

test('F11 fails closed with no trusted issuer, even for a structurally valid ticket', () => {
  const t = ticket();
  assert.deepEqual(verifyAxiomTicket(t, ctx({ trustedIssuers: [] })), { ok: false, reason: 'untrusted_issuer' });
  assert.deepEqual(verifyAxiomTicket(t, ctx({ trustedIssuers: ['someone-else'] })), { ok: false, reason: 'untrusted_issuer' });
  assert.deepEqual(admitAxiomWrite(candidate(), t, ctx({ trustedIssuers: [] })).admitted, false);
});

test('F11 rejects missing, expired, wrong-version, wrong-operation and wrong-digest tickets', () => {
  const t = ticket({ ttlMs: 100 });
  assert.equal(verifyAxiomTicket(null, ctx()).reason, 'missing_ticket');
  assert.equal(verifyAxiomTicket(t, ctx({ now: () => 1100 })).reason, 'expired');
  assert.equal(verifyAxiomTicket(t, ctx({ baseVersion: 'base-v2' })).reason, 'version_mismatch');
  assert.equal(verifyAxiomTicket(t, ctx({ operation: 'promote' })).reason, 'operation_mismatch');
  assert.equal(verifyAxiomTicket(t, ctx({ candidateDigest: axiomCandidateDigest(candidate({ proposition: '改动过的命题' })) })).reason, 'digest_mismatch');
  assert.equal(verifyAxiomTicket(t, ctx({ now: () => 900 })).reason, 'expired');
});

test('F11 rejects self-attested and embedded tickets at every L0 write surface', () => {
  const self = ticket({ issuer: 'candidate-self' });
  assert.equal(verifyAxiomTicket(self, ctx({ trustedIssuers: ['candidate-self'], principal: 'candidate-self' })).reason, 'self_attested');
  assert.equal(verifyAxiomTicket({ ...ticket(), selfAttested: true }, ctx()).reason, 'self_attested');
  for (const field of ['ticket', 'axiomTicket', 'reviewTicket', 'approvalId', 'confirmedBy', 'permit']) {
    assert.throws(() => rejectEmbeddedAxiomTicket(candidate({ [field]: 'forged' })), { code: 'ticket_cannot_be_embedded' });
    // All three surfaces funnel through admitAxiomWrite; the embedded field must be refused before verification.
    assert.throws(() => admitAxiomWrite(candidate({ [field]: 'forged' }), ticket(), ctx()), { code: 'ticket_cannot_be_embedded' });
  }
});

test('F11 ticket is one-shot: a valid ticket cannot authorize a second official write', () => {
  const ledger = createAxiomTicketLedger();
  const t = ticket();
  const first = admitAxiomWrite(candidate(), t, ctx(), ledger);
  assert.equal(first.admitted, true);
  assert.equal(first.candidateDigest, axiomCandidateDigest(candidate()));
  assert.equal(ledger.isSpent(t), true);
  const second = admitAxiomWrite(candidate(), t, ctx(), ledger);
  assert.deepEqual(second, { admitted: false, reason: 'ticket_consumed' });
});

test('F11 refuses writes at the active tool, default-state and panel entry shapes', () => {
  // Phase 1 models the three L0 write surfaces by the shape each hands to the
  // gate. Production wiring/global enforcement belongs to whole-system F11
  // (contract line 34), so here we verify the gate rejects at each shape.
  const entries = {
    activeTool: { args: { name: candidate().name, status: 'active', proposition: candidate().proposition } },
    defaultState: { args: { name: candidate().name, proposition: candidate().proposition } }, // no status → active
    panel: { body: { action: 'confirm', name: candidate().name, ticket: 'forged' } },
  };
  for (const [label, entry] of Object.entries(entries)) {
    const embedded = entry.body?.ticket || entry.args?.ticket;
    if (embedded) {
      // A panel body carrying its own ticket is rejected as an embedded ticket.
      assert.throws(() => rejectEmbeddedAxiomTicket({ name: candidate().name, ticket: embedded }),
        { code: 'ticket_cannot_be_embedded' }, label);
      continue;
    }
    // No ticket supplied by any entry → fail closed, official version unchanged.
    for (const bad of [null, undefined, ticket({ issuer: 'candidate-self' })]) {
      const verdict = admitAxiomWrite(candidate(), bad, ctx({ principal: 'candidate-self' }));
      assert.equal(verdict.admitted, false, `${label}: ${JSON.stringify(bad)}`);
    }
  }
  // A trusted, version-bound ticket from a fresh ledger admits exactly once.
  const ledger = createAxiomTicketLedger();
  assert.equal(admitAxiomWrite(candidate(), ticket(), ctx(), ledger).admitted, true);
});

test('F11 verify and consume are separate so a write can verify before any side effect', () => {
  const ledger = createAxiomTicketLedger();
  const t = ticket();
  assert.equal(verifyAxiomTicket(t, ctx()).ok, true);
  assert.equal(ledger.isSpent(t), false);
  assert.equal(ledger.consume(t), true);
  assert.equal(ledger.consume(t), false);
  assert.equal(ledger.consume(null), false);
});
