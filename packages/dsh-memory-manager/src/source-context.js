// The valves service owns the genesis predicate; absence must not admit promotion.
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// This snapshot is safe only for writers participating in the root transaction.
export async function archiveVersion(root, zone, name, expected) {
  if (typeof expected !== 'string') throw new Error('version_archive_expected_text_required');
  const digest = createHash('sha256').update(expected).digest('hex');
  const directory = path.join(root, '.versions', zone, name);
  await mkdir(directory, { recursive: true });
  const archive = path.join(directory, `${digest}.md`);
  try { await writeFile(archive, expected, { encoding: 'utf8', flag: 'wx' }); }
  catch (error) { if (error?.code !== 'EEXIST') throw error; }
  if (await readFile(archive, 'utf8') !== expected) throw new Error('version_archive_conflict');
  const current = await readFile(path.join(root, zone, `${name}.md`), 'utf8');
  if (current !== expected) throw new Error('version_archive_source_changed');
  return archive;
}

export async function sourceVersions(root, zone, names) {
  const result = {};
  for (const name of [...new Set(names)].sort()) {
    const bytes = await readFile(path.join(root, zone, `${name}.md`));
    result[name] = createHash('sha256').update(bytes).digest('hex');
  }
  return result;
}

export function verifySourceVersions(actual, expected) {
  const canonical = object => Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) ||
      JSON.stringify(canonical(actual)) !== JSON.stringify(canonical(expected))) throw new Error('source_versions_mismatch');
}

export function versionsSection(versions) { return `## 来源版本\n\n${JSON.stringify(versions)}\n`; }
export function parseVersions(text) {
  const matches = [...text.matchAll(/^## 来源版本\s*\r?\n\s*([^\r\n]+)\s*$/gm)];
  if (matches.length !== 1) throw new Error('invalid_source_versions');
  try { return JSON.parse(matches[0][1]); } catch { throw new Error('invalid_source_versions'); }
}
export const SOURCE_CONTEXT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    validated_in: { type: 'array', required: true, items: { type: 'string' } },
    invalidated_in: { type: 'array', required: true, items: { type: 'string' } },
    last_context_check: { type: 'string', required: true },
    genesis: { type: 'object', required: true, additionalProperties: false, properties: {
      original_problem: { type: 'string', required: true },
      origin_reference_frame: { type: 'string', required: true },
      explicit_premises: { type: 'array', required: true, items: { type: 'string' } },
      unknown_boundaries: { type: 'array', required: true, items: { type: 'string' } },
      creator_context: { type: 'string', required: true },
    } },
  },
};

export function validateSourceContext(ctx, context) {
  if (!context?.genesis || typeof context.genesis !== 'object' || Array.isArray(context.genesis)) throw new Error('missing_or_incomplete_genesis');
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim());
  if (!context || typeof context !== 'object' || Array.isArray(context) ||
      !strings(context.validated_in) || !strings(context.invalidated_in) ||
      typeof context.last_context_check !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(context.last_context_check) ||
      !Number.isFinite(Date.parse(context.last_context_check))) throw new Error('invalid_source_context');
  const valves = ctx?.get?.('valves');
  if (typeof valves?.validateGenesis !== 'function') throw new Error('genesis_validator_unavailable');
  const result = valves.validateGenesis(context.genesis);
  if (!result || result.ok !== true) throw new Error(`missing_or_incomplete_genesis: ${(result?.missing_fields ?? []).join(', ')}`);
  return context;
}

export function contextSection(context) {
  return `## 来源上下文\n\n${JSON.stringify(context)}\n`;
}

export function parseContext(text) {
  const sections = [...text.matchAll(/^## 来源上下文\s*\r?\n\s*([^\r\n]+)\s*$/gm)];
  if (sections.length !== 1) throw new Error('invalid_source_context');
  try { return JSON.parse(sections[0][1]); } catch { throw new Error('invalid_source_context'); }
}
