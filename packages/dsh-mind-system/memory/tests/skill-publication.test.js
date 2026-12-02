import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { candidateReview, programFence, publishCandidate, publishedSkills, recordCrystallization } from '../src/skill-publication.js';
import { parseSkillText, registerMemorySkillBridge } from '../src/host-skill.js';
const hash = v => createHash('sha256').update(v).digest('hex');

test('review binds source approval, generation, all tasks and immutable entry projection', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'publication-member-'));
  t.after(async () => { assert.equal(path.dirname(temp), path.resolve(tmpdir())); await rm(temp, { recursive: true, force: true }); });
  const dir = path.join(temp, 'skills'), root = path.join(temp, 'memory'), name = 'example';
  for (const d of [path.join(root, '.distillation'), path.join(root, 'functions'), path.join(dir, name)]) await mkdir(d, { recursive: true });
  const entry = path.join(dir, name, 'SKILL.md');
  const content = '---\nname: example\ndescription: Example\nagent_created: true\nstatus: candidate\nscope: global\nsources: [functions/source.md]\n---\n\nProcedure.' + programFence(['sort-lines']);
  await writeFile(entry, content);
  await writeFile(path.join(root, 'functions/source.md'), 'approved');
  await writeFile(path.join(root, 'MEMORY.md'), '| [source](functions/source.md) | summary |\n');
  await writeFile(path.join(root, '.distillation', hash('source')+'.json'), JSON.stringify({ feature: 'source', candidate: 'area:source', artifact: { path: 'functions/source.md', sha256: hash('approved') }, materialVersion: hash('material'), summarySha256: hash('summary'), sources: ['source'], sections: ['section'] }));
  let accepted = true, second = 'fail', attempt = '1', resource = '.history/example-2026-01-01.md', host;
  let version;
  const runtime = {
    async snapshot() { const bytes = await readFile(entry); const digest = hash(bytes); const files = [[resource, 0, hash('')], ['SKILL.md', bytes.length, digest]].sort(); version = hash(JSON.stringify(files)); return { status: 'available', name, version, entrySha256: digest, files }; },
    listTasks() { return { tasks: ['alpha','beta'].map(taskRef => ({ taskRef, name, version })) }; },
    inspectTask({ taskRef }) { return { taskRef, name, version, attemptId: taskRef + attempt, status: taskRef === 'alpha' ? 'pass' : second, procedureConsumed: true }; },
  };
  const ctx = { get(key) { return ({ valves: { reviewDistillation: () => ({ status: accepted ? 'approved' : 'paused' }) }, skills: { registerProvider(fn) { host = fn({}); return () => {}; } }, executionSkillEvidence: runtime })[key]; } };
  const options = { root, dir, name, ctx, parse: parseSkillText, quality: () => ({ failures: [] }), provider: registerMemorySkillBridge(ctx, { skillsDir: dir, memoryRoot: root }) };
  const review = async () => (await candidateReview(options)).report;
  const decision = report => ({ reviewId: report.reviewId, version: report.version, ...report.tasks[0] });
  assert.ok((await review()).blockers.includes('crystallize_with_current_approved_sources_required'));
  assert.equal(await recordCrystallization(options, content), true);
  let report = await review();
  assert.ok(report.blockers.includes('all_registered_tasks_must_pass'));
  await assert.rejects(publishCandidate(options, decision(report)), /ineligible/);
  second = 'pass'; resource = 'scripts/task.js';
  assert.ok((await review()).blockers.includes('text_only_publication_required'));
  resource = '.history/example-2026-01-01.md'; report = await review();
  assert.deepEqual(report.blockers, []);
  attempt = '2'; await assert.rejects(publishCandidate(options, decision(report)), /ineligible/);
  report = await review(); const alias = await publishCandidate(options, decision(report));
  const [row] = publishedSkills(dir, alias); assert.equal(row.content, content);
  assert.equal(JSON.parse(row.decision).tasks.length, 2);
  await writeFile(entry, content.replace('Procedure.', 'Edited.'));
  assert.ok((await review()).blockers.includes('crystallize_with_current_approved_sources_required'));
  const candidate = (await host.list({})).find(c => c.name === alias);
  assert.equal((await host.get(candidate, {})).content, parseSkillText(content).body);
  accepted = false;
  assert.equal(await host.get(candidate, {}), undefined);
  assert.equal((await host.list({})).some(c => c.name === alias), false);
  accepted = true;
  assert.equal((await host.list({})).some(c => c.name === alias), true);
  assert.equal((await host.get(candidate, {})).content, parseSkillText(content).body);
});
