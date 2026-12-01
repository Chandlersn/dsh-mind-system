import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { readDistillationBinding, canReuseDistillation } from './distillation-governance.js';
import { readIfExists } from './util.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const validName = name => typeof name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
const publicationFile = dir => path.join(dir, '.skill-publications.sqlite');
const aliasFor = (name, version) => `reviewed-${name}-${version}`;
function validProjection(name, bytes, version, files) {
  if (!Array.isArray(files) || !files.length || files.length > 512 || digest(JSON.stringify(files)) !== version) return false;
  const seen = new Set();
  for (const tuple of files) {
    if (!Array.isArray(tuple) || tuple.length !== 3) return false;
    const [rel, size, hash] = tuple;
    if (typeof rel !== 'string' || seen.has(rel) || !Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(hash)) return false;
    seen.add(rel);
    if (rel === 'SKILL.md') {
      if (size !== bytes.length || hash !== digest(bytes)) return false;
    } else if (!rel.startsWith('.history/' + name + '-') || !/^\d{4}-\d{2}-\d{2}\.md$/.test(rel.slice(10 + name.length))) return false;
  }
  return seen.has('SKILL.md');
}
const ops = new Set(['trim-lines', 'sort-lines', 'unique-lines']);
export function programFence(program) {
  if (program === undefined) return '';
  if (!Array.isArray(program) || !program.length || program.length > 16 || program.some(op => !ops.has(op))) throw new Error('invalid_skill_program');
  return `\n\n\`\`\`dsh-skill-v1\n${JSON.stringify(program)}\n\`\`\`\n`;
}

async function readEntry(dir, name) {
  if (!validName(name)) throw new Error('invalid_skill_name');
  const file = path.join(dir, name, 'SKILL.md');
  if (await realpath(file) !== path.join(await realpath(dir), name, 'SKILL.md')) throw new Error('skill_path_mismatch');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error('skill_entry_invalid');
  const handle = await open(file, 'r');
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('skill_entry_changed');
    const buf = Buffer.alloc(128 * 1024 + 1);
    let size = 0;
    while (size < buf.length) {
      const { bytesRead } = await handle.read(buf, size, buf.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size === buf.length) throw new Error('skill_entry_too_large');
    return buf.subarray(0, size);
  } finally { await handle.close(); }
}

async function approvedSources(ctx, root, fields) {
  const sources = /^\[([^\]]+)\]$/.exec(fields.sources)?.[1].split(/,\s*/);
  if (!sources?.length || sources.length > 32) return null;
  const indexText = await readIfExists(path.join(root, 'MEMORY.md'));
  const evidence = [];
  for (const source of sources) {
    const feature = /^functions\/([^./\\:\[\]]+)\.md$/u.exec(source)?.[1];
    if (!feature) return null;
    const binding = await readDistillationBinding(root, feature);
    if (!binding || !await canReuseDistillation(ctx, root, feature, { known: true, indexText, excerpt: '' })) return null;
    evidence.push({ source, materialVersion: binding.materialVersion, artifact: binding.artifact.sha256 });
  }
  return evidence;
}

const generationFile = root => path.join(root, '.skill-generations.sqlite');

export async function recordCrystallization({ ctx, root, dir, name, parse }, content) {
  const sources = await approvedSources(ctx, root, parse(content).fields);
  if (!sources || !(await readEntry(dir, name)).equals(Buffer.from(content))) return false;
  const db = new DatabaseSync(generationFile(root));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS generations (name TEXT, entry TEXT, sources TEXT, PRIMARY KEY(name,entry,sources))');
    db.prepare('INSERT OR IGNORE INTO generations VALUES (?, ?, ?)').run(name, digest(content), JSON.stringify(sources));
  } finally { db.close(); }
  return true;
}

function hasGeneration(root, name, entry, sources) {
  if (!existsSync(generationFile(root))) return false;
  const db = new DatabaseSync(generationFile(root), { readOnly: true });
  try { return Boolean(db.prepare('SELECT 1 FROM generations WHERE name=? AND entry=? AND sources=?').get(name, entry, JSON.stringify(sources))); }
  finally { db.close(); }
}

export async function sourcesStillApproved(ctx, root, fields, row) {
  try {
    const approved = await approvedSources(ctx, root, fields);
    return Array.isArray(approved) && approved.length > 0 && JSON.stringify(approved) === JSON.stringify(JSON.parse(row.decision).sources);
  } catch { return false; }
}

export function publishedSkills(dir, alias) {
  const file = publicationFile(dir);
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = alias ? db.prepare('SELECT * FROM publications WHERE alias=?').all(alias) : db.prepare('SELECT * FROM publications ORDER BY alias').all();
    return rows.filter(row => validName(row.name) && validProjection(row.name, Buffer.from(row.content), row.version, JSON.parse(row.manifest)) && row.alias === aliasFor(row.name, row.version));
  } finally { db.close(); }
}

export async function candidateReview({ ctx, root, dir, name, parse, quality, provider }) {
  const bytes = await readEntry(dir, name);
  const content = bytes.toString('utf8');
  if (!Buffer.from(content).equals(bytes)) throw new Error('invalid_skill_encoding');
  const { fields } = parse(content);
  if (fields.name !== name || fields.status !== 'candidate' || !/^(true|1)$/i.test(fields.agent_created)) throw new Error('owned_candidate_required');
  const report = { name, entrySha256: digest(bytes), version: null, tasks: [], blockers: [], authority: 'panel_decision', modelAdherence: 'unknown', sourceEvidence: [], publishedAlias: null };
  if (!provider) report.blockers.push('skill_provider_unavailable');
  if (!(fields.scope === 'global' || fields.scope === 'project' && fields.scope_project)) report.blockers.push('skill_scope_unknown');
  const gate = quality(name, content, { exists: rel => existsSync(path.join(root, rel)) });
  report.blockers.push(...gate.failures);
  report.sourceEvidence = await approvedSources(ctx, root, fields) ?? [];
  if (!report.sourceEvidence.length) report.blockers.push('approved_distillation_required');
  else if (!hasGeneration(root, name, report.entrySha256, report.sourceEvidence)) report.blockers.push('crystallize_with_current_approved_sources_required');
  const runtime = ctx.get?.('executionSkillEvidence');
  const snapshot = await runtime?.snapshot?.({ name });
  if (snapshot?.status !== 'available' || snapshot.name !== name || snapshot.entrySha256 !== report.entrySha256 || !/^[a-f0-9]{64}$/.test(snapshot.version ?? '')) {
    report.blockers.push(snapshot?.reason || 'runtime_snapshot_unavailable');
    return { report, content, fields };
  }
  report.version = snapshot.version;
  if (!validProjection(name, bytes, snapshot.version, snapshot.files)) report.blockers.push('text_only_publication_required');
  const listed = await runtime.listTasks({ name, version: report.version });
  if (!Array.isArray(listed?.tasks)) throw new Error('runtime_tasks_unavailable');
  if (listed.tasks.length > 128) throw new Error('runtime_task_limit');
  const seen = new Set();
  for (const task of listed.tasks) {
    if (task.name !== name || task.version !== report.version || typeof task.taskRef !== 'string' || seen.has(task.taskRef)) throw new Error('invalid_runtime_task');
    seen.add(task.taskRef);
    const observed = await runtime.inspectTask({ taskRef: task.taskRef, version: report.version });
    const bound = observed?.taskRef === task.taskRef && observed.name === name && observed.version === report.version;
    const passed = bound && observed.status === 'pass' && observed.procedureConsumed === true && typeof observed.attemptId === 'string' && !!observed.attemptId;
    report.tasks.push({ taskRef: task.taskRef, status: passed ? 'pass' : bound && observed.status === 'fail' ? 'fail' : 'unknown', attemptId: bound ? observed.attemptId ?? null : null, reason: observed?.reason ?? null });
  }
  report.tasks.sort((a, b) => a.taskRef.localeCompare(b.taskRef));
  if (!report.tasks.length || report.tasks.some(task => task.status !== 'pass')) report.blockers.push('all_registered_tasks_must_pass');
  report.reviewId = digest(JSON.stringify([report.name, report.version, report.tasks, report.sourceEvidence]));
  if (publishedSkills(dir, aliasFor(name, report.version)).length) report.publishedAlias = aliasFor(name, report.version);
  return { report, content, fields, manifest: snapshot.files };
}

export async function publishCandidate(options, decision) {
  const { report, content, fields, manifest } = await candidateReview(options);
  const task = report.tasks.find(t => t.status === 'pass' && t.taskRef === decision.taskRef && t.attemptId === decision.attemptId);
  if (!task || report.blockers.length || report.version !== decision.version || decision.reviewId !== report.reviewId) throw new Error('publication_review_changed_or_ineligible');
  const alias = aliasFor(report.name, report.version);
  const db = new DatabaseSync(publicationFile(options.dir));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS publications (alias TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, content TEXT NOT NULL, description TEXT NOT NULL, project TEXT NOT NULL, decision TEXT NOT NULL, manifest TEXT NOT NULL)');
    const record = { channel: 'panel', identity: 'unverified', at: new Date().toISOString(), modelAdherence: 'unknown', task, tasks: report.tasks, reviewId: report.reviewId, sources: report.sourceEvidence };
    db.prepare('INSERT INTO publications VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(alias) DO NOTHING').run(alias, report.name, report.version, content, fields.description, fields.scope === 'project' ? fields.scope_project : '', JSON.stringify(record), JSON.stringify(manifest));
  } finally { db.close(); }
  options.provider.invalidate();
  return alias;
}
