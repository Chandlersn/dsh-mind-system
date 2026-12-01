import test from 'node:test';
import assert from 'node:assert/strict';

function harness() {
 let cursor = 0, dirty = false; const hooks = [], effects = [];
 const main = { scrollTop: 0 };
 const React = {
  createElement(type, props, ...children) { return { type, props: { ...props, children } }; },
  useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial; return [hooks[i], value => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value; dirty = true; }]; },
  useRef(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: initial }; return hooks[i]; },
  useEffect(fn, deps) { const i = cursor++; if (deps?.length !== 6) return; const prev = hooks[i]; if (!prev || deps.some((x, n) => x !== prev[n])) { hooks[i] = deps; effects.push(fn); } },
 };
 const nodes = v => Array.isArray(v) ? v.flatMap(nodes) : v && typeof v === 'object' ? [v, ...nodes(v.props?.children)] : [];
 function render(Panel, props) { let tree; for (let n = 0; n < 10; n++) { cursor = 0; dirty = false; tree = Panel(props); const node = nodes(tree).find(x => x.props?.['data-dmo'] === 'main'); node.props.ref.current = main; while (effects.length) effects.shift()(); if (!dirty) return tree; } throw Error('did not settle'); }
 return { React, main, nodes, render };
}

test('list context and multi-level record navigation return in order', async t => {
 const old = globalThis.window; let module;
 const h = harness(); globalThis.window = { __ModuleLoader__: { load: m => { module = m; } } };
 t.after(() => { globalThis.window = old; });
 await import(new URL('../client.js?navigation-context', import.meta.url));
 const instance = module.factory(name => name === 'react' ? h.React : undefined); let Panel;
 instance.apply({ slots: { inject: (_s, fn) => fn(), register: (o, c) => { if (o.name === 'main') Panel = c; } } });
 const base = '/api/memory-org'; const fixtures = {};
 const fixture = (url, data) => { fixtures[url] = { data, loading: false, error: null, url }; };
 fixture(`${base}/overview?v=0`, [{ root: 'test', initialized: true, counts: {}, results: [] }]);
 for (const zone of ['functions', 'insights', 'dao', 'capabilities', 'skills', 'daily']) fixture(`${base}/list?zone=${zone}&v=0`, { files: [{ name: 'alpha.md', mtime: '2026-01-01', bytes: 1 }] });
 fixture(`${base}/file?name=MEMORY.md&v=0`, { text: '' });
 for (const zone of ['functions', 'insights', 'dao']) fixture(`${base}/file?zone=${zone}&name=alpha.md`, { text: '# alpha\n\nContent' });
 const props = { initialView: { kind: 'zone', zone: 'functions' }, __apiFixtures: fixtures };
 const component = (tree, name) => { const node = h.nodes(tree).find(x => typeof x.type === 'function' && x.type.name === name); assert.ok(node, name); return node.props; };
 let tree = h.render(Panel, props); component(tree, 'ZoneList').setFilter('alpha'); tree = h.render(Panel, props);
 h.main.scrollTop = 420; component(tree, 'ZoneList').onOpen('functions', 'alpha.md'); tree = h.render(Panel, props);
 h.main.scrollTop = 210; component(tree, 'Reader').onNavigate({ zone: 'insights', name: 'alpha.md' }); tree = h.render(Panel, props);
 h.main.scrollTop = 75; component(tree, 'Reader').onNavigate({ zone: 'dao', name: 'alpha.md' }); tree = h.render(Panel, props);
 component(tree, 'Reader').onBack(); tree = h.render(Panel, props); assert.equal(component(tree, 'Reader').view.zone, 'insights'); assert.equal(h.main.scrollTop, 75);
 component(tree, 'Reader').onBack(); tree = h.render(Panel, props); assert.equal(component(tree, 'Reader').view.zone, 'functions'); assert.equal(h.main.scrollTop, 210);
 component(tree, 'Reader').onBack(); tree = h.render(Panel, props); assert.equal(component(tree, 'ZoneList').filter, 'alpha'); assert.equal(h.main.scrollTop, 420);
});
