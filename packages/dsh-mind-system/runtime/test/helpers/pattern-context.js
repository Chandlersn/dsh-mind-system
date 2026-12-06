import { createHash } from 'node:crypto';
import { createHostContextMatcher } from '../../src/pattern-runtime.js';

export const genesis = Object.freeze({ original_problem: 'registered problem', origin_reference_frame: 'registered frame',
  creator_context: 'registered context', explicit_premises: ['registered premise'], unknown_boundaries: [] });
export const sourceContext = () => ({ validated_in: [], invalidated_in: [], genesis, last_context_check: '2026-01-01T00:00:00Z' });
export function observeContext(binding) {
  const values = { original_problem: genesis.original_problem, context: genesis.creator_context,
    reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises };
  return { ...binding, checks: Object.fromEntries(Object.entries(values).map(([key, value]) => {
    const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    return [key, { expected: digest, observed: digest, evidenceRef: `fixture:${key}` }];
  })) };
}
export const hostMatcher = createHostContextMatcher(observeContext);
export function hostMatch(args) {
  return hostMatcher.match({ taskId: 'test-task', attemptId: 'test-attempt', runVersion: 1, ...args });
}
