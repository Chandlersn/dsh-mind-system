// A bare {{outputFile}} must still yield independent evidence: the argument renders
// as a workspace-relative path, and requiring an absolute one skipped every case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkInterpretation } from '../src/meta-evaluation.js';

const task = { taskId: 't1', workspaceRoot: 'D:/ws', inputs: { inputFile: 'in.txt', outputFile: 'out.txt' } };

function attemptFor(path) {
  return {
    attemptId: 'a1',
    candidate: { toolName: 'runtime_write_text', effect: 'reversible_write', arguments: { path, content: 'observed\n' } },
    outcome: { status: 'succeeded' },
    verification: { status: 'fail', verifierId: 'builtin:line-set',
      evidenceRefs: ['file:D:/ws/out.txt#sha256:' + 'a'.repeat(64)] },
  };
}

test('a relative output path is resolved before the artifact check', () => {
  const run = { task, reason: 'result_out_of_bounds' };
  let seen = null;
  const observe = (context) => { seen = context.attempt.candidate.arguments.path; return null; };
  checkInterpretation({ run, attempt: attemptFor('out.txt'), previousCheck: null,
    trigger: 'result_out_of_bounds', caseRef: 'c', signal: new AbortController().signal }, observe);
  assert.equal(seen, 'out.txt');
});

test('an absolute path outside the output file does not borrow evidence', () => {
  const run = { task, reason: 'result_out_of_bounds' };
  const result = checkInterpretation({ run, attempt: attemptFor('D:/other/out.txt'), previousCheck: null,
    trigger: 'result_out_of_bounds', caseRef: 'c', signal: new AbortController().signal });
  // No observation can be bound, so the check reports missing evidence rather than passing.
  assert.equal(result.answers.lacksEvidence, true);
  assert.equal(result.observation, null);
});
