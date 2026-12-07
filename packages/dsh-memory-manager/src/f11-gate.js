// Phase 1 F11: fail-closed ticket gate for official L0 (dao) writes.
// Self-contained on purpose: dsh-memory-manager is an independent member and
// must not hard-depend on dsh-execution-runtime. The digest and ticket shape
// mirror runtime/src/f11-ticket.js so a ticket crosses the boundary unchanged.
import { createHash } from 'node:crypto';

const HASH = /^[a-f0-9]{64}$/;
const TICKET_ID = /^axiom-ticket:[0-9a-f-]{36}$/i;
const OPERATIONS = new Set(['activate', 'confirm', 'promote']);

export function axiomDigest(candidate) {
	const name = String(candidate?.name ?? '');
	const proposition = String(candidate?.proposition ?? '');
	const sources = Array.isArray(candidate?.extractedFrom)
		? candidate.extractedFrom.map((s) => String(s)).sort()
		: [];
	const { body, source_context, source_versions, supersedes } = candidate ?? {};
	return createHash('sha256').update(JSON.stringify({ name, proposition, extractedFrom: sources, body, source_context, source_versions, supersedes })).digest('hex');
}

/**
 * Create an instance-scoped gate. Ticket fields alone cannot authorize writes;
 * official activation remains unavailable until independent verification exists.
 */
export function createAxiomTicketGate(config = {}) {
	// Official writes stay gated even when configuration omits or disables F11.
	const enabled = true;
	const trusted = Array.isArray(config.trustedIssuers)
		? config.trustedIssuers.filter((v) => typeof v === 'string' && v.trim())
		: [];
	const now = typeof config.now === 'function' ? config.now : Date.now;
	const no = (reason) => ({ ok: false, reason });

	return {
		enabled,
		digestOf: axiomDigest,
		/**
		 * @param write { digest, baseVersion, operation, principal? }
		 * @param ticket optional issued ticket object
		 */
		verify(write, ticket) {
			// No trusted issuer configured: even a structurally valid test ticket
			// must not open an official write.
			if (trusted.length === 0) return no('untrusted_issuer');
			if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) return no('missing_ticket');
			if (!TICKET_ID.test(String(ticket.ticketId ?? ''))) return no('invalid_ticket');
			if (typeof ticket.issuer !== 'string' || !ticket.issuer.trim()) return no('invalid_ticket');
			if (!HASH.test(String(ticket.candidateDigest ?? ''))) return no('invalid_ticket');
			if (typeof ticket.baseVersion !== 'string' || !ticket.baseVersion) return no('invalid_ticket');
			if (!OPERATIONS.has(ticket.operation)) return no('invalid_ticket');
			if (!Number.isSafeInteger(ticket.issuedAt) || !Number.isSafeInteger(ticket.expiresAt)) return no('invalid_ticket');
			if (!trusted.includes(ticket.issuer)) return no('untrusted_issuer');
			if (ticket.issuer === write?.principal || ticket.issuer === ticket.principal || ticket.selfAttested === true) return no('self_attested');
			if (ticket.candidateDigest !== write?.digest) return no('digest_mismatch');
			if (ticket.baseVersion !== write?.baseVersion) return no('version_mismatch');
			if (ticket.operation !== write?.operation) return no('operation_mismatch');
			const current = now();
			if (!Number.isSafeInteger(current)) return no('invalid_ticket');
			if (current < ticket.issuedAt || current >= ticket.expiresAt) return no('expired');
			// Issuer names and public digests are caller-controlled, not authentication.
			// No independent approval verifier is connected to this entry point yet.
			return no('verifier_unavailable');
		},
	};
}

export function f11Error(reason) {
	const error = new Error(`F11 gate refused the official L0 write: ${reason}. The official dao entry is unchanged.`);
	error.code = `f11_${reason}`;
	error.reason = reason;
	return error;
}
