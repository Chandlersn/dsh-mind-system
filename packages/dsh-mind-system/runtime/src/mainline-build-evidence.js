import { isAbsolute } from 'node:path';
import { PATTERN_EVIDENCE_THRESHOLD } from './repair-patterns.js';

const digest = (value) => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);

function classifiedOutcome(row, steps) {
  if (!Array.isArray(steps) || steps.length !== 3) return null;
  const [initial, repair, verification] = steps;
  if (!steps.every((step) => step?.started === true && step.error === null && step.signal === null
    && (step.implementationChanged === undefined || step.implementationChanged === false))) return null;
  if (initial.phase !== 'initial_check' || initial.exitCode !== 3 || repair.phase !== 'repair'
    || verification.phase !== 'verification') return null;
  if (repair.exitCode === 0 && verification.exitCode === 0 && row.status === 'completed'
    && row.reason === 'repair_verified') return 'success';
  if ([0, 3].includes(repair.exitCode) && verification.exitCode === 3 && row.status === 'failed'
    && row.reason === 'verification_failed') return 'failure';
  return null;
}

/** One SQLite statement sees a consistent snapshot of native creation and settlement events. */
export function mainlineBuildEvidence(db, { workspaceRoot, implementationSha256 }) {
  if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot) || workspaceRoot.includes('\0')) {
    throw new TypeError('An absolute native workspace root is required.');
  }
  if (implementationSha256 != null && !digest(implementationSha256)) throw new TypeError('Invalid implementation digest.');
  const rows = db.prepare(`SELECT r.status, r.reason,
      json_extract(c.payload_json, '$.implementationSha256') IS NOT NULL AS bound,
      CASE WHEN (SELECT count(*) FROM events f WHERE f.task_id = r.task_id AND f.kind = 'mainline_build_finished') = 1
        AND e.sequence > c.sequence AND e.attempt_id IS NULL
        AND json_extract(e.payload_json, '$.status') = r.status AND json_extract(e.payload_json, '$.reason') = r.reason
        AND json_type(e.payload_json, '$.phase') = 'null' AND json_type(r.state_json, '$.phase') = 'null'
        AND json_type(e.payload_json, '$.steps') = 'array'
        AND json_extract(e.payload_json, '$.steps') = json_extract(r.state_json, '$.steps')
        THEN json_extract(e.payload_json, '$.steps') END AS steps
    FROM runs r JOIN events c ON c.task_id = r.task_id AND c.kind = 'run_created'
    LEFT JOIN events e ON e.sequence = (SELECT min(sequence) FROM events f
      WHERE f.task_id = r.task_id AND f.kind = 'mainline_build_finished')
    WHERE c.attempt_id IS NULL AND json_type(c.payload_json, '$.nativeMainlineBuild') = 'true'
      AND json_extract(c.payload_json, '$.task') = r.task_json
      AND json_extract(r.task_json, '$.taskId') = r.task_id AND r.task_id GLOB 'mainline-build:*'
      AND json_extract(r.task_json, '$.recipeId') = 'mainline-build' AND json_extract(r.task_json, '$.recipeVersion') = '1'
      AND json_extract(r.task_json, '$.scopeRef') = 'mainline-build' AND json_extract(r.task_json, '$.workspaceRoot') = ?
      AND (json_extract(c.payload_json, '$.implementationSha256') = ? OR json_type(c.payload_json, '$.implementationSha256') IS NULL)
      AND (SELECT count(*) FROM events o WHERE o.task_id = r.task_id AND o.kind = 'run_created') = 1
      AND NOT EXISTS (SELECT 1 FROM recipe_run_bindings b WHERE b.task_id = r.task_id)`).iterate(workspaceRoot, implementationSha256 ?? null);
  const inputs = new Map();
  let verifiedRuns = 0, failedRuns = 0, legacyObservedRuns = 0, excludedRuns = 0;
  for (const row of rows) {
    const steps = JSON.parse(row.steps);
    const outcome = classifiedOutcome(row, steps);
    if (!outcome) { excludedRuns++; continue; }
    const initial = steps[0].targetSha256, final = steps[2].targetSha256;
    if (!row.bound || initial == null || final == null) { legacyObservedRuns++; continue; }
    if (!digest(initial) || final !== initial) { excludedRuns++; continue; }
    if (outcome === 'success') verifiedRuns++;
    else failedRuns++;
    // A later successful retry must never erase a deterministic failure on the same target.
    if (inputs.get(initial) !== 'failure') inputs.set(initial, outcome);
  }
  const distinctInputs = inputs.size;
  const successes = [...inputs.values()].filter((outcome) => outcome === 'success').length;
  const successRate = distinctInputs ? successes / distinctInputs : 0;
  return { distinctInputs, successes, failures: distinctInputs - successes, successRate,
    thresholdMet: distinctInputs >= PATTERN_EVIDENCE_THRESHOLD.minRuns && successRate >= PATTERN_EVIDENCE_THRESHOLD.minSuccessRate,
    verifiedRuns, failedRuns, duplicateInputRuns: verifiedRuns + failedRuns - distinctInputs,
    legacyObservedRuns, excludedRuns, independentTasks: 'unknown' };
}
