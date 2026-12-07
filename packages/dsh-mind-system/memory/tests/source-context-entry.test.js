import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sourceVersions, parseContext, parseVersions, contextSection, versionsSection } from '../src/source-context.js';

const sourceContext = { genesis: { original_problem: 'problem', origin_reference_frame: 'frame', explicit_premises: ['premise'], unknown_boundaries: [], creator_context: 'unknown' }, validated_in: [], invalidated_in: [], last_context_check: '2026-12-06T00:00:00Z' };
const body = '## 三种形态\n\n- 一种：自证。\n- 两种：外物。\n\n## 依据展开\n\n这几条法共同指向同一件事，因此合起来成为一条道。\n\n## 边界\n\n- 当产出者不在回路之内时，此判据不成立。';

test('candidate and active admission bind source content and context', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'source-entry-'));
  const root = path.join(home, 'memory');
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(path.join(root, 'insights'), { recursive: true });
  await mkdir(path.join(root, 'functions'), { recursive: true });
  await mkdir(path.join(root, 'dao', '_candidates'), { recursive: true });
  await writeFile(path.join(root, 'MEMORY.md'), '# index\n');
  const names = ['law1','law2','law3','law4','law5'];
  for (const name of ['alpha', 'zebra']) await writeFile(path.join(root, 'functions', `${name}.md`), '# function\n');
  const functionVersions = await sourceVersions(root, 'functions', ['alpha', 'zebra']);
  const law = `# law\n\n> 来源：[functions/alpha.md](../functions/alpha.md)、[functions/zebra.md](../functions/zebra.md)\n\n${contextSection(sourceContext)}\n${versionsSection(functionVersions)}`;
  for (const name of names) await writeFile(path.join(root, 'insights', `${name}.md`), law);
  const tools = new Map();
  const ctx = { tools: { register(def) { tools.set(def.name, def); return () => {}; } }, on() { return () => {}; }, systemPrompt: { getSectionOrder: () => 2900, section: () => () => {} }, inject() {}, get(name) { return name === 'valves' ? { validateGenesis: g => ({ ok: g?.original_problem === 'problem', missing_fields: ['original_problem'] }) } : undefined; } };
  const { apply } = await import('../server.js');
  const dispose = apply(ctx, { memoryRoot: root, skillRoot: path.join(home, 'skills'), dshRoot: process.env.DSH_INSTALL_DIR });
  if (typeof dispose === 'function') t.after(dispose);
  const dao = tools.get('memory_dao');
  const insight = tools.get('memory_insight');
  await insight.execute({ theme: 'special', principle: 'A concrete learning', summary: 'One domain', sources: ['alpha'], applicability: 'Works here but does not hold elsewhere' });
  await assert.rejects(insight.execute({ theme: 'general', principle: 'A transferable learning', summary: 'Two domains', sources: ['alpha', 'zebra'], applicability: 'Works here but does not hold elsewhere' }), /missing_or_incomplete_genesis/);
  const args = { name: 'fixture', proposition: '秩序与混乱会互相转化，各自演化出不同的结构', body, extractedFrom: names, source_context: sourceContext };
  await dao.execute(args);
  const candidate = await readFile(path.join(root, 'dao', '_candidates', 'fixture.md'), 'utf8');
  assert.deepEqual(parseContext(candidate), sourceContext);
  const versions = parseVersions(candidate);
  assert.deepEqual(versions, await sourceVersions(root, 'insights', names));
  await writeFile(path.join(root, 'insights', 'law1.md'), `${law}\nchanged\n`);
  await assert.rejects(dao.execute({ ...args, status: 'active', source_versions: versions }), /source_versions_mismatch/);
  await assert.rejects(readFile(path.join(root, 'dao', 'fixture.md')), { code: 'ENOENT' });
  const fresh = await sourceVersions(root, 'insights', names);
  await assert.rejects(dao.execute({ ...args, status: 'active', source_versions: fresh }), { code: 'f11_untrusted_issuer' });
  await assert.rejects(readFile(path.join(root, 'dao', 'fixture.md')), { code: 'ENOENT' });
  await t.test('active dao persists source context', { skip: 'F11 requires a trusted issuer for official writes' }, async () => {
    await dao.execute({ ...args, status: 'active', source_versions: fresh });
    assert.deepEqual(parseContext(await readFile(path.join(root, 'dao', 'fixture.md'), 'utf8')), sourceContext);
  });
});
