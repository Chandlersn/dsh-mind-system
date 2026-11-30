import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validExplorationId = value => typeof value === 'string' && value.length > 0 && value.length <= 64
  && value === value.trim() && value.isWellFormed() && !value.includes('\0');

export function createDistillationGate(storageDir, options) {
  const filename = join(storageDir, 'distillation-governance.sqlite');
  let db;
  let closed = false;
  function open(create) {
    if (closed || (!db && !create && !existsSync(filename))) return null;
    if (db) return db;
    if (create) mkdirSync(storageDir, { recursive: true });
    const next = new DatabaseSync(filename, { readOnly: !create });
    try {
      next.exec('PRAGMA busy_timeout=3000');
      if (create) next.exec(`CREATE TABLE IF NOT EXISTS distillation (
        root TEXT NOT NULL, candidate TEXT NOT NULL, material_version TEXT NOT NULL,
        artifact_sha TEXT NOT NULL, binding_sha TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('approved','paused')),
        evidence_json TEXT NOT NULL, PRIMARY KEY(root,candidate,material_version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS distillation_events (
        root TEXT NOT NULL, candidate TEXT NOT NULL, material_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('approved','paused')),
        binding_json TEXT NOT NULL, evidence_json TEXT NOT NULL, recorded_at INTEGER NOT NULL
      ) STRICT`);
    } catch (error) {
      next.close();
      throw error;
    }
    if (create) db = next;
    return next;
  }
  function lookup(root, candidate, version) {
    const current = open(false);
    if (!current) return null;
    try {
      return current.prepare('SELECT binding_sha, status FROM distillation WHERE root=? AND candidate=? AND material_version=?')
        .get(root, candidate, version);
    } finally { if (current !== db) current.close(); }
  }
  function record(key, binding, status, proof, transition) {
    const current = open(true);
    if (!current) return false;
    const evidence = JSON.stringify(proof);
    current.exec('BEGIN IMMEDIATE');
    try {
      const changed = transition(current, evidence);
      if (changed) current.prepare('INSERT INTO distillation_events VALUES (?,?,?,?,?,?,?)')
        .run(...key, status, JSON.stringify(binding), evidence, Date.now());
      current.exec('COMMIT');
      return changed;
    } catch (error) {
      current.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    governedFeatures(root) {
      const current = open(false);
      if (!current) return [];
      try {
        return current.prepare('SELECT DISTINCT candidate FROM distillation WHERE root=?')
          .all(realpathSync(root)).map(row => row.candidate.slice('area:'.length));
      } finally { if (current !== db) current.close(); }
    },
    async review({ root, binding, action, evidence } = {}) {
      try {
        if (typeof binding?.candidate !== 'string' || !binding.candidate.startsWith('area:')
          || !sha(binding.materialVersion) || !sha(binding.artifact?.sha256)) return { status: 'invalid' };
        root = realpathSync(root);
        const key = [root, binding.candidate, binding.materialVersion];
        const bindingHash = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
        const previous = lookup(...key);
        if (previous?.status === 'paused') return { status: 'paused' };
        const priorApproval = previous?.status === 'approved' && previous.binding_sha === bindingHash;
        const runtime = options.getDistillationVerifier?.();
        if (action === 'challenge') {
          if (!priorApproval) return { status: 'pending' };
          const proof = await runtime?.verifyCounterexample?.({ binding, taskId: evidence?.taskId });
          if (['verifier_disagreement', 'needs_review'].includes(proof?.status)) {
            return { status: proof.status, reason: proof.reason };
          }
          if (proof?.status !== 'counterexample' || proof.selected !== 'fail' || proof.independent !== 'fail'
            || proof.attribution?.status !== 'confirmed') return { status: 'unavailable', reason: proof?.reason };
          const written = record(key, binding, 'paused', proof, (db, evidence) => db.prepare(`UPDATE distillation SET status='paused', evidence_json=?
            WHERE root=? AND candidate=? AND material_version=? AND binding_sha=? AND status='approved'`)
            .run(evidence, ...key, bindingHash).changes);
          return { status: written ? 'paused' : 'unavailable' };
        }
        if (action !== 'publish' && action !== 'reuse') return { status: 'invalid' };
        if (action === 'reuse' && !priorApproval) return { status: 'pending' };
        const verified = await runtime?.verifyArtifacts?.({ root, binding });
        if (verified?.status !== 'match') return { status: 'unavailable', reason: verified?.reason };
        if (priorApproval) {
          const current = lookup(...key);
          return { status: current?.binding_sha === bindingHash ? current.status : 'pending' };
        }
        if (evidence?.candidate !== binding.candidate || evidence?.materialVersion !== binding.materialVersion
          || evidence?.artifactSha256 !== binding.artifact.sha256) return { status: 'pending', reason: 'exploration_version_unbound' };
        const acceptance = await runtime?.verifyAcceptance?.({ binding, taskId: evidence.validationTaskId });
        if (acceptance?.status !== 'verified' || acceptance.selected !== 'pass' || acceptance.independent !== 'pass') {
          return { status: 'pending', reason: acceptance?.reason ?? 'acceptance_unverified' };
        }
        if (Object.hasOwn(evidence, 'hypotheses') || Object.hasOwn(evidence, 'cases')) {
          return { status: 'pending', reason: 'exploration_caller_cases_unsupported' };
        }
        const { explorationId } = evidence;
        if (!validExplorationId(explorationId)) return { status: 'pending', reason: 'exploration_id_required' };
        const exploration = await runtime?.verifyExploration?.({ binding, explorationId, acceptance });
        if (exploration?.status !== 'verified') {
          return { status: 'pending', reason: exploration?.reason ?? 'exploration_unverified' };
        }
        if (exploration.explorationId !== explorationId || !sha(exploration.planSha256)
          || !Array.isArray(exploration.hypotheses) || !Array.isArray(exploration.cases)
          || !Array.isArray(exploration.evidence)) return { status: 'pending', reason: 'exploration_unverified' };
        const report = await options.getDistillationReview?.()?.review?.({
          hypotheses: exploration.hypotheses, cases: exploration.cases,
        });
        if (report?.status !== 'candidate_supported') return { status: 'pending', reason: report?.reason };
        const explorationEvidence = { basis: 'host_plan_runtime_verified', explorationId,
          planSha256: exploration.planSha256, cases: exploration.evidence };
        const updated = record(key, binding, 'approved', { acceptance, exploration: report, explorationEvidence }, (db, evidence) =>
          db.prepare(`INSERT INTO distillation VALUES (?,?,?,?,?, 'approved', ?)
          ON CONFLICT(root,candidate,material_version) DO UPDATE SET
          artifact_sha=excluded.artifact_sha,binding_sha=excluded.binding_sha,evidence_json=excluded.evidence_json
          WHERE distillation.status='approved'`)
          .run(...key, binding.artifact.sha256, bindingHash, evidence).changes);
        return { status: updated ? 'approved' : 'paused' };
      } catch {
        return { status: 'unavailable' };
      }
    },
    close() { closed = true; db?.close(); db = undefined; },
  };
}
