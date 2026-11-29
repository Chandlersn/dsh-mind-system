// Mutation check for the F11 L0 ticket gate. Each mutation must be killed by
// f11-ticket.test.js: a green suite here means the assertions actually bind.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const src = join(root, 'src/f11-ticket.js');
const original = readFileSync(src, 'utf8');
const mutations = [
  ['no-trust-check', "if (!trusted.length) return no('untrusted_issuer');", "if (!trusted.length) return { ok: true, reason: 'trusted_issuer' };"],
  ['skip-expiry', "if (current < ticket.issuedAt || current >= ticket.expiresAt) return no('expired');", "if (false && current < ticket.issuedAt || current >= ticket.expiresAt) return no('expired');"],
  ['allow-replay', "if (spent.has(ticket.ticketId)) return false;", "if (false && spent.has(ticket.ticketId)) return false;"],
  ['accept-embedded', "if (candidate && Object.hasOwn(candidate, field)) fail('ticket_cannot_be_embedded'", "if (false && candidate && Object.hasOwn(candidate, field)) fail('ticket_cannot_be_embedded'"],
  ['skip-digest', "if (ticket.candidateDigest !== candidateDigest) return no('digest_mismatch');", "if (false && ticket.candidateDigest !== candidateDigest) return no('digest_mismatch');"],
];
let killed = 0;
try {
  for (const [name, from, to] of mutations) {
    if (!original.includes(from)) throw new Error(`Mutation target not found: ${name}`);
    writeFileSync(src, original.replace(from, to));
    const run = spawnSync(process.execPath, ['--test', 'test/f11-ticket.test.js'], { cwd: root, encoding: 'utf8' });
    const failed = run.status !== 0;
    if (failed) killed++;
    console.log(`${name}: ${failed ? 'KILLED' : 'SURVIVED'}`);
  }
} finally {
  writeFileSync(src, original);
}
console.log(`F11 mutations killed ${killed}/${mutations.length}`);
if (killed !== mutations.length) process.exitCode = 1;
