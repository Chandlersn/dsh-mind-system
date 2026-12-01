import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const start = source.indexOf('\t\tfunction InboxPane(');
const end = source.indexOf('\n\t\tfunction SearchPane(', start);
assert.ok(start >= 0 && end > start);
const paneSource = source.slice(start, end);

function harness() {
  const hooks = [];
  let cursor = 0;
  const effects = [];
  const h = (type, props, ...children) => ({ type, props: { ...props, children } });
  const useState = (initial) => {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = initial;
    return [hooks[i], (value) => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value; }];
  };
  const useRef = (initial) => {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = { current: initial };
    return hooks[i];
  };
  const useEffect = (fn, deps) => {
    const i = cursor++;
    if (!hooks[i] || hooks[i][0] !== deps[0]) { hooks[i] = deps; effects.push(fn); }
  };
  const statuses = [{ key: 'open', label: '未处理', mark: 'O' }, { key: 'acknowledged', label: '已认领', mark: 'A' }, { key: 'resolved', label: '已解决', mark: 'R' }];
  const Pane = new Function('h', 'useState', 'useRef', 'useEffect', 'INBOX_STATUS', 'Btn', 'Chip', 'agoText', 'API', `${paneSource}; return InboxPane;`)(h, useState, useRef, useEffect, statuses, 'Btn', 'Chip', () => '', '/api');
  return { render(props, container) {
    cursor = 0;
    const tree = Pane(props);
    if (tree.props.ref) tree.props.ref.current = { closest: () => container };
    while (effects.length) effects.shift()();
    return tree;
  } };
}
function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object') return [];
  return [value, ...nodes(value.props?.children)];
}
const item = (fingerprint, severity, times, extra = {}) => ({ fingerprint, code: fingerprint, severity, times, status: 'open', ...extra });
const counts = { open: 7, acknowledged: 0, resolved: 0 };
const props = (items, onStateChange = () => {}) => ({ res: { data: { items, counts } }, statusFilter: 'pending', setStatusFilter() {}, onStateChange });

test('pending rows sort known values while unknown slots stay stable', () => {
  const input = [item('w1', 'warn', 1), item('unknown', 'other', 9), item('e1', 'error', 1), item('wMissing', 'warn', undefined), item('w4', 'warn', 4), item('e3', 'error', 3), item('w4b', 'warn', 4)];
  const tree = harness().render(props(input));
  const rows = nodes(tree).filter((node) => node.props?.['data-dmo'] === 'inbox-row');
  assert.deepEqual(rows.map((row) => row.props.key), ['e3', 'unknown', 'e1', 'w4', 'wMissing', 'w4b', 'w1']);
  assert.deepEqual(input.map((row) => row.fingerprint), ['w1', 'unknown', 'e1', 'wMissing', 'w4', 'e3', 'w4b']);
});

test('details show available provenance and distinguish record from occurrence time', () => {
  const tree = harness().render(props([item('a', 'error', 2, { from: 'plugin', location: '/source', receivedAt: 'first', lastSeenAt: 'latest', lastHandledAt: 'handled', hint: 'hint', note: 'note' })]));
  const detail = nodes(tree).find((node) => node.type === 'details');
  const text = JSON.stringify(detail);
  for (const value of ['plugin', '/source', 'first', 'latest', 'handled', 'hint', 'note', '可能包含处置时间']) assert.ok(text.includes(value), value);
});

test('successful disposition refresh restores scroll and leaves filter unchanged', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
  const container = { scrollTop: 280, isConnected: true };
  let refreshed = 0;
  const input = props([item('a', 'error', 2)], () => { refreshed++; });
  const instance = harness();
  const tree = instance.render(input, container);
  const resolve = nodes(tree).find((node) => node.type === 'Btn' && node.props.children.includes('标记已解决'));
  assert.ok(resolve);
  resolve.props.onClick();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(refreshed, 1);
  container.scrollTop = 0;
  const updated = { ...input, res: { data: { items: [], counts: { open: 0, acknowledged: 0, resolved: 1 } } } };
  instance.render(updated, container);
  assert.equal(container.scrollTop, 280);
  assert.equal(input.statusFilter, 'pending');
});
