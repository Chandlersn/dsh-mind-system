/**
 * The point of v2 acceptance contracts (2026-11-30): a task whose artifact is
 * different on every run can still be governed by an INDEPENDENT predicate.
 *
 * v1 could only pin one sha256, so any real report/export — whose bytes change
 * each time — was impossible to accept independently. These cases drive the real
 * assessor against real files, and include the pair that proves the predicate is
 * doing work rather than merely agreeing with the recipe verifier.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessDistillationOutput } from '../src/distillation-verifier.js';
import { validateAcceptanceContract } from '../src/contracts.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'acceptance-v2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    writeFileSync(join(root, name), text);
    return `file:${join(root, name)}#sha256:${sha(text)}`;
  };
  return { root, write };
}

function task(root, outputFile) {
  return { taskId: 'v2-task', workspaceRoot: root, inputs: { inputFile: 'in.txt', outputFile } };
}

const v2 = (predicate, path) => ({ schemaVersion: 2, predicate, output: { path } });

test('a report whose bytes differ every run is still accepted by a property predicate', (t) => {
  const f = fixture(t);
  const ref = f.write('report.json', JSON.stringify([{ id: 'a' }, { id: 'b' }]));
  const goal = { contract: v2({ id: 'structure', version: 1, spec: { rule: { type: 'array', minItems: 2 } } }, 'report.json') };
  const result = assessDistillationOutput(task(f.root, 'report.json'), goal,
    { status: 'pass', evidenceRefs: [ref] });
  assert.equal(result.status, 'pass');
  assert.equal(result.reason, 'goal_met');
});

test('the same contract rejects an artifact that breaks the property', (t) => {
  const f = fixture(t);
  // Only one item, so minItems: 2 must fail even though the recipe verifier passed.
  const ref = f.write('report.json', JSON.stringify([{ id: 'a' }]));
  const goal = { contract: v2({ id: 'structure', version: 1, spec: { rule: { type: 'array', minItems: 2 } } }, 'report.json') };
  const result = assessDistillationOutput(task(f.root, 'report.json'), goal,
    { status: 'pass', evidenceRefs: [ref] });
  // The recipe said pass, the independent property says fail: that is a disagreement,
  // which is exactly what must stop settlement instead of being recorded as success.
  assert.equal(result.status, 'verifier_disagreement');
  assert.equal(result.reason, 'false_accept');
});

test('json_fields judges declared values, not whole-file identity', (t) => {
  const f = fixture(t);
  const ref = f.write('out.json', JSON.stringify({ total: 3, items: ['x'] }));
  const goal = { contract: v2({ id: 'json_fields', version: 1, spec: { expected: { total: 3 } } }, 'out.json') };
  const pass = assessDistillationOutput(task(f.root, 'out.json'), goal, { status: 'pass', evidenceRefs: [ref] });
  assert.equal(pass.status, 'pass');
  const wrong = { contract: v2({ id: 'json_fields', version: 1, spec: { expected: { total: 4 } } }, 'out.json') };
  const fail = assessDistillationOutput(task(f.root, 'out.json'), wrong, { status: 'pass', evidenceRefs: [ref] });
  assert.equal(fail.status, 'verifier_disagreement');
});

test('v1 contracts keep working unchanged', (t) => {
  const f = fixture(t);
  const text = 'fixed\n';
  const ref = f.write('fixed.txt', text);
  const goal = { contract: { schemaVersion: 1,
    predicate: { id: 'file_sha256', version: 1 }, output: { path: 'fixed.txt', sha256: sha(text) } } };
  assert.equal(assessDistillationOutput(task(f.root, 'fixed.txt'), goal,
    { status: 'pass', evidenceRefs: [ref] }).status, 'pass');
});

test('v2 evaluates the same bounded read that supplied the evidence digest', (t) => {
  const f = fixture(t);
  const file = join(f.root, 'report.json');
  const ref = f.write('report.json', '[1,2]');
  const goal = { contract: v2({ id: 'structure', version: 1, spec: { rule: { type: 'array', minItems: 2 } } }, 'report.json') };
  const original = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    assert.notEqual(name, file, 'The property should use evidence bytes rather than reopening the output.');
    return original(name, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(assessDistillationOutput(task(f.root, 'report.json'), goal,
      { status: 'pass', evidenceRefs: [ref] }).status, 'pass');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  f.write('report.json', '[3,4]');
  assert.equal(assessDistillationOutput(task(f.root, 'report.json'), goal,
    { status: 'pass', evidenceRefs: [ref] }).reason, 'task_artifacts_unverified');
});

test('v2 file_sha256 uses the measured digest for both matches and mismatches', (t) => {
  const f = fixture(t);
  const ref = f.write('report.txt', 'fixed\n');
  const check = sha256 => assessDistillationOutput(task(f.root, 'report.txt'),
    { contract: v2({ id: 'file_sha256', version: 1, spec: { sha256 } }, 'report.txt') },
    { status: 'pass', evidenceRefs: [ref] });
  assert.equal(check(sha('fixed\n')).status, 'pass');
  assert.equal(check(sha('other\n')).reason, 'false_accept');
});

test('a v2 contract refuses an unknown predicate instead of guessing', () => {
  assert.throws(() => validateAcceptanceContract(v2({ id: 'anything', version: 1, spec: {} }, 'a.txt')),
    /Invalid acceptance contract/);
});

test('a predicate that cannot read the artifact is unknown, never a pass', (t) => {
  const f = fixture(t);
  // Evidence says the file matched, but the declared output path points elsewhere.
  const ref = f.write('real.json', '[{"id":"a"}]');
  const goal = { contract: v2({ id: 'structure', version: 1, spec: { rule: { type: 'array' } } }, 'other.json') };
  const result = assessDistillationOutput({ taskId: 'x', workspaceRoot: f.root,
    inputs: { inputFile: 'in.txt', outputFile: 'other.json' } }, goal, { status: 'pass', evidenceRefs: [ref] });
  assert.equal(result.status, 'unknown');
  assert.notEqual(result.status, 'pass');
});
