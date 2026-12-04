import { createHash } from 'node:crypto';
import { initGrowth, applyGrowthWithLimits } from './growth-cycle-projection.js';

const budgetCeilings = { events: 5000, bytes: 16 * 1024 * 1024, calls: 2000, cycles: 500, retainedEvents: 3000, milliseconds: 30000 };

export function snapshotGrowthBudget(budget) {
  if (!budget || typeof budget !== 'object') return null;
  const snapshot = {};
  for (const key of Object.keys(budgetCeilings)) {
    const value = budget[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > budgetCeilings[key]) return null;
    snapshot[key] = value;
  }
  return Object.freeze(snapshot);
}

// Shadow-only replay: computed means folding finished, never input validity or authorization.
// Input is already materialized. Byte counting follows serialization and is not an RSS limit.
// The elapsed-time budget is cooperative: serialization and one reducer step cannot be preempted.
// The shared reducer clones and scans state, so time and memory can grow superlinearly.
export function replayGrowth(input) {
  try { return replayGrowthUnchecked(input); }
  catch { return { status: 'incomplete', reason: 'input_exception', state: null, sourceVerified: false, schemaVerified: false, inputValidity: 'unknown', authorization: 'unknown' }; }
}

function replayGrowthUnchecked({ header, inheritedEventCount = 0, events, headSeq, budget } = {}) {
  const fail = reason => ({ status: 'incomplete', reason, state: null, sourceVerified: false, schemaVerified: false, inputValidity: 'unknown', authorization: 'unknown' });
  if (!header || typeof header.id !== 'string' || !header.id || header.id.length > 512
    || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0
    || !Array.isArray(events) || !Number.isSafeInteger(headSeq) || headSeq < -1
    || inheritedEventCount > headSeq + 1) return fail('invalid_input');
  budget = snapshotGrowthBudget(budget);
  if (!budget) return fail('invalid_budget');
  const start = performance.now();
  let state = initGrowth(header, inheritedEventCount);
  let next = 0, bytes = 0;
  // Results referring only to inherited calls are conservatively rejected.
  const identities = new Map();
  const fingerprints = new Map();
  const limits = { calls: budget.calls, cycles: budget.cycles, events: budget.retainedEvents };
  for (let index = 0; index < events.length; index++) {
    if (index >= budget.events || performance.now() - start > budget.milliseconds) return fail('budget_exceeded');
    const event = events[index];
    if (!event || typeof event !== 'object' || Array.isArray(event) || !Number.isSafeInteger(event.seq) || event.seq < 0
      || typeof event.type !== 'string' || !event.type || !event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return fail('malformed_event');
    let serialized;
    try { serialized = JSON.stringify(event); } catch { return fail('malformed_event'); }
    if (typeof serialized !== 'string') return fail('malformed_event');
    bytes += Buffer.byteLength(serialized);
    if (bytes > budget.bytes) return fail('budget_exceeded');
    const digest = createHash('sha256').update(serialized).digest('hex');
    if (event.seq < next) {
      if (fingerprints.get(event.seq) !== digest) return fail('conflicting_event');
      if (event.seq !== next - 1) return fail('out_of_order_event');
      continue;
    }
    if (event.seq !== next || event.seq > headSeq) return fail('event_gap');
    fingerprints.set(event.seq, digest);
    next++;
    if (event.seq < inheritedEventCount) continue;
    if (event.type === 'tool/call') {
      const id = event.data?.callId;
      const name = event.data?.name;
      if (typeof id !== 'string' || !id || id.length > 512 || typeof name !== 'string' || !name || name.length > 128) return fail('malformed_call');
      if (identities.has(id)) return fail('duplicate_call_id');
      identities.set(id, { seq: event.seq, turn: event.data.turn, step: event.data.step, resultSeq: null, presentationSeq: null });
      if (identities.size > budget.calls) return fail('budget_exceeded');
    }
    if (event.type === 'tool/result') {
      const message = event.data.message;
      const call = identities.get(message?.toolCallId);
      if (!message || typeof message !== 'object' || Array.isArray(message) || !Array.isArray(message.content)
        || !call || message.source?.kind !== 'tool' || message.source?.callId !== message.toolCallId
        || event.data.turn !== call.turn || event.data.step !== call.step || !Array.isArray(event.sourceEventSeqs)
        || event.sourceEventSeqs.length !== 1) return fail('invalid_or_orphan_result');
      const replacement = event.surfaceOp?.op === 'replace';
      if (replacement) {
        const target = event.sourceEventSeqs[0];
        if (call.resultSeq === null || event.surfaceOp.startSeq !== target || event.surfaceOp.endSeq !== target
          || (target !== call.resultSeq && target !== call.presentationSeq)) return fail('invalid_or_orphan_result');
        call.presentationSeq = event.seq;
      } else {
        if (event.sourceEventSeqs[0] !== call.seq) return fail('invalid_or_orphan_result');
        if (call.resultSeq === null) call.resultSeq = call.presentationSeq = event.seq;
      }
    }
    try { state = applyGrowthWithLimits(state, event, limits); }
    catch { return fail('reducer_exception'); }
    if (state.incomplete) return fail(state.reasons.at(-1) ?? 'reducer_incomplete');
  }
  if (performance.now() - start > budget.milliseconds) return fail('budget_exceeded');
  if (next !== headSeq + 1) return fail('incomplete_history');
  return { status: 'computed', state, sourceVerified: false, schemaVerified: false, inputValidity: 'unknown', authorization: 'unknown', scope: 'own-events', headSeq };
}
