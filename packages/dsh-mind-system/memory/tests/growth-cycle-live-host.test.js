import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const install = process.env.DSH_INSTALL_DIR;

test('installed session query fixes a live cut while the synthetic session grows', async t => {
  if (!install) return t.skip('DSH_INSTALL_DIR is required');
  const requireHost = createRequire(path.join(install, 'package.json'));
  const load = async name => import(pathToFileURL(requireHost.resolve(name)).href);
  const { Context } = await load('@deepseek-ai/cordis');
  const { SessionStore } = await load('@deepseek-ai/dsh-session');
  const { SessionQueryEngine } = await load('@deepseek-ai/dsh-session-query');
  const root = new Context();
  t.after(async () => root.fiber.dispose());
  await root.plugin(SessionStore);
  await root.plugin(SessionQueryEngine);
  const sessions = root.get('sessions');
  const query = root.get('sessionQuery');
  const session = sessions.create('shadow-synthetic-cut');
  session.append('turn/start', { turn: 1 });
  const old = await query.observeSession(session.id, { projectionMode: 'none' });
  try {
    assert.equal(old.source, 'live');
    assert.equal(old.cursor, 0);
    session.append('step/start', { turn: 1, step: 1 });
    assert.deepEqual(old.events.map(event => event.seq), [0]);
    const next = await query.observeSession(session.id, { projectionMode: 'none' });
    try {
      assert.equal(next.cursor, 1);
      assert.deepEqual(next.events.map(event => event.seq), [0, 1]);
    } finally { next[Symbol.dispose](); }
  } finally { old[Symbol.dispose](); }

  const { observeGrowthSession } = await import('../src/growth-cycle-live-observe.js');
  const budget = { events: 100, bytes: 100000, calls: 100, cycles: 20, retainedEvents: 100, milliseconds: 5000 };
  let appendAfterLease = true;
  const forwardingQuery = {
    async observeSession(id, options) {
      const lease = await query.observeSession(id, options);
      if (appendAfterLease) {
        appendAfterLease = false;
        session.append('step/end', { turn: 1, step: 1 });
      }
      return lease;
    },
  };
  const observed = await observeGrowthSession({ sessionQuery: forwardingQuery, sessionId: session.id, budget });
  assert.equal(observed.status, 'computed');
  assert.equal(observed.headSeq, 1);
  assert.equal(observed.sourceVerified, false);
  assert.equal(observed.authorization, 'unknown');
  const later = await observeGrowthSession({ sessionQuery: query, sessionId: session.id, budget });
  assert.equal(later.status, 'computed');
  assert.equal(later.headSeq, 2);
  assert.equal(later.sourceVerified, false);
  assert.equal(later.authorization, 'unknown');
});
