import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PATTERN_EVIDENCE_THRESHOLD as sourceThreshold } from '../../dsh-execution-runtime/src/repair-patterns.js';
import { PATTERN_EVIDENCE_THRESHOLD as bundledThreshold } from '../runtime/src/repair-patterns.js';

test('the v1.1 repair candidate threshold matches the plan and combined package', () => {
  const plan = readFileSync(new URL('../../../docs/DUAL-LOOP-INTEGRATION-PLAN.md', import.meta.url), 'utf8');
  const declarations = [...plan.matchAll(/^- v1\.1 的修复候选需至少 (\d+) 个独立已结算任务，成功率 ≥ (\d+(?:\.\d+)?)。以 `PATTERN_EVIDENCE_THRESHOLD` 为准，本文数值由漂移守卫校验。\r?$/gm)];
  assert.equal(declarations.length, 1, 'The plan must declare one machine-readable v1.1 repair candidate threshold.');
  const [[, minRuns, minSuccessRate]] = declarations;
  const documented = { minRuns: Number(minRuns), minSuccessRate: Number(minSuccessRate) };
  assert.deepEqual(sourceThreshold, documented, 'Source threshold differs from the v1.1 plan.');
  assert.deepEqual(bundledThreshold, sourceThreshold, 'Combined package threshold differs from the source.');
});
