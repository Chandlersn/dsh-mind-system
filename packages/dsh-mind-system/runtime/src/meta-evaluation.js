import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { readAcceptancePredicate } from './acceptance-predicate-reader.js';
import { readArtifactEvidence } from './artifact-evidence-reader.js';
import { phase1MetaRoute } from './phase1-contract.js';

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
      taskId: run.task.taskId, attemptId: attempt.attemptId, source: 'host_acceptance_predicate', version: '1',
      evidenceRef: `sha256:${binding.contract.output.sha256}`, frame: 'independent', supportsInterpretation: predicate.status === 'fail',
    };
  }
  // The scheduler calls the registered verifier only after successful execution. Its synthetic fail
  // branch after execution failure simply echoes the executor and cannot independently confirm it.
  const { candidate } = attempt;
  const args = candidate.arguments;
  const outputFile = run.task.inputs.outputFile;
  if (trigger === 'result_out_of_bounds' && ['runtime_write_text', 'runtime_write_json'].includes(candidate.toolName)
    && typeof outputFile === 'string' && typeof args.content === 'string'
    && typeof args.path === 'string' && isAbsolute(args.path) && resolve(args.path) === resolve(run.task.workspaceRoot, outputFile)) {
    const target = resolve(args.path);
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
    requiresHuman: ['irreversible', 'unknown'].includes(attempt.candidate.effect) || run.reason === 'high_risk'
      || observation?.requiresHuman === true, reassessed: previousCheck !== null };
  return { answers, route: phase1MetaRoute(answers), observation: bound ? {
    source: observation.source, version: observation.version, evidenceRef: observation.evidenceRef,
    frame: observation.frame, supportsInterpretation: observation.supportsInterpretation,
  } : null };
}
