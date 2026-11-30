/** Replay real store settlements. Overrides apply only to this drill. */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { RuntimeStore } from '../src/store.js';
import { flattenPatternEvidence } from '../src/pattern-resolver.js';
import { PATTERN_EVIDENCE_THRESHOLD, summarizePatternEvidence, validatePatternEvidenceThreshold } from '../src/repair-patterns.js';

const { values } = parseArgs({ options: { samples: { type: 'string', default: '3' },
  'min-runs': { type: 'string' }, 'min-success-rate': { type: 'string' } } });
const samples = Number(values.samples);
if (!Number.isSafeInteger(samples) || samples < 1 || samples > 500) {
  throw new RangeError('--samples must be an integer between 1 and 500.');
}
const threshold = validatePatternEvidenceThreshold({
  minRuns: values['min-runs'] === undefined ? PATTERN_EVIDENCE_THRESHOLD.minRuns : Number(values['min-runs']),
  minSuccessRate: values['min-success-rate'] === undefined
    ? PATTERN_EVIDENCE_THRESHOLD.minSuccessRate : Number(values['min-success-rate']),
});

const SIG = 'pattern:threshold-drill';
// A passing verification must cite real evidence, so point at an existing file.
const evidencePath = join(import.meta.dirname, '..', 'src', 'store.js');
const evidenceRef = `file:${evidencePath}#sha256:${createHash('sha256').update(readFileSync(evidencePath)).digest('hex')}`;
const verification = { status: 'pass', progress: 'advanced', goalSatisfied: true,
  verifierId: 'builtin:line-set', verifierVersion: '1', evidenceRefs: [evidenceRef], reason: 'line_sets_match' };
const candidate = { candidateId: 'candidate-main', toolName: 'runtime_write_text',
  arguments: { path: 'b.txt', content: 'x' }, progressKey: 'progress-main',
  preconditionIds: ['workspace-scope'], postconditionIds: ['goal-verified'],
  effect: 'reversible_write', source: { recipeId: 'recipe-1', version: '1' } };
const repairAction = { kind: 'retry_with', candidate, requiresHumanReview: false,
  diagnosis: { location: 'artifact', cause: 'wrong_guess', evidenceRefs: [] } };

function seed(store, taskId) {
  const version = () => ({ expectedVersion: store.getRun(taskId).version });
  const task = { taskId, recipeId: 'recipe-1', recipeVersion: '1', goal: 'seed threshold',
    scopeRef: 'scope-1', workspaceRoot: process.cwd(), inputs: { inputFile: 'a.txt', outputFile: 'b.txt' },
    deadlineAt: Date.now() + 60_000, origin: 'drill', allowedTools: [],
    budget: { maxAnalysisCalls: 10, maxAttempts: 5, maxToolCalls: 10 } };
  store.createRun(task);
  store.stopRun(taskId, 'waiting_analysis', 'repair_proposed', version());
  const { analysisId } = store.reserveAnalysis(taskId, version());
  store.recordAnalysis(taskId, analysisId, { status: 'proposed', repair: repairAction }, version());
  const { repairId } = store.startRepair(taskId, analysisId, { ...version(), signature: SIG });
  const { attemptId } = store.reserveAttempt(taskId, candidate, version());
  store.markStarted(taskId, attemptId, version());
  store.recordOutcome(taskId, attemptId, { status: 'succeeded' }, verification, version());
  store.finishRepair(taskId, repairId, { ...version(), attemptId, status: 'settled', succeeded: true });
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pattern-threshold-')));
let store;
try {
  store = new RuntimeStore(join(dir, 'runtime.sqlite'));
  for (let i = 1; i <= samples; i += 1) seed(store, `t${i}`);
  const entries = flattenPatternEvidence(store.listPatternEvidence({ limit: samples }));
  const [summary] = summarizePatternEvidence(entries, threshold);
  assert.equal(entries.length, samples);
  assert.equal(summary.independentRuns, samples);
  console.log(JSON.stringify({ threshold, ...summary }));
} finally {
  store?.close();
  assert.equal(realpathSync(dir), dir);
  assert.equal(dirname(dir), realpathSync(tmpdir()));
  assert.ok(basename(dir).startsWith('pattern-threshold-'));
  rmSync(dir, { recursive: true, force: true });
}
