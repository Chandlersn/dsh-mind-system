import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateNativeContextBinding } from './store.js';
import { approvalApplies, patternVersionOf } from './pattern-approval.js';

const dimensions = ['original_problem', 'context', 'reference_frame', 'premises'];
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const valueDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createNativeContextBinding(nativeRef, registration, context) {
  return validateNativeContextBinding({ nativeRef, registrationVersion: digest({ ...registration, context }), context });
}

export function createNativeContextObserver({ store, registrations, patterns, approvals }) {
  const unknown = () => ({ status: 'unknown', declarationSource: 'host_declared', semanticProof: false });
  const lookup = identity => {
    try {
      const registration = registrations.get(identity.taskId);
      const binding = registration?.nativeContextBinding;
      if (!binding || binding.nativeRef !== identity.taskId) return null;
      const snapshot = store.getNativeContextSnapshot({ taskId: identity.taskId, attemptId: identity.attemptId,
        runVersion: identity.runVersion, registrationVersion: binding.registrationVersion });
      if (snapshot?.status !== 'known' || !isDeepStrictEqual(snapshot.binding, binding)
        || !isDeepStrictEqual(snapshot.task, registration.task)) return null;
      return binding;
    } catch { return null; }
  };
  const compute = (identity, binding, historical = false) => {
    try {
      if (!binding) return null;
      const matching = patterns.filter(p => p?.patternId === identity.patternId && patternVersionOf(p) === identity.patternVersion);
      if (matching.length !== 1) return null;
      const pattern = matching[0];
      const approval = approvals.find(a => a?.patternId === identity.patternId && a.patternVersion === identity.patternVersion);
      if (!approval || (!historical && !approvalApplies(approval, pattern).applies)) return null;
      const genesis = pattern.source_context?.genesis;
      const expected = { original_problem: genesis?.original_problem, context: genesis?.creator_context,
        reference_frame: genesis?.origin_reference_frame, premises: genesis?.explicit_premises };
      if (dimensions.some(key => expected[key] === undefined)) return null;
      const checks = Object.fromEntries(dimensions.map(key => [key, { expected: valueDigest(expected[key]),
        observed: valueDigest(binding.context[key]), evidenceRef: `native-context:${digest({ identity, registrationVersion: binding.registrationVersion, dimension: key })}` }]));
      return { ...identity, checks };
    } catch { return null; }
  };
  const observe = identity => compute(identity, lookup(identity));
  const inspect = identity => {
    try {
      const registration = registrations.get(identity.taskId);
      const binding = registration?.nativeContextBinding;
      if (!binding) return unknown();
      const historical = store.getConsumedContextObservation?.({ ...identity, registrationVersion: binding.registrationVersion });
      if (historical?.status === 'known') {
        const observation = compute(identity, binding, true);
        if (!['matched', 'human_review', 'mismatch'].includes(historical.disposition)
          || !observation || !isDeepStrictEqual(historical.binding, binding)
          || !isDeepStrictEqual(historical.task, registration.task)
          || !isDeepStrictEqual(historical.checks, observation.checks)) return unknown();
        return { status: 'known', ...identity, nativeRef: binding.nativeRef,
          registrationVersion: binding.registrationVersion, checks: observation.checks, eventId: historical.eventId,
          basis: 'recorded_observation', disposition: historical.disposition,
          currentApproval: approvalApplies(approvals.find(a => a?.patternId === identity.patternId
            && a.patternVersion === identity.patternVersion), patterns.find(p => p?.patternId === identity.patternId)).reason,
          declarationSource: 'host_declared', semanticProof: false };
      }
      if (historical && historical.status !== 'known' && historical.reason !== 'consumption_unavailable') return unknown();
      const observation = observe(identity);
      if (!observation) return unknown();
      return { status: 'known', ...identity, nativeRef: binding.nativeRef,
        registrationVersion: binding.registrationVersion, checks: observation.checks,
        basis: 'current_snapshot', declarationSource: 'host_declared', semanticProof: false };
    } catch { return unknown(); }
  };
  return Object.freeze({ inspect, observe });
}

export function createNativeContextTool(observer) {
  return { name: 'runtime_native_context',
    description: 'Read a version-bound native task context declaration as digests. Host declarations do not prove semantic facts.',
    parameters: { type: 'object', properties: { taskId: { type: 'string' }, attemptId: { type: 'string' },
      runVersion: { type: 'integer', minimum: 0 }, patternId: { type: 'string' }, patternVersion: { type: 'string' } },
      required: ['taskId', 'attemptId', 'runVersion', 'patternId', 'patternVersion'], additionalProperties: false },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    async execute(args) { return observer.inspect(args); } };
}
