/**
 * Does the cross-task pattern threshold admit THREE independent settled repairs?
 *
 * The code default is minRuns=3 while the plan document says five. The only way to
 * know which governs is to drive the real store through the real sequence
 * (stop -> reserve analysis -> record proposal -> startRepair -> settle) three times
 * and ask the summarizer whether the pattern became a candidate.
 */
import { pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { RuntimeStore } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'store.js')).href);
const { summarizePatternEvidence } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'repair-patterns.js')).href);

const dir = mkdtempSync(join(tmpdir(), 'threshold-3-'));
const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
const SIG = 'pattern:threshold-drill';
const v = (taskId) => ({ expectedVersion: store.getRun(taskId).version });

const repairAction = { kind: 'gather_evidence', requiresHumanReview: false,
  diagnosis: { location: 'artifact', cause: 'wrong_guess', evidenceRefs: [] }, probeIds: ['probe-1'] };
// A passing verification must cite real evidence, so point at an existing file.
const evidenceRef = 'file:' + join(import.meta.dirname, '..', 'src', 'store.js')
  + '#sha256:' + createHash('sha256').update(readFileSync(join(import.meta.dirname, '..', 'src', 'store.js'))).digest('hex');
const verification = { status: 'pass', progress: 'advanced', goalSatisfied: true,
  verifierId: 'builtin:line-set', verifierVersion: '1', evidenceRefs: [evidenceRef], reason: 'line_sets_match' };
const candidate = { candidateId: 'candidate-main', toolName: 'runtime_write_text',
  arguments: { path: 'b.txt', content: 'x' }, progressKey: 'progress-main',
  preconditionIds: ['workspace-scope'], postconditionIds: ['goal-verified'],
  effect: 'reversible_write', source: { recipeId: 'recipe-1', version: '1' } };

function seed(taskId) {
  const task = { taskId, recipeId: 'recipe-1', recipeVersion: '1', goal: 'seed threshold',
    scopeRef: 'scope-1', workspaceRoot: process.cwd(), inputs: { inputFile: 'a.txt', outputFile: 'b.txt' },
    deadlineAt: Date.now() + 60_000, origin: 'drill', allowedTools: [],
    budget: { maxAnalysisCalls: 10, maxAttempts: 5, maxToolCalls: 10 } };
  store.createRun(task);
  store.stopRun(taskId, 'waiting_analysis', 'repair_proposed', v(taskId));
  const { analysisId } = store.reserveAnalysis(taskId, v(taskId));
  store.recordAnalysis(taskId, analysisId, { status: 'proposed', repair: repairAction }, v(taskId));
  const { repairId } = store.startRepair(taskId, analysisId, { ...v(taskId), signature: SIG });
  const { attemptId } = store.reserveAttempt(taskId, candidate, v(taskId));
  store.markStarted(taskId, attemptId, v(taskId));
  store.recordOutcome(taskId, attemptId, { status: 'succeeded' }, verification, { ...v(taskId), attemptId });
  store.finishRepair(taskId, repairId, { ...v(taskId), attemptId, status: 'settled', succeeded: true });
}

const out = {};
try {
  for (const id of ['t1', 't2', 't3']) seed(id);
  const grouped = store.listPatternEvidence(SIG);
  const flat = (Array.isArray(grouped) ? grouped : []).flatMap((group) =>
    (group.repairs ?? []).map((repair) => ({ ...repair, patternId: SIG })));
  const summary = summarizePatternEvidence(flat, { minRuns: 3, minSuccessRate: 0.66 });
  out.seeded = 3;
  out.groupedShape = Array.isArray(grouped) ? grouped.length : typeof grouped;
  out.flatEntries = flat.length;
  out.summary = summary;
  out.qualifiesWithThree = Array.isArray(summary) && summary.length > 0 &&
    summary.some((item) => item.status === 'candidate');
} finally { store.close(); }

console.log(JSON.stringify({ dir, ...out }, null, 2));
try { rmSync(dir, { recursive: true, force: true }); } catch {}
