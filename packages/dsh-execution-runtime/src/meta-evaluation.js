import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { readAcceptancePredicate } from './acceptance-predicate-reader.js';
import { readArtifactEvidence } from './artifact-evidence-reader.js';
import { phase1MetaRoute } from './phase1-contract.js';

import { checkCausalChainIntegrity, POLICY_VERSION } from '../../dsh-clis/src/strategies/causal-chain-integrity.js';

export function bridgePolicy(settings = {}) {
  const { historyFailureThreshold = 1, policyVersion = POLICY_VERSION, maxDepth = 8, maxPathNodes = 256,
    isHighRisk, pathPosition, dualityBridgeType = 'structural_duality' } = settings;
  if (![historyFailureThreshold, maxDepth, maxPathNodes].every(n => Number.isSafeInteger(n) && n > 0)
      || ![policyVersion, dualityBridgeType].every(s => typeof s === 'string' && s.trim())
      || [isHighRisk, pathPosition].some(fn => fn !== undefined && typeof fn !== 'function')) throw new TypeError('Invalid bridge policy.');
  return Object.freeze({ historyFailureThreshold, policyVersion, maxDepth, maxPathNodes, isHighRisk, pathPosition, dualityBridgeType });
}

/**
 * A run that stopped before dispatch has no attempt to freeze, so the exception analysis path
 * cannot reach it. The bridge check still applies to such a run: the decision that was blocked is
 * exactly where a proposed bridge would have been taken, and leaving it unchecked would mean the
 * policy only ever runs on runs that already got past admission.
 */
export function detectDecisionFreeze({ run, freeze, attempt = null }) {
  if (attempt !== null || freeze?.kind !== 'run_stopped') return null;
  if (freeze.payload?.status !== 'waiting_analysis') return null;
  if (run?.status !== 'waiting_analysis') return null;
  const reason = typeof freeze.payload.reason === 'string' ? freeze.payload.reason : '';
  return reason.startsWith('decision_') ? 'decision_abstained' : null;
}

/**
 * Run after the three answers, inside the same SQLite transaction that records the check.
 */
export function applyBridgeCheck(check, { run, attempt, store, caseRef, policy }, evaluate = checkCausalChainIntegrity) {
  const inputs = run.task.inputs;
  const proposal = inputs.bridge;
  const from = proposal?.from_axis;
  const to = proposal?.to_axis;
  const hasPair = from !== to && [from, to].every(axis => typeof axis === 'string' && axis.trim());
  const manual = inputs.force_bridge_check === true || proposal?.force_bridge_check === true;
  const highRisk = check.answers.requiresHuman || (attempt !== null && attempt.candidate.effect === 'irreversible')
    || [inputs, proposal].some(value => value?.irreversible === true || value?.external_side_effect === true
      || ['L0', 'L1'].includes(value?.target_layer));
  let trigger = 'skipped';
  if (manual) trigger = 'manual';
  else if (proposal?.bridge_evidence && Object.hasOwn(proposal.bridge_evidence, 'context_adaptation')) trigger = 'context_adaptation';
  else if (proposal != null && (highRisk || policy.isHighRisk?.({ run, attempt, proposal, check }) === true)) trigger = 'high_risk';
  else if (proposal != null) {
    const failures = hasPair ? store.countBridgeFailures(run.task, caseRef, from, to) : 0;
    if (failures >= policy.historyFailureThreshold) trigger = 'history_failure';
    else if (!hasPair || !Array.isArray(proposal.existing_bridges)
        || !proposal.existing_bridges.some(b => b?.from === from && b?.to === to)) trigger = 'first_bridge';
  }
  const checked = trigger !== 'skipped';
  const decision = checked ? evaluate(proposal, policy) : null;
  const trace = { checked, result: decision?.result ?? 'skipped',
    causal_type: ['structural_duality', 'cyclic', 'nested', 'unidirectional'].includes(proposal?.causal_type) ? proposal.causal_type : 'unknown',
    ...(decision?.missing_intermediate ? { missing_intermediate: decision.missing_intermediate } : {}),
    causal_type_misjudged: decision?.causal_type_misjudged === true, policy_version: policy.policyVersion, trigger_reason: trigger };
  const needsReview = ['blocked', 'construct_first', 'context_construct_first'].includes(trace.result) || trace.causal_type_misjudged;
  return { ...check, ...(hasPair ? { from_axis: from, to_axis: to } : {}), bridge_check: trace,
    bridge_check_result: decision, action: needsReview ? 'human_review' : check.route };
}

// The freeze event is the identity of the incident even if later events change the run reason.
export function detectFrozenException(freeze, attempt, knownErrorCodes, progress) {
  if (!freeze || !attempt || attempt.status !== 'settled') return null;
  if (freeze.kind === 'run_stopped') {
    if (freeze.payload.reason !== 'no_progress' || freeze.payload.status !== 'waiting_analysis') return null;
    return progress.length === 3 && progress.every(item => item.status === 'settled'
      && item.key === attempt.candidate.progressKey && item.progress === 'unchanged') ? 'no_progress' : null;
  }
  if (freeze.attemptId !== attempt.attemptId || freeze.payload.status !== 'waiting_analysis') return null;
  if (attempt.outcome.status === 'failed') {
    return knownErrorCodes.has(attempt.outcome.error?.code) ? 'known_error_pattern' : 'execution_error';
  }
  return attempt.outcome.status === 'succeeded' && attempt.verification?.status === 'fail' ? 'result_out_of_bounds' : null;
}

function localObservation({ run, attempt, trigger, store }) {
  const binding = store.getAcceptanceBinding(run.task.taskId);
  if (binding && trigger === 'result_out_of_bounds' && typeof run.task.inputs.outputFile === 'string'
    && resolve(run.task.workspaceRoot, binding.contract.output.path) === resolve(run.task.workspaceRoot, run.task.inputs.outputFile)) {
    const predicate = readAcceptancePredicate({ workspaceRoot: run.task.workspaceRoot, contract: binding.contract });
    if (['fail', 'pass'].includes(predicate.status)) return {
      taskId: run.task.taskId, attemptId: attempt.attemptId, source: 'host_acceptance_predicate',
      version: String(binding.contract.schemaVersion),
      evidenceRef: binding.contract.schemaVersion === 1 ? `sha256:${binding.contract.output.sha256}`
        : `acceptance-contract:sha256:${createHash('sha256').update(JSON.stringify(binding.contract)).digest('hex')}`,
      frame: 'independent', supportsInterpretation: predicate.status === 'fail',
    };
  }
  // The scheduler calls the registered verifier only after successful execution. Its synthetic fail
  // branch after execution failure simply echoes the executor and cannot independently confirm it.
  const { candidate } = attempt;
  const args = candidate.arguments;
  const outputFile = run.task.inputs.outputFile;
  // A recipe may pass a bare `{{outputFile}}`, which renders as a workspace-relative
  // path. Resolving it here is what lets the independent artifact check run at all;
  // requiring an absolute argument silently skipped every such case.
  const candidatePath = typeof args.path === 'string'
    ? (isAbsolute(args.path) ? args.path : resolve(run.task.workspaceRoot, args.path)) : null;
  if (trigger === 'result_out_of_bounds' && ['runtime_write_text', 'runtime_write_json'].includes(candidate.toolName)
    && typeof outputFile === 'string' && typeof args.content === 'string'
    && candidatePath !== null && resolve(candidatePath) === resolve(run.task.workspaceRoot, outputFile)) {
    const target = resolve(candidatePath);
    const refs = attempt.verification.evidenceRefs.filter(ref => {
      const match = /^file:(.+)#sha256:[0-9a-f]{64}$/s.exec(ref);
      return match && isAbsolute(match[1]) && resolve(match[1]) === target;
    });
    if (refs.length !== 1) return null;
    const artifacts = readArtifactEvidence({ workspaceRoot: run.task.workspaceRoot, evidenceRefs: refs });
    if (['match', 'mismatch'].includes(artifacts.status)) {
      const intended = createHash('sha256').update(args.content).digest('hex');
      return { taskId: run.task.taskId, attemptId: attempt.attemptId, source: 'native_write_content_sha256',
        version: '1', evidenceRef: refs[0], frame: 'independent',
        supportsInterpretation: artifacts.status === 'match' && artifacts.refs[0].actualSha256 !== intended };
    }
  }
  return null;
}

/**
 * A run stopped before dispatch has no settled attempt, so no exception package can exist. The three
 * questions still cannot be answered from execution evidence, which is reported as missing evidence
 * rather than as a passing check — the bridge policy then decides whether to escalate.
 */
export function checkDecisionFreeze() {
  const answers = { lacksEvidence: true, repeatsFrame: null, changesAcrossFrames: null,
    requiresHuman: false, reassessed: false };
  return { answers, route: phase1MetaRoute(answers), observation: null };
}

export function checkInterpretation(context, observer) {
  const { run, attempt, previousCheck } = context;
  let observation;
  try {
    observation = observer ? observer({ run, attempt, previousCheck, trigger: context.trigger,
      caseRef: context.caseRef, signal: context.signal }) : localObservation(context);
  } catch { observation = null; }
  const bound = observation?.taskId === run.task.taskId && observation?.attemptId === attempt.attemptId
    && ['source', 'version', 'evidenceRef'].every(key => typeof observation[key] === 'string'
      && observation[key].trim() && observation[key].length <= 4096)
    && ['independent', 'default'].includes(observation.frame)
    && [true, false, null].includes(observation.supportsInterpretation);
  const previous = previousCheck?.observation;
  const unchangedAttribution = previousCheck?.route === 're_attribution' && previous
    && previous.source === observation?.source && previous.evidenceRef === observation?.evidenceRef
    && previous.version === observation?.version;
  const independent = bound && observation.frame === 'independent' && !unchangedAttribution;
  const answers = { lacksEvidence: !bound, repeatsFrame: bound ? !independent : null,
    changesAcrossFrames: independent && observation.supportsInterpretation !== null ? !observation.supportsInterpretation : null,
    requiresHuman: (attempt !== null && ['irreversible', 'unknown'].includes(attempt.candidate.effect)) || run.reason === 'high_risk'
      || observation?.requiresHuman === true, reassessed: previousCheck !== null };
  return { answers, route: phase1MetaRoute(answers), observation: bound ? {
    source: observation.source, version: observation.version, evidenceRef: observation.evidenceRef,
    frame: observation.frame, supportsInterpretation: observation.supportsInterpretation,
  } : null };
}
