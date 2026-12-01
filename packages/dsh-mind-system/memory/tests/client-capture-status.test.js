import test from 'node:test';
import assert from 'node:assert/strict';

// Render the real MemoryPanel and children with the existing fixture/hook seam.
// No effects run and every fetch is rejected; no host, network or memory root.
const React = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.length === 1 ? children[0] : children } };
  },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
  useEffect() {},
  useRef(value) { return { current: value }; },
};
let moduleDefinition;
const previousWindow = globalThis.window;
const previousFetch = globalThis.fetch;
globalThis.window = { __ModuleLoader__: { load(value) { moduleDefinition = value; } } };
globalThis.fetch = () => { throw new Error('network is forbidden in this test'); };
await import('../client.js');
const instance = moduleDefinition.factory((name) => name === 'react' ? React : undefined);
let Panel;
instance.apply({ slots: { inject(_slot, fn) { fn(); }, register(options, component) { if (options.name === 'main') Panel = component; } } });
assert.equal(typeof Panel, 'function');

test.after(() => { globalThis.window = previousWindow; globalThis.fetch = previousFetch; });

function expand(value) {
  if (Array.isArray(value)) return value.flatMap(expand);
  if (value === null || value === undefined || typeof value === 'boolean') return [];
  if (typeof value !== 'object') return [String(value)];
  if (typeof value.type === 'function') return expand(value.type(value.props));
  return [{ type: value.type, props: value.props }, ...expand(value.props?.children)];
}
function render(status, override = {}) {
  const fixture = { root: 'fixture', initialized: true, counts: {}, results: [], ...(status === undefined ? {} : { capture: status }) };
  const overview = override.overview ?? { data: [fixture], loading: false, error: null };
  return expand(React.createElement(Panel, { __apiFixtures: { '/api/memory-org/overview?v=0': overview }, initialView: { kind: 'overview' } }));
}
test('architecture is the default and accepts the legacy overview entry', () => {
  for (const initialView of [undefined, { kind: 'overview' }]) {
    const fixture = { root: 'fixture', initialized: true, counts: {}, results: [], capture: {} };
    const tree = expand(React.createElement(Panel, { initialView, __apiFixtures: { '/api/memory-org/overview?v=0': { data: [fixture], loading: false, error: null } } }));
    assert.ok(tree.some((n) => n?.props?.['data-dmo'] === 'arch-canvas'));
    assert.ok(tree.some((n) => n?.props?.['data-dmo'] === 'architecture-diagnostics' && n.props.open === false));
    const nav = tree.filter((n) => n?.props?.['data-dmo'] === 'nav-item');
    assert.ok(nav.some((n) => expand(n.props.children).includes('架构')));
    assert.ok(!nav.some((n) => expand(n.props.children).includes('总览')));
    assert.ok(tree.some((n) => n?.props?.['data-dmo'] === 'arch-index' && n.props['aria-label'] === '记忆索引'));
  }
});

test('health warning navigates to open diagnostics with the issue details', () => {
  const states = [];
  let index = 0;
  const statefulReact = { ...React, useState: (init) => {
    const slot = index++;
    if (!(slot in states)) states[slot] = typeof init === 'function' ? init() : init;
    return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value; }];
  } };
  const statefulInstance = moduleDefinition.factory((name) => name === 'react' ? statefulReact : undefined);
  let StatefulPanel;
  statefulInstance.apply({ slots: { inject(_slot, fn) { fn(); }, register(options, component) { if (options.name === 'main') StatefulPanel = component; } } });
  {
    const fixture = { root: 'fixture', initialized: true, counts: {}, results: [{ level: 'WARN', rule: 'R5', message: 'missing index entry' }] };
    fixture.reviewNotes = [{ rule: 'R28', message: 'candidate for review' }];
    const inbox = { counts: { open: 1, acknowledged: 1, resolved: 1 }, items: [
      { fingerprint: 'a', status: 'acknowledged', message: 'checked item', note: 'verified note' },
      { fingerprint: 'b', status: 'open', message: 'open item' },
      { fingerprint: 'c', status: 'resolved', message: 'resolved item' },
    ] };
    const props = { initialView: { kind: 'zone', zone: 'functions' }, __apiFixtures: {
      '/api/memory-org/overview?v=0': { data: [fixture], loading: false, error: null },
      '/api/memory-org/inbox?v=0': { data: inbox, loading: false, error: null },
    } };
    const renderPanel = () => { index = 0; return expand(statefulReact.createElement(StatefulPanel, props)); };
    let tree = renderPanel();
    const warning = tree.find((n) => n?.type === 'button' && expand(n.props.children).includes('体检有提示'));
    assert.ok(warning);
    warning.props.onClick();
    tree = renderPanel();
    assert.ok(tree.some((n) => n?.props?.['data-dmo'] === 'arch-canvas'));
    assert.ok(tree.some((n) => n?.props?.['data-dmo'] === 'architecture-diagnostics' && n.props.open === true));
    assert.ok(tree.includes('[WARN] R5: missing index entry'));
    assert.ok(!tree.includes('R28 · candidate for review'));
    tree.find(n => n?.type === 'button' && expand(n.props.children).includes('查看问题收件箱')).props.onClick();
    tree = renderPanel();
    assert.ok(tree.includes('verified note'));
    assert.ok(tree.includes('open item'));
    assert.ok(!tree.includes('resolved item'));
    tree.find(n => n?.props?.['data-dmo'] === 'inbox-filter' && expand(n.props.children).join('').includes('未处理')).props.onClick();
    tree = renderPanel();
    assert.ok(tree.includes('open item'));
    assert.ok(!tree.includes('checked item'));
  }
});

const base = { enabled: true, hasObservations: false, observed: 0, scheduled: 0, pending: 0 };

test('e1 displays capture configuration, samples, pending work and the latest accepted completion', (t) => {
  const now = 900_000;
  t.mock.method(Date, 'now', () => now);
  const fresh = { ...base, snapshotAt: now, lastOutcome: null, lastOutcomeAt: null };
  const completed = { ...fresh, observed: 5, hasObservations: true, scheduled: 5, failed: 4, confirmed: 1, lastOutcome: 'confirmed', lastOutcomeAt: now - 1 };
  for (const [snapshot, label, marker] of [
    [undefined, '采集状态未知', 'm'], [base, '采集观测未知', 'm'],
    [{ ...fresh, enabled: false }, '采集未启用', 'm'], [fresh, '尚无采集样本', 'm'],
    [{ ...fresh, hasObservations: true, observed: 1 }, '尚无采集尝试', 'm'],
    [{ ...completed, pending: 2 }, '采集中 2', 'b'], [completed, '写入已确认', 'ok'],
    [{ ...completed, lastOutcome: 'duplicate' }, '重复，已跳过', 'w'],
    [{ ...completed, lastOutcome: 'conflict' }, '采集冲突', 'd'],
    [{ ...completed, lastOutcome: 'failed' }, '采集失败', 'd'],
    [{ ...completed, lastOutcomeAt: now - 120_000 }, '采集结果已过期', 'm'],
    [{ ...fresh, snapshotAt: now - 120_000, pending: 2 }, '采集快照已过期', 'm'],
    [{ ...completed, lastOutcomeAt: now + 1 }, '采集结果未知', 'm'],
    [{ ...completed, lastOutcome: 'constructor' }, '采集结果未知', 'm'],
  ]) {
    const tree = render(snapshot);
    assert.ok(tree.includes(`捕获 · ${label}`), label);
    const edge = tree.find(n => n?.props?.['data-dmo'] === 'flow-edge-e1');
    assert.equal(edge.props.markerEnd, `url(#dmo-ah-${marker})`, label);
  }
  const edge = render(completed).find(n => n?.props?.['data-dmo'] === 'flow-edge-e1');
  assert.ok(edge.props['aria-label'].includes(new Date(now - 1).toLocaleString()));
});

test('overview failures and empty workspaces only show the relevant status', () => {
  for (const [overview, message] of [
    [{ data: null, error: 'C:/private/token: event-123' }, '总览 API 不可用。'],
    [{ data: [] }, '没有已注册的 workspace。'],
    [{ data: [{ initialized: false, capture: base }] }, '记忆还没有建立。'],
  ]) {
    const tree = render(undefined, { overview });
    assert.ok(tree.includes(message));
    assert.ok(!tree.includes('每日采集状态'));
    assert.ok(!tree.some(n => n?.props?.['data-dmo'] === 'capture-status'));
    assert.ok(!tree.some(n => typeof n === 'string' && /private|event-123/.test(n)));
  }
});
