import { RuntimeContractError, requireString } from './contracts.js';
import { patternIdentity, summarizePatternEvidence, validatePatternEvidenceThreshold } from './repair-patterns.js';
import { confirmApprovalAutomatically, proposeApproval } from './pattern-approval.js';
import { matchPattern, createHostContextMatcher } from './pattern-runtime.js';

const fail = (code, message) => { throw new RuntimeContractError(code, message); };

/**
 * Bridge the store's grouped evidence shape to the summarizer's flat shape.
 * RuntimeStore.listPatternEvidence groups repairs by signature and nests the
 * per-task rows under `repairs[]`; classifyRepairEvidence needs one flat row
 * per repair with its own taskId. Without this bridge the persisted reuse path
 * throws on the missing top-level taskId and never reaches a sixth-task hit.
 * Only meaning-bearing fields are copied; no success is inferred here.
 */
export function flattenPatternEvidence(entries) {
  if (!Array.isArray(entries)) fail('invalid_pattern_evidence', 'Pattern evidence must be an array.');
  const flat = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    // Already flat (e.g. an explicit caller-supplied row): pass through untouched.
    if (typeof entry.taskId === 'string' && typeof entry.repairId === 'string') {
      flat.push(entry);
      continue;
    }
    if (!Array.isArray(entry.repairs)) continue;
    for (const repair of entry.repairs) {
      if (!repair || typeof repair !== 'object') continue;
      flat.push({ patternId: entry.patternId, repairId: repair.repairId, taskId: repair.taskId,
        status: repair.status, succeeded: repair.succeeded });
    }
  }
  return flat;
}

/**
 * Build the default pattern resolver for the analysis coordinator.
 *
 * Why this exists: `matchPattern` could already decide whether an approved pattern replaces a model call,
 * but nothing ever supplied it one — the matcher was only reachable by a caller that already knew a
 * pattern's identity. That leaves the self-iterating loop open: evidence accumulates, yet no decision
 * ever consults it. This resolver closes the loop by deriving candidates from persisted repair history.
 *
 * Design constraints, each of which a naive implementation would violate:
 * - It never activates anything. A candidate that reaches the promotion threshold is still reported as
 *   `activatable: false`; a confirmation remains a human act, so a hit requires an approval passed in.
 * - It never invents evidence. Runs are counted per task id, so one task repairing itself repeatedly
 *   cannot reach the threshold on its own.
 * - It abstains loudly. Returning null means "no candidate", which the coordinator treats as ordinary
 *   analysis — never as an implicit pass.
 */
export function createPatternResolver({ store, approvals = [], patterns = [], automation = null,
  minRuns, minSuccessRate, now = Date.now, contextObserver = null } = {}) {
  const hostMatch = contextObserver === null ? null : createHostContextMatcher(contextObserver);
  if (!store || typeof store.readRepairTrace !== 'function') {
    fail('invalid_pattern_resolver', 'A store with repair history is required.');
  }
  if (!Array.isArray(approvals)) fail('invalid_pattern_resolver', 'Approvals must be an explicit array.');
  if (!Array.isArray(patterns)) fail('invalid_pattern_resolver', 'Registered patterns must be an explicit array.');
  if (automation !== null && (typeof automation !== 'object' || Array.isArray(automation))) {
    fail('invalid_pattern_resolver', 'An automatic policy must be an explicit object.');
  }
  const threshold = validatePatternEvidenceThreshold({ minRuns, minSuccessRate }, 2);
  // The reviewed bodies, keyed by the identity the approval refers to: an approval says "this pattern was
  // reviewed", so the text it covers has to be resolvable separately from the ticket.
  const registry = new Map(patterns.map((item) => [item?.patternId, Object.freeze({ ...item })]));
  if (registry.size !== patterns.length) fail('invalid_pattern_resolver', 'Pattern identities must be unique.');
  // Tickets issued by the automation, kept here so a later call can see what the loop already confirmed.
  const issued = [];
  const ticketFor = (patternId) => {
    const existing = [...approvals, ...issued].find((item) => item?.patternId === patternId
      && item.status === 'confirmed');
    return existing ?? null;
  };

  const resolvePattern = function (taskId, run) {
    requireString(taskId, 'taskId');
    if (!run?.task) fail('invalid_pattern_resolver', 'A loaded run is required to resolve a pattern.');
    const { task } = run;
    // Read the current task's own repairs plus any evidence the caller registered. Cross-task evidence is
    // supplied explicitly by the embedding application, never scanned from unrelated runs by this module.
    const entries = typeof store.listPatternEvidence === 'function' ? store.listPatternEvidence() : [];
    if (!entries.length) return null;
    const latest = store.getLatestAttempt(taskId);
    const context = {
      scopeRef: task.scopeRef ?? null,
      trigger: run.reason ?? null,
      toolName: latest?.candidate?.toolName ?? null,
      recipeId: task.recipeId ?? null,
      recipeVersion: task.recipeVersion ?? null,
    };
    // A pattern can only be considered when every constraint it names is knowable; otherwise abstain
    // instead of matching on a missing key.
    if (Object.values(context).some((value) => value === null)) return null;
    const summarized = summarizePatternEvidence(flattenPatternEvidence(entries), threshold);
    let abstention = null;
    for (const candidate of summarized) {
      if (!candidate.eligible) continue;
      const evidence = { eligible: true, independentRuns: candidate.independentRuns,
        successRate: candidate.successes / candidate.samples };
      // The approval is a credential, not a body: confirming it does not copy the pattern text. The body
      // must come from the registry of what was actually reviewed, because a version hash over a
      // synthesized stub could never equal the version the human approved — and inventing one here would
      // silently re-authorize text nobody saw.
      const approved = registry.get(candidate.patternId) ?? null;
      if (approved === null) continue;
      let approval = ticketFor(candidate.patternId);
      if (approval === null) {
        // No ticket yet. An explicitly configured policy may issue one, but only through the same narrow
        // gate the approval module enforces; any refusal simply means "no reuse" and analysis proceeds.
        if (automation === null) continue;
        try {
          const request = proposeApproval({ ...approved, activatable: false }, { requestedBy: 'resolver', now });
          approval = confirmApprovalAutomatically(request, { automation, threshold, pattern: approved, now,
            evidence: { independentRuns: candidate.independentRuns, successRate: candidate.successRate } });
          issued.push(approval);
        } catch { continue; }
      }
      const pattern = { ...approved };
      const args = { approval, pattern, context, evidence, threshold, now, taskId,
        attemptId: latest?.attemptId, runVersion: run.version, effect: latest?.candidate?.effect };
      const decision = hostMatch && typeof args.attemptId === 'string' && Number.isSafeInteger(args.runVersion)
        ? hostMatch.match(args) : matchPattern(args);
      const resolved = Object.freeze({ ...pattern, patternId: candidate.patternId, decision,
        patternVersion: approval.patternVersion, automatic: approval.confirmedBy?.startsWith('automation:') === true });
      if (decision.hit === true || decision.context_match_result?.action === 'human_review') return resolved;
      if (decision.context_match_result && abstention === null) abstention = resolved;
    }
    return abstention;
  };
  Object.defineProperty(resolvePattern, 'verifyContextMatch', { value: hostMatch?.verify ?? (() => false) });
  return resolvePattern;
}

/**
 * Turn persisted repair rows into pattern evidence. Each row keeps its own identity so the aggregator can
 * reject repeats; nothing here decides success on behalf of the verifier.
 */
export function evidenceFromRepairs({ taskId, repairs, identity }) {
  requireString(taskId, 'taskId');
  if (!Array.isArray(repairs)) fail('invalid_pattern_evidence', 'Repair rows must be an array.');
  const base = patternIdentity(identity);
  return repairs.map((repair) => Object.freeze({
    patternId: base.patternId,
    repairId: repair.repairId,
    taskId,
    status: repair.status,
    succeeded: repair.succeeded,
  }));
}

/** Report what the resolver would consider, without activating anything. */
export function describePatternEvidence(entries, options = {}) {
  return Object.freeze(summarizePatternEvidence(flattenPatternEvidence(entries), options).map((item) => Object.freeze({
    patternId: item.patternId, samples: item.samples, independentRuns: item.independentRuns,
    successRate: item.successRate, eligible: item.eligible, status: item.status,
    // Kept explicit so no caller can mistake the report for permission.
    activatable: false,
  })));
}
