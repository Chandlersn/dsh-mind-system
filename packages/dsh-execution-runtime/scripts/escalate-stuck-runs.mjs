/**
 * Maintenance: move runs out of `reconciling` that cannot be reconciled.
 *
 * `reconciling` means "the effect is unknown"; the only legitimate exit is a decision.
 * When authenticated per-attempt evidence is unavailable, that decision belongs to a
 * human, so the run goes to `waiting_human` WITH its unresolved attempt intact and an
 * event recording why. This never claims the effect was determined.
 *
 * Run with --dry-run first: it prints the plan without writing.
 */
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const dryRun = process.argv.includes('--dry-run');
const { RuntimeStore } = await import(pathToFileURL(join(import.meta.dirname, '..', 'src', 'store.js')).href);

const dbPath = 'D:/dsh/.execution-runtime/runtime.sqlite';
const inspect = new DatabaseSync(dbPath, { readOnly: true });
const stuck = inspect.prepare("select task_id, reason, version from runs where status = 'reconciling'").all();
inspect.close();

if (!stuck.length) { console.log(JSON.stringify({ status: 'nothing_to_do', runs: [] })); process.exit(0); }

const store = new RuntimeStore(dbPath);
const results = [];
try {
  for (const row of stuck) {
    // The reason carries what blocked reconciliation, so a human sees why it stopped.
    const reason = `unreconcilable:${row.reason ?? 'unknown'}`;
    if (dryRun) { results.push({ taskId: row.task_id, wouldEscalateTo: 'waiting_human', reason }); continue; }
    try {
      const run = store.escalateUnreconcilable(row.task_id, { expectedVersion: row.version, reason });
      results.push({ taskId: row.task_id, status: run.status, reason: run.reason });
    } catch (error) {
      results.push({ taskId: row.task_id, error: error?.code ?? String(error?.message ?? error) });
    }
  }
} finally { store.close(); }

console.log(JSON.stringify({ dryRun, results }, null, 2));
const failed = results.filter((item) => item.error);
if (failed.length) process.exitCode = 1;
