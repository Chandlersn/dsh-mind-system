// Which situations can actually reach the analyzer?
//
// The meta gate only lets analysis run when all three answers are false, and
// `changesAcrossFrames` is false only when the artifact PROVES the write itself
// went wrong (the bytes on disk differ from what the run intended to write).
// A plain "I wrote what I meant, but the expectation was wrong" case is by
// design a re-attribution, not a repair. These tests pin that boundary in both
// directions so neither side drifts silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkInterpretation } from '../src/meta-evaluation.js';
import { phase1MetaRoute } from '../src/phase1-contract.js';

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'artifact-evidence-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// The local observation reads the acceptance binding, so a store is required.
const store = { getAcceptanceBinding: () => null };

function attempt({ onDisk, intended, file }) {
  const sha = createHash('sha256').update(onDisk).digest('hex');
  return {
    attemptId: 'attempt-1',
    candidate: { toolName: 'runtime_write_text', effect: 'reversible_write',
      arguments: { path: file, content: intended } },
    outcome: { status: 'succeeded' },
    verification: { status: 'fail', verifierId: 'builtin:line-set', progress: 'unchanged',
      evidenceRefs: [`file:${file}#sha256:${sha}`] },
  };
}

test('an intact write with a wrong expectation is a re-attribution, not a repair', () => {
  const ws = workspace();
  try {
    const file = join(ws.root, 'out.txt');
    writeFileSync(file, 'observed\n');
    const run = { task: { taskId: 't1', workspaceRoot: ws.root, inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } },
      reason: 'result_out_of_bounds' };
    // The bytes on disk are exactly what the run intended: nothing went wrong in the write.
    const result = checkInterpretation({ run, attempt: attempt({ onDisk: 'observed\n', intended: 'observed\n', file }),
      previousCheck: null, store, trigger: 'result_out_of_bounds', caseRef: 'c', signal: new AbortController().signal });
    assert.equal(result.answers.lacksEvidence, false, 'evidence must be found');
    assert.equal(result.answers.changesAcrossFrames, true, 'the explanation must change');
    assert.equal(result.route, 're_attribution');
  } finally { ws.cleanup(); }
});

test('a corrupted artifact is the case that opens the analyzer', () => {
  const ws = workspace();
  try {
    const file = join(ws.root, 'out.txt');
    writeFileSync(file, 'something-else-entirely\n');
    const run = { task: { taskId: 't2', workspaceRoot: ws.root, inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } },
      reason: 'result_out_of_bounds' };
    // The run meant to write "observed" but the file holds different bytes.
    const result = checkInterpretation({ run, attempt: attempt({ onDisk: 'something-else-entirely\n', intended: 'observed\n', file }),
      previousCheck: null, store, trigger: 'result_out_of_bounds', caseRef: 'c', signal: new AbortController().signal });
    assert.equal(result.answers.lacksEvidence, false);
    assert.equal(result.answers.repeatsFrame, false);
    assert.equal(result.answers.changesAcrossFrames, false);
    assert.equal(result.route, 'pass', 'only this shape may reach the analyzer');
  } finally { ws.cleanup(); }
});

test('a missing observation never pretends to pass', () => {
  const route = phase1MetaRoute({ lacksEvidence: true, repeatsFrame: null, changesAcrossFrames: null,
    requiresHuman: false, reassessed: false });
  assert.equal(route, 'downgrade');
});
