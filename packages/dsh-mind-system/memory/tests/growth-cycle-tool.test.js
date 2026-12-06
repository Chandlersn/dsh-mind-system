import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { memoryCycleTool, growthReport } from '../src/growth-cycle-tool.js';
import { initGrowth, applyGrowth, GROWTH_CAPACITY_LIMITS } from '../src/growth-cycle-projection.js';

async function fixture(t) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'growth-cycle-tool-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = path.join(cwd, 'memory');
  await mkdir(path.join(root, 'functions'), { recursive: true });
  const principle = path.join(root, 'functions', 'principle.md');
  await writeFile(principle, 'Use a failing negative control.');
  const artifact = path.join(cwd, 'result.txt');
  const header = { id: 'session-a', cwd };
  const session = { header };
  let state = initGrowth(header, 0), seq = 0, counter = 0;
  const events = [];
  const append = (type, data, sources) => {
    const event = { type, seq: seq++, time: '2026-11-27T00:00:00Z', data, ...(sources ? { sourceEventSeqs: sources } : {}) };
    events.push(event); state = applyGrowth(state, event); return event.seq;
  };
  const start = (name, args, id = `call-${++counter}`) => {
    const callSeq = append('tool/call', { turn: 1, step: counter, callId: id, name, arguments: JSON.stringify(args) });
    return { id, callSeq };
  };
  const finish = (call, text, isError = false) => append('tool/result', { turn: 1, step: counter, message: { id: `message-${call.id}`, role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: [{ type: 'text', text }], isError } }, [call.callSeq]);
  const tool = memoryCycleTool({ stateOf: async () => state, memoryRoot: () => root });
  const invoke = async args => {
    const call = start('memory_cycle', args);
    try {
      const result = await tool.execute(args, { callId: call.id, agent: { session } });
      finish(call, JSON.stringify(result)); return result;
    } catch (error) { finish(call, String(error.message), true); throw error; }
  };
  const seed = async () => {
    const begin = await invoke({ action: 'begin' });
    const recall = start('memory_read', { kind: 'function', name: 'principle' });
    finish(recall, await readFile(principle, 'utf8'));
    const action = start('write', { file_path: artifact, content: 'verified artifact' });
    await writeFile(artifact, 'verified artifact'); finish(action, 'Created file');
    return { cycleId: begin.cycleId, recallCallId: recall.id, actionCallId: action.id, path: artifact };
  };
  return { cwd, root, artifact, principle, header, events, append, start, finish, invoke, seed, tool, session, state: () => state };
}

test('real file checkpoint, bound answer and replay survive a completed action', async t => {
  const f = await fixture(t);
  const selected = await f.seed();
  const checkpoint = await f.invoke({ action: 'checkpoint', ...selected });
  assert.equal(checkpoint.artifact.bytes, 17);
  const question = f.start('ask_user_question', { questions: [{ id: checkpoint.questionId, question: 'Review?', options: [{ label: 'accepted' }] }] });
  f.finish(question, JSON.stringify({ answers: [{ id: checkpoint.questionId, selected: ['accepted'] }] }));
  const report = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(report.questionAnswerObserved, true);
  assert.equal(report.artifactCurrent, 'matches');
  assert.equal(report.reviewAppliesToCurrentBytes, true);
  assert.equal(report.goalProof, 'not_evaluated');
  assert.equal(report.reviewQuestion, null);
  assert.match(report.next, /actual response/);
  const replayed = f.events.reduce(applyGrowth, initGrowth(f.header, 0));
  assert.deepEqual(replayed, f.state());
  await writeFile(f.artifact, 'changed after review');
  const changed = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(changed.artifactCurrent, 'changed');
  assert.equal(changed.reviewAppliesToCurrentBytes, false);
});

test('a skipped question and an unrelated question cannot supply review', async t => {
  const f = await fixture(t);
  const selected = await f.seed();
  const checkpoint = await f.invoke({ action: 'checkpoint', ...selected });
  const unrelated = f.start('ask_user_question', { questions: [{ id: 'unrelated', question: 'Other?' }] });
  f.finish(unrelated, JSON.stringify({ answers: [{ id: 'unrelated', selected: ['yes'] }] }));
  const question = f.start('ask_user_question', { questions: [{ id: checkpoint.questionId, question: 'Review?' }] });
  f.finish(question, JSON.stringify({ answers: [{ id: checkpoint.questionId, selected: [] }] }));
  const report = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(report.questionAnswerObserved, false);
  assert.equal(report.reviewQuestion, null);
  assert.match(report.next, /skip is not approval/);
});

test('an issued question waits for its existing reply without prompting again', async t => {
  const f = await fixture(t);
  const selected = await f.seed();
  const checkpoint = await f.invoke({ action: 'checkpoint', ...selected });
  f.start('ask_user_question', { questions: [{ id: checkpoint.questionId, question: 'Review?' }] });
  const report = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(report.reviewQuestion, null);
  assert.equal(report.questionAnswerObserved, false);
  assert.match(report.next, /Await the existing question/);
});

test('checkpoint rejects other-cycle calls, changed recall and unrelated artifact', async t => {
  const f = await fixture(t);
  const selected = await f.seed();
  const other = path.join(f.cwd, 'unrelated.txt');
  await writeFile(other, 'unrelated');
  await assert.rejects(f.invoke({ action: 'checkpoint', ...selected, path: other }), /not_action_target/);
  await writeFile(f.principle, 'changed');
  await assert.rejects(f.invoke({ action: 'checkpoint', ...selected }), /recall_bytes_not_matched/);
  const next = await f.invoke({ action: 'begin' });
  await assert.rejects(f.invoke({ action: 'checkpoint', ...selected, cycleId: next.cycleId }), /recall_not_observed/);
});

test('layered reuse never promotes a read or an answered review into adoption or outcome', async () => {
  const priorHash = 'a'.repeat(64);
  const state = {
    incomplete: false, reasons: [], activeCycleId: 'current', eventRefs: [],
    cycles: [
      { cycleId: 'prior', checkpoint: { artifact: { path: 'x', sha256: priorHash, bytes: 1 } }, review: { reviewObserved: true, selected: ['成立，继续复用'], customPresent: false, status: 'answered' } },
      { cycleId: 'current', checkpoint: null, review: null },
    ],
    calls: [
      { callId: 'read-again', cycleId: 'current', name: 'memory_read', finished: true, error: false, args: { kind: 'function', name: 'x' }, result: { success: true, textSha256: priorHash } },
    ],
  };
  const report = await growthReport(state, { cycleId: 'current', cwd: process.cwd(), memoryRoot: process.cwd() });
  assert.equal(report.reuseObservations.length, 1);
  const reuse = report.reuseObservations[0];
  assert.deepEqual(reuse.readAgain, { observed: true, basis: 'checkpoint_artifact_sha256_equals_recalled_bytes' });
  assert.equal(reuse.cited.observed, false, 'no artifact in the current cycle means no byte-copy evidence');
  assert.equal(reuse.adopted.observed, false, 'an answered review that selected an adopt label is still not adoption');
  assert.match(reuse.adopted.basis, /uninterpreted_and_human_unverified/);
  assert.equal(reuse.outcome.observed, false, 'no independent goal evidence exists');
  assert.equal(report.goalProof, 'not_evaluated');
  assert.equal(report.principleAttribution, 'not_evaluated');

  // Positive control: an exact byte copy into the current artifact is observable.
  const copied = structuredClone(state);
  copied.cycles[1].checkpoint = { artifact: { path: 'y', sha256: priorHash, bytes: 1 } };
  const withCopy = await growthReport(copied, { cycleId: 'current', cwd: process.cwd(), memoryRoot: process.cwd() });
  const cited = withCopy.reuseObservations[0].cited;
  assert.equal(cited.observed, true);
  assert.match(cited.basis, /current_checkpoint_artifact_bytes_equal_recalled_bytes/);
  assert.equal(withCopy.reuseObservations[0].adopted.observed, false, 'a byte copy is still not adoption');
});

test('capacity reports retained projection usage without changing evidence', async t => {
  const f = await fixture(t);
  const empty = await growthReport(f.state(), { cwd: f.cwd, memoryRoot: f.root });
  assert.equal(empty.status, 'missing');
  for (const [key, limit] of Object.entries(GROWTH_CAPACITY_LIMITS)) {
    assert.deepEqual(empty.capacity[key], { used: 0, limit, remaining: limit });
  }
  assert.equal(Object.isFrozen(GROWTH_CAPACITY_LIMITS), true);

  await f.seed();
  const before = structuredClone(f.state());
  const report = await growthReport(f.state(), { cwd: f.cwd, memoryRoot: f.root });
  assert.equal(report.status, 'available');
  assert.deepEqual(report.capacity.calls, { used: 3, limit: GROWTH_CAPACITY_LIMITS.calls, remaining: GROWTH_CAPACITY_LIMITS.calls - 3 });
  assert.deepEqual(report.capacity.events, { used: 6, limit: GROWTH_CAPACITY_LIMITS.events, remaining: GROWTH_CAPACITY_LIMITS.events - 6 });
  assert.deepEqual(report.capacity.cycles, { used: 1, limit: GROWTH_CAPACITY_LIMITS.cycles, remaining: GROWTH_CAPACITY_LIMITS.cycles - 1 });
  assert.deepEqual(f.state(), before);
  const missing = await growthReport(f.state(), { cycleId: 'absent', cwd: f.cwd, memoryRoot: f.root });
  assert.equal(missing.status, 'missing');
  assert.deepEqual(missing.capacity, report.capacity);
});

test('report capacity describes its execution snapshot before the result event', async t => {
  const f = await fixture(t);
  await f.seed();
  const report = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.match(report.capacity.basis, /report_result_event_not_yet_included/);
  assert.match(report.capacity.basis, /remaining_not_guaranteed_after_completion/);
  assert.equal(report.capacity.calls.used, f.state().calls.length);
  assert.equal(report.capacity.events.used + 1, f.state().eventRefs.length);
  assert.equal(report.capacity.events.remaining, GROWTH_CAPACITY_LIMITS.events - report.capacity.events.used);
});

test('capacity remains visible at the limit and after incomplete overflow', async t => {
  const f = await fixture(t);
  await f.invoke({ action: 'begin' });
  while (f.state().calls.length < GROWTH_CAPACITY_LIMITS.calls) f.start('memory_read', { kind: 'index' });
  const full = await growthReport(f.state(), { cwd: f.cwd, memoryRoot: f.root });
  assert.equal(full.incomplete, false);
  assert.equal(full.capacity.calls.remaining, 0);
  f.start('memory_read', { kind: 'index' });
  const before = structuredClone(f.state());
  const incomplete = await growthReport(f.state(), { cwd: f.cwd, memoryRoot: f.root });
  assert.equal(incomplete.incomplete, true);
  assert.ok(incomplete.reasons.includes('calls_overflow'));
  assert.deepEqual(incomplete.capacity.calls, { used: GROWTH_CAPACITY_LIMITS.calls, limit: GROWTH_CAPACITY_LIMITS.calls, remaining: 0 });
  assert.deepEqual(f.state(), before);
  const noCycle = await growthReport(f.state(), { cycleId: 'absent', cwd: f.cwd, memoryRoot: f.root });
  assert.equal(noCycle.incomplete, true);
  assert.deepEqual(noCycle.capacity, incomplete.capacity);
});

test('event and cycle capacities reflect real projection overflow', async t => {
  const cycles = await fixture(t);
  for (let i = 0; i < GROWTH_CAPACITY_LIMITS.cycles + 1; i++) await cycles.invoke({ action: 'begin' });
  const cycleReport = await growthReport(cycles.state(), { cycleId: cycles.state().cycles[0].cycleId, cwd: cycles.cwd, memoryRoot: cycles.root });
  assert.ok(cycleReport.reasons.includes('cycles_overflow'));
  assert.deepEqual(cycleReport.capacity.cycles, { used: GROWTH_CAPACITY_LIMITS.cycles, limit: GROWTH_CAPACITY_LIMITS.cycles, remaining: 0 });

  const events = await fixture(t);
  await events.invoke({ action: 'begin' });
  const recall = events.start('memory_read', { kind: 'index' });
  events.finish(recall, 'content');
  while (events.state().eventRefs.length < GROWTH_CAPACITY_LIMITS.events) events.finish(recall, 'content');
  const atLimit = await growthReport(events.state(), { cwd: events.cwd, memoryRoot: events.root });
  assert.equal(atLimit.incomplete, false);
  assert.equal(atLimit.capacity.events.remaining, 0);
  events.finish(recall, 'content');
  const overflow = await growthReport(events.state(), { cwd: events.cwd, memoryRoot: events.root });
  assert.ok(overflow.reasons.includes('events_overflow'));
  assert.deepEqual(overflow.capacity.events, { used: GROWTH_CAPACITY_LIMITS.events, limit: GROWTH_CAPACITY_LIMITS.events, remaining: 0 });
});

test('real report invocation reserves evidence slots before suggesting a new review', async t => {
  for (const remaining of [0, 3, 4, 5, 6]) {
    const f = await fixture(t);
    const selected = await f.seed();
    await f.invoke({ action: 'checkpoint', ...selected });
    const filler = f.start('memory_read', { kind: 'index' });
    f.finish(filler, 'content');
    while (f.state().eventRefs.length < GROWTH_CAPACITY_LIMITS.events - remaining - 1) f.finish(filler, 'content');
    const report = JSON.parse((await f.invoke({ action: 'report' })).report);
    assert.equal(report.capacity.events.remaining, remaining);
    assert.equal(Boolean(report.reviewQuestion), remaining >= 6);
    if (remaining < 6) assert.match(report.next, /capacity/i);
    else assert.match(report.next, /ask_user_question/);
  }
  const f = await fixture(t);
  const selected = await f.seed();
  await f.invoke({ action: 'checkpoint', ...selected });
  while (f.state().calls.length < GROWTH_CAPACITY_LIMITS.calls - 2) f.start('memory_read', { kind: 'index' });
  const report = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(report.capacity.calls.remaining, 1);
  assert.equal(report.reviewQuestion, null);
  assert.match(report.next, /capacity/i);
});

test('low capacity preserves waiting and answered review guidance', async t => {
  for (const answered of [false, true]) {
    const f = await fixture(t);
    const selected = await f.seed();
    const checkpoint = await f.invoke({ action: 'checkpoint', ...selected });
    const question = f.start('ask_user_question', { questions: [{ id: checkpoint.questionId, options: [{ label: 'yes' }] }] });
    if (answered) f.finish(question, JSON.stringify({ answers: [{ id: checkpoint.questionId, selected: ['yes'] }] }));
    const filler = f.start('memory_read', { kind: 'index' });
    f.finish(filler, 'content');
    while (f.state().eventRefs.length < GROWTH_CAPACITY_LIMITS.events - 4) f.finish(filler, 'content');
    const report = JSON.parse((await f.invoke({ action: 'report' })).report);
    assert.equal(report.capacity.events.remaining, 3);
    assert.equal(report.reviewQuestion, null);
    assert.match(report.next, answered ? /reply was recorded/i : /await the existing question reply/i);
    assert.match(report.next, /do not repeat/i);
    if (!answered) assert.match(report.next, /not guaranteed/i);
  }
});

test('exact review capacity carries a pending answer and follow-up report', async t => {
  const f = await fixture(t);
  const selected = await f.seed();
  const checkpoint = await f.invoke({ action: 'checkpoint', ...selected });
  while (f.state().calls.length < GROWTH_CAPACITY_LIMITS.calls - 4) f.start('memory_read', { kind: 'index' });
  const filler = f.start('memory_read', { kind: 'index' });
  f.finish(filler, 'content');
  while (f.state().eventRefs.length < GROWTH_CAPACITY_LIMITS.events - 7) f.finish(filler, 'content');
  const first = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(first.capacity.calls.remaining, 2);
  assert.equal(first.capacity.events.remaining, 6);
  assert.equal(first.reviewQuestion.id, checkpoint.questionId);
  const question = f.start('ask_user_question', { questions: [{ id: checkpoint.questionId, options: [{ label: 'yes' }] }] });
  f.finish(question, JSON.stringify({ pending: true, callId: question.id }));
  f.append('user/message', {
    id: 'late-answer', source: { kind: 'user-question-reply', callId: question.id, outcome: 'answered' },
    content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId: question.id, answers: [{ id: checkpoint.questionId, selected: ['yes'] }] }) }],
  });
  const final = JSON.parse((await f.invoke({ action: 'report' })).report);
  assert.equal(final.questionAnswerObserved, true);
  assert.equal(final.review.status, 'answered');
  assert.equal(f.state().incomplete, false);
  assert.equal(f.state().calls.length, GROWTH_CAPACITY_LIMITS.calls);
  assert.equal(f.state().eventRefs.length, GROWTH_CAPACITY_LIMITS.events);
  assert.deepEqual(f.events.reduce(applyGrowth, initGrowth(f.header, 0)), f.state());
});

test('missing report retains incomplete reasons', async t => {
  const f = await fixture(t);
  await f.invoke({ action: 'begin' });
  while (f.state().calls.length < GROWTH_CAPACITY_LIMITS.calls) f.start('memory_read', { kind: 'index' });
  const report = JSON.parse((await f.invoke({ action: 'report', cycleId: 'missing' })).report);
  assert.equal(report.status, 'missing');
  assert.ok(report.reasons.includes('calls_overflow'));
});

test('no caller-supplied session or verdict can create evidence', async t => {
  const f = await fixture(t);
  await assert.rejects(f.tool.execute({ action: 'begin' }, {}), /host_session_required/);
  await assert.rejects(f.invoke({ action: 'begin', cycleId: 'invented' }), /only_action|Unknown|Unexpected|unrecognized/i);
});
