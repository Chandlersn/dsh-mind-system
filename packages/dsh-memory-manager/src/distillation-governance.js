import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { readIfExists, writeText } from './util.js';
import { detectDistillationBacklog } from './distill-scan.js';
import { reviewState } from './distill-reviews.js';
import { eligibleIndexRows } from './recall.js';

const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = text => createHash('sha256').update(text).digest('hex');
const stateDir = root => path.join(root, '.distillation');
const bindingName = feature => digest(process.platform === 'win32' ? feature.toLowerCase() : feature) + '.json';
const statePath = (root, feature) => path.join(stateDir(root), bindingName(feature));

async function requireLocal(root, file, directory = false) {
  const stat = await lstat(file);
  const expected = path.join(await realpath(root), path.relative(root, file));
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024)
      || await realpath(file) !== expected) throw new Error('distillation_binding_unavailable');
}

export async function readDistillationBinding(root, feature) {
  const file = statePath(root, feature);
  try {
    await requireLocal(root, stateDir(root), true);
    await requireLocal(root, file);
    const binding = JSON.parse(await readIfExists(file) ?? 'null');
    if (!binding || binding.feature !== feature || binding.candidate !== `area:${feature}`
      || binding.artifact?.path !== `functions/${feature}.md` || !sha(binding.artifact.sha256)
      || !sha(binding.materialVersion) || !sha(binding.summarySha256) || !Array.isArray(binding.sources) || !binding.sources.length
      || binding.sources.length > 31 || !Array.isArray(binding.sections) || !binding.sections.length) {
      throw new Error('distillation_binding_invalid');
    }
    return binding;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Prepare provenance under the same root transaction as the feature write. */
export async function prepareDistillationBinding(ctx, root, feature, materialVersion, days) {
  const previous = await readDistillationBinding(root, feature);
  if (materialVersion === undefined && !previous && !hasRecordedDistillation(ctx, root, feature)) return null;
  if (!sha(materialVersion)) throw new Error('distillation_version_required');
  const scan = await detectDistillationBacklog(root, {}, { includeSourceHashes: true });
  const state = await reviewState(root, scan);
  const candidate = `area:${feature}`;
  const row = state.list.find(item => item.candidate === candidate && item.materialVersion === materialVersion);
  if (!state.complete || !row?.receipt) throw new Error('distillation_requires_current_review');
  if (row.row.days.length !== days.length || !row.row.days.every(day => days.includes(day))) {
    throw new Error('distillation_source_days_mismatch');
  }
  if (row.row.sources.length > 31 || row.sections.length > 256) throw new Error('distillation_reference_limit');
  return { feature, candidate, materialVersion, sources: row.row.sources, sections: row.sections };
}

export async function bindDistillationArtifact(root, proposal, artifactText, summary) {
  const { feature } = proposal;
  const binding = { ...proposal, artifact: { path: `functions/${feature}.md`, sha256: digest(artifactText) },
    summarySha256: digest(summary) };
  try { await requireLocal(root, stateDir(root), true); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  // Install the expected hash first. An interrupted or failed artifact write cannot inherit an old decision.
  await writeText(statePath(root, feature), JSON.stringify(binding), { memoryRoot: root });
  return binding;
}

export async function distillationDecision(ctx, root, binding, action, evidence) {
  try {
    const valves = ctx?.get?.('valves');
    return await valves?.reviewDistillation?.({ root, binding, action, evidence }) ?? { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}

function recordedBindings(ctx, root) {
  const features = ctx?.get?.('valves')?.governedDistillationFeatures?.(root) ?? [];
  return new Set(features.map(bindingName));
}

export function hasRecordedDistillation(ctx, root, feature) {
  return recordedBindings(ctx, root).has(bindingName(feature));
}

export function matchesDistillationSummary(binding, summary) {
  return binding.summarySha256 === digest(summary);
}

export async function canReuseDistillation(ctx, root, feature, { summary, excerpt, indexText, known = false } = {}) {
  try {
    const binding = await readDistillationBinding(root, feature);
    if (!binding) return !known && !hasRecordedDistillation(ctx, root, feature);
    if ((summary !== undefined && !matchesDistillationSummary(binding, summary))
      || (await distillationDecision(ctx, root, binding, 'reuse')).status !== 'approved') return false;
    if (excerpt === undefined) return true;
    if (!eligibleIndexRows(indexText).some(row => row.zone === 'function' && row.name === feature
      && matchesDistillationSummary(binding, row.summary))) return false;
    // The search service can return a passage from an older index version.
    const file = path.join(root, binding.artifact.path);
    if ((await lstat(file)).size > 8 * 1024 * 1024) return false;
    const text = await readIfExists(file);
    return typeof text === 'string' && digest(text) === binding.artifact.sha256 && text.includes(excerpt);
  } catch {
    return false;
  }
}

export async function distillationIndexFilter(ctx, root, rowsOf) {
  let files = [];
  try {
    await requireLocal(root, stateDir(root), true);
    files = await readdir(stateDir(root));
  } catch (error) {
    if (error?.code !== 'ENOENT') return row => row.zone !== 'function';
  }
  let bindings;
  try { bindings = recordedBindings(ctx, root); }
  catch { return row => row.zone !== 'function'; }
  for (const file of files) bindings.add(file);
  if (!bindings.size) return undefined;
  const check = rowsOf().filter(row => row.zone === 'function' && bindings.has(bindingName(row.name)));
  if (!check.length) return undefined;
  const blocked = new Set();
  await Promise.all(check.map(async row => {
    if (!await canReuseDistillation(ctx, root, row.name, { summary: row.summary, known: true })) blocked.add(row.href);
  }));
  return row => !blocked.has(row.href);
}
