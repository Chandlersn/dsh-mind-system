import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { failureCode, jsonSnapshot, requireString, RuntimeContractError, validateTask } from './contracts.js';
import { OBSERVATION_FACT } from './exception-projection.js';
import { validateRepairAction } from './analyzer.js';
import { classifyFailureRoute } from './diagnosis.js';
import { applyBridgeCheck, bridgePolicy, checkDecisionFreeze, checkInterpretation, detectDecisionFreeze,
  detectFrozenException } from './meta-evaluation.js';

const fail = (code, message) => { throw new RuntimeContractError(code, message); };
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const triggers = new Set(['plan_gap', 'decision_abstained', 'execution_error', 'verification_failed',
  'outcome_unknown', 'no_progress', 'decision_protocol_error', 'high_risk']);

/** Large values become task-owned references; required identity and goal are never clipped. */
export function buildExceptionPackage({ task: input, attemptId, trigger, scopeSummary, candidate = null,
  decision = null, executionSummary = null, verification = null, recentTrace = [], evidenceRefs = [],
  putEvidence, maxBytes = 16_384 }) {
  const task = validateTask(input);
  requireString(attemptId, 'attemptId');
  requireString(scopeSummary, 'scopeSummary');
  if (!triggers.has(trigger) || typeof putEvidence !== 'function'
    || !Number.isSafeInteger(maxBytes) || maxBytes < 4096 || maxBytes > 16_384) {
    fail('invalid_exception_package', 'A supported trigger, evidence writer and bounded package limit are required.');
  }
  const value = { schemaVersion: 1, taskId: task.taskId, attemptId, trigger, goal: task.goal, scopeSummary,
    candidate: null, decision: null, executionSummary: null, verification: null,
    recentTrace: [], evidenceRefs: [], truncation: { omittedBytes: 0, fields: [] } };
  if (bytes(value) > maxBytes - 2048) fail('exception_package_too_large', 'Required exception identity exceeds the package limit.');
  const reference = (label, payload) => {
    const stored = putEvidence(label, jsonSnapshot(payload));
    requireString(stored?.ref, 'evidence reference');
    if (!value.evidenceRefs.includes(stored.ref)) value.evidenceRefs.push(stored.ref);
    value.truncation.omittedBytes += bytes(payload);
    if (!value.truncation.fields.includes(label)) value.truncation.fields.push(label);
  };
  if (!Array.isArray(evidenceRefs) || evidenceRefs.some((ref) => typeof ref !== 'string' || !ref || ref.length > 1024)) {
    fail('invalid_exception_package', 'Evidence references must be bounded strings.');
  }
  const uniqueRefs = [...new Set(evidenceRefs)];
  let refsOmitted = false;
  for (const ref of uniqueRefs) {
    if (value.evidenceRefs.length >= 16) { refsOmitted = true; continue; }
    value.evidenceRefs.push(ref);
    if (bytes(value) > maxBytes - 2048) { value.evidenceRefs.pop(); refsOmitted = true; }
  }
  if (refsOmitted) reference('evidenceRefs', uniqueRefs);
  if (!Array.isArray(recentTrace) || recentTrace.some((item) => typeof item !== 'string')) {
    fail('invalid_exception_package', 'Recent trace must contain textual event identities.');
  }
  const tail = recentTrace.slice(-3);
  const traceFits = tail.every((item) => item.length <= 1024) && bytes({ ...value, recentTrace: tail }) <= maxBytes - 2048;
  if (traceFits) value.recentTrace = tail;
  if (!traceFits || recentTrace.length > 3) reference('recentTrace', recentTrace);
  for (const [label, inputValue] of Object.entries({ candidate, decision, executionSummary, verification })) {
    const payload = inputValue === null ? null : jsonSnapshot(inputValue);
    value[label] = payload;
    if (bytes(value) > maxBytes - 2048) {
      value[label] = null;
      reference(label, payload);
    }
  }
  if (value.evidenceRefs.length > 32 || bytes(value) > maxBytes) {
    fail('exception_package_too_large', 'Evidence metadata exceeds the exception package limit.');
  }
  return jsonSnapshot(value);
}

function exceptionTrigger(run, attempt) {
  if (triggers.has(run.reason)) return run.reason;
  if (run.reason === 'decision_ambiguous' || run.reason === 'decision_provider_unavailable') return 'decision_abstained';
  if (attempt?.verification?.status === 'fail' && attempt.outcome?.status === 'succeeded') return 'verification_failed';
  return 'execution_error';
}

/** This coordinator records proposals only. It never dispatches a suggested action. */
export class AnalysisCoordinator {
  #store;
  #analyzer;
  #agent;
  #now;
  #maxBytes;
  #monotonicNow;
  #patterns;
  #resolvePattern;
  #lastRoute = null;
  #metaObserver;
  #knownErrorCodes;
  #bridgePolicy;
  #recordBridgeCheck;
  #verifyContextMatch;

  constructor({ store, analyzer, agent, maxBytes = 16_384, now = Date.now,
    monotonicNow = () => performance.now(), patterns = null, resolvePattern = null, metaObserver = null, knownErrorCodes = [],
    bridgePolicy: settings, recordBridgeCheck = null, verifyContextMatch = null }) {
    if (verifyContextMatch !== null && typeof verifyContextMatch !== 'function') throw new TypeError('Invalid host context verifier.');
    this.#verifyContextMatch = verifyContextMatch;
    this.#bridgePolicy = bridgePolicy(settings);
    this.#recordBridgeCheck = recordBridgeCheck;
    if ((metaObserver !== null && typeof metaObserver !== 'function') || !Array.isArray(knownErrorCodes)
      || knownErrorCodes.some(code => typeof code !== 'string' || !code)) fail('invalid_analysis_coordinator', 'Invalid meta-evaluation configuration.');
    this.#metaObserver = metaObserver;
    this.#knownErrorCodes = new Set(knownErrorCodes);
    if (!store || typeof analyzer?.analyze !== 'function' || !agent
      || !Number.isSafeInteger(maxBytes) || maxBytes < 4096 || maxBytes > 16_384) {
      fail('invalid_analysis_coordinator', 'Store, analyzer, explicit agent and a bounded package limit are required.');
    }
    this.#store = store;
    this.#analyzer = analyzer;
    this.#agent = agent;
    this.#maxBytes = maxBytes;
    this.#now = now;
    this.#monotonicNow = monotonicNow;
    if (patterns !== null && typeof patterns !== 'function') {
      fail('invalid_analysis_coordinator', 'An optional pattern matcher must be a function.');
    }
    if (resolvePattern !== null && typeof resolvePattern !== 'function') {
      fail('invalid_analysis_coordinator', 'An optional pattern resolver must be a function.');
    }
    this.#patterns = patterns;
    this.#resolvePattern = resolvePattern;
  }

  #authorize(taskId, authority, signal) {
    if (!(signal instanceof AbortSignal)) fail('invalid_analysis_coordinator', 'An AbortSignal is required.');
    const run = this.#store.getRun(taskId);
    if (!authority || authority.agent !== this.#agent || authority.scopeRef !== run.task.scopeRef
      || typeof authority.workspaceRoot !== 'string' || !Array.isArray(authority.allowedTools)
      || authority.allowedTools.some((name) => typeof name !== 'string' || !name)) {
      fail('analysis_authority_denied', 'Analysis must use the explicit task caller and authorized scope.');
    }
    if (realpathSync(authority.workspaceRoot) !== realpathSync(run.task.workspaceRoot)) {
      fail('analysis_authority_denied', 'Analysis authority belongs to a different workspace.');
    }
    return run;
  }

  readEvidence(taskId, analysisId, ref, { authority, signal = new AbortController().signal, maxBytes = 16_384 } = {}) {
    this.#authorize(taskId, authority, signal);
    signal.throwIfAborted();
    return this.#store.readAnalysisEvidence(taskId, analysisId, ref,
      { expectedVersion: this.#store.getRun(taskId).version, maxBytes });
  }

  /** The routing decision taken for the most recent analysis: repair directly, or diagnose first. */
  get lastRoute() { return this.#lastRoute; }

  async analyze(taskId, { authority, signal = new AbortController().signal, pattern = null, reassess = false } = {}) {
    let run = this.#authorize(taskId, authority, signal);
    if (run.status === 'reconciling') return { status: 'reconciliation_required', run };
    if (!['waiting_analysis', 'waiting_human', 'analyzing'].includes(run.status)) return { status: 'not_required', run };
    if (signal.aborted) return { status: 'analysis_cancelled', run };
    const freeze = this.#store.getMetaFreeze(taskId);
    let meta = freeze && this.#store.getMetaCase(taskId, freeze.eventId);
    if (meta?.analysisId) {
      const analysis = this.#store.getAnalysis(taskId, meta.analysisId);
      return { status: analysis.status, analysisId: meta.analysisId, meta, run };
    }
    if (meta?.pattern) return { status: 'pattern_applied', decision: meta.pattern, meta, run };
    const previousCheck = meta?.checks.at(-1) ?? null;
    if (run.status !== 'waiting_analysis') return { status: run.reason === 'pattern_context_invalidated'
      ? 'human_review' : previousCheck?.action ?? previousCheck?.route ?? 'not_required', run, meta };
    const attempt = this.#store.getLatestAttempt(taskId);
    const trigger = meta?.trigger ?? (detectDecisionFreeze({ run, freeze, attempt })
      ?? detectFrozenException(freeze, attempt, this.#knownErrorCodes,
        freeze?.payload.reason === 'no_progress' ? this.#store.recentAttemptProgress(taskId) : []));
    if (!trigger) return { status: 'not_required', run };
    if (!previousCheck || (reassess === true && ['downgrade', 're_attribution'].includes(previousCheck.route))) {
      const caseRef = meta?.caseRef ?? randomUUID();
      const reservation = previousCheck && this.#store.reserveMetaReassessment(taskId, meta, { expectedVersion: run.version });
      // A decision-stage freeze has no settled attempt: the three questions report the missing
      // execution evidence, and the bridge policy decides whether that is worth a human.
      const check = attempt === null
        ? checkDecisionFreeze()
        : checkInterpretation({ store: this.#store, run, attempt, freeze, trigger, previousCheck, caseRef, signal }, this.#metaObserver);
      meta = this.#store.recordMetaCheck(taskId, { caseRef, freeze, trigger, attempt, check, reservation,
        finalizeCheck: original => applyBridgeCheck(original, { run, attempt, store: this.#store, caseRef, policy: this.#bridgePolicy }),
        expectedVersion: reservation?.version ?? run.version });
      const saved = meta.checks.at(-1);
      if (this.#recordBridgeCheck) {
        const context = { taskId, caseRef, checkId: saved.checkId,
          ...(saved.from_axis ? { from_axis: saved.from_axis, to_axis: saved.to_axis } : {}) };
        // The SQLite check and the human-review state are already committed together.
        try { await this.#recordBridgeCheck(saved.bridge_check, context); } catch { /* The optional receiver is unavailable. */ }
      }
      run = this.#store.getRun(taskId);
      if (attempt === null) {
        // Nothing was executed, so there is no exception package to analyze and no reassessment to
        // spend. The bridge verdict above is the whole outcome of this check.
        const verdict = meta.checks.at(-1);
        return { status: (verdict.action ?? verdict.route) === 'human_review' ? 'human_review' : 'not_required', meta, run };
      }
    }
    const check = meta.checks.at(-1);
    const action = check.action ?? check.route;
    if (action !== 'pass') return { status: action, meta, run };
    const resolvedByHost = pattern === null;
    // A caller may hand in an approved pattern, and a registered resolver may find one from persisted
    // evidence. The resolver is what closes the self-iterating loop: without it a proven pattern could
    // only ever be used by a caller that already knew its identity.
    if (pattern === null && this.#resolvePattern) {
      pattern = this.#resolvePattern(taskId, run);
    }
    // An approved pattern may answer this case directly; when it declines, analysis still runs as before.
    if (pattern !== null) {
      let decision = this.#patterns ? this.#patterns(taskId, pattern, run) : resolvedByHost ? pattern?.decision : null;
      const match = decision?.context_match_result;
      const comparable = match?.status === 'known' && typeof match.matched === 'boolean' && !['no_genesis', 'incomplete_genesis'].includes(match.reason);
      const usage = resolvedByHost && match && typeof pattern?.patternId === 'string' && typeof pattern?.patternVersion === 'string'
        ? { rule_id: pattern.patternId, rule_version: pattern.patternVersion,
          current_context: match.observation?.checks?.context?.observed ?? null,
          genesis_context: match.observation?.checks?.context?.expected ?? null,
          context_delta: comparable ? match.mismatched_items : null,
          context_status: comparable ? (match.matched ? 'match' : 'mismatch') : 'unknown',
          context_mismatch: comparable ? !match.matched : null,
          ...(match.reason ? { mismatch_reason: match.reason } : {}) } : null;
      if (decision?.context_match_result?.action === 'human_review') {
        const recorded = resolvedByHost ? { ...decision, patternId: pattern.patternId, patternVersion: pattern.patternVersion,
          ...(usage ? { rule_usage: usage } : {}) } : decision;
        run = this.#store.recordPatternContextReview(taskId, meta, recorded, { expectedVersion: run.version });
        return { status: 'human_review', run, decision, meta };
      }
      if (decision?.hit === true && resolvedByHost && this.#verifyContextMatch?.(decision, { taskId, attemptId: attempt.attemptId, runVersion: run.version }) === true) {
        const recorded = { ...decision, patternId: pattern.patternId, patternVersion: pattern.patternVersion,
          ...(usage ? { rule_usage: usage } : {}) };
        run = this.#store.recordMetaPattern(taskId, meta, recorded, { expectedVersion: run.version });
        return { status: 'pattern_applied', run, decision: recorded, meta: { ...meta, pattern: recorded } };
      }
      if (decision?.hit === true) decision = { hit: false, reason: 'context_unverified', analysesSuppressed: false };
      if (decision) {
        // Recording the abstention advances the run version, so reserveAnalysis must use the fresh one.
        const updated = this.#store.observe(taskId, 'pattern_abstained', { reason: decision.reason, ...(usage ? { rule_usage: usage } : {}),
          ...(resolvedByHost && decision.context_match_result?.observation ? { contextDecision: { ...decision,
            patternId: pattern.patternId, patternVersion: pattern.patternVersion } } : {}) },
          { expectedVersion: run.version });
        run = updated;
      }
    }
    // Repetition is read from persisted repair history, so "call the diagnosis" is never guessed from one failure.
    const history = this.#store.readRepairTrace(taskId, { limit: 10 });
    const repeated = history.filter((item) => item.kind === 'retry_with' && item.status !== 'observed').length;
    this.#lastRoute = classifyFailureRoute({ trigger: exceptionTrigger(run, attempt),
      signatureFailures: repeated, repairAttempts: repeated, selfExplanatory: attempt?.outcome?.error?.code !== undefined
        && ['verification_failed', 'not_started'].includes(attempt?.verification?.status ?? '') });
    const recentTrace = this.#store.readRecentTrace(taskId).map((event) => `${event.eventId}:${event.kind}`);
    const deadlineMono = this.#monotonicNow() + Math.max(0, run.task.deadlineAt - this.#now());
    const reserved = this.#store.reserveAnalysis(taskId, { expectedVersion: run.version, caseRef: meta.caseRef, checkId: check.checkId });
    const { analysisId } = reserved;
    const version = () => ({ expectedVersion: this.#store.getRun(taskId).version });
    const putEvidence = (label, payload) => this.#store.putEvidence(taskId, label, payload, version());
    let result;
    let timer;
    try {
      const { ref } = this.#store.putEvidence(taskId, 'meta_verification', { caseRef: meta.caseRef,
        checkId: check.checkId, attemptId: attempt.attemptId, observation: check.observation }, { ...version(), caseRef: meta.caseRef });
      const phase1Evidence = [{ ref, fact: OBSERVATION_FACT }];
      const authorityDetails = { scopeRef: run.task.scopeRef, workspaceRoot: run.task.workspaceRoot,
        allowedTools: [...authority.allowedTools], recipeId: run.task.recipeId, recipeVersion: run.task.recipeVersion };
      const summary = JSON.stringify(authorityDetails);
      const scopeRef = summary.length <= 1000 && Buffer.byteLength(summary) <= 1000 ? null : putEvidence('authority', authorityDetails).ref;
      // Probe observations are bounded task evidence; make them readable by the next analysis.
      const probeRefs = this.#store.listEvidence(taskId, { limit: 8 })
        .filter((item) => item.label.startsWith('probe:')).map((item) => item.ref);
      const candidate = attempt?.candidate ? { ...attempt.candidate } : null;
      if (candidate?.inputVersion === null) delete candidate.inputVersion;
      const packet = buildExceptionPackage({ task: run.task, attemptId: attempt?.attemptId ?? `unexecuted:${randomUUID()}`,
        trigger: exceptionTrigger(run, attempt), scopeSummary: scopeRef ? `Authorized scope details: ${scopeRef}` : summary,
        candidate, decision: null,
        executionSummary: attempt?.outcome ?? { reason: run.reason }, verification: attempt?.verification ?? null,
        recentTrace, evidenceRefs: [ref, ...(scopeRef ? [scopeRef] : []), ...(attempt?.verification?.evidenceRefs ?? []), ...probeRefs],
        putEvidence, maxBytes: this.#maxBytes });
      if (scopeRef) { packet.truncation.fields.push('scopeSummary'); packet.truncation.omittedBytes += bytes(authorityDetails); }
      const allowedEvidenceRefs = [...packet.evidenceRefs];
      this.#store.bindAnalysisEvidence(taskId, analysisId, allowedEvidenceRefs, version());
      const controller = new AbortController();
      const remaining = run.task.deadlineAt - this.#now();
      if (remaining <= 0) fail('budget_exceeded', 'The task deadline has elapsed before analysis.');
      timer = setTimeout(() => controller.abort('Task analysis deadline.'), Math.min(2_147_483_647, remaining));
      const combined = AbortSignal.any([signal, controller.signal]);
      this.#store.observe(taskId, 'analysis_submitted', { analysisId, packageBytes: bytes(packet),
        evidenceRefs: packet.evidenceRefs, truncation: packet.truncation }, version());
      result = await this.#analyzer.analyze(jsonSnapshot(packet), { signal: combined, caseRef: meta.caseRef,
        trigger, attempt, phase1Evidence });
      if (this.#now() >= run.task.deadlineAt || this.#monotonicNow() >= deadlineMono) {
        result = { status: 'analysis_timeout', error: { code: 'analysis_timeout', message: 'The task deadline elapsed before analysis acceptance.' } };
      } else if (combined.aborted) {
        result = { status: 'analysis_cancelled', error: { code: 'analysis_cancelled', message: 'The analysis was cancelled before acceptance.' } };
      }
      if (!result || !['proposed', 'analysis_parse_failed', 'analysis_timeout', 'analysis_cancelled', 'analysis_failed'].includes(result.status)) {
        fail('analysis_protocol_error', 'The analyzer did not return a recognized result.');
      }
      const expected = result.status === 'proposed' ? ['status', 'repair'] : ['status', 'error'];
      if (Object.keys(result).length !== 2 || expected.some((key) => !Object.hasOwn(result, key))) {
        fail('analysis_protocol_error', 'The analyzer result has an invalid branch shape.');
      }
      if (result.status === 'proposed') {
        result = { status: 'proposed', repair: validateRepairAction(result.repair, { allowedEvidenceRefs }) };
      } else {
        if (!result.error || Object.keys(result.error).length !== 2 || typeof result.error.code !== 'string'
          || typeof result.error.message !== 'string') fail('analysis_protocol_error', 'The analyzer error is malformed.');
        result = { status: result.status, error: { code: failureCode(result.error, result.status),
          message: 'Analysis did not produce an accepted repair proposal.' } };
      }
    } catch (failure) {
      // The reason code is kept, the message is not: this record may be shown to a caller, and a raw
      // exception message can carry paths or task content.
      result = { status: 'analysis_package_failed', error: { code: failureCode(failure, 'analysis_package_failed'),
        message: 'The exception could not be safely packaged or accepted.' } };
    } finally { clearTimeout(timer); }
    const next = this.#store.recordAnalysis(taskId, analysisId, result, version());
    return { status: result.status, analysisId, run: next, meta: { ...meta, analysisId } };
  }
}

export async function analyzeWithReassessment(coordinator, taskId, options) {
  const first = await coordinator.analyze(taskId, options);
  if (['downgrade', 're_attribution'].includes(first.status)) {
    return coordinator.analyze(taskId, { ...options, reassess: true });
  }
  return first;
}

export function summarizeAnalysis(result, route = null) {
  const check = result.meta?.checks?.at(-1);
  const exploration = check?.bridge_check_result?.exploration;
  return { status: result.status, analysisId: result.analysisId ?? null, route,
    ...(exploration ? { bridgeExploration: { ...exploration, caseRef: result.meta.caseRef, checkId: check.checkId } } : {}) };
}

export async function runWithAnalysis({ scheduler, coordinator, task, options }) {
  const run = await scheduler.run(task, options);
  const analysis = await analyzeWithReassessment(coordinator, run.task.taskId, { authority: options?.authority, signal: options?.signal });
  return { run: analysis.run, analysis };
}
