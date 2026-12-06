import { replayGrowth, snapshotGrowthBudget } from './growth-cycle-replay.js';

const fail = reason => ({ status: 'incomplete', reason, state: null, sourceVerified: false, schemaVerified: false, inputValidity: 'unknown', authorization: 'unknown' });

// Shadow diagnostics only. Acquiring the lease is outside the budget timer.
// The host events getter can materialize the complete cut in one non-preemptible
// operation; its initial time and memory are not bounded by the replay budget.
// Cancellation and elapsed-time checks are cooperative, not preemptive.
export async function observeGrowthSession({ sessionQuery, sessionId, budget, signal } = {}) {
  let lease;
  let result = fail('observation_error');
  try {
    if (signal?.aborted) return fail('cancelled');
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || typeof sessionQuery?.observeSession !== 'function') return fail('invalid_input');
    budget = snapshotGrowthBudget(budget);
    if (!budget) return fail('invalid_budget');
    lease = await sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' });
    if (signal?.aborted) result = fail('cancelled');
    else if (!lease || typeof lease[Symbol.dispose] !== 'function') result = fail('invalid_lease');
    else if (lease.source !== 'live') result = fail('not_live');
    else {
      const start = performance.now();
      const { header, inheritedEventCount, cursor } = lease;
      if (!header || typeof header !== 'object' || Array.isArray(header) || header.id !== sessionId
        || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0
        || !Number.isSafeInteger(cursor) || cursor < -1 || inheritedEventCount > cursor + 1) result = fail('invalid_cut');
      else if (cursor + 1 > budget.events) result = fail('budget_exceeded');
      else {
        const events = lease.events;
        let valid = Array.isArray(events) && cursor === events.length - 1;
        if (!valid) result = fail('invalid_cut');
        for (let i = 0; valid && i < events.length; i++) {
          if (signal?.aborted || performance.now() - start > budget.milliseconds) { valid = false; result = fail(signal?.aborted ? 'cancelled' : 'budget_exceeded'); break; }
          if (!events[i] || events[i].seq !== i) { valid = false; result = fail('invalid_cut'); break; }
        }
        if (valid) {
          const remaining = Math.floor(budget.milliseconds - (performance.now() - start));
          result = remaining < 0 ? fail('budget_exceeded') : replayGrowth({ header, inheritedEventCount, events, headSeq: cursor, budget: { ...budget, milliseconds: remaining } });
          if (signal?.aborted) result = fail('cancelled');
        }
      }
    }
  } catch {
    result = fail(signal?.aborted ? 'cancelled' : 'observation_error');
  } finally {
    if (lease != null) {
      try {
        if (typeof lease[Symbol.dispose] === 'function') lease[Symbol.dispose]();
        else result = fail('invalid_lease');
      } catch { result = fail('dispose_error'); }
    }
  }
  return result;
}
