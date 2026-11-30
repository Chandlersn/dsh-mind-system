/**
 * Bounded, append-only SAG activity ledger.
 *
 * The live flow keeps SAG edges in memory for the panel animation, which is
 * enough to watch a step but expires and cannot answer "did this ever run".
 * Architecture-edge verdicts need a persistent observation, so the same two
 * moments are recorded here: dispatch, its outcome, and the recall join when a
 * body actually entered the message.
 *
 * Rows are declared observations, not authentication: they record that this
 * plugin dispatched a search, not who authorised it or whether a human adopted
 * the result.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_BYTES = 64 * 1024;
const MAX_ROWS = 200;
const KINDS = new Set(['dispatch', 'result', 'recall_join']);
const OUTCOMES = new Set(['success', 'failed', 'timeout', 'cancelled', 'unknown']);
const SOURCES = new Set(['automatic', 'explicit']);

export function sagActivityPath(dshHome) {
  return join(dshHome, 'storages', 'sag-activity.jsonl');
}

function valid(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (!KINDS.has(row.kind) || !SOURCES.has(row.source)) return false;
  if (typeof row.t !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(row.t)) return false;
  if (row.kind !== 'recall_join' && !OUTCOMES.has(row.outcome)) return false;
  if (row.kind !== 'dispatch' && row.outcome === undefined) return false;
  return true;
}

/** Append one observation. A full ledger is rotated once, never rewritten in place. */
export function recordSagActivity(dshHome, row) {
  if (typeof dshHome !== 'string' || !dshHome.trim()) return false;
  if (!valid(row)) return false;
  const file = sagActivityPath(dshHome);
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_BYTES) {
      try { renameSync(file, `${file}.1`); } catch { /* Rotation is best effort. */ }
    }
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return true;
  } catch { return false; }
}

/**
 * Read the bounded tail. A malformed line is skipped rather than failing the
 * whole read, but the count of skipped lines is reported so a corrupt ledger
 * cannot look like a quiet one.
 */
export function readSagActivity(dshHome, { limit = MAX_ROWS } = {}) {
  const file = sagActivityPath(dshHome);
  if (!existsSync(file)) return { status: 'missing', rows: [], skipped: 0 };
  try {
    const text = readFileSync(file, 'utf8');
    const rows = [];
    let skipped = 0;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed);
        if (!valid(row)) { skipped += 1; continue; }
        rows.push(row);
      } catch { skipped += 1; }
    }
    return { status: 'available', rows: rows.slice(-limit), skipped };
  } catch { return { status: 'unavailable', rows: [], skipped: 0 }; }
}

/**
 * Reduce the ledger to the facts the architecture graph reports. "recent" is
 * bounded by row count, not by wall-clock, so a stale ledger says so instead of
 * claiming current activity.
 */
export function summarizeSagActivity(dshHome, { now = Date.now(), windowMs = 24 * 3600 * 1000 } = {}) {
  const read = readSagActivity(dshHome);
  if (read.status !== 'available') return { status: read.status, explicit: 0, automatic: 0, joined: 0, latestAt: null, recent: 0 };
  // A dispatch is one search. A result row describes that same search, so counting
  // every row would report two searches for one call.
  let explicit = 0, automatic = 0, joined = 0, latestAt = null, recent = 0;
  for (const row of read.rows) {
    if (row.kind === 'dispatch') { if (row.source === 'explicit') explicit += 1; else automatic += 1; }
    if (row.kind === 'recall_join') joined += 1;
    if (row.kind === 'result' && (latestAt === null || row.t > latestAt)) latestAt = row.t;
    const at = Date.parse(row.t);
    if (Number.isFinite(at) && now - at <= windowMs) recent += 1;
  }
  return { status: 'available', explicit, automatic, joined, latestAt, recent, rows: read.rows.length, skipped: read.skipped };
}

/** Test-only helper: replace the ledger with an exact set of rows. */
export function writeSagActivityForTest(dshHome, rows) {
  const file = sagActivityPath(dshHome);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  return file;
}
