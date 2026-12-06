import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { validateNativeContextBinding } from './store.js';
import { approvalApplies, patternVersionOf } from './pattern-approval.js';
import { patternIdentity } from './repair-patterns.js';

const dimensions = ['original_problem', 'context', 'reference_frame', 'premises'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unknown = () => ({ status: 'unknown', declarationSource: 'host_declared', semanticProof: false });

export function createMainlineContextObserver({ store, root, context, patterns, approvals, getImplementation }) {
  let binding = null;
  try {
    const canonicalRoot = realpathSync(root);
    binding = validateNativeContextBinding({ nativeRef: 'mainline-build',
      registrationVersion: hash({ kind: 'mainline-context-v1', root: canonicalRoot, context }), context });
  } catch { /* Incomplete or absent declarations remain unknown. */ }
  const inspect = (identity, liveOnly = false) => {
    try {
      const keys = ['kind', 'taskId', 'runVersion', 'phase', 'implementationSha256', 'targetSha256', 'patternId', 'patternVersion'];
      if (!binding || !identity || Object.keys(identity).length !== keys.length || !keys.every(key => Object.hasOwn(identity, key))
        || identity.kind !== 'mainline_phase_decision' || identity.phase !== 'repair'
        || typeof identity.taskId !== 'string' || !identity.taskId.startsWith('mainline-build:')
        || !Number.isSafeInteger(identity.runVersion) || identity.runVersion < 0
        || ![identity.implementationSha256, identity.targetSha256, identity.patternVersion].every(v => /^[a-f0-9]{64}$/.test(v))) return unknown();
      const canonicalRoot = realpathSync(root);
      const run = store.getRun(identity.taskId);
      const events = store.readEvents(identity.taskId).filter(event => event.kind === 'run_created');
      const historical = liveOnly ? null : store.getMainlineContextHistory?.(identity);
      if (historical && historical.status !== 'known' && historical.reason !== 'history_unavailable') return unknown();
      const currentImplementation = getImplementation();
      const currentImplementationMatches = /^[a-f0-9]{64}$/.test(currentImplementation ?? '')
        ? currentImplementation === identity.implementationSha256 : null;
      if (!store.isMainlineBuild(identity.taskId) || events.length !== 1 || events[0].attemptId != null
        || events[0].payload?.nativeMainlineBuild !== true
        || events[0].payload?.implementationSha256 !== identity.implementationSha256
        || !isDeepStrictEqual(events[0].payload?.task, run.task)
        || run.task.taskId !== identity.taskId || run.task.recipeId !== 'mainline-build' || run.task.recipeVersion !== '1'
        || run.task.scopeRef !== 'mainline-build' || run.task.workspaceRoot !== canonicalRoot
        || (historical?.status !== 'known' && currentImplementationMatches !== true)) return unknown();
      const state = historical?.status === 'known' ? historical.priorState : run.state;
      if (historical?.status === 'known' && (!isDeepStrictEqual(historical.task, run.task)
        || !isDeepStrictEqual(historical.identity, identity))) return unknown();
      if (historical?.status !== 'known' && (run.status !== 'running' || run.version !== identity.runVersion)) return unknown();
      if (state?.phase !== 'repair' || state?.selection !== null || !Array.isArray(state.steps) || state.steps.length !== 1
        || state.steps[0]?.phase !== 'initial_check' || state.steps[0]?.exitCode !== 3
        || state.steps[0]?.started !== true || state.steps[0]?.error !== null || state.steps[0]?.signal !== null
        || state.steps[0]?.targetSha256 !== identity.targetSha256) return unknown();
      const storeIdentity = store.getStoreIdentity();
      if (storeIdentity?.status !== 'available') return unknown();
      const workspaceHash = createHash('sha256').update(process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot).digest('hex');
      const expectedScope = { scopeRef: `mainline-build:${workspaceHash}:${storeIdentity.identity}`,
        trigger: 'confirmed_build_drift', toolName: 'repair-target', recipeId: 'mainline-build',
        recipeVersion: identity.implementationSha256, verifierId: 'mainline-build-check', verifierVersion: identity.implementationSha256 };
      if (patternIdentity(expectedScope).patternId !== identity.patternId) return unknown();
      const bodies = patterns.filter(p => p?.patternId === identity.patternId);
      const tickets = approvals.filter(a => a?.patternId === identity.patternId);
      if (bodies.length !== 1 || tickets.length !== 1 || Object.keys(expectedScope).some(key => bodies[0][key] !== expectedScope[key])
        || patternVersionOf(bodies[0]) !== identity.patternVersion
        || tickets[0].patternVersion !== identity.patternVersion
        || (historical?.status !== 'known' && !approvalApplies(tickets[0], bodies[0]).applies)
        || typeof tickets[0].confirmedBy !== 'string' || !tickets[0].confirmedBy.trim()
        || tickets[0].confirmedBy.startsWith('automation:') || typeof tickets[0].approvalId !== 'string'
        || !tickets[0].approvalId || !/^[a-f0-9]{64}$/.test(tickets[0].reviewTicket ?? '')) return unknown();
      const genesis = bodies[0].source_context?.genesis;
      const expected = { original_problem: genesis?.original_problem, context: genesis?.creator_context,
        reference_frame: genesis?.origin_reference_frame, premises: genesis?.explicit_premises };
      if (dimensions.some(key => expected[key] === undefined)) return unknown();
      const checks = Object.fromEntries(dimensions.map(key => [key, { expected: hash(expected[key]), observed: hash(binding.context[key]),
        evidenceRef: `mainline-context:${hash({ identity, registrationVersion: binding.registrationVersion, dimension: key })}` }]));
      if (historical?.status === 'known' && !isDeepStrictEqual(historical.checks, checks)) return unknown();
      return { status: 'known', identity, checks, registrationVersion: binding.registrationVersion,
        basis: historical?.status === 'known' ? 'recorded_observation' : 'current_snapshot',
        ...(historical?.status === 'known' ? { eventId: historical.eventId, currentImplementationMatches,
          currentApproval: approvalApplies(tickets[0], bodies[0]).reason,
          authentication: 'not_established' } : {}), declarationSource: 'host_declared', semanticProof: false };
    } catch { return unknown(); }
  };
  return Object.freeze({ inspect, observe: identity => {
    const result = inspect(identity, true);
    return result.status === 'known' ? { identity: result.identity, checks: result.checks } : null;
  } });
}

export function createMainlineContextTool(observer) {
  const fields = { kind: { type: 'string', enum: ['mainline_phase_decision'] }, taskId: { type: 'string' },
    runVersion: { type: 'integer', minimum: 0 }, phase: { type: 'string', enum: ['repair'] },
    implementationSha256: { type: 'string' }, targetSha256: { type: 'string' }, patternId: { type: 'string' }, patternVersion: { type: 'string' } };
  return { name: 'runtime_mainline_context', description: 'Read a mainline phase observation by exact identity and digest. Historical consistency is not authentication or proof of semantic facts.',
    parameters: { type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    async execute(args) { return observer.inspect(args); } };
}
