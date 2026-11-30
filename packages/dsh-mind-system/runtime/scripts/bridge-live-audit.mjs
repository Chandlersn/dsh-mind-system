/**
 * End-to-end check of the bridge recheck against the LIVE runtime entrypoints.
 *
 * This is the gap the unit tests cannot cover: a unit test injects a frozen
 * attempt, while a real run has to reach a frozen decision or a failed attempt
 * on its own. Prints one JSON verdict per case so the result is falsifiable.
 */
import { DatabaseSync } from 'node:sqlite';

const runtimeDb = 'D:/dsh/.execution-runtime/runtime.sqlite';
const taskId = process.argv[2];
if (!taskId) {
  console.error('usage: node bridge-live-audit.mjs <taskId>');
  process.exit(2);
}
const db = new DatabaseSync(runtimeDb, { readOnly: true });
const run = db.prepare('select task_id, status, reason from runs where task_id = ?').get(taskId);
const cases = db.prepare('select case_ref, trigger from meta_cases where task_id = ?').all(taskId);
const checks = [];
for (const item of cases) {
  for (const row of db.prepare('select ordinal, check_json from meta_checks where case_ref = ? order by ordinal').all(item.case_ref)) {
    const parsed = JSON.parse(row.check_json);
    checks.push({ ordinal: row.ordinal, action: parsed.action ?? parsed.route,
      bridge: parsed.bridge_check ?? null, from: parsed.from_axis ?? null, to: parsed.to_axis ?? null });
  }
}
// The valves ledger is the second, independent record of the same verdict.
let ledger = null;
try {
  const rows = (await import('node:fs')).readFileSync('C:/Users/lyq/.dsh/storages/mind-valves.jsonl', 'utf8')
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  ledger = rows.filter((row) => row.bridge_check && row.taskId === taskId)
    .map((row) => ({ result: row.bridge_check.result, trigger: row.bridge_check.trigger_reason, checkId: row.checkId ?? null }));
} catch { ledger = 'unavailable'; }
console.log(JSON.stringify({ taskId, run, cases, checks, ledger }, null, 2));
