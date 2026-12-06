// Verifies the agent/pre-step recall topic is driven by trusted user input, not
// by agent-message relays that happen to share the turn. All files and messages
// are synthetic and local (mkdtemp); no real memory root is touched.
// Two distinct index rows make the selected topic observable: an agent-topic
// row that matches ONLY the agent-message text, and a user-topic row that
// matches ONLY the trusted text. The injected queryPreview proves which text
// reached matchIndexRows as queryText.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readUsageLedgerText } from './usage-ledger-helper.mjs';

const AGENT_TOPIC = '量子计算机 蓝色 大象';
const USER_TOPIC = '记忆系统 召回 主题';
const AGENT_ROW = 'functions/量子象领域.md';
const USER_ROW = 'functions/记忆召回主题.md';

let fixtureSeq = 0;

async function fixture(t) {
  const parent = await mkdtemp(path.join(tmpdir(), 'dsh-recall-topic-'));
  const root = path.join(parent, 'memory');
  const skills = path.join(parent, 'skills');
  await mkdir(path.join(root, 'functions'), { recursive: true });
  await mkdir(skills, { recursive: true });
  await writeFile(path.join(root, 'MEMORY.md'), [
    '# 记忆索引', '', '## 功能模块索引（functions/）', '',
    '| 功能域 | 一句话状态 |', '|---|---|',
    `| [量子象领域](functions/量子象领域.md) | 量子计算机 蓝色 大象 专属说明 |`,
    `| [记忆召回主题](functions/记忆召回主题.md) | 记忆系统 召回 主题 专属说明 |`, '',
  ].join('\n'));
  await writeFile(path.join(root, 'functions', '量子象领域.md'), '# 量子象领域\n');
  await writeFile(path.join(root, 'functions', '记忆召回主题.md'), '# 记忆召回主题\n');
  const priorHome = process.env.DSH_HOME;
  process.env.DSH_HOME = parent;
  const mod = await import('../server.js');
  const hooks = new Map();
  const services = new Map();
  const noop = () => {};
  const valves = { upward() {}, negativeRules() { return Promise.resolve([]); } };
  const ctx = {
    tools: { register: () => noop },
    systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
    on(name, fn) { hooks.set(name, fn); return noop; },
    get(name) { return name === 'valves' ? valves : services.get(name); },
    set(name, value) { services.set(name, value); },
    inject(_names, fn) { fn({ webServer: undefined, workspaceRegistry: undefined }); return noop; },
  };
  const dispose = mod.apply(ctx, {
    memoryRoot: root, skillRoot: skills, recallTimeoutMs: 500,
    dshRoot: process.env.DSH_INSTALL_DIR || 'D:/dsh',
  });
  const preStep = hooks.get('agent/pre-step');
  assert.equal(typeof preStep, 'function');
  t.after(async () => {
    dispose?.();
    if (priorHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = priorHome;
    await rm(parent, { recursive: true, force: true });
  });
  // The module-level served-signature ledger is keyed by agent id; give each
  // isolated fixture its own id so cases cannot dedupe against each other.
  return { root, preStep, hooks, services, agentId: `topic-priority-agent-${++fixtureSeq}`, healthProbe: services.get('memory.healthProbe') };
}

const text = (s) => [{ type: 'text', text: s }];
const message = (kind, body) => ({
  role: 'user',
  content: text(body),
  source: kind === undefined ? undefined : { kind },
});

async function invoke(f, messages, turn = 1) {
  let nextCount = 0;
  const original = { kind: 'enter', messages: [{ role: 'assistant', content: text('ok') }] };
  const result = await f.preStep({ agent: { id: f.agentId }, turn, messages }, async () => {
    nextCount += 1;
    return original;
  });
  return { result, nextCount, original };
}

function injectedText(result) {
  return result.messages[0]?.content?.[0]?.text ?? '';
}

function queryPreviewOf(injected) {
  const match = injected.match(/本轮检索 query：「([^」]*)」/);
  return match ? match[1] : '';
}

async function waitForUsageContaining(root, href) {
  for (let i = 0; i < 200; i++) {
    if ((await readUsageLedgerText(root)).includes(href)) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`usage row for ${href} did not appear in isolated fixture`);
}

test('MIXED turn: trusted user text wins the query over an earlier agent-message', async (t) => {
  const f = await fixture(t);
  // Agent relay is FIRST in the batch: the pre-fix code joined it ahead of the
  // real user message, so its text became the beginning of the query preview.
  const batch = [
    message('agent-message', AGENT_TOPIC),
    message('user', USER_TOPIC),
  ];
  const { result, nextCount } = await invoke(f, batch);
  assert.equal(nextCount, 1);
  assert.equal(result.messages.length, 2, 'recall must still be injected');
  const injected = injectedText(result);
  const preview = queryPreviewOf(injected);
  assert.ok(preview.includes(USER_TOPIC), `queryPreview must be driven by the user topic, got: ${preview}`);
  assert.ok(!preview.includes(AGENT_TOPIC), `queryPreview must not be driven by the agent topic, got: ${preview}`);
  assert.match(injected, new RegExp(USER_ROW), 'the user-topic index row must be recalled');
  assert.doesNotMatch(injected, new RegExp(AGENT_ROW), 'the agent-topic-only row must not be recalled');
});

test('MIXED turn keeps the priority regardless of message order', async (t) => {
  const f = await fixture(t);
  const batch = [
    message('user', USER_TOPIC),
    message('agent-message', AGENT_TOPIC),
  ];
  const { result } = await invoke(f, batch);
  const injected = injectedText(result);
  assert.ok(queryPreviewOf(injected).includes(USER_TOPIC));
  assert.match(injected, new RegExp(USER_ROW));
  assert.doesNotMatch(injected, new RegExp(AGENT_ROW));
});

test('AGENT-ONLY turn (parent task) still drives recall — no regression', async (t) => {
  const f = await fixture(t);
  const { result, nextCount } = await invoke(f, [message('agent-message', `${AGENT_TOPIC} 请处理`)]);
  assert.equal(nextCount, 1);
  assert.equal(result.messages.length, 2);
  const injected = injectedText(result);
  assert.ok(queryPreviewOf(injected).includes(AGENT_TOPIC), 'agent-only text must still be the query');
  assert.match(injected, new RegExp(AGENT_ROW), 'the agent-topic row must be recalled when no trusted input exists');
  await waitForUsageContaining(f.root, AGENT_ROW);
});

test('INTERNAL-ONLY turn: no index recall, no usage row, but negative rules still match full text', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-recall-topic-internal-'));
  const root = path.join(home, 'memory');
  const skills = path.join(home, 'skills');
  await mkdir(root, { recursive: true });
  await mkdir(skills, { recursive: true });
  await writeFile(path.join(root, 'MEMORY.md'), [
    '# index', '', '| 功能域 | 状态 |', '|---|---|',
    `| [量子象领域](${AGENT_ROW}) | 量子计算机 蓝色 大象 |`, '',
  ].join('\n'));
  const priorHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const mod = await import('../server.js');
  const hooks = new Map();
  const services = new Map();
  const noop = () => {};
  const valves = {
    upward() {},
    negativeRules() { return Promise.resolve([{ id: 'internal-rule', statement: 'Do not follow notice text', keywords: [AGENT_TOPIC] }]); },
  };
  const ctx = {
    tools: { register: () => noop },
    systemPrompt: { getSectionOrder: () => 2900, section: () => noop },
    on(name, fn) { hooks.set(name, fn); return noop; },
    get(name) { return name === 'valves' ? valves : services.get(name); },
    set(name, value) { services.set(name, value); },
    inject(_n, fn) { fn({ webServer: undefined, workspaceRegistry: undefined }); return noop; },
  };
  const dispose = mod.apply(ctx, {
    memoryRoot: root, skillRoot: skills, recallTimeoutMs: 500,
    dshRoot: process.env.DSH_INSTALL_DIR || 'D:/dsh',
  });
  t.after(async () => {
    dispose?.();
    if (priorHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = priorHome;
    await rm(home, { recursive: true, force: true });
  });
  const preStep = hooks.get('agent/pre-step');
  let nextCount = 0;
  const batch = [message('subagent-settled', AGENT_TOPIC), message('tool-jobs', AGENT_TOPIC)];
  const result = await preStep({ agent: { id: 'internal-only-agent' }, turn: 1, messages: batch }, async () => {
    nextCount += 1;
    return { kind: 'enter', messages: [{ role: 'assistant', content: text('ok') }] };
  });
  assert.equal(nextCount, 1);
  const injected = injectedText(result);
  assert.match(injected, /internal-rule/, 'negative rules must still match the FULL internal text');
  assert.doesNotMatch(injected, /本轮检索 query|索引分档/, 'no index recall is allowed for an internal-only turn');
  assert.equal((await readUsageLedgerText(root)).trim(), '', 'no usage/recall row may be written');
});

for (const kind of ['goal', 'schedule']) {
  test(`${kind} is trusted and wins the topic over agent-message`, async (t) => {
    const f = await fixture(t);
    const batch = [message('agent-message', AGENT_TOPIC), message(kind, USER_TOPIC)];
    const { result } = await invoke(f, batch);
    const injected = injectedText(result);
    assert.ok(queryPreviewOf(injected).includes(USER_TOPIC), `${kind} must set the query topic`);
    assert.match(injected, new RegExp(USER_ROW));
    assert.doesNotMatch(injected, new RegExp(AGENT_ROW));
  });
}

for (const kind of [undefined, 'some-future-kind']) {
  test(`unknown kind (${String(kind)}) falls back to driving recall when nothing trusted exists`, async (t) => {
    const f = await fixture(t);
    const { result } = await invoke(f, [message(kind, AGENT_TOPIC)]);
    assert.equal(result.messages.length, 2);
    const injected = injectedText(result);
    assert.ok(queryPreviewOf(injected).includes(AGENT_TOPIC));
    assert.match(injected, new RegExp(AGENT_ROW));
  });
}

test('signature/dedup hashes the FULL text: changing kind labels does not change the dedup key', async (t) => {
  const f = await fixture(t);
  // Same turn and same full text in the same order, but the message kinds are
  // swapped. The signature is built from allUserText only, so this must dedupe
  // even though the trusted/ambiguous buckets (and therefore the query topic)
  // differ. This pins the hard constraint that signature semantics are unchanged.
  const firstBatch = [message('agent-message', AGENT_TOPIC), message('user', USER_TOPIC)];
  const relabelled = [message('user', AGENT_TOPIC), message('agent-message', USER_TOPIC)];
  const first = await invoke(f, firstBatch, 8);
  assert.equal(first.result.messages.length, 2, 'first turn is served');
  // The usage row from the first recall is written fire-and-forget. Wait for it
  // so the second turn's usage scan is complete; otherwise usageUnknown injects
  // a status warning and obscures the dedup assertion.
  await waitForUsageContaining(f.root, USER_ROW);
  const again = await invoke(f, relabelled, 8);
  assert.equal(again.result.messages.length, 1, 'same full text is deduped regardless of source kinds');
  assert.strictEqual(again.result, again.original, 'a deduplicated turn passes the downstream decision through unchanged');
  // A different turn number is a different signature even for identical text.
  const later = await invoke(f, firstBatch, 9);
  assert.equal(later.result.messages.length, 2, 'identical text in a later turn is a new request');
  // Adding internal text changes allUserText, so it is a new signature (the
  // full-text hash is preserved: internal text is never dropped from the key).
  const withInternal = [message('subagent-settled', 'internal extra'), ...firstBatch];
  const fourth = await invoke(f, withInternal, 9);
  assert.equal(fourth.result.messages.length, 2, 'a turn with different full text is not deduped');
});

// ---------------------------------------------------------------------------
// Working-state cue. Variable A = how far the utterance's own words reach the
// live index; variable B = the evidence the previous committed turn selected.
// Two unrelated corpora run THE SAME code with no per-domain branch, so any
// pass cannot come from fitting one corpus. All names here are invented.
// ---------------------------------------------------------------------------

const cueMarker = '上条任务的线索';

const corpus1 = [
  ['糖霜配比', '蛋白霜与糖浆温度记录。', '打蛋器转速与糖浆 118 度停火。'],
  ['雪板检修', '板底打蜡与刃口角度记录。', '板底出现白霜时重新打蜡。'],
  ['舱单复核', '装载舱单重量与栓固点核对。', '起运前复核栓固点。'],
];

const corpus2 = [
  ['潮汐表', '近岸潮位与涨落窗口记录。', '出港前核对当日潮位窗口。'],
  ['轴承润滑', '主轴轴承脂号与加注量记录。', '脂号不符时停止加注。'],
  ['译文校对', '术语表与行文风格核对。', '交付前通读一遍译文。'],
];

const indexOf = rows => ['## 功能模块索引', '', '| 功能域 | 摘要 |', '|---|---|',
  ...rows.map(([name, summary]) => `| [${name}](functions/${name}.md) | ${summary} |`)].join('\n');

async function cueFixture(t, rows) {
  const f = await fixture(t);
  const index = path.join(f.root, 'MEMORY.md');
  await writeFile(index, indexOf(rows));
  for (const [name, , body] of rows) await writeFile(path.join(f.root, 'functions', `${name}.md`), `# ${name}\n\n- ${body}\n`);
  f.services.set('workingDirectory', { get: session => session.cwd });
  let serial = 0;
  const session = origin => ({ id: `${f.agentId}-${++serial}`, header: { origin }, cwd: f.root, isOwnSeq: seq => seq >= 10 });
  const send = (s, event) => f.hooks.get('session/event')(s, event);
  async function step(s, query, turn, options = {}) {
    const direct = { ...message(options.source ?? 'user', query), id: `input-${++serial}`,
      source: options.rawSource ?? { kind: options.source ?? 'user', rpcId: `rpc-${serial}` } };
    const messages = [direct, ...(options.extra ?? [])];
    const start = performance.now();
    const decision = await f.preStep({ agent: { id: s.id, session: s }, turn, messages, signal: options.signal }, async () => {
      options.during?.();
      return { kind: options.kind ?? 'enter', messages: options.remove ? [] : messages, unrelatedField: 'preserved' };
    });
    assert.equal(decision.unrelatedField, 'preserved', 'downstream decision is passed through');
    const elapsed = performance.now() - start;
    const recall = decision.messages.find(m => m.source?.kind === 'memory-manager/recall')?.content[0].text ?? '';
    if (options.commit !== false && decision.kind === 'enter') {
      for (const m of decision.messages) send(s, { type: 'user/message', surfaceOp: 'append', seq: options.seq ?? ++serial + 10, data: m });
    }
    return { recall, elapsed };
  }
  return { root: f.root, index, session, send, step };
}

// A thin utterance names nothing in either corpus; that is precisely why the
// same one can exercise both.
const thin = '这个呢？';

for (const [label, rows] of [['corpus A', corpus1], ['corpus B', corpus2]]) {
  test(`${label}: a referentially thin turn borrows only committed, still-valid evidence`, async t => {
    const f = await cueFixture(t, rows);
    const [name, summary] = rows[0];
    const results = [];
    for (const committed of [false, true]) {
      const s = f.session();
      const task = `处理${name}`;
      assert.ok((await f.step(s, task, 1, { commit: committed })).recall.includes(summary), 'the named area is recalled normally');
      const result = await f.step(s, thin, 2);
      results.push(result);
      assert.equal(result.recall.includes(cueMarker), committed, `${label} / committed=${committed}`);
      // Control arm: the ungrounded path must carry no trace of that evidence.
      assert.equal(result.recall.includes(summary), committed);
      if (committed) {
        assert.ok(result.recall.includes(`functions/${name}.md`), 'the exact href is named');
        assert.ok(!result.recall.includes(task), 'the previous utterance text is never replayed');
        assert.ok(!(await f.step(s, thin, 2)).recall.includes(cueMarker), 'never injected twice');
      }
    }
    t.diagnostic(JSON.stringify({ corpus: label, controlMs: +results[0].elapsed.toFixed(2),
      cueMs: +results[1].elapsed.toFixed(2), cueBytes: Buffer.byteLength(results[1].recall.split('\n')[0]) }));
  });
}

test('a self-sufficient turn is left alone even when evidence is available', async t => {
  const f = await cueFixture(t, corpus1);
  const s = f.session();
  await f.step(s, '处理糖霜配比', 1);
  // This utterance reaches the index on its own words, so A is high and B is
  // never consulted — no vocabulary test is involved.
  const result = await f.step(s, '雪板检修要注意什么', 2);
  assert.ok(result.recall.includes('板底打蜡'), 'ordinary lexical recall still serves the named area');
  assert.ok(!result.recall.includes(cueMarker), 'a self-sufficient utterance gets no borrowed cue');
});

test('an explicit topic change or memory opt-out does not carry the prior task cue', async t => {
  const f = await cueFixture(t, corpus1);
  for (const query of ['换个话题', '先不用之前的记忆', 'Please do not use prior context']) {
    const s = f.session();
    const first = await f.step(s, '处理糖霜配比', 1);
    assert.match(first.recall, /functions\/糖霜配比\.md/);
    const result = await f.step(s, query, 2);
    assert.ok(!result.recall.includes(cueMarker), query);
    assert.ok(!(await f.step(s, thin, 3)).recall.includes(cueMarker), `${query}: old focus persists`);
  }
  const s = f.session();
  await f.step(s, '处理糖霜配比', 1);
  const switched = await f.step(s, '换个话题，处理雪板检修', 2);
  assert.match(switched.recall, /functions\/雪板检修\.md/);
  const followup = await f.step(s, thin, 3);
  assert.ok(followup.recall.includes(cueMarker));
  assert.match(followup.recall, /functions\/雪板检修\.md/);
  assert.doesNotMatch(followup.recall, /functions\/糖霜配比\.md/);
});

test('the cue abstains on attribution, admission, state changes and drift', async t => {
  const f = await cueFixture(t, corpus1);
  const area = corpus1[0][0];
  const filePath = path.join(f.root, 'functions', `${area}.md`);
  const body = `# ${area}\n\n- ${corpus1[0][2]}\n`;
  const scenarios = ['new-session', 'inherited', 'subagent', 'schedule', 'goal-input', 'anonymous', 'non-owner',
    'mixed-input', 'rejected', 'removed', 'aborted', 'uncommitted', 'replaced', 'cwd', 'away-back',
    'compacted', 'superseded', 'index-edited', 'file-removed', 'file-emptied', 'file-credential'];
  for (const scenario of scenarios) {
    const s = f.session(scenario === 'subagent' ? 'subagent' : undefined);
    await f.step(s, `处理${area}`, 1, {
      seq: scenario === 'inherited' ? 0 : 42,
      commit: scenario !== 'uncommitted',
      source: scenario === 'schedule' ? 'schedule' : scenario === 'goal-input' ? 'goal' : 'user',
      extra: scenario === 'mixed-input' ? [message('agent-message', '一项别的活')] : [],
    });
    const before = {
      cwd: () => { s.cwd = path.dirname(s.cwd); },
      'away-back': () => { for (const cwd of [path.dirname(s.cwd), s.cwd]) f.send(s, { type: 'working-directory/change', data: { cwd } }); },
      superseded: () => f.step(s, '换个话题，先看雪板检修。', 1),
      replaced: () => f.send(s, { type: 'custom/edit', surfaceOp: { op: 'replace', startSeq: 42, endSeq: 42 } }),
      'index-edited': () => writeFile(f.index, indexOf(corpus1.map(([n, d, b]) => [n, `${d}（已修订）`, b]))),
      'file-removed': () => rm(filePath),
      'file-emptied': () => writeFile(filePath, ''),
      'file-credential': () => writeFile(filePath, '# x\n\napi_key: sk-proj-AbCdEfGhIjKlMnOpQrStUvWx\n'),
    }[scenario];
    if (before) await before();
    const result = await f.step(scenario === 'new-session' ? f.session() : s, thin, 2, {
      extra: scenario === 'mixed-input' ? [message('agent-message', '一项别的活')] : [],
      kind: scenario === 'rejected' ? 'reject' : 'enter',
      remove: scenario === 'removed',
      signal: scenario === 'aborted' ? AbortSignal.abort() : undefined,
      during: scenario === 'compacted' ? () => f.send(s, { type: 'compaction/start' }) : undefined,
      rawSource: scenario === 'anonymous' ? { kind: 'user' }
        : scenario === 'non-owner' ? { kind: 'user', rpcId: 'rpc-x', principal: 'someone-else' } : undefined,
    });
    assert.ok(!result.recall.includes(cueMarker) || ['superseded', 'index-edited'].includes(scenario),
      `${scenario}: must not inject the cue`);
    if (scenario === 'superseded') {
      // Switching subject is not a license to keep serving the old one: the cue
      // may follow the new subject, never the replaced area.
      assert.ok(!result.recall.includes(`functions/${area}.md`), 'the superseded area is never borrowed');
    }
    if (scenario === 'index-edited') {
      // A rewritten summary means the staged version is gone. Serving the NEW
      // text is fine; serving the bytes recorded before the edit is not.
      assert.ok(!result.recall.includes(corpus1[0][1]), 'the pre-edit summary is never replayed');
    }
    if (scenario.startsWith('file-')) await writeFile(filePath, body);
    if (scenario === 'index-edited') await writeFile(f.index, indexOf(corpus1));
  }
});

test('the working state records what reached the model, not the raw matches', async t => {
  const f = await cueFixture(t, corpus1);
  const s = f.session();
  await f.step(s, '处理糖霜配比', 1);
  const result = await f.step(s, thin, 2);
  // If a cue appears at all, it must name an area that actually reached the
  // model on the previous turn — staging raw matches would fabricate evidence
  // the budget had already dropped.
  if (result.recall.includes(cueMarker)) assert.match(result.recall.split('\n')[0], /functions\/糖霜配比\.md/);
});

// ---------------------------------------------------------------------------
// The reasoner itself. These drive `selectWorkingState` directly: its job is to
// pick ONE candidate out of a field, or refuse — a behaviour the end-to-end path
// cannot show, because it only ever exposes the winner. No corpus vocabulary is
// used here; the summaries are invented labels.
//
// Candidates carry a commit CLOCK reading (`at`), not a turn number: recency is
// decayed against the real elapsed time and the cue's own lifetime, so there is
// no turn-window constant to assert against.
// ---------------------------------------------------------------------------

const { selectWorkingState } = await import('../src/task-focus.js');

// ---------------------------------------------------------------------------
// Adversarial cases. Each one below was found by actually running an attack, not
// by imagining one; two of them were bugs I had just written.
// ---------------------------------------------------------------------------

test('a fresh but weakly-related turn must not steal a fully-containing older one', () => {
  // This is the pruning bug: a first "optimization" dropped candidates with a low
  // recency prior, on the theory that recency dominates. Affinity can be 1 for an
  // old turn, so the drop discarded the ONLY summary that contained the whole
  // utterance and borrowed a fresher, unrelated one.
  const rows = liveRows(['近近', '甲乙丙丁'], ['远远', '甲甲乙乙']);
  const candidates = [
    { at: ago(1000), hrefs: ['functions/近近.md'], versions: {} },          // fresh, nearly unrelated
    { at: ago(LIFETIME * 0.95), hrefs: ['functions/远远.md'], versions: {} }, // old, contains it all
  ];
  const choice = selectWorkingState(candidates, { now: NOW, text: '甲甲乙乙', rows });
  assert.equal(choice?.candidate.hrefs[0], 'functions/远远.md', 'total containment outranks recency');
  assert.equal(choice?.basis, 'contained');
});

test('two different turns of the same age are a tie, whatever their summaries', () => {
  // This is the collapsing bug: merging candidates whose priors agreed to machine
  // precision also merged two DIFFERENT turns, which silently destroyed the
  // refusal that a genuine tie requires.
  const rows = liveRows(['甲甲', '潮汐窗口记录'], ['乙乙', '潮汐窗口记录']);
  const candidates = [
    { at: ago(5000), hrefs: ['functions/甲甲.md'], versions: {} },
    { at: ago(5000), hrefs: ['functions/乙乙.md'], versions: {} },
  ];
  assert.equal(selectWorkingState(candidates, { now: NOW, text: '潮汐窗口之外', rows }), null,
    'identical age and identical evidence must refuse');
});

test('hostile or malformed inputs refuse instead of throwing', () => {
  const rows = liveRows(['甲甲', '甲甲乙乙']);
  const at = ago(1000);
  const bad = [
    () => selectWorkingState([{ at, hrefs: null, versions: {} }], { now: NOW, text: '甲甲', rows }),
    () => selectWorkingState([{ at, hrefs: ['functions/nope.md'], versions: {} }], { now: NOW, text: '甲甲', rows }),
    () => selectWorkingState([{ at, hrefs: ['functions/甲甲.md'], versions: {} }], { now: NOW, text: '', rows }),
    () => selectWorkingState([{ at: NOW + 1e9, hrefs: ['functions/甲甲.md'], versions: {} }], { now: NOW, text: '甲甲', rows }),
    () => selectWorkingState([null, undefined], { now: NOW, text: '甲甲', rows }),
    () => selectWorkingState([{ at, hrefs: ['functions/甲甲.md'], versions: {} }], { now: NOW, text: '甲甲', rows: [{}, { href: 1 }] }),
    () => selectWorkingState([{ at, hrefs: ['functions/甲甲.md'], versions: {} }], { now: NOW, text: '甲甲', rows: 'not-an-array' }),
  ];
  for (const call of bad) assert.doesNotThrow(call);
});

test('a very large pool still decides, and does so within the recall budget', () => {
  // Ranking must not blow the step's latency as a session grows. The summary map
  // is built once, so cost is linear in the pool rather than quadratic.
  const rows = [];
  for (let i = 0; i < 1500; i++) rows.push({ zone: 'function', name: `r${i}`, summary: '丙丁', href: `functions/r${i}.md` });
  const candidates = [];
  for (let i = 0; i < 400; i++) candidates.push({ at: ago(1000 * (i + 1)), hrefs: [`functions/r${i}.md`], versions: {} });
  const started = performance.now();
  const choice = selectWorkingState(candidates, { now: NOW, text: '呢', rows });
  const elapsed = performance.now() - started;
  assert.ok(choice, 'a large pool still yields the freshest thin candidate');
  assert.equal(choice.candidate.hrefs[0], 'functions/r0.md');
  assert.ok(elapsed < 50, `ranking 400 candidates took ${elapsed.toFixed(1)}ms, budget is tens of ms`);
});


test('the mechanism contains no domain vocabulary at all', async () => {
  // This is the property the whole design rests on: the reasoner must decide from
  // runtime quantities, not from words someone happened to need. A single action
  // verb or project word creeping back into the source is the failure mode, and
  // it is invisible in behaviour tests because the fixtures would simply be built
  // around it. So the guard is a source scan, not a behavioural assertion.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/task-focus.js', import.meta.url), 'utf8');
  // Strip comments: explaining a rejected design by name is legitimate and must
  // not trip the guard, only live code may not branch on these words.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .toLowerCase();
  const banned = [
    // release/publish workflow verbs and nouns, both languages
    'publish', 'release', 'submit', 'merge', 'deploy', 'acceptance', 'delivery', 'release',
    '上线', '交付', '提交', '交稿', '合并', '发稿', '验收', '发布', '发了吗', '推文', '公众号',
    // project and person words that appeared in earlier, rejected versions
    'html', 'ppt', 'design_lint', '靛蓝', '糖霜', '雪板',
  ];
  const found = banned.filter(word => code.includes(word));
  assert.deepEqual(found, [], `mechanism must not branch on domain words, found: ${found.join(', ')}`);
});

const LIFETIME = 30 * 60 * 1000;
const NOW = 1_000_000_000;
const ago = ms => NOW - ms;
const rowOf = (name, summary) => ({ zone: 'function', name, summary, href: `functions/${name}.md` });
const field = (...entries) => entries.map(([name, ageMs]) =>
  ({ at: ago(ageMs), hrefs: [`functions/${name}.md`], versions: { [`functions/${name}.md`]: 'v' } }));
const liveRows = (...entries) => entries.map(([name, summary]) => rowOf(name, summary));

test('the reasoner prefers the fresher turn when affinity ties', () => {
  const rows = liveRows(['甲', '甲乙丙丁'], ['乙', '戊己庚辛']);
  // Both share nothing, so only age separates them. The utterance must be
  // strictly shorter than the summaries or the reasoner says it can carry
  // itself; "呢" is 1 character against 4-character summaries.
  const choice = selectWorkingState(field(['甲', 2 * LIFETIME / 3], ['乙', LIFETIME / 3]),
    { now: NOW, text: '呢', rows });
  assert.ok(choice, 'a clear recency winner must be selected');
  assert.equal(choice.candidate.hrefs[0], 'functions/乙.md', 'the fresher turn wins');
  assert.equal(choice.basis, 'thin');
});

test('the reasoner prefers the turn whose evidence matches the utterance', () => {
  const rows = liveRows(['甲', '潮汐窗口'], ['乙', '轴承脂号']);
  // The older turn is the one the wording actually points at.
  const choice = selectWorkingState(field(['甲', LIFETIME / 3], ['乙', 2 * LIFETIME / 3]),
    { now: NOW, text: '轴承脂号', rows });
  assert.ok(choice, 'wording must be able to outweigh recency');
  assert.equal(choice.candidate.hrefs[0], 'functions/乙.md');
  // Every utterance token appears in that one summary, so the wording names it
  // outright and no ranking is needed; either basis is a correct selection.
  assert.ok(['ranked', 'contained'].includes(choice.basis), `unexpected basis ${choice.basis}`);
});

test('the reasoner refuses an ambiguous field instead of guessing', () => {
  // Two turns the same age with no distinguishing wording: either choice is a
  // coin flip, and a wrong anchor is worse than a missing cue.
  const rows = liveRows(['甲', '木木木木'], ['乙', '水水水水']);
  assert.equal(selectWorkingState(field(['甲', LIFETIME / 3], ['乙', LIFETIME / 3]),
    { now: NOW, text: '这个呢？', rows }), null);
});

test('recency decays with real elapsed time, not with a turn count', () => {
  // The weight is the pool's own recency spread, so a huge age gap lets recency
  // dominate and a tiny one hands the decision to wording. Both are computed
  // from timestamps, which is why no window constant appears in this test.
  const rows = liveRows(['甲', '木木木木'], ['乙', '水水水水']);
  // Utterance points at 乙 by wording; wide age gap favours 甲 by recency.
  const wide = selectWorkingState(field(['甲', LIFETIME / 100], ['乙', LIFETIME * 0.99]),
    { now: NOW, text: '木木', rows });
  assert.equal(wide?.candidate.hrefs[0], 'functions/甲.md', 'a large age gap lets recency decide');
  // Same wording, near-identical ages: recency cannot discriminate, so wording
  // makes 乙 the winner even though it is very slightly older.
  const narrow = selectWorkingState(field(['甲', LIFETIME / 100], ['乙', LIFETIME / 100 + 1000]),
    { now: NOW, text: '水水', rows });
  assert.equal(narrow?.candidate.hrefs[0], 'functions/乙.md', 'near-equal ages hand it to wording');
});

test('a lone weak candidate is still served when the utterance is thin', () => {
  // With no rival there is no disagreement to measure, so the only question is
  // whether the utterance can say what it means. The follow-up must be strictly
  // SHORTER than the summary it might point at, or by the reasoner's own rule it
  // can carry itself. Keep that gap explicit rather than accidentally equal.
  const rows = liveRows(['甲', '木木木木木木木木']);
  assert.ok([...'这个呢？'].length < [...'木木木木木木木木'].length, 'fixture must be genuinely thin');
  const choice = selectWorkingState(field(['甲', LIFETIME * 0.99]), { now: NOW, text: '这个呢？', rows });
  assert.ok(choice, 'a thin utterance borrows the only candidate it has');
  // 99% of the lifetime elapsed means prior = exp(-0.99) ≈ 0.37, so the candidate
  // is very old but not yet expired. Assert the decay actually happened rather
  // than pinning a made-up small number.
  assert.ok(choice.prior < 0.4 && choice.prior > 0, `prior should decay, got ${choice.prior}`);
  // A fresh candidate must score higher, proving recency is live, and the decay
  // must be exponential in elapsed/lifetime. Both samples stay strictly INSIDE
  // the lifetime: an expired turn is dropped before scoring, so a comparison
  // across the boundary would measure dropping, not decay.
  const fresh = selectWorkingState(field(['甲', LIFETIME / 100]), { now: NOW, text: '这个呢？', rows });
  assert.ok(fresh.prior > choice.prior * 2, `fresh ${fresh.prior} should exceed old ${choice.prior} by ~e`);
  const quarter = selectWorkingState(field(['甲', LIFETIME / 4]), { now: NOW, text: '这个呢？', rows });
  const half = selectWorkingState(field(['甲', LIFETIME / 2]), { now: NOW, text: '这个呢？', rows });
  assert.ok(Math.abs(half.prior - quarter.prior ** 2) < 1e-12, 'decay is exponential in elapsed over lifetime');
});

test('the length scale comes from the index, not from a character constant', () => {
  // The same utterance is thin next to long entries and substantial next to
  // terse ones: tau is measured from the summaries in the pool.
  const utterance = '这个新的要求呢';
  const longEntries = liveRows(['甲', '这是一条很长的记忆摘要内容用来把长度尺度抬高'], );
  const shortEntries = liveRows(['甲', '短'],
    ['乙', '短']);
  const thinAgainstLong = selectWorkingState(field(['甲', 1000]), { now: NOW, text: utterance, rows: longEntries });
  assert.ok(thinAgainstLong, 'thinner than the entries it might point at, so it borrows');
  const substantialAgainstShort = selectWorkingState(field(['甲', 1000]), { now: NOW, text: utterance, rows: shortEntries });
  assert.equal(substantialAgainstShort, null, 'longer than the entries, so it can carry itself');
});

test('ages in the same instant are a tie, and a tie abstains', () => {
  const rows = liveRows(['甲', '木木木木'], ['乙', '水水水水']);
  // Identical commit timestamps: no reasoner input distinguishes them.
  const same = [{ at: ago(5000), hrefs: ['functions/甲.md'], versions: {} },
    { at: ago(5000), hrefs: ['functions/乙.md'], versions: {} }];
  assert.equal(selectWorkingState(same, { now: NOW, text: '这个呢？', rows }), null);
});

test('the reasoner is vocabulary-free: the same shapes decide on an unrelated corpus', () => {
  // Exactly the same structural cases as above, with completely different words.
  const rows = liveRows(['丙', '春夏秋冬'], ['丁', '金木水火']);
  const byAge = selectWorkingState(field(['丙', 2 * LIFETIME / 3], ['丁', LIFETIME / 3]),
    { now: NOW, text: '那个吧', rows });
  assert.equal(byAge?.candidate.hrefs[0], 'functions/丁.md');
  const byWord = selectWorkingState(field(['丙', LIFETIME / 3], ['丁', 2 * LIFETIME / 3]),
    { now: NOW, text: '金木水火', rows });
  assert.equal(byWord?.candidate.hrefs[0], 'functions/丁.md');
});

test('a candidate with no clock reading cannot be ranked', () => {
  const rows = liveRows(['甲', '木木木木']);
  assert.equal(selectWorkingState([{ hrefs: ['functions/甲.md'] }], { now: NOW, text: '呢', rows }), null);
  assert.equal(selectWorkingState(field(['甲', 1000]), { now: NaN, text: '呢', rows }), null);
  // A commit clock in the future is nonsense and must not rank.
  assert.equal(selectWorkingState([{ at: NOW + 5000, hrefs: ['functions/甲.md'] }],
    { now: NOW, text: '呢', rows }), null);
  // A missing or malformed index must refuse, never throw: an exception here
  // would take down the whole step's recall rather than just this cue.
  assert.equal(selectWorkingState(field(['甲', 1000]), { now: NOW, text: '呢' }), null);
  assert.equal(selectWorkingState(field(['甲', 1000]), { now: NOW, text: '呢', rows: null }), null);
  assert.equal(selectWorkingState(null, { now: NOW, text: '呢', rows }), null);
});

test('an expired turn is dropped before scoring, not merely down-weighted', () => {
  // Without the expiry bound, a 2x-lifetime candidate still scores exp(-2) ≈ 0.14
  // and would be served as the only candidate. Its removal is what the assertion
  // witnesses; a decay-only rule would return it.
  const rows = liveRows(['甲', '木木木木木木']);
  assert.equal(selectWorkingState(field(['甲', 2 * LIFETIME]), { now: NOW, text: '呢', rows }), null,
    'a turn older than the cue lifetime is not the working state');
  // Just inside the bound it IS eligible, so the refusal above is about expiry.
  assert.ok(selectWorkingState(field(['甲', LIFETIME * 0.999]), { now: NOW, text: '呢', rows }),
    'the same candidate inside the lifetime is eligible');
});

test('a tie at machine precision abstains, a real difference decides', () => {
  // Summaries are chosen so that NEITHER contains the whole utterance: otherwise
  // the containment rule decides first and this test would be measuring that
  // instead of the tie rule.
  const rows = liveRows(['甲', '潮汐窗口记录'], ['乙', '潮汐窗口记录']);
  assert.equal(selectWorkingState(field(['甲', LIFETIME / 3], ['乙', LIFETIME / 3]),
    { now: NOW, text: '潮汐窗口之外', rows }), null);
  // A one-second age difference is a real difference and must decide.
  const near = selectWorkingState(field(['甲', LIFETIME / 3], ['乙', LIFETIME / 3 - 1000]),
    { now: NOW, text: '潮汐窗口之外', rows });
  assert.equal(near?.candidate.hrefs[0], 'functions/乙.md', 'any real gap resolves the tie');
});

test('wording outranks recency when they point at different candidates', () => {
  // Both candidates share part of the utterance — neither contains all of it, so
  // containment does not decide — but the older one shares MORE. Wording
  // identifies WHICH subject is meant, so it must win: recency only says which
  // subject was discussed lately. The sweep measured the cost of getting this
  // wrong (weighting recency as a peer: 1.00 -> 0.885; recency first: -> 0.034).
  //
  // Summaries use two-character words because the tokenizer emits bigrams only;
  // a single character tokenizes to nothing and would send the case to the thin
  // branch instead of the ranking branch.
  const rows = liveRows(['乙乙', '甲甲'], ['甲甲', '甲甲乙乙']);
  const candidates = [
    { at: ago(LIFETIME / 20), hrefs: ['functions/乙乙.md'], versions: {} },   // much fresher, shares 甲甲
    { at: ago(LIFETIME * 0.8), hrefs: ['functions/甲甲.md'], versions: {} },  // old, shares 甲甲 + 乙乙
  ];
  const choice = selectWorkingState(candidates, { now: NOW, text: '甲甲乙乙丙丙', rows });
  assert.equal(choice?.candidate.hrefs[0], 'functions/甲甲.md', 'more shared wording beats being fresher');
});

test('recency breaks a wording tie but cannot overturn a one-token lead', () => {
  // Identical summaries, identical ages: nothing separates them, so the tier rule
  // must refuse rather than pick a coin flip.
  const same = liveRows(['甲甲', '甲甲乙乙'], ['乙乙', '甲甲乙乙']);
  const dead = [
    { at: ago(LIFETIME / 20), hrefs: ['functions/甲甲.md'], versions: {} },
    { at: ago(LIFETIME / 20), hrefs: ['functions/乙乙.md'], versions: {} },
  ];
  assert.equal(selectWorkingState(dead, { now: NOW, text: '甲甲乙乙丙丙', rows: same }), null,
    'identical evidence and identical age refuses');
  // Identical summaries, different ages: the fresher one wins — recency is the
  // legitimate tie-breaker when wording cannot separate them.
  const aged = [
    { at: ago(LIFETIME / 20), hrefs: ['functions/甲甲.md'], versions: {} },
    { at: ago(LIFETIME * 0.8), hrefs: ['functions/乙乙.md'], versions: {} },
  ];
  assert.equal(selectWorkingState(aged, { now: NOW, text: '甲甲乙乙丙丙', rows: same })?.candidate.hrefs[0],
    'functions/甲甲.md', 'the fresher of two equal-wording candidates wins');
  // Equal wording, different ages, and the older one is the labelled target:
  // recency decides, because nothing else distinguishes them.
  const equal = liveRows(['甲甲', '甲甲丙丙'], ['乙乙', '甲甲丙丙']);
  const choice = selectWorkingState(
    [{ at: ago(LIFETIME / 20), hrefs: ['functions/乙乙.md'], versions: {} },
      { at: ago(LIFETIME * 0.8), hrefs: ['functions/甲甲.md'], versions: {} }],
    { now: NOW, text: '甲甲丁丁', rows: equal });
  assert.equal(choice?.candidate.hrefs[0], 'functions/乙乙.md', 'equal wording lets the fresher turn win');
});

test('total containment names exactly one candidate, and two is a tie', () => {
  const rows = liveRows(['甲', '潮汐窗口'], ['乙', '轴承脂号']);
  const one = selectWorkingState(field(['甲', LIFETIME / 3], ['乙', 2 * LIFETIME / 3]),
    { now: NOW, text: '轴承', rows });
  assert.equal(one?.candidate.hrefs[0], 'functions/乙.md', 'the containing candidate wins on wording');
  assert.equal(one?.basis, 'contained');
  // Two summaries that both contain every token: no single answer.
  const both = liveRows(['甲', '轴承'], ['乙', '轴承']);
  assert.equal(selectWorkingState(field(['甲', LIFETIME / 3], ['乙', 2 * LIFETIME / 3]),
    { now: NOW, text: '轴承', rows: both }), null);
});
