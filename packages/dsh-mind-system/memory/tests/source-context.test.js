import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateSourceContext, contextSection, parseContext, sourceVersions, verifySourceVersions, versionsSection, parseVersions, archiveVersion } from '../src/source-context.js';
import { axiomDigest } from '../src/f11-gate.js';

const context = { genesis: { original_problem: 'problem', origin_reference_frame: 'frame', explicit_premises: ['premise'], unknown_boundaries: [], creator_context: 'unknown' }, validated_in: [], invalidated_in: [], last_context_check: '2026-12-06T00:00:00Z' };
const host = { get: () => ({ validateGenesis: value => ({ ok: value?.original_problem === 'problem', missing_fields: ['original_problem'] }) }) };

test('context requires the shared service and rejects incomplete genesis', () => {
  assert.throws(() => validateSourceContext({}, context), /genesis_validator_unavailable/);
  assert.throws(() => validateSourceContext(host, { ...context, genesis: {} }), /missing_or_incomplete_genesis/);
  assert.deepEqual(parseContext(contextSection(validateSourceContext(host, context))), context);
  assert.throws(() => parseContext(contextSection(context).repeat(2)), /invalid_source_context/);
});

test('source snapshots reject changed bytes and digest binds context and body', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'source-context-'));
  try {
    await mkdir(path.join(root, 'insights'));
    await writeFile(path.join(root, 'insights', 'a.md'), 'first');
    const snapshot = await sourceVersions(root, 'insights', ['a']);
    assert.deepEqual(parseVersions(versionsSection(snapshot)), snapshot);
    const archive = await archiveVersion(root, 'insights', 'a', 'first');
    assert.equal(await archiveVersion(root, 'insights', 'a', 'first'), archive);
    await writeFile(path.join(root, 'insights', 'a.md'), 'changed');
    await assert.rejects(archiveVersion(root, 'insights', 'a', 'first'), /version_archive_source_changed/);
    const awaited = await sourceVersions(root, 'insights', ['a']);
    assert.throws(() => verifySourceVersions(awaited, snapshot), /source_versions_mismatch/);
    const candidate = { name: 'a', proposition: 'claim', extractedFrom: ['a'], body: 'one', source_context: context, source_versions: snapshot };
    assert.notEqual(axiomDigest(candidate), axiomDigest({ ...candidate, body: 'two' }));
    assert.notEqual(axiomDigest(candidate), axiomDigest({ ...candidate, source_context: { ...context, validated_in: ['new'] } }));
  } finally { await rm(root, { recursive: true, force: true }); }
});
