/**
 * Live check of the settlement gate (2026-11-30).
 *
 * The claim: for a task with a host-registered independent goal, `completed` requires
 * BOTH the recipe verifier and the independent acceptance to pass. A disagreement must
 * land in `waiting_human`, and a downstream reader that only looks at `status` must be
 * able to tell the task cannot be delivered.
 *
 * This drives the REAL store and the REAL assessment, not a stub.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const hostRoot = process.env.DSH_INSTALL_DIR ?? 'D:/dsh';
const hostRequire = createRequire(pathToFileURL(join(hostRoot, 'package.json')));
const { RuntimeStore } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'store.js')).href);
const { registerDistillationGoals } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'distillation-verifier.js')).href);

const dir = mkdtempSync(join(tmpdir(), 'acceptance-gate-'));
const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
const results = [];

const WRITTEN = 'line-one\nline-two\n';      // what the recipe writes
const sha = (text) => createHash('sha256').update(text).digest('hex');

function run(name, outputFile, expectedSha, verifierGoalSatisfied) {
  const taskId = name;
  const task = { taskId, recipeId: 'recipe-accept', recipeVersion: '1', goal: 'governed delivery',
    scopeRef: 'scope-accept', workspaceRoot: dir,
    inputs: { inputFile: 'in.txt', outputFile }, deadlineAt: Date.now() + 60_000,
    origin: 'drill', allowedTools: [] };
  const goal = { candidate: 'area:acceptance-drill',
    contract: { schemaVersion: 1, predicate: { id: 'file_sha256', version: 1 },
      output: { path: outputFile, sha256: expectedSha } } };
  store.createRun(task, { distillationGoal: registerDistillationGoals({ [taskId]: goal }).get(taskId) });
  writeFileSync(join(dir, outputFile), WRITTEN);
  const candidate = { candidateId: 'candidate-main', toolName: 'runtime_write_text',
    arguments: { path: outputFile, content: WRITTEN }, progressKey: 'progress-main',
    preconditionIds: ['workspace-scope'], postconditionIds: ['goal-verified'],
    effect: 'reversible_write', source: { recipeId: 'recipe-accept', version: '1' } };
  const reservation = store.reserveAttempt(taskId, candidate, { expectedVersion: store.getRun(taskId).version });
  store.markStarted(taskId, reservation.attemptId, { expectedVersion: store.getRun(taskId).version });
  store.recordOutcome(taskId, reservation.attemptId,
    { status: 'succeeded', output: {} },
    { status: 'pass', progress: 'advanced', goalSatisfied: verifierGoalSatisfied,
      verifierId: 'builtin:line-set', verifierVersion: '1',
      evidenceRefs: [`file:${join(dir, outputFile)}#sha256:${sha(WRITTEN)}`], reason: 'line_sets_match' },
    { expectedVersion: store.getRun(taskId).version, attemptId: reservation.attemptId });
  const after = store.getRun(taskId);
  const attempt = store.getLatestAttempt(taskId);
  const assessment = store.getDistillationAssessment(taskId, attempt.attemptId);
  results.push({ taskId, status: after.status, reason: after.reason,
    independent: assessment?.status ?? null, independentReason: assessment?.reason ?? null });
}

try {
  writeFileSync(join(dir, 'in.txt'), 'input\n');
  // Case A: both verifiers agree the goal is met -> completed.
  run('agree-pass', 'out-a.txt', sha(WRITTEN), true);
  // Case B: the recipe verifier says pass, but the independently declared artifact
  // hash is different -> the two disagree -> must NOT be completed.
  run('disagree-false-accept', 'out-b.txt', sha('something-else\n'), true);
  // Case C: recipe verifier already fails -> the independent check cannot rescue it.
  run('selected-fail', 'out-c.txt', sha(WRITTEN), false);
} finally {
  store.close();
}

console.log(JSON.stringify({ dir, results }, null, 2));
const bad = results.filter((r) => r.taskId.startsWith('disagree') && r.status === 'completed');
const good = results.find((r) => r.taskId === 'agree-pass');
try { rmSync(dir, { recursive: true, force: true }); } catch {}
if (bad.length || !good || good.status !== 'completed') {
  console.error('GATE MISBEHAVED', { falseAccept: bad, agreePass: good });
  process.exitCode = 1;
}
