// Phase 1 F11: L0 (axiom) candidate tickets. A write to the official axiom set
// requires a ticket issued by a configured trusted issuer; candidates can never
// carry their own approval. Mirrors the narrow, fail-closed shape used by
// pattern-approval.js and valves/guard.js, with one-shot consumption.
import { createHash, randomUUID } from 'node:crypto';
import { RuntimeContractError, jsonSnapshot, requireString } from './contracts.js';

const fail = (code, message) => { throw new RuntimeContractError(code, message); };
const HASH = /^[a-f0-9]{64}$/;
// Memory law slugs are commonly non-ASCII (Chinese); allow Unicode letters but
// keep names bounded and free of control characters/separators.
const SLUG = /^[\p{L}\p{N}_./:-]{1,128}$/u;
const OPERATION = Object.freeze(['activate', 'confirm', 'promote']);

/** Canonical digest of a candidate's meaning-bearing fields. */
export function axiomCandidateDigest(candidate) {
  const value = jsonSnapshot(candidate);
  requireString(value?.name, 'candidate.name');
  requireString(value?.proposition, 'candidate.proposition');
  if (!Array.isArray(value?.extractedFrom) || value.extractedFrom.length === 0 || value.extractedFrom.some(item => typeof item !== 'string' || !SLUG.test(item))) {
    fail('invalid_axiom_candidate', 'extractedFrom must be a bounded list of law slugs.');
  }
  return createHash('sha256').update(JSON.stringify({
    name: value.name,
    proposition: value.proposition,
    extractedFrom: [...value.extractedFrom].sort(),
    body: value.body, source_context: value.source_context,
    source_versions: value.source_versions, supersedes: value.supersedes,
  })).digest('hex');
}

/**
 * Issue a ticket. `issuer` is a claim until verifyAxiomTicket checks it against
 * trustedIssuers; issuing alone never opens a write.
 */
export function issueAxiomTicket({ issuer, candidateDigest, baseVersion, operation, ttlMs = 300_000, now = Date.now } = {}) {
  requireString(issuer, 'issuer');
  if (!HASH.test(candidateDigest ?? '')) fail('invalid_ticket_issue', 'candidateDigest must be a SHA-256 digest.');
  requireString(baseVersion, 'baseVersion');
  if (!OPERATION.includes(operation)) fail('invalid_ticket_issue', 'operation must be activate, confirm, or promote.');
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 2_592_000_000) fail('invalid_ticket_issue', 'An axiom ticket needs a bounded lifetime.');
  const issuedAt = now();
  if (!Number.isSafeInteger(issuedAt)) fail('invalid_ticket_issue', 'now() must return an integer timestamp.');
  return Object.freeze({
    ticketId: `axiom-ticket:${randomUUID()}`,
    issuer,
    candidateDigest,
    baseVersion,
    operation,
    issuedAt,
    expiresAt: issuedAt + ttlMs,
  });
}

/**
 * Verify a ticket against the target write. Returns {ok, reason}; never throws
 * for an absent or malformed ticket so the caller can always fail closed.
 * Reasons: missing_ticket | invalid_ticket | untrusted_issuer | self_attested |
 * digest_mismatch | version_mismatch | operation_mismatch | expired.
 */
export function verifyAxiomTicket(ticket, { candidateDigest, baseVersion, operation, trustedIssuers = [], principal, now = Date.now } = {}) {
  const no = reason => ({ ok: false, reason });
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) return no('missing_ticket');
  if (!HASH.test(ticket.ticketId ?? '') && !/^axiom-ticket:[0-9a-f-]{36}$/i.test(String(ticket.ticketId ?? ''))) return no('invalid_ticket');
  if (typeof ticket.issuer !== 'string' || !ticket.issuer.trim()) return no('invalid_ticket');
  if (!HASH.test(ticket.candidateDigest ?? '') || !HASH.test(candidateDigest ?? '')) return no('invalid_ticket');
  if (typeof ticket.baseVersion !== 'string' || !ticket.baseVersion) return no('invalid_ticket');
  if (!OPERATION.includes(ticket.operation) || !OPERATION.includes(operation)) return no('invalid_ticket');
  if (!Number.isSafeInteger(ticket.issuedAt) || !Number.isSafeInteger(ticket.expiresAt)) return no('invalid_ticket');
  const trusted = Array.isArray(trustedIssuers) ? trustedIssuers.filter(v => typeof v === 'string' && v.trim()) : [];
  // No configured trusted issuer: even a structurally valid test ticket fails.
  if (!trusted.length) return no('untrusted_issuer');
  if (!trusted.includes(ticket.issuer)) return no('untrusted_issuer');
  // A candidate claiming to be its own issuer is never an approval.
  if (ticket.issuer === principal || ticket.issuer === ticket.principal || ticket.selfAttested === true) return no('self_attested');
  if (ticket.candidateDigest !== candidateDigest) return no('digest_mismatch');
  if (ticket.baseVersion !== baseVersion) return no('version_mismatch');
  if (ticket.operation !== operation) return no('operation_mismatch');
  const current = now();
  if (!Number.isSafeInteger(current)) return no('invalid_ticket');
  if (current < ticket.issuedAt || current >= ticket.expiresAt) return no('expired');
  return { ok: true, reason: 'trusted_issuer' };
}

/**
 * One-shot consumption. Verification and consumption are separate so a caller
 * can verify before any side effect; a ticket is spent exactly once on success.
 */
export function createAxiomTicketLedger() {
  const spent = new Set();
  return Object.freeze({
    consume(ticket) {
      if (!ticket || typeof ticket.ticketId !== 'string' || !ticket.ticketId) return false;
      if (spent.has(ticket.ticketId)) return false;
      spent.add(ticket.ticketId);
      return true;
    },
    isSpent(ticket) { return Boolean(ticket && spent.has(ticket.ticketId)); },
  });
}

/** A candidate may not smuggle its own ticket, mirroring rejectBorrowedTicket. */
export function rejectEmbeddedAxiomTicket(candidate) {
  for (const field of ['ticket', 'axiomTicket', 'reviewTicket', 'approvalId', 'confirmedBy', 'permit']) {
    if (candidate && Object.hasOwn(candidate, field)) fail('ticket_cannot_be_embedded', `A candidate may not carry ${field}.`);
  }
  return true;
}

/**
 * Fail-closed gate used at every L0 write surface: verify, then consume, and
 * only then may the caller perform the official write.
 */
export function admitAxiomWrite(candidate, ticket, context, ledger = createAxiomTicketLedger()) {
  rejectEmbeddedAxiomTicket(candidate);
  const digest = axiomCandidateDigest(candidate);
  const verdict = verifyAxiomTicket(ticket, { ...context, candidateDigest: digest });
  if (!verdict.ok) return { admitted: false, reason: verdict.reason };
  if (!ledger.consume(ticket)) return { admitted: false, reason: 'ticket_consumed' };
  return { admitted: true, reason: verdict.reason, candidateDigest: digest };
}
