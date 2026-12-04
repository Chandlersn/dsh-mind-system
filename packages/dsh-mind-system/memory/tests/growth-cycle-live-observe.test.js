import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observeGrowthSession } from '../src/growth-cycle-live-observe.js';
import { replayGrowth } from '../src/growth-cycle-replay.js';

const budget = { events: 10, bytes: 10000, calls: 10, cycles: 10, retainedEvents: 10, milliseconds: 30000 };
const event = { seq: 0, type: 'turn/start', data: { turn: 1 } };
function fixture(changes = {}) {
  let disposed = 0, calls = 0, options;
  const lease = { source: 'live', header: { id: 's' }, inheritedEventCount: 0, cursor: 0, events: [event], [Symbol.dispose]() { disposed++; }, ...changes };
  const sessionQuery = { async observeSession(id, opts) { calls++; assert.equal(id, 's'); options = opts; return lease; } };
  return { lease, sessionQuery, get disposed() { return disposed; }, get calls() { return calls; }, get options() { return options; } };
}
const run = (f, extra = {}) => observeGrowthSession({ sessionQuery: f.sessionQuery, sessionId: 's', budget, ...extra });
function incomplete(out) {
  assert.equal(out.status, 'incomplete'); assert.equal(out.state, null);
  assert.equal(out.sourceVerified, false); assert.equal(out.schemaVerified, false); assert.equal(out.authorization, 'unknown');
}

test('one live lease is replayed and disposed', async () => {
  const f = fixture(); const out = await run(f);
  assert.deepEqual(out, replayGrowth({ header: f.lease.header, inheritedEventCount: 0, events: f.lease.events, headSeq: 0, budget }));
  assert.equal(out.status, 'computed'); assert.equal(out.sourceVerified, false); assert.equal(out.schemaVerified, false); assert.equal(out.authorization, 'unknown');
  assert.equal(f.calls, 1); assert.equal(f.disposed, 1); assert.equal(f.options.projectionMode, 'none');
});

test('prepared source and invalid cuts fail closed and release', async () => {
  for (const change of [
    { source: 'prepared' }, { header: { id: 'other' } }, { header: null },
    { inheritedEventCount: -1 }, { inheritedEventCount: 2 }, { cursor: -2 },
    { cursor: 1 }, { events: [] }, { events: [{ ...event, seq: 1 }] },
    { events: [event, event], cursor: 1 }, { events: null },
  ]) {
    const f = fixture(change); const out = await run(f); incomplete(out); assert.equal(f.disposed, 1);
  }
});

test('inherited events and empty cuts are accepted', async () => {
  for (const change of [{ inheritedEventCount: 1 }, { events: [], cursor: -1 }]) {
    const f = fixture(change); assert.equal((await run(f)).status, 'computed'); assert.equal(f.disposed, 1);
  }
});

test('event budget is checked before reading events; other replay budgets fail closed', async () => {
  const f = fixture({ cursor: 10 });
  Object.defineProperty(f.lease, 'events', { get() { throw new Error('must not access'); } });
  const out = await run(f); incomplete(out); assert.equal(out.reason, 'budget_exceeded'); assert.equal(f.disposed, 1);
  for (const change of [{ bytes: 0 }, { events: 0 }]) {
    const g = fixture(); incomplete(await run(g, { budget: { ...budget, ...change } })); assert.equal(g.disposed, 1);
  }
});

test('errors and cancellation fail closed and dispose every acquired lease', async () => {
  const f = fixture(); Object.defineProperty(f.lease, 'header', { get() { throw Error('bad'); } });
  incomplete(await run(f)); assert.equal(f.disposed, 1);
  const g = fixture({ [Symbol.dispose]() { throw Error('bad'); } });
  const disposed = await run(g); incomplete(disposed); assert.equal(disposed.reason, 'dispose_error');
  const h = fixture(); h.sessionQuery.observeSession = async () => { throw Error('unavailable'); };
  incomplete(await run(h)); assert.equal(h.disposed, 0);
  const controller = new AbortController(); const i = fixture();
  i.sessionQuery.observeSession = async () => { controller.abort(); return i.lease; };
  const cancelled = await run(i, { signal: controller.signal }); incomplete(cancelled); assert.equal(cancelled.reason, 'cancelled'); assert.equal(i.disposed, 1);
  const j = fixture(); incomplete(await run(j, { signal: controller.signal })); assert.equal(j.calls, 0);
});

test('invalid budget fields reject before acquiring a lease', async () => {
  const ceilings = { events: 5000, bytes: 16 * 1024 * 1024, calls: 2000, cycles: 500, retainedEvents: 3000, milliseconds: 30000 };
  for (const [key, ceiling] of Object.entries(ceilings)) {
    for (const value of [undefined, -1, ceiling + 1, NaN, Infinity, 0.5]) {
      const f = fixture();
      const out = await run(f, { budget: { ...budget, [key]: value } });
      incomplete(out); assert.equal(out.reason, 'invalid_budget'); assert.equal(f.calls, 0);
    }
  }
  const f = fixture(); const out = await run(f, { budget: ceilings });
  assert.equal(out.status, 'computed'); assert.equal(f.calls, 1); assert.equal(f.disposed, 1);
  assert.ok(Object.values(out).every(value => value !== undefined));
});

test('budget snapshot survives mutation and reads each getter once', async () => {
  const changing = { ...budget }; let reads = 0;
  Object.defineProperty(changing, 'events', { enumerable: true, get() { reads++; return reads === 1 ? 10 : 0; } });
  const f = fixture(); f.sessionQuery.observeSession = async () => { changing.bytes = 0; return f.lease; };
  assert.equal((await run(f, { budget: changing })).status, 'computed');
  assert.equal(reads, 1); assert.equal(f.disposed, 1);
  let replayReads = 0;
  const replayBudget = { ...budget, get events() { return ++replayReads === 1 ? 10 : 0; } };
  assert.equal(replayGrowth({ header: { id: 's' }, events: [event], headSeq: 0, budget: replayBudget }).status, 'computed');
  assert.equal(replayReads, 1);
});

test('throwing events getter releases the lease', async () => {
  const f = fixture(); Object.defineProperty(f.lease, 'events', { get() { throw Error('bad events'); } });
  incomplete(await run(f)); assert.equal(f.disposed, 1);
});

test('a lease without dispose cannot produce a result', async () => {
  const f = fixture({ [Symbol.dispose]: undefined }); incomplete(await run(f));
});
