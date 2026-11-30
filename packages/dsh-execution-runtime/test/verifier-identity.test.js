// The scheduler compares the verifier's reported identity to the registered one
// literally. Both the success and the failure branch must therefore use one
// spelling, or a failing verification is discarded as "unknown" and the run
// freezes for the wrong reason (observed 2026-11-30: builtin:line_set vs
// builtin:line-set produced verifier_binding_mismatch on every line_set task).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVerifier } from '../src/verifier-primitives.js';

const primitives = ['exact_bytes', 'line_set', 'structure', 'sorted_lines', 'json_fields'];

function inputs() {
  return { input: 'in.txt', output: 'out.txt' };
}

test('the reported verifier id matches the registered id on the success branch', async () => {
  for (const primitive of primitives) {
    const parameters = {
      exact_bytes: { expectedSha256: 'a'.repeat(64) },
      line_set: { expectedLines: ['a'] },
      structure: { rule: { type: 'array' } },
      sorted_lines: {},
      json_fields: { expected: { a: 1 } },
    }[primitive];
    const verifier = buildVerifier({ primitive, parameters });
    const result = await verifier.verify({
      task: { workspaceRoot: 'D:/ws', inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } },
      state: { inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } },
      candidate: {},
      io: { readFileSync: () => Buffer.from('a\n') },
    });
    assert.equal(result.verifierId, verifier.id, `${primitive} success branch must report the registered id`);
  }
});

test('the reported verifier id matches on the failure branch too', async () => {
  for (const primitive of primitives) {
    const parameters = {
      exact_bytes: { expectedSha256: 'a'.repeat(64) },
      line_set: { expectedLines: ['a'] },
      structure: { rule: { type: 'array' } },
      sorted_lines: {},
      json_fields: { expected: { a: 1 } },
    }[primitive];
    const verifier = buildVerifier({ primitive, parameters });
    // The read throws, which is the failure branch that used to rewrite the id.
    const result = await verifier.verify({
      task: { workspaceRoot: 'D:/ws', inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } },
      state: { inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } },
      candidate: {},
      io: { readFileSync: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } },
    });
    assert.equal(result.verifierId, verifier.id, `${primitive} failure branch must report the registered id`);
  }
});
