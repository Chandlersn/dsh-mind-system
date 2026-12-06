import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, normalize } from 'node:path';
import { validateRepairAction } from './analyzer.js';
import { mainlineBuildEvidence } from './mainline-build-evidence.js';
import { buildRecipeFromSpec, recipeIdentity } from './recipe-factory.js';
import { assessDistillationOutput } from './distillation-verifier.js';
import { RuntimeContractError, jsonSnapshot, requireString, validateAcceptanceContract, validateBudget, validateCandidate, validateTask, validateTaskProvenance, validateVerification } from './contracts.js';

const error = (code, message) => new RuntimeContractError(code, message);
const sha256 = (raw) => createHash('sha256').update(raw, 'utf8').digest('hex');
const EVIDENCE_LIMIT = 4 * 1024 * 1024;
const READ_LIMIT = 32 * 1024;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

export function validateBindingPage(limit, cursor) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw error('invalid_snapshot_limit', 'Pagination requires an explicit integer limit from 1 to 100.');
  if (typeof cursor !== 'string' || cursor.length > 64) throw error('invalid_binding_cursor', 'Invalid binding cursor.');
  if (cursor === '') return null;
  const match = /^v1:(0|-?[1-9][0-9]*):(0|-?[1-9][0-9]*)$/.exec(cursor);
  if (!match) throw error('invalid_binding_cursor', 'Invalid binding cursor.');
  const high = BigInt(match[1]);
  const after = BigInt(match[2]);
  if (high < INT64_MIN || high >= INT64_MAX || after < INT64_MIN || after > high) throw error('invalid_binding_cursor', 'Invalid binding cursor.');
  return { high, after };
}

// Never let node:sqlite decode identity-bearing TEXT: embedded NUL truncates its result.
const boundedText = (column, alias, limit) => `typeof(${column}) AS ${alias}_type,
  CASE WHEN typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) <= ${limit}
  THEN CAST(${column} AS BLOB) END AS ${alias}`;
function decodeBoundedText(row, name) {
  if (row[`${name}_type`] !== 'text' || !row[name]) throw new Error('Invalid stored text');
  const bytes = row[name];
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0') || !Buffer.from(text, 'utf8').equals(Buffer.from(bytes))) throw new Error('Invalid stored text');
  return text;
}

function addRecipeOutcome(groups, outcome) {
  const { recipeId, recipeVersion, origin, status } = outcome;
  const key = JSON.stringify([recipeId, recipeVersion]);
  if (!groups.has(key)) groups.set(key, { recipeId, recipeVersion, origins: {} });
  const group = groups.get(key);
  const source = origin.kind === 'declared' ? origin.value : 'unknown';
  group.origins[source] ??= {};
  group.origins[source][status] = (group.origins[source][status] ?? 0) + 1;
}

function checkpointFromRow(row) {
  return { checkpointId: row.checkpoint_id, stepIndex: row.step_index, attemptFloor: row.attempt_floor,
    state: JSON.parse(row.state_json), environment: JSON.parse(row.environment_json),
    evidenceRef: row.evidence_ref, createdAt: row.created_at };
}

// Inspect descriptors to avoid silently dropping JSON data or executing getters.
function storageSnapshot(value, visiting = new Set(), depth = 0) {
  if (depth > 100) throw error('invalid_json', 'JSON nesting exceeds the storage limit.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string' && value.isWellFormed()) return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
    && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
  if (typeof value !== 'object' || value === null || visiting.has(value)) {
    throw error('invalid_json', 'Evidence must be lossless JSON.');
  }
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) {
    throw error('invalid_json', 'Evidence must contain plain JSON objects.');
  }
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw error('invalid_json', 'JSON arrays must be dense.');
  visiting.add(value);
  const result = array ? [] : Object.create(null);
  for (const key of keys) {
    if (array && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !key.isWellFormed() || !descriptor.enumerable
      || !Object.hasOwn(descriptor, 'value')
      || (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
      throw error('invalid_json', 'JSON properties must be enumerable data properties.');
    }
    result[key] = storageSnapshot(descriptor.value, visiting, depth + 1);
  }
  visiting.delete(value);
  return result;
}

export function validateAuthoritySnapshot(input) {
  const value = storageSnapshot(input);
  const invalid = () => { throw error('invalid_authority_snapshot', 'Invalid native authority snapshot.'); };
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).length !== 4 || !['schemaVersion', 'scopeRef', 'workspaceRoot', 'allowedTools'].every((key) => Object.hasOwn(value, key))
    || value.schemaVersion !== 1) invalid();
  const validText = (s, max) => typeof s === 'string' && s.trim() === s && s.length > 0
    && Buffer.byteLength(s) <= max && s.isWellFormed() && !s.includes('\0');
  if (!validText(value.scopeRef, 1024) || !validText(value.workspaceRoot, 4096)
    || !isAbsolute(value.workspaceRoot) || normalize(value.workspaceRoot) !== value.workspaceRoot
    || !Array.isArray(value.allowedTools) || value.allowedTools.length < 1 || value.allowedTools.length > 128
    || value.allowedTools.some((name) => !validText(name, 256))
    || new Set(value.allowedTools).size !== value.allowedTools.length) invalid();
  return { schemaVersion: 1, scopeRef: value.scopeRef, workspaceRoot: value.workspaceRoot, allowedTools: [...value.allowedTools] };
}

export function validateNativeContextBinding(input) {
  const value = storageSnapshot(input);
  const fail = () => { throw error('invalid_native_context_binding', 'Invalid native context binding.'); };
  const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object)
    && Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
  const text = value => typeof value === 'string' && value.trim().length > 0 && value.trim().toLowerCase() !== 'unknown'
    && value.length <= 256 && value.isWellFormed() && !value.includes('\0');
  if (!exact(value, ['nativeRef', 'registrationVersion', 'context']) || !text(value.nativeRef)
    || typeof value.registrationVersion !== 'string' || !/^[a-f0-9]{64}$/.test(value.registrationVersion)
    || !exact(value.context, ['original_problem', 'context', 'reference_frame', 'premises'])
    || !text(value.context.original_problem) || !text(value.context.context) || !text(value.context.reference_frame)
    || !Array.isArray(value.context.premises) || value.context.premises.length < 1 || value.context.premises.length > 64
    || !value.context.premises.every(text) || Buffer.byteLength(JSON.stringify(value.context)) > 32768) fail();
  return JSON.parse(JSON.stringify(value));
}

/**
 * Column list for `repairs`, shared by the initial schema and the in-place rebuild below.
 * Keeping one source means adding a permitted CHECK value can never desynchronize the two, which is
 * what previously forced hand-written `'observed'`-style string probes of the stored DDL.
 */
const REPAIRS_COLUMNS = `
        repair_id TEXT PRIMARY KEY NOT NULL,
        analysis_id TEXT NOT NULL UNIQUE REFERENCES analyses(analysis_id),
        task_id TEXT NOT NULL REFERENCES runs(task_id), signature TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('retry_with', 'gather_evidence', 'abort', 'rollback_to')),
        status TEXT NOT NULL CHECK(status IN ('reserved', 'settled', 'blocked', 'unknown', 'observed', 'restored')),
        candidate_json TEXT, attempt_id TEXT UNIQUE REFERENCES attempts(attempt_id),
        attempt_floor INTEGER NOT NULL, outcome_json TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL`;

/** Executed transactional store: budgets, leases/fencing, events, evidence, repair and recovery state. */
export class RuntimeStore {
  #db;
  #now;

  /** Identify the SQLite-reported main database path without exposing it. */
  getStoreIdentity() {
    try {
      const rows = this.#db.prepare('PRAGMA database_list').all();
      const file = rows.find((row) => row.name === 'main')?.file;
      if (file === '') return { status: 'unavailable', reason: 'in_memory' };
      if (typeof file !== 'string' || !isAbsolute(file) || Buffer.byteLength(file, 'utf8') > 4096) {
        return { status: 'unavailable', reason: 'sqlite_path_unavailable' };
      }
      return { status: 'available', identity: sha256(`sqlite-main-path-v1\0${file}`),
        provenance: 'sqlite_database_list_main_path_sha256', pathSemantics: 'sqlite_reported_path_not_file_identity' };
    } catch {
      return { status: 'unavailable', reason: 'sqlite_identity_read_failed' };
    }
  }

  constructor(filename, { now = Date.now } = {}) {
    this.#now = now;
    this.#db = new DatabaseSync(filename);
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS runs (
        task_id TEXT PRIMARY KEY, task_json TEXT NOT NULL,
        status TEXT NOT NULL, version INTEGER NOT NULL,
        attempts_used INTEGER NOT NULL DEFAULT 0,
        tool_calls_used INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        fence INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT, owner_expires_at INTEGER, environment_json TEXT,
        recovery_reads_used INTEGER NOT NULL DEFAULT 0,
        compensations_used INTEGER NOT NULL DEFAULT 0,
        recovery_started_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS recipe_run_bindings (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(task_id),
        recipe_id TEXT NOT NULL, recipe_version TEXT NOT NULL, identity_json TEXT NOT NULL,
        origin_json TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS recipe_run_bindings_no_update BEFORE UPDATE ON recipe_run_bindings
        BEGIN SELECT RAISE(ABORT, 'Recipe run bindings are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS recipe_run_bindings_no_delete BEFORE DELETE ON recipe_run_bindings
        BEGIN SELECT RAISE(ABORT, 'Recipe run bindings are immutable'); END;
      CREATE TABLE IF NOT EXISTS native_context_bindings (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(task_id),
        native_ref TEXT NOT NULL, registration_version TEXT NOT NULL, context_json TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS native_context_bindings_no_update BEFORE UPDATE ON native_context_bindings
        BEGIN SELECT RAISE(ABORT, 'Native context bindings are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS native_context_bindings_no_delete BEFORE DELETE ON native_context_bindings
        BEGIN SELECT RAISE(ABORT, 'Native context bindings are immutable'); END;
      CREATE TABLE IF NOT EXISTS consumed_context_observations (
        event_id TEXT PRIMARY KEY NOT NULL REFERENCES events(event_id), task_id TEXT NOT NULL REFERENCES runs(task_id),
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id), run_version INTEGER NOT NULL,
        pattern_id TEXT NOT NULL, pattern_version TEXT NOT NULL, registration_version TEXT NOT NULL,
        task_json TEXT NOT NULL, observation_json TEXT NOT NULL, observation_sha256 TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS consumed_context_observations_no_update BEFORE UPDATE ON consumed_context_observations
        BEGIN SELECT RAISE(ABORT, 'Consumed observations are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS consumed_context_observations_no_delete BEFORE DELETE ON consumed_context_observations
        BEGIN SELECT RAISE(ABORT, 'Consumed observations are immutable'); END;
      CREATE TABLE IF NOT EXISTS mainline_context_history (
        event_id TEXT PRIMARY KEY NOT NULL REFERENCES events(event_id), task_id TEXT NOT NULL REFERENCES runs(task_id),
        prior_version INTEGER NOT NULL, identity_json TEXT NOT NULL, identity_sha256 TEXT NOT NULL,
        prior_state_json TEXT NOT NULL, task_json TEXT NOT NULL, observation_sha256 TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS mainline_context_history_no_update BEFORE UPDATE ON mainline_context_history
        BEGIN SELECT RAISE(ABORT, 'Mainline context history is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS mainline_context_history_no_delete BEFORE DELETE ON mainline_context_history
        BEGIN SELECT RAISE(ABORT, 'Mainline context history is immutable'); END;
      CREATE TABLE IF NOT EXISTS acceptance_bindings (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(task_id),
        native_ref TEXT NOT NULL, contract_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL REFERENCES runs(task_id),
        candidate_json TEXT NOT NULL, status TEXT NOT NULL,
        outcome_json TEXT, verification_json TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL REFERENCES runs(task_id), attempt_id TEXT,
        kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_metadata (
        key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_outbox (
        event_id TEXT PRIMARY KEY NOT NULL REFERENCES events(event_id),
        payload_json TEXT NOT NULL CHECK(length(CAST(payload_json AS BLOB)) <= 1024),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        acknowledged_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS event_outbox_pending ON event_outbox(acknowledged_at, created_at, event_id);
      CREATE TABLE IF NOT EXISTS evidence (
        ref TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL REFERENCES runs(task_id),
        label TEXT NOT NULL, raw_json TEXT NOT NULL, sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL CHECK(bytes >= 0 AND bytes <= 4194304), created_at INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS evidence_no_update BEFORE UPDATE ON evidence
        BEGIN SELECT RAISE(ABORT, 'Runtime evidence is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS evidence_no_delete BEFORE DELETE ON evidence
        BEGIN SELECT RAISE(ABORT, 'Runtime evidence is immutable'); END;
      CREATE TABLE IF NOT EXISTS analyses (
        analysis_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL REFERENCES runs(task_id),
        status TEXT NOT NULL CHECK(status IN ('pending', 'proposed', 'analysis_parse_failed',
          'analysis_timeout', 'analysis_cancelled', 'analysis_failed', 'analysis_package_failed')),
        evidence_refs_json TEXT NOT NULL DEFAULT '[]', result_json TEXT,
        reads_used INTEGER NOT NULL DEFAULT 0 CHECK(reads_used BETWEEN 0 AND 2),
        bytes_read INTEGER NOT NULL DEFAULT 0 CHECK(bytes_read BETWEEN 0 AND 32768),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta_cases (
        case_ref TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL REFERENCES runs(task_id),
        freeze_id TEXT NOT NULL UNIQUE REFERENCES events(event_id), trigger TEXT NOT NULL,
        analysis_id TEXT UNIQUE REFERENCES analyses(analysis_id), pattern_json TEXT
      );
      CREATE TABLE IF NOT EXISTS meta_checks (
        check_id TEXT PRIMARY KEY NOT NULL, case_ref TEXT NOT NULL REFERENCES meta_cases(case_ref),
        ordinal INTEGER NOT NULL CHECK(ordinal IN (0,1)), check_json TEXT NOT NULL,
        UNIQUE(case_ref, ordinal)
      );
      CREATE INDEX IF NOT EXISTS events_freeze_lookup ON events(task_id, kind, sequence);
      CREATE TABLE IF NOT EXISTS repairs (
        ${REPAIRS_COLUMNS}
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        checkpoint_id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL REFERENCES runs(task_id),
        step_index INTEGER NOT NULL, attempt_floor INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL, environment_json TEXT NOT NULL,
        evidence_ref TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS repair_failures (
        task_id TEXT NOT NULL REFERENCES runs(task_id), signature TEXT NOT NULL,
        failures INTEGER NOT NULL CHECK(failures >= 0), PRIMARY KEY(task_id, signature)
      );
      CREATE TABLE IF NOT EXISTS compensations (
        compensation_id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL REFERENCES runs(task_id),
        source_attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
        status TEXT NOT NULL CHECK(status IN ('completed', 'unverified', 'diverged', 'unsupported')),
        plan_json TEXT NOT NULL, evidence_ref TEXT, created_at INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS analyses_result_immutable BEFORE UPDATE ON analyses
        WHEN OLD.result_json IS NOT NULL AND
          (NEW.result_json IS NOT OLD.result_json OR NEW.status IS NOT OLD.status)
        BEGIN SELECT RAISE(ABORT, 'Runtime analysis results are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'Runtime events are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'Runtime events are immutable'); END;
    `);
    const columns = new Set(this.#db.prepare('PRAGMA table_info(runs)').all().map((column) => column.name));
    for (const [name, declaration] of Object.entries({
      state_json: "TEXT NOT NULL DEFAULT '{}'", reason: 'TEXT',
      io_operations_used: 'INTEGER NOT NULL DEFAULT 0',
      decision_requests_used: 'INTEGER NOT NULL DEFAULT 0',
      analysis_calls_used: 'INTEGER NOT NULL DEFAULT 0',
      fence: 'INTEGER NOT NULL DEFAULT 0',
      owner_id: 'TEXT',
      owner_expires_at: 'INTEGER',
      environment_json: 'TEXT',
      recovery_reads_used: 'INTEGER NOT NULL DEFAULT 0',
      compensations_used: 'INTEGER NOT NULL DEFAULT 0',
      recovery_started_at: 'INTEGER',
    })) {
      if (!columns.has(name)) this.#db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${declaration}`);
    }
    this.#transaction(() => {
      const bindingColumns = this.#db.prepare('PRAGMA table_info(acceptance_bindings)').all();
      if (!bindingColumns.some((column) => column.name === 'authority_json')) {
        this.#db.exec('ALTER TABLE acceptance_bindings ADD COLUMN authority_json TEXT');
      }
      const analysisColumns = this.#db.prepare('PRAGMA table_info(analyses)').all();
      if (!analysisColumns.some((column) => column.name === 'consumed_at')) {
        this.#db.exec('ALTER TABLE analyses ADD COLUMN consumed_at INTEGER');
      }
      this.#db.exec(`DROP INDEX IF EXISTS analyses_one_unresolved;
        CREATE UNIQUE INDEX analyses_one_unresolved ON analyses(task_id)
          WHERE status IN ('pending', 'proposed') AND consumed_at IS NULL`);
      // An older database can carry a narrower CHECK on repairs.kind/status. Comparing the stored DDL
      // against REPAIRS_COLUMNS (whitespace-insensitive, `IF NOT EXISTS` normalized away) means widening
      // either CHECK list activates this rebuild on its own; a substring probe had to be hand-edited each
      // time and would silently leave an old file rejecting the new value. The comparison must also be
      // idempotent: SQLite keeps the original statement text, so without normalizing the prefix every
      // reopen would rebuild the table and destroy table-bound triggers.
      const repairsRow = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'repairs'").get();
      const normalize = (sql) => sql.replace(/\s+/g, ' ').replace(/^CREATE TABLE IF NOT EXISTS /, 'CREATE TABLE ').trim();
      const wanted = normalize(`CREATE TABLE repairs (${REPAIRS_COLUMNS})`);
      if (repairsRow?.sql && normalize(repairsRow.sql) !== wanted) {
        this.#db.exec(`ALTER TABLE repairs RENAME TO repairs_legacy;
          CREATE TABLE repairs (${REPAIRS_COLUMNS});
          INSERT INTO repairs SELECT * FROM repairs_legacy;
          DROP TABLE repairs_legacy;`);
      }
    });
  }

  close() { this.#db.close(); }

  /** Stable identity for this database; concurrent initializers converge on the stored value. */
  getProducerId() {
    this.#db.prepare("INSERT OR IGNORE INTO runtime_metadata (key, value) VALUES ('producer_id', ?)").run(randomUUID());
    return this.#db.prepare("SELECT value FROM runtime_metadata WHERE key = 'producer_id'").get().value;
  }

  /**
   * Run a scoped operation against the underlying database handle.
   *
   * Exposes the handle to one callback instead of returning it, so an extension (the recipe library) can
   * keep its tables in this same file 鈥?one database, one lifecycle 鈥?without any caller holding a handle
   * that outlives the store or bypasses its invariants.
   */
  withDatabase(operation) {
    if (typeof operation !== 'function') {
      throw error('invalid_state', 'withDatabase needs a callback.');
    }
    return operation(this.#db);
  }

  #transaction(operation) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.#db.exec('COMMIT');
      return result;
    } catch (failure) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw failure;
    }
  }

  #event(taskId, attemptId, kind, payload, eventId = randomUUID(), createdAt = this.#now()) {
    this.#db.prepare(`INSERT INTO events
      (event_id, task_id, attempt_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(eventId, taskId, attemptId, kind, JSON.stringify(jsonSnapshot(payload)), createdAt);
    return eventId;
  }

  /** Inspect pending records; this does not claim or send them. */
  listPendingOutbox({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw error('invalid_outbox', 'Outbox limit must be an integer from 1 to 100.');
    }
    return this.#db.prepare(`SELECT o.event_id, o.attempts, o.created_at, e.kind, e.task_id, e.attempt_id,
      e.payload_json AS event_payload FROM event_outbox o JOIN events e ON e.event_id = o.event_id
      WHERE o.acknowledged_at IS NULL ORDER BY o.attempts, o.created_at, o.event_id LIMIT ?`).all(limit)
      .map((row) => ({ eventId: row.event_id, kind: row.kind,
        payload: { ...JSON.parse(row.event_payload), taskId: row.task_id,
          ...(row.attempt_id === null ? {} : { attemptId: row.attempt_id }) },
        attempts: row.attempts, createdAt: row.created_at }));
  }

  /** Compare the observed attempt count before recording a retry or acknowledgement. */
  retryOutbox(eventId, { expectedAttempts } = {}) {
    return this.#updateOutbox(eventId, expectedAttempts, false);
  }

  acknowledgeOutbox(eventId, { expectedAttempts } = {}) {
    return this.#updateOutbox(eventId, expectedAttempts, true);
  }

  #updateOutbox(eventId, expectedAttempts, acknowledge) {
    requireString(eventId, 'eventId');
    if (!Number.isSafeInteger(expectedAttempts) || expectedAttempts < 0 || expectedAttempts >= Number.MAX_SAFE_INTEGER) {
      throw error('invalid_outbox', 'A bounded observed attempt count is required.');
    }
    const result = acknowledge
      ? this.#db.prepare('UPDATE event_outbox SET acknowledged_at = ? WHERE event_id = ? AND attempts = ? AND acknowledged_at IS NULL')
        .run(this.#now(), eventId, expectedAttempts)
      : this.#db.prepare('UPDATE event_outbox SET attempts = attempts + 1 WHERE event_id = ? AND attempts = ? AND acknowledged_at IS NULL')
        .run(eventId, expectedAttempts);
    return result.changes === 1;
  }

  #row(taskId) {
    const row = this.#db.prepare('SELECT * FROM runs WHERE task_id = ?').get(taskId);
    if (!row) throw error('run_not_found', 'The requested run does not exist.');
    return row;
  }

  #version(row, expectedVersion) {
    if (!Number.isSafeInteger(expectedVersion) || row.version !== expectedVersion) {
      throw error('stale_run', 'The run changed; reload before issuing a new operation.');
    }
  }

  /** Bindings are supplied only by trusted host callers; this store is not a trust boundary. */
  createRun(input, { acceptanceBinding, nativeContextBinding, recipeBinding, distillationGoal, mainlineBuild = false, implementationSha256 } = {}) {
    const nativeContext = nativeContextBinding === undefined ? undefined : validateNativeContextBinding(nativeContextBinding);
    let binding;
    if (acceptanceBinding !== undefined) {
      const value = storageSnapshot(acceptanceBinding);
      if (!value || Array.isArray(value) || typeof value !== 'object'
        || ![2, 3].includes(Object.keys(value).length) || !Object.hasOwn(value, 'nativeRef') || !Object.hasOwn(value, 'contract')
        || Object.keys(value).some((key) => !['nativeRef', 'contract', 'authority'].includes(key))) {
        throw error('invalid_acceptance_binding', 'A native reference and acceptance contract are required.');
      }
      requireString(value.nativeRef, 'nativeRef');
      if (!value.nativeRef.isWellFormed() || value.nativeRef.includes('\0')) throw error('invalid_acceptance_binding', 'Invalid native reference.');
      binding = { nativeRef: value.nativeRef, contract: validateAcceptanceContract(value.contract),
        authority: value.authority === undefined || value.authority === null ? null : validateAuthoritySnapshot(value.authority) };
    }
    const task = validateTask(input);
    if (nativeContext && (nativeContext.nativeRef !== task.taskId || recipeBinding !== undefined || mainlineBuild)) {
      throw error('invalid_native_context_binding', 'Native context must belong to the registered task.');
    }
    const now = this.#now();
    if (task.deadlineAt <= now) throw error('budget_exceeded', 'The task deadline has already elapsed.');
    return this.#transaction(() => {
      if (recipeBinding !== undefined) {
        try {
          const { recipeId, version, identity } = recipeBinding;
          if (recipeId !== task.recipeId || version !== task.recipeVersion || typeof identity !== 'string') throw new Error();
          const key = `${recipeId}:${version}`;
          if (!key.isWellFormed() || key.includes('\0')) throw new Error();
          const row = this.#db.prepare(`SELECT ${boundedText('recipe_key', 'recipe_key', 8193)},
            ${boundedText('spec_json', 'spec', 65536)}, ${boundedText('identity_json', 'identity', 65536)}
            FROM recipe_library WHERE recipe_key = ? AND CAST(recipe_key AS BLOB) = CAST(? AS BLOB)`).get(key, key);
          if (!row || decodeBoundedText(row, 'recipe_key') !== key || decodeBoundedText(row, 'identity') !== identity) throw new Error();
          const spec = JSON.parse(decodeBoundedText(row, 'spec'));
          const saved = JSON.parse(identity);
          const reconstructed = buildRecipeFromSpec(spec, { toolEffects: saved.toolEffects });
          if (reconstructed.id !== recipeId || reconstructed.version !== version || recipeIdentity(reconstructed) !== identity) throw new Error();
        } catch {
          throw error('recipe_identity_unverifiable', 'Generated recipe identity is unavailable or does not match the library.');
        }
      }
      this.#db.prepare(`INSERT INTO runs
        (task_id, task_json, status, version, created_at, updated_at) VALUES (?, ?, 'running', 0, ?, ?)`)
        .run(task.taskId, JSON.stringify(task), now, now);
      if (recipeBinding !== undefined) this.#db.prepare(`INSERT INTO recipe_run_bindings
        (task_id, recipe_id, recipe_version, identity_json, origin_json) VALUES (?, ?, ?, ?, ?)`)
        .run(task.taskId, recipeBinding.recipeId, recipeBinding.version, recipeBinding.identity,
          JSON.stringify(Object.hasOwn(task, 'origin') ? { kind: 'declared', value: task.origin } : { kind: 'unknown' }));
      this.#event(task.taskId, null, 'run_created', { task,
        ...(mainlineBuild === true ? { nativeMainlineBuild: true } : {}),
        ...(mainlineBuild === true && implementationSha256 != null ? { implementationSha256 } : {}),
        ...(distillationGoal === undefined ? {} : { distillationGoal }) });
      if (nativeContext) this.#db.prepare('INSERT INTO native_context_bindings (task_id, native_ref, registration_version, context_json) VALUES (?, ?, ?, ?)')
        .run(task.taskId, nativeContext.nativeRef, nativeContext.registrationVersion, JSON.stringify(nativeContext.context));
      if (binding) this.#db.prepare('INSERT INTO acceptance_bindings (task_id, native_ref, contract_json, authority_json) VALUES (?, ?, ?, ?)')
        .run(task.taskId, binding.nativeRef, JSON.stringify(binding.contract), binding.authority === null ? null : JSON.stringify(binding.authority));
      return this.getRun(task.taskId);
    });
  }

  getDistillationGoal(taskId) {
    const event = this.#db.prepare(`SELECT json_extract(payload_json, '$.distillationGoal') AS goal
      FROM events WHERE task_id = ? AND kind = 'run_created' ORDER BY sequence LIMIT 1`).get(taskId);
    return typeof event?.goal === 'string' ? JSON.parse(event.goal) : null;
  }

  getDistillationAssessment(taskId, attemptId) {
    const event = this.#db.prepare(`SELECT json_extract(payload_json, '$.independentAcceptance') AS assessment
      FROM events WHERE task_id = ? AND attempt_id = ? AND kind = 'outcome_recorded' ORDER BY sequence DESC LIMIT 1`)
      .get(taskId, attemptId);
    return typeof event?.assessment === 'string' ? JSON.parse(event.assessment) : null;
  }

  /** Report only future bindings and the current run state; origin is caller-declared. */
  getRecipeOutcome(taskId) {
    requireString(taskId, 'taskId');
    if (!taskId.isWellFormed() || taskId.includes('\0') || Buffer.byteLength(taskId) > 4096) {
      return { coverage: 'unavailable', independentGoalProof: false };
    }
    const hasLibrary = !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recipe_library'").get();
    const row = this.#db.prepare(`SELECT ${boundedText('r.task_id', 'run_id', 4096)},
      ${boundedText('r.task_json', 'task', 65536)}, ${boundedText('r.status', 'status', 4096)}, r.version,
      ${boundedText('b.task_id', 'binding_id', 4096)}, ${boundedText('b.recipe_id', 'recipe_id', 4096)},
      ${boundedText('b.recipe_version', 'recipe_version', 4096)}, ${boundedText('b.identity_json', 'identity', 65536)},
      ${boundedText('b.origin_json', 'origin', 4096)},
      ${hasLibrary ? `${boundedText('l.recipe_key', 'library_key', 8193)}, ${boundedText('l.identity_json', 'library_identity', 65536)}, ${boundedText('l.spec_json', 'spec', 65536)}` : "NULL AS library_key_type, NULL AS library_identity_type, NULL AS spec_type"}
      FROM runs r LEFT JOIN recipe_run_bindings b ON b.task_id = r.task_id
      ${hasLibrary ? "LEFT JOIN recipe_library l ON l.recipe_key = CASE WHEN length(CAST(b.recipe_id AS BLOB)) <= 4096 AND length(CAST(b.recipe_version AS BLOB)) <= 4096 THEN b.recipe_id || ':' || b.recipe_version END" : ''}
      WHERE r.task_id = ? AND CAST(r.task_id AS BLOB) = CAST(? AS BLOB)`).get(taskId, taskId);
    if (!row) throw error('run_not_found', 'The requested run does not exist.');
    try {
      if (decodeBoundedText(row, 'run_id') !== taskId) throw new Error();
      if (row.binding_id_type === 'null') return { coverage: 'unbound', independentGoalProof: false };
      if (decodeBoundedText(row, 'binding_id') !== taskId) throw new Error();
      const recipeId = decodeBoundedText(row, 'recipe_id');
      const recipeVersion = decodeBoundedText(row, 'recipe_version');
      if (decodeBoundedText(row, 'library_key') !== `${recipeId}:${recipeVersion}`) throw new Error();
      const identityRaw = decodeBoundedText(row, 'identity');
      const task = validateTask(JSON.parse(decodeBoundedText(row, 'task')));
      const origin = JSON.parse(decodeBoundedText(row, 'origin'));
      const expectedOrigin = Object.hasOwn(task, 'origin') ? { kind: 'declared', value: task.origin } : { kind: 'unknown' };
      const spec = JSON.parse(decodeBoundedText(row, 'spec'));
      const identity = JSON.parse(identityRaw);
      const status = decodeBoundedText(row, 'status');
      const recipe = buildRecipeFromSpec(spec, { toolEffects: identity.toolEffects });
      if (task.taskId !== taskId || task.recipeId !== recipeId || task.recipeVersion !== recipeVersion
        || recipe.id !== recipeId || recipe.version !== recipeVersion
        || decodeBoundedText(row, 'library_identity') !== identityRaw || recipeIdentity(recipe) !== identityRaw
        || !isDeepStrictEqual(origin, expectedOrigin) || !Number.isSafeInteger(row.version) || row.version < 0
        || !['running', 'completed', 'waiting_analysis', 'waiting_human', 'reconciling', 'failed', 'cancelled', 'paused'].includes(status)) throw new Error();
      return { coverage: 'bound', recipeId, recipeVersion,
        origin, status, version: row.version, independentGoalProof: false };
    } catch {
      return { coverage: 'unavailable', independentGoalProof: false };
    }
  }

  /** Read a rowid-bounded page; membership relies on the documented append-only assumptions. */
  pageRecipeOutcomes({ limit, cursor } = {}) {
    const position = validateBindingPage(limit, cursor);
    const basis = { origins: 'caller_declared', counts: 'current_run_statuses',
      membership: 'conditional_append_only_no_vacuum_replace_or_explicit_rowid',
      statusSnapshot: 'per_page', independentGoalProof: false, productionVerification: false, cursorProvesCompleteness: false };
    if (this.#db.isTransaction) return { coverage: 'unavailable', reason: 'snapshot_transaction_nested', limit, basis };
    try {
      this.#db.exec('BEGIN');
      // Require the expected table shape and immutable triggers within the same read snapshot.
      const schema = this.#db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN ('recipe_run_bindings','recipe_run_bindings_no_update','recipe_run_bindings_no_delete')").all();
      const table = schema.find((item) => item.type === 'table' && item.name === 'recipe_run_bindings');
      const triggers = ['update', 'delete'].every((kind) => schema.some((item) => item.type === 'trigger'
        && item.tbl_name === 'recipe_run_bindings' && item.name === `recipe_run_bindings_no_${kind}`
        && new RegExp(`BEFORE\\s+${kind}\\s+ON\\s+recipe_run_bindings[\\s\\S]*RAISE\\s*\\(\\s*ABORT`, 'i').test(item.sql)));
      const columns = this.#db.prepare('PRAGMA table_info(recipe_run_bindings)').all();
      if (!table || /WITHOUT\s+ROWID/i.test(table.sql) || columns.some((column) => ['rowid', '_rowid_', 'oid'].includes(column.name.toLowerCase())) || !triggers) {
        this.#db.exec('ROLLBACK');
        return { coverage: 'unavailable', reason: 'membership_environment_unavailable', limit, basis };
      }
      const maximum = this.#db.prepare('SELECT CAST(MAX(rowid) AS TEXT) AS high FROM recipe_run_bindings').get().high;
      if (maximum !== null && BigInt(maximum) === INT64_MAX) {
        this.#db.exec('ROLLBACK');
        return { coverage: 'unavailable', reason: 'rowid_exhausted', limit, basis };
      }
      const high = position ? position.high : maximum === null ? null : BigInt(maximum);
      if (position && (maximum === null || BigInt(maximum) < high)) {
        this.#db.exec('ROLLBACK');
        return { coverage: 'unavailable', reason: 'membership_environment_unavailable', limit, basis };
      }
      const rows = high === null ? [] : position
        ? this.#db.prepare(`SELECT CAST(b.rowid AS TEXT) AS rowid, ${boundedText('b.task_id', 'task_id', 4096)}
          FROM recipe_run_bindings b WHERE b.rowid > ? AND b.rowid <= ? ORDER BY b.rowid LIMIT ?`).all(position.after, high, limit + 1)
        : this.#db.prepare(`SELECT CAST(b.rowid AS TEXT) AS rowid, ${boundedText('b.task_id', 'task_id', 4096)}
          FROM recipe_run_bindings b WHERE b.rowid <= ? ORDER BY b.rowid LIMIT ?`).all(high, limit + 1);
      const groups = new Map();
      let unavailable = 0;
      const observations = rows.slice(0, limit).map((row) => {
        let taskId, outcome;
        try { taskId = decodeBoundedText(row, 'task_id'); outcome = this.getRecipeOutcome(taskId); } catch { outcome = null; }
        if (outcome?.coverage !== 'bound') {
          unavailable++;
          return { rowid: row.rowid, coverage: 'unavailable' };
        }
        addRecipeOutcome(groups, outcome);
        return { rowid: row.rowid, taskId, ...outcome };
      });
      const truncated = rows.length > limit;
      const nextCursor = truncated ? `v1:${high}:${observations.at(-1).rowid}` : null;
      this.#db.exec('COMMIT');
      return { coverage: unavailable ? 'partial_unavailable' : 'available', limit, scanned: observations.length,
        truncated, unavailable, rangeExhausted: !truncated, snapshotHighWatermark: high === null ? null : String(high),
        nextCursor, basis, observations, groups: [...groups.values()] };
    } catch {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      return { coverage: 'unavailable', reason: 'snapshot_unavailable', limit, basis };
    }
  }

  /** Summarize a bounded prefix of new bindings in one SQLite read snapshot. */
  summarizeRecipeOutcomes({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw error('invalid_snapshot_limit', 'Snapshot limit must be an integer from 1 to 100.');
    }
    const basis = { origins: 'caller_declared', counts: 'current_run_statuses',
      independentGoalProof: false, productionVerification: false };
    if (this.#db.isTransaction) return { coverage: 'unavailable', reason: 'snapshot_transaction_nested', limit, basis };
    try {
      this.#db.exec('BEGIN');
      const rows = this.#db.prepare(`SELECT ${boundedText('b.task_id', 'task_id', 4096)}
        FROM recipe_run_bindings b ORDER BY b.task_id LIMIT ?`).all(limit + 1);
      const groups = new Map();
      let unavailable = 0;
      for (const row of rows.slice(0, limit)) {
        let outcome;
        try { outcome = this.getRecipeOutcome(decodeBoundedText(row, 'task_id')); } catch { unavailable++; continue; }
        if (outcome.coverage !== 'bound') { unavailable++; continue; }
        addRecipeOutcome(groups, outcome);
      }
      this.#db.exec('COMMIT');
      return { coverage: unavailable ? 'partial_unavailable' : 'available', limit,
        scanned: Math.min(rows.length, limit), truncated: rows.length > limit, unavailable, basis, groups: [...groups.values()] };
    } catch {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      return { coverage: 'unavailable', reason: 'snapshot_unavailable', limit, basis };
    }
  }

  /** Read the persisted recovery identity in one SQLite statement without changing the run. */
  getRecoveryIdentitySnapshot(taskId) {
    try {
      requireString(taskId, 'taskId');
      if (!taskId.isWellFormed() || taskId.includes('\0') || Buffer.byteLength(taskId) > 4096) throw new Error();
      const row = this.#db.prepare(`SELECT ${boundedText('r.task_id', 'run_id', 4096)},
        ${boundedText('r.task_json', 'task', 65536)}, r.version,
        ${boundedText('b.task_id', 'binding_id', 4096)},
        ${boundedText('b.native_ref', 'ref', 4096)}, ${boundedText('b.contract_json', 'contract', 4096)},
        ${boundedText('b.authority_json', 'authority', 65536)}
        FROM runs r LEFT JOIN acceptance_bindings b ON b.task_id = r.task_id
          AND CAST(b.task_id AS BLOB) = CAST(r.task_id AS BLOB)
        WHERE r.task_id = ? AND CAST(r.task_id AS BLOB) = CAST(? AS BLOB)`).get(taskId, taskId);
      if (!row) return { coverage: 'missing' };
      if (decodeBoundedText(row, 'run_id') !== taskId || !Number.isSafeInteger(row.version) || row.version < 0) throw new Error();
      const storedTask = JSON.parse(decodeBoundedText(row, 'task'));
      const task = validateTask(storedTask);
      if (!isDeepStrictEqual(task, storedTask) || task.taskId !== taskId) throw new Error();
      const validStrings = (value) => {
        if (typeof value === 'string') return value.isWellFormed() && !value.includes('\0');
        if (value && typeof value === 'object') return Object.entries(value).every(([key, item]) => validStrings(key) && validStrings(item));
        return true;
      };
      if (!validStrings(task)) throw new Error();
      if (row.binding_id_type === 'null') return { coverage: 'unbound', task, version: row.version };
      if (decodeBoundedText(row, 'binding_id') !== taskId) throw new Error();
      const nativeRef = decodeBoundedText(row, 'ref');
      requireString(nativeRef, 'nativeRef');
      const contractRaw = decodeBoundedText(row, 'contract');
      const contract = validateAcceptanceContract(JSON.parse(contractRaw));
      if (JSON.stringify(contract) !== contractRaw) throw new Error();
      let authority = null;
      if (row.authority_type !== 'null') {
        const authorityRaw = decodeBoundedText(row, 'authority');
        authority = validateAuthoritySnapshot(JSON.parse(authorityRaw));
        if (JSON.stringify(authority) !== authorityRaw) throw new Error();
      }
      return { coverage: 'bound', task, version: row.version, binding: { nativeRef, contract, authority } };
    } catch {
      return { coverage: 'unavailable' };
    }
  }

  /** Return stored binding data to trusted callers; this does not establish acceptance or goal proof. */
  getAcceptanceBinding(taskId) {
    requireString(taskId, 'taskId');
    const row = this.#db.prepare(`SELECT typeof(native_ref) AS ref_type, typeof(contract_json) AS contract_type,
      length(CAST(native_ref AS BLOB)) AS ref_bytes, length(CAST(contract_json AS BLOB)) AS contract_bytes,
      CASE WHEN length(CAST(native_ref AS BLOB)) <= 4096 THEN CAST(native_ref AS BLOB) END AS ref,
      CASE WHEN length(CAST(contract_json AS BLOB)) <= 4096 THEN CAST(contract_json AS BLOB) END AS contract,
      typeof(authority_json) AS authority_type, length(CAST(authority_json AS BLOB)) AS authority_bytes,
      CASE WHEN length(CAST(authority_json AS BLOB)) <= 65536 THEN CAST(authority_json AS BLOB) END AS authority
      FROM acceptance_bindings WHERE task_id = ?`).get(taskId);
    if (!row) return null;
    try {
      if (row.ref_type !== 'text' || row.contract_type !== 'text' || !row.ref || !row.contract
        || row.ref_bytes > 4096 || row.contract_bytes > 4096) throw new Error();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const nativeRef = decoder.decode(row.ref);
      requireString(nativeRef, 'nativeRef');
      if (!nativeRef.isWellFormed() || nativeRef.includes('\0')) throw new Error();
      const raw = decoder.decode(row.contract);
      const parsed = JSON.parse(raw);
      const contract = validateAcceptanceContract(parsed);
      if (JSON.stringify(contract) !== raw) throw new Error();
      let authority = null;
      if (row.authority_type !== 'null') {
        if (row.authority_type !== 'text' || !row.authority || row.authority_bytes > 65536) throw new Error();
        const authorityRaw = decoder.decode(row.authority);
        authority = validateAuthoritySnapshot(JSON.parse(authorityRaw));
        if (JSON.stringify(authority) !== authorityRaw) throw new Error();
      }
      return { nativeRef, contract, authority };
    } catch {
      throw error('invalid_acceptance_binding', 'Stored acceptance binding is corrupt or unsupported.');
    }
  }

  /** Read bounded persisted facts without opening another connection or changing the store. */
  snapshotRuns({ limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw error('invalid_snapshot_limit', 'Snapshot limit must be an integer from 1 to 100.');
    }
    const rows = this.#db.prepare(`SELECT r.task_id, r.status, r.reason, r.created_at, r.updated_at,
      (SELECT count(*) FROM attempts a WHERE a.task_id = r.task_id
        AND a.status IN ('reserved', 'started', 'unknown')) AS unresolved_count,
      (SELECT a.attempt_id FROM attempts a WHERE a.task_id = r.task_id
        AND a.status IN ('reserved', 'started', 'unknown') ORDER BY a.created_at, a.attempt_id LIMIT 1) AS first_attempt_id,
      (SELECT a.status FROM attempts a WHERE a.task_id = r.task_id
        AND a.status IN ('reserved', 'started', 'unknown') ORDER BY a.created_at, a.attempt_id LIMIT 1) AS first_attempt_status
      FROM runs r ORDER BY r.updated_at DESC, r.task_id ASC LIMIT ?`).all(limit + 1);
    return { limit, truncated: rows.length > limit, runs: rows.slice(0, limit).map((row) => ({
      taskId: row.task_id, status: row.status, reason: row.reason,
      createdAt: row.created_at, updatedAt: row.updated_at,
      unresolved: { count: row.unresolved_count, first: row.first_attempt_id === null ? null :
        { attemptId: row.first_attempt_id, status: row.first_attempt_status } },
    })) };
  }

  getRun(taskId) {
    const row = this.#row(taskId);
    return {
      task: JSON.parse(row.task_json), status: row.status, version: row.version,
      usage: { attempts: row.attempts_used, toolCalls: row.tool_calls_used },
      budgetUsage: { attempts: row.attempts_used, toolCalls: row.tool_calls_used,
        ioOperations: row.io_operations_used, decisionRequests: row.decision_requests_used,
        analysisCalls: row.analysis_calls_used,
        // Recovery work is reported separately from business work so neither can hide the other.
        recovery: { reads: row.recovery_reads_used, compensations: row.compensations_used,
          startedAt: row.recovery_started_at } },
      state: JSON.parse(row.state_json), reason: row.reason,
      fence: row.fence,
      owner: row.owner_id === null ? null : { ownerId: row.owner_id, expiresAt: row.owner_expires_at },
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  /**
   * Take a single-writer lease. A new owner increments the fence so any older holder loses write authority
   * even after it wakes up; the previous holder is never trusted to report its own liveness.
   */
  acquireLease(taskId, { expectedVersion, ownerId, ttlMs = 30_000 } = {}) {
    requireString(ownerId, 'ownerId');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) {
      throw error('invalid_lease', 'A lease needs a bounded positive TTL.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'running') throw error('run_not_running', 'Only a running task can be leased.');
      if (row.owner_id === ownerId && row.owner_expires_at !== null && row.owner_expires_at > this.#now()) {
        throw error('lease_conflict', 'This owner already holds an unexpired lease.');
      }
      const fence = row.fence + 1;
      const expiresAt = this.#now() + ttlMs;
      this.#db.prepare('UPDATE runs SET owner_id = ?, owner_expires_at = ?, fence = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(ownerId, expiresAt, fence, this.#now(), taskId);
      this.#event(taskId, null, 'lease_acquired', { ownerId, fence, expiresAt });
      return { run: this.getRun(taskId), fence };
    });
  }

  /** Release a held lease without reusing its fence; a later owner always gets a newer fence. */
  releaseLease(taskId, { expectedVersion, ownerId, fence } = {}) {
    requireString(ownerId, 'ownerId');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.owner_id !== ownerId || row.fence !== fence) {
        throw error('stale_owner', 'Only the current fenced owner may release the lease.');
      }
      this.#db.prepare('UPDATE runs SET owner_id = NULL, owner_expires_at = NULL, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(this.#now(), taskId);
      this.#event(taskId, null, 'lease_released', { ownerId, fence });
      return this.getRun(taskId);
    });
  }

  /** Reject writes from an owner whose fence was superseded, even if it still believes it is running. */
  #assertFence(row, fence) {
    if (fence === undefined) return;
    if (!Number.isSafeInteger(fence) || row.fence !== fence) {
      throw error('stale_owner', 'The writer fence was superseded by a newer owner.');
    }
  }

  /** Read one database snapshot immediately before host dispatch. */
  assertDispatchAllowed(taskId, attemptId, { fence } = {}) {
    if (!Number.isSafeInteger(fence) || fence < 0) throw error('stale_owner', 'An explicit dispatch fence is required.');
    const row = this.#db.prepare(`SELECT r.status AS run_status, r.fence, r.task_json, a.status AS attempt_status
      FROM runs r LEFT JOIN attempts a ON a.task_id = r.task_id AND a.attempt_id = ?
      WHERE r.task_id = ?`).get(attemptId, taskId);
    if (!row || row.fence !== fence) throw error('stale_owner', 'The dispatch fence was superseded.');
    if (row.run_status !== 'running' || row.attempt_status !== 'started'
      || this.#now() >= JSON.parse(row.task_json).deadlineAt) {
      throw error('dispatch_not_allowed', 'Dispatch is frozen, unstarted, or past its deadline.');
    }
  }

  setState(taskId, input, { expectedVersion } = {}) {
    const state = jsonSnapshot(input);
    if (!state || Array.isArray(state) || typeof state !== 'object') throw error('invalid_state', 'Recipe state must be an object.');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'running') throw error('run_not_running', 'The run cannot change recipe state.');
      this.#db.prepare('UPDATE runs SET state_json = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(JSON.stringify(state), this.#now(), taskId);
      const eventId = this.#event(taskId, null, 'state_updated', { state });
      // The optional history must not block the default build repair.
      this.#db.exec('SAVEPOINT mainline_context_optional');
      try {
        this.#recordMainlineContextHistory(taskId, row, state, expectedVersion, eventId);
        this.#db.exec('RELEASE mainline_context_optional');
      } catch {
        this.#db.exec('ROLLBACK TO mainline_context_optional');
        this.#db.exec('RELEASE mainline_context_optional');
      }
      return this.getRun(taskId);
    });
  }

  #mainlineHistoryValid(taskId, task, prior, state, version, created) {
    const observation = state?.selection?.mainline_context_observation;
    const identity = observation?.identity;
    const keys = ['kind', 'taskId', 'runVersion', 'phase', 'implementationSha256', 'targetSha256', 'patternId', 'patternVersion'];
    const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!identity || Object.keys(identity).length !== keys.length || !keys.every(key => Object.hasOwn(identity, key))
      || identity.kind !== 'mainline_phase_decision' || identity.taskId !== taskId || !taskId.startsWith('mainline-build:')
      || identity.runVersion !== version || identity.phase !== 'repair'
      || !hash(identity.implementationSha256) || !hash(identity.targetSha256) || !hash(identity.patternVersion)
      || typeof identity.patternId !== 'string' || !identity.patternId || identity.patternId.length > 256
      || task.taskId !== taskId || task.recipeId !== 'mainline-build' || task.recipeVersion !== '1' || task.scopeRef !== 'mainline-build'
      || created?.nativeMainlineBuild !== true || created.implementationSha256 !== identity.implementationSha256
      || JSON.stringify(created.task) !== JSON.stringify(task)
      || prior?.phase !== 'repair' || prior.selection !== null || state.phase !== 'repair'
      || !Array.isArray(prior.steps) || prior.steps.length !== 1 || JSON.stringify(state.steps) !== JSON.stringify(prior.steps)
      || prior.steps[0]?.phase !== 'initial_check' || prior.steps[0]?.exitCode !== 3 || prior.steps[0]?.started !== true
      || prior.steps[0]?.error !== null || prior.steps[0]?.signal !== null || prior.steps[0]?.targetSha256 !== identity.targetSha256
      || state.selection.targetSha256 !== identity.targetSha256 || state.selection.rule_usage?.rule_id !== identity.patternId
      || state.selection.rule_usage?.rule_version !== identity.patternVersion || observation.status !== 'observed'
      || observation.declarationSource !== 'host_declared' || observation.semanticProof !== false) return false;
    return ['original_problem', 'context', 'reference_frame', 'premises'].every(key => {
      const item = observation.checks?.[key];
      return hash(item?.expected) && hash(item?.observed) && typeof item?.evidenceRef === 'string'
        && item.evidenceRef.startsWith('mainline-context:') && item.evidenceRef.length <= 512;
    });
  }

  #recordMainlineContextHistory(taskId, row, state, version, eventId) {
    const createdRows = this.#db.prepare("SELECT payload_json FROM events WHERE task_id=? AND kind='run_created' AND attempt_id IS NULL LIMIT 2").all(taskId);
    if (createdRows.length !== 1) return;
    const prior = JSON.parse(row.state_json);
    const task = JSON.parse(row.task_json);
    if (!this.#mainlineHistoryValid(taskId, task, prior, state, version, JSON.parse(createdRows[0].payload_json))) return;
    const identity = JSON.stringify(state.selection.mainline_context_observation.identity);
    const observation = JSON.stringify(state.selection.mainline_context_observation);
    if (Buffer.byteLength(identity) > 4096 || Buffer.byteLength(observation) > 32768 || Buffer.byteLength(row.state_json) > 65536
      || Buffer.byteLength(row.task_json) > 65536) return;
    this.#db.prepare(`INSERT INTO mainline_context_history
      (event_id, task_id, prior_version, identity_json, identity_sha256, prior_state_json, task_json, observation_sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(eventId, taskId, version, identity, sha256(identity), row.state_json, row.task_json, sha256(observation));
  }

  getMainlineContextHistory(identity) {
    const unknown = reason => ({ status: 'unknown', reason, authentication: 'not_established', semanticTruth: 'not_established' });
    try {
      if (!identity || typeof identity !== 'object' || Array.isArray(identity) || typeof identity.taskId !== 'string'
        || !Number.isSafeInteger(identity.runVersion) || identity.runVersion < 0) return unknown('invalid_identity');
      return this.#transaction(() => {
        const rows = this.#db.prepare(`SELECT h.*, e.kind, e.task_id AS event_task, e.payload_json, e.sequence
          FROM mainline_context_history h JOIN events e ON e.event_id=h.event_id
          WHERE h.task_id=? AND h.prior_version=? LIMIT 2`).all(identity.taskId, identity.runVersion);
        if (rows.length !== 1) return unknown('history_unavailable');
        const row = rows[0];
        if (row.kind !== 'state_updated' || row.event_task !== identity.taskId || row.identity_sha256 !== sha256(row.identity_json)
          || !isDeepStrictEqual(JSON.parse(row.identity_json), identity)
          || Buffer.byteLength(row.prior_state_json) > 65536 || Buffer.byteLength(row.task_json) > 65536
          || Buffer.byteLength(row.payload_json) > 131072) return unknown('record_mismatch');
        const createdRows = this.#db.prepare("SELECT payload_json FROM events WHERE task_id=? AND kind='run_created' AND attempt_id IS NULL LIMIT 2").all(identity.taskId);
        const previous = this.#db.prepare("SELECT payload_json FROM events WHERE task_id=? AND kind='state_updated' AND sequence<? ORDER BY sequence DESC LIMIT 1").get(identity.taskId, row.sequence);
        if (createdRows.length !== 1 || !previous) return unknown('source_unavailable');
        const task = JSON.parse(row.task_json);
        const prior = JSON.parse(row.prior_state_json);
        const state = JSON.parse(row.payload_json).state;
        if (this.#row(identity.taskId).task_json !== row.task_json
          || !isDeepStrictEqual(JSON.parse(previous.payload_json).state, prior)
          || !this.#mainlineHistoryValid(identity.taskId, task, prior, state, row.prior_version, JSON.parse(createdRows[0].payload_json))
          || !isDeepStrictEqual(state.selection.mainline_context_observation.identity, identity)
          || sha256(JSON.stringify(state.selection.mainline_context_observation)) !== row.observation_sha256) return unknown('record_mismatch');
        return { status: 'known', identity, task, priorState: prior, checks: state.selection.mainline_context_observation.checks,
          eventId: row.event_id, basis: 'current_persisted_records_agree', authentication: 'not_established', semanticTruth: 'not_established' };
      });
    } catch { return unknown('snapshot_unavailable'); }
  }

  getMainlineBuildEvidence(scope) {
    return mainlineBuildEvidence(this.#db, scope);
  }

  getLatestSourceBuild(workspaceRoot) {
    return this.#db.prepare(`SELECT r.task_id AS taskId, r.status, r.reason
      FROM events c JOIN runs r ON r.task_id = c.task_id
      WHERE c.kind = 'run_created' AND c.attempt_id IS NULL
        AND json_type(c.payload_json, '$.nativeMainlineBuild') = 'true'
        AND json_extract(c.payload_json, '$.task') = r.task_json
        AND json_extract(r.task_json, '$.workspaceRoot') = ?
        AND json_extract(r.task_json, '$.inputs.trigger') = 'source_change'
      ORDER BY c.sequence DESC LIMIT 1`).get(workspaceRoot) ?? null;
  }

  isMainlineBuild(taskId) {
    return Boolean(this.#db.prepare(`SELECT 1 FROM events WHERE task_id = ? AND kind = 'run_created'
      AND json_type(payload_json, '$.nativeMainlineBuild') = 'true' LIMIT 1`).get(taskId));
  }

  /** Commit subprocess observations and run disposition in one transaction. */
  recordMainlineBuildState(taskId, state, status, reason, expectedVersion) {
    if (!['completed', 'failed', 'reconciling'].includes(status)) throw error('invalid_state', 'Invalid build result.');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'running') throw error('run_not_running', 'The build run is already closed.');
      this.#db.prepare('UPDATE runs SET state_json = ?, status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(JSON.stringify(state), status, reason, this.#now(), taskId);
      this.#event(taskId, null, 'mainline_build_finished', { status, reason, ...state });
      return this.getRun(taskId);
    });
  }

  reserveBudget(taskId, kind, amount, { expectedVersion } = {}) {
    const mapping = {
      ioOperations: ['io_operations_used', 'maxIoOperations'],
      decisionRequests: ['decision_requests_used', 'maxDecisionRequests'],
      analysisCalls: ['analysis_calls_used', 'maxAnalysisCalls'],
    };
    if (!Object.hasOwn(mapping, kind) || !Number.isSafeInteger(amount) || amount < 1) {
      throw error('invalid_budget', 'A known budget dimension and positive amount are required.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'running') throw error('run_not_running', 'The run cannot reserve work.');
      const task = JSON.parse(row.task_json);
      const [column, limitName] = mapping[kind];
      if (this.#now() >= task.deadlineAt || row[column] + amount > validateBudget(task.budget)[limitName]) {
        throw error('budget_exceeded', `The task has no ${kind} budget remaining.`);
      }
      this.#db.prepare(`UPDATE runs SET ${column} = ${column} + ?, version = version + 1, updated_at = ? WHERE task_id = ?`)
        .run(amount, this.#now(), taskId);
      this.#event(taskId, null, 'budget_reserved', { kind, amount });
      return this.getRun(taskId);
    });
  }

  observe(taskId, kind, payload, { expectedVersion } = {}) {
    requireString(kind, 'event kind');
    const value = jsonSnapshot(payload);
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const eventId = this.#event(taskId, null, kind, value);
      if (kind === 'pattern_abstained') this.#recordContextObservation(taskId, expectedVersion, eventId, value.contextDecision, 'mismatch');
      this.#db.prepare('UPDATE runs SET version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(this.#now(), taskId);
      return this.getRun(taskId);
    });
  }

  stopRun(taskId, status, reason, { expectedVersion } = {}) {
    if (!['failed', 'cancelled', 'waiting_analysis', 'waiting_human', 'reconciling'].includes(status)) {
      throw error('invalid_state', 'An explicit stop state is required.');
    }
    requireString(reason, 'stop reason');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'running') return this.getRun(taskId);
      const unresolved = this.listUnresolved(taskId);
      const actualStatus = unresolved.length ? 'reconciling' : status;
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(actualStatus, reason, this.#now(), taskId);
      this.#event(taskId, null, 'run_stopped', { status: actualStatus, reason });
      return this.getRun(taskId);
    });
  }

  reserveAttempt(taskId, input, { expectedVersion, attemptId = randomUUID(), fence } = {}) {
    const candidate = validateCandidate(input);
    requireString(attemptId, 'attemptId');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      this.#assertFence(row, fence);
      const task = JSON.parse(row.task_json);
      if (row.status !== 'running') throw error('run_not_running', 'The run cannot dispatch new work.');
      if (this.#db.prepare("SELECT 1 FROM attempts WHERE task_id = ? AND status IN ('reserved', 'started', 'unknown')").get(taskId)) {
        throw error('attempt_unresolved', 'Resolve the previous attempt before reserving another.');
      }
      const key = candidate.idempotencyKey;
      if (typeof key === 'string' && key.length > 0 && key.length <= 256) {
        // Block only effects already known to be applied and verified. A known-bad effect stays correctable,
        // and unresolved work is already stopped by the check above.
        const claimed = this.#db.prepare(`SELECT 1 FROM attempts WHERE task_id = ?
          AND json_extract(candidate_json, '$.toolName') = ?
          AND json_extract(candidate_json, '$.idempotencyKey') = ?
          AND (status = 'reconciled_applied'
            OR (status = 'settled' AND json_extract(outcome_json, '$.status') = 'succeeded'
              AND json_extract(verification_json, '$.status') = 'pass'))
          LIMIT 1`).get(taskId, candidate.toolName, key);
        if (claimed) throw error('idempotency_conflict', 'This idempotency key already applied a verified effect.');
      }
      if (candidate.source.recipeId !== task.recipeId || candidate.source.version !== task.recipeVersion) {
        throw error('recipe_version_mismatch', 'The candidate does not belong to this task recipe version.');
      }
      if (this.#now() >= task.deadlineAt || row.attempts_used >= task.budget.maxAttempts
        || row.tool_calls_used >= task.budget.maxToolCalls) {
        throw error('budget_exceeded', 'The task has no dispatch budget remaining.');
      }
      this.#db.prepare(`INSERT INTO attempts
        (attempt_id, task_id, candidate_json, status, created_at) VALUES (?, ?, ?, 'reserved', ?)`)
        .run(attemptId, taskId, JSON.stringify(candidate), this.#now());
      this.#db.prepare(`UPDATE runs SET attempts_used = attempts_used + 1,
        tool_calls_used = tool_calls_used + 1, version = version + 1, updated_at = ? WHERE task_id = ?`)
        .run(this.#now(), taskId);
      this.#event(taskId, attemptId, 'attempt_reserved', { candidate });
      return { attemptId, run: this.getRun(taskId) };
    });
  }

  markStarted(taskId, attemptId, { expectedVersion, fence } = {}) {
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      this.#assertFence(row, fence);
      const task = JSON.parse(row.task_json);
      if (row.status !== 'running' || this.#now() >= task.deadlineAt) {
        throw error('dispatch_not_allowed', 'Dispatch is frozen or its deadline has elapsed.');
      }
      const attempt = this.#db.prepare('SELECT * FROM attempts WHERE task_id = ? AND attempt_id = ?')
        .get(taskId, attemptId);
      if (!attempt || attempt.status !== 'reserved') throw error('invalid_attempt_state', 'Only a reserved attempt may start.');
      this.#db.prepare("UPDATE attempts SET status = 'started' WHERE attempt_id = ?").run(attemptId);
      this.#db.prepare('UPDATE runs SET version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(this.#now(), taskId);
      this.#event(taskId, attemptId, 'dispatch_started', {});
      return this.getRun(taskId);
    });
  }

  recordOutcome(taskId, attemptId, outcomeInput, verificationInput, { expectedVersion, notStartedStatus = 'failed', nextState, fence, checkpointEnvironment } = {}) {
    const state = nextState === undefined ? undefined : jsonSnapshot(nextState);
    if (state !== undefined && (!state || typeof state !== 'object' || Array.isArray(state))) {
      throw error('invalid_state', 'The next recipe state must be an object.');
    }
    if (!['failed', 'cancelled', 'waiting_human'].includes(notStartedStatus)) {
      throw error('invalid_state', 'Invalid state for a non-dispatched attempt.');
    }
    const outcome = jsonSnapshot(outcomeInput);
    const verification = validateVerification(verificationInput);
    if (!['succeeded', 'failed', 'not_started', 'outcome_unknown'].includes(outcome?.status)) {
      throw error('invalid_outcome', 'An explicit execution outcome is required.');
    }
    if (outcome.status !== 'succeeded' && verification.status === 'pass') {
      throw error('invalid_outcome', 'An unsuccessful or unknown execution cannot pass verification.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      this.#assertFence(row, fence);
      const attempt = this.#db.prepare('SELECT * FROM attempts WHERE task_id = ? AND attempt_id = ?')
        .get(taskId, attemptId);
      if (!attempt || attempt.status === 'settled' || attempt.status.startsWith('reconciled_')) throw error('invalid_attempt_state', 'The attempt is absent or already resolved.');
      if (row.status !== 'running') throw error('run_not_running', 'Only the current running owner may record an outcome.');
      if (attempt.status === 'reserved' && outcome.status !== 'not_started') {
        throw error('invalid_attempt_state', 'A tool outcome requires a persisted dispatch-start record.');
      }
      const assessGoal = outcome.status === 'succeeded' && (verification.goalSatisfied === true || verification.status === 'fail');
      const goal = assessGoal ? this.getDistillationGoal(taskId) : null;
      const independentAcceptance = goal === null ? null : assessDistillationOutput(JSON.parse(row.task_json), goal, verification);
      const held = independentAcceptance !== null && (independentAcceptance.status === 'verifier_disagreement'
        || (verification.goalSatisfied === true && independentAcceptance.status !== 'pass'));
      const committedState = held ? undefined : state;
      const unknown = outcome.status === 'outcome_unknown' || verification.status === 'unknown';
      const status = unknown ? 'reconciling'
        : outcome.status === 'not_started' ? notStartedStatus
          : held ? 'waiting_human'
          : verification.goalSatisfied === true ? 'completed'
          : verification.status === 'pass' ? 'running' : 'waiting_analysis';
      this.#db.prepare('UPDATE attempts SET status = ?, outcome_json = ?, verification_json = ? WHERE attempt_id = ?')
        .run(unknown ? 'unknown' : 'settled', JSON.stringify(outcome), JSON.stringify(verification), attemptId);
      const holdReason = held && (independentAcceptance.status === 'verifier_disagreement'
        ? `independent_acceptance_${independentAcceptance.reason}` : 'independent_acceptance_unavailable');
      const reason = holdReason || (['running', 'completed'].includes(status) ? null
        : typeof verification.reason === 'string' ? verification.reason
          : typeof outcome.error?.code === 'string' ? outcome.error.code : null);
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, state_json = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(status, reason, committedState === undefined ? row.state_json : JSON.stringify(committedState), this.#now(), taskId);
      this.#event(taskId, attemptId, 'outcome_recorded', { outcome, verification, status,
        ...(independentAcceptance === null ? {} : { independentAcceptance }),
        ...(committedState === undefined ? {} : { nextState: committedState }) });
      if (!held && checkpointEnvironment !== undefined && outcome.status === 'succeeded'
          && verification.status === 'pass' && verification.evidenceRefs.length) {
        this.#insertCheckpoint(taskId, { attemptId, stepIndex: row.attempts_used,
          state: committedState === undefined ? JSON.parse(row.state_json) : committedState,
          environment: checkpointEnvironment, evidenceRef: verification.evidenceRefs[0] });
      }
      return this.getRun(taskId);
    });
  }

  /**
   * Pause a running task. Outstanding work must already be settled or frozen; pause never cancels a write
   * that a downstream tool may still complete, and it bumps the fence so the pausing side is no longer a writer.
   */
  pauseRun(taskId, { expectedVersion, fence, reason = 'paused', environment } = {}) {
    requireString(reason, 'pause reason');
    if (environment !== undefined && (typeof environment !== 'object' || environment === null || Array.isArray(environment))) {
      throw error('invalid_environment', 'The paused environment snapshot must be a plain object.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      this.#assertFence(row, fence);
      if (row.status !== 'running') throw error('run_not_running', 'Only a running task can be paused.');
      const unresolved = this.listUnresolved(taskId);
      if (unresolved.length) throw error('attempt_unresolved', 'Settle or reconcile outstanding work before pausing.');
      // Record what the run was paused under, so a later resume can detect a changed template or authority.
      const task = JSON.parse(row.task_json);
      const snapshotEnvironment = environment === undefined
        ? { recipeId: task.recipeId, recipeVersion: task.recipeVersion, scopeRef: task.scopeRef,
          workspaceRoot: task.workspaceRoot, allowedTools: [] }
        : jsonSnapshot(environment);
      this.#db.prepare(`UPDATE runs SET status = 'paused', reason = ?, fence = fence + 1, environment_json = ?,
        owner_id = NULL, owner_expires_at = NULL, version = version + 1, updated_at = ? WHERE task_id = ?`)
        .run(reason, JSON.stringify(snapshotEnvironment), this.#now(), taskId);
      this.#event(taskId, null, 'run_paused', { reason });
      return this.getRun(taskId);
    });
  }

  /**
   * Resume a paused task for a new owner. The caller must present the recipe/authority snapshot that was
   * current when the run paused; a changed template or authorization is refused instead of resumed blind.
   */
  resumeRun(taskId, { expectedVersion, environment, requireEnvironment = true } = {}) {
    if (this.getAcceptanceBinding(taskId)) throw error('acceptance_recovery_unavailable', 'Bound task resume is unavailable.');
    if (this.#db.prepare('SELECT 1 FROM recipe_run_bindings WHERE task_id = ?').get(taskId)) {
      throw error('recipe_recovery_unavailable', 'Recipe-bound task resume is unavailable until identity drift can be checked.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'paused') throw error('invalid_state', 'Only a paused task can be resumed.');
      const task = JSON.parse(row.task_json);
      if (this.#now() >= task.deadlineAt) throw error('budget_exceeded', 'The task deadline elapsed while paused.');
      if (requireEnvironment) {
        if (!row.environment_json) throw error('resume_environment_missing', 'This run has no recorded environment to compare.');
        if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
          throw error('resume_environment_required', 'Resume must present the current template and authority snapshot.');
        }
        const recorded = JSON.parse(row.environment_json);
        for (const key of ['recipeId', 'recipeVersion', 'scopeRef', 'workspaceRoot', 'allowedTools']) {
          const same = Array.isArray(recorded[key])
            ? Array.isArray(environment[key]) && [...recorded[key]].sort().join('\u0000') === [...environment[key]].sort().join('\u0000')
            : recorded[key] === environment[key];
          if (!same) throw error('resume_environment_changed', `Resume refused: ${key} changed while the run was paused.`);
        }
      }
      this.#db.prepare(`UPDATE runs SET status = 'running', reason = NULL, fence = fence + 1,
        owner_id = NULL, owner_expires_at = NULL, version = version + 1, updated_at = ? WHERE task_id = ?`)
        .run(this.#now(), taskId);
      this.#event(taskId, null, 'run_resumed', { fence: row.fence + 1 });
      return this.getRun(taskId);
    });
  }

  /** Record one compensation attempt against a settled business attempt. */
  recordCompensation(taskId, input, options = {}) {
    try {
      return this.#recordCompensation(taskId, input, options);
    } catch (failure) {
      // Persist the exhaustion after the failed transaction rolled back, then rethrow unchanged.
      if (failure instanceof RuntimeContractError && failure.code === 'recovery_exhausted') {
        this.#recordRecoveryExhaustion(taskId, { kind: 'compensation',
          reason: failure.recoveryReason ?? 'count' });
      }
      throw failure;
    }
  }

  #recordCompensation(taskId, input, { expectedVersion } = {}) {
    const plan = storageSnapshot(input?.plan);
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw error('invalid_compensation', 'A plan is required.');
    if (!['completed', 'unverified', 'diverged', 'unsupported'].includes(input.status)) {
      throw error('invalid_compensation', 'Compensation needs an explicit outcome status.');
    }
    if (input.status === 'completed' && input.verifiedByTarget !== true) {
      throw error('invalid_compensation', 'A completed compensation requires an observed target fact.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const attempt = this.#db.prepare('SELECT * FROM attempts WHERE task_id = ? AND attempt_id = ?')
        .get(taskId, plan.sourceAttemptId);
      if (!attempt || attempt.status !== 'settled') {
        throw error('invalid_compensation', 'Compensation requires a settled source attempt.');
      }
      // A compensation is recovery work: it draws on the recovery reserve, never on business budget.
      // The limit is per run, so a failed compensation goes to a human instead of buying another try.
      this.#chargeRecoveryWithinTx(taskId, { column: 'compensations_used',
        limitName: 'maxCompensations', kind: 'compensation' });
      const completed = input.status === 'completed';
      this.#db.prepare(`INSERT INTO compensations (compensation_id, task_id, source_attempt_id, status,
        plan_json, evidence_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(plan.compensationId, taskId, plan.sourceAttemptId, input.status, JSON.stringify(plan),
          input.evidenceRef ?? null, this.#now());
      // A rollback is only "done" when the target fact says so; anything else stays open for the caller.
      const nextStatus = completed ? row.status : row.status === 'running' ? 'waiting_human' : row.status;
      const nextReason = completed ? row.reason : input.status === 'unsupported' ? 'compensation_unsupported' : 'compensation_unresolved';
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(nextStatus, nextReason, this.#now(), taskId);
      this.#event(taskId, plan.sourceAttemptId, 'compensation_recorded',
        { compensationId: plan.compensationId, status: input.status, evidenceRef: input.evidenceRef ?? null });
      return { compensation: this.getCompensation(taskId, plan.compensationId), run: this.getRun(taskId) };
    });
  }

  getCompensation(taskId, compensationId) {
    this.#row(taskId);
    requireString(compensationId, 'compensationId');
    const row = this.#db.prepare('SELECT * FROM compensations WHERE task_id = ? AND compensation_id = ?')
      .get(taskId, compensationId);
    return row ? { compensationId: row.compensation_id, sourceAttemptId: row.source_attempt_id,
      status: row.status, plan: JSON.parse(row.plan_json), evidenceRef: row.evidence_ref,
      createdAt: row.created_at } : null;
  }

  listCompensations(taskId) {
    this.#row(taskId);
    return this.#db.prepare('SELECT * FROM compensations WHERE task_id = ? ORDER BY rowid')
      .all(taskId).map((row) => ({ compensationId: row.compensation_id, sourceAttemptId: row.source_attempt_id,
        status: row.status, evidenceRef: row.evidence_ref, createdAt: row.created_at }));
  }

  /**
   * Record a business cursor checkpoint. The environment and evidence are stored with it because a
   * checkpoint is only meaningful as "this state, under these conditions, proven by this fact" 鈥?a bare
   * state blob could be replayed into a context it was never verified in.
   */
  recordCheckpoint(taskId, input, { expectedVersion } = {}) {
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      return this.#insertCheckpoint(taskId, input);
    });
  }

  /**
   * Insertion only: the caller owns the transaction and the version/fence checks.
   *
   * Why the split exists: `recordOutcome` must commit the settled attempt, the business state and the
   * checkpoint together. Calling the public `recordCheckpoint` from inside that transaction would open a
   * nested BEGIN (SQLite refuses it) or, worse, quietly commit a second time 鈥?leaving exactly the
   * half-settled state this consolidation removes.
   */
  #insertCheckpoint(taskId, input) {
    const value = storageSnapshot(input);
    requireString(value?.evidenceRef, 'checkpoint evidence reference');
    if (!Number.isSafeInteger(value?.stepIndex) || value.stepIndex < 0) throw error('invalid_checkpoint', 'A step index is required.');
    if (!value.state || typeof value.state !== 'object' || Array.isArray(value.state)) {
      throw error('invalid_checkpoint', 'A checkpoint records the verified business state.');
    }
    if (!value.environment || typeof value.environment !== 'object' || Array.isArray(value.environment)) {
      throw error('invalid_checkpoint', 'A checkpoint records the environment it was taken under.');
    }
    const checkpointId = randomUUID();
    // Remember which attempts existed at this moment. "What happened after the checkpoint" is then a
    // recorded fact, so a rollback can be refused for effects that cannot be undone instead of trusting
    // a proposal to declare itself safe.
    const attemptFloor = this.#db.prepare('SELECT coalesce(max(rowid), 0) AS floor FROM attempts').get().floor;
    this.#db.prepare(`INSERT INTO checkpoints (checkpoint_id, task_id, step_index, attempt_floor, state_json,
      environment_json, evidence_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(checkpointId, taskId, value.stepIndex, attemptFloor, JSON.stringify(value.state),
        JSON.stringify(value.environment), value.evidenceRef, this.#now());
    // Checkpoints are metadata about verified progress; they advance the version like any event.
    this.#db.prepare('UPDATE runs SET version = version + 1, updated_at = ? WHERE task_id = ?')
      .run(this.#now(), taskId);
    this.#event(taskId, value.attemptId ?? null, 'checkpoint_recorded', { checkpointId, stepIndex: value.stepIndex });
    return { checkpointId, run: this.getRun(taskId) };
  }

  /**
   * Restore the business cursor to a recorded checkpoint. This is the write half of rollback: the caller
   * must already have planned it (environment comparison, effect class) and the store re-checks the facts
   * it owns 鈥?that the run is the same run, that the target checkpoint exists for this task, and that the
   * run is in a state where restoring is meaningful. It never invents a compensated state.
   */
  restoreCheckpoint(taskId, checkpointId, { expectedVersion } = {}) {
    requireString(checkpointId, 'checkpointId');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'running') throw error('run_not_running', 'A rollback can only be applied to a running task.');
      const checkpoint = this.getCheckpoint(taskId, checkpointId);
      if (!checkpoint) throw error('invalid_checkpoint', 'The rollback target is not a checkpoint of this task.');
      // Any unresolved attempt means the business reality is unknown; restoring over it would bury that.
      if (this.listUnresolved(taskId).length) throw error('attempt_unresolved', 'Unknown effects must be reconciled before a rollback.');
      this.#db.prepare('UPDATE runs SET state_json = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(JSON.stringify(checkpoint.state), this.#now(), taskId);
      this.#event(taskId, null, 'checkpoint_restored', { checkpointId, stepIndex: checkpoint.stepIndex,
        evidenceRef: checkpoint.evidenceRef });
      return this.getRun(taskId);
    });
  }

  getCheckpoint(taskId, checkpointId) {
    this.#row(taskId);
    const row = this.#db.prepare('SELECT * FROM checkpoints WHERE task_id = ? AND checkpoint_id = ?')
      .get(taskId, checkpointId);
    return row ? checkpointFromRow(row) : null;
  }

  /**
   * Attempts that ran after a checkpoint was taken. A rollback must be able to see what it is undoing;
   * deriving that from recorded attempts (with their declared effects) is what keeps the decision honest.
   */
  readAttemptsAfter(taskId, checkpointId) {
    const checkpoint = this.getCheckpoint(taskId, checkpointId);
    if (!checkpoint) throw error('invalid_checkpoint', 'The rollback target is not a checkpoint of this task.');
    return this.#db.prepare('SELECT * FROM attempts WHERE task_id = ? AND rowid > ? ORDER BY rowid')
      .all(taskId, checkpoint.attemptFloor).map((row) => ({
        attemptId: row.attempt_id,
        candidate: JSON.parse(row.candidate_json),
        status: row.status,
        outcome: row.outcome_json ? JSON.parse(row.outcome_json) : null,
        verification: row.verification_json ? JSON.parse(row.verification_json) : null,
        createdAt: row.created_at,
      }));
  }

  /** Most recent checkpoints first; a rollback target is chosen from recorded facts, never from a model claim. */
  listCheckpoints(taskId, { limit = 5 } = {}) {
    this.#row(taskId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw error('invalid_checkpoint', 'Checkpoint limit must be from 1 to 20.');
    return this.#db.prepare('SELECT * FROM checkpoints WHERE task_id = ? ORDER BY step_index DESC, rowid DESC LIMIT ?')
      .all(taskId, limit).map(checkpointFromRow);
  }

  /** Freeze unfinished work; this does not prove the previous owner is dead. */
  recoverRun(taskId, { expectedVersion } = {}) {
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const unresolved = this.listUnresolved(taskId);
      if (!unresolved.length) return this.getRun(taskId);
      if (row.status === 'reconciling' && row.owner_id === null && row.owner_expires_at === null
        && unresolved.every((item) => item.status === 'unknown')) return this.getRun(taskId);
      this.#db.prepare("UPDATE attempts SET status = 'unknown' WHERE task_id = ? AND status IN ('reserved', 'started')").run(taskId);
      this.#db.prepare("UPDATE runs SET status = 'reconciling', fence = fence + 1, owner_id = NULL, owner_expires_at = NULL, version = version + 1, updated_at = ? WHERE task_id = ?")
        .run(this.#now(), taskId);
      this.#event(taskId, null, 'recovery_required', { attemptIds: unresolved.map((item) => item.attemptId) });
      return this.getRun(taskId);
    });
  }

  listUnresolved(taskId) {
    this.#row(taskId);
    return this.#db.prepare("SELECT * FROM attempts WHERE task_id = ? AND status IN ('reserved', 'started', 'unknown') ORDER BY created_at, attempt_id")
      .all(taskId).map((row) => ({
        attemptId: row.attempt_id, status: row.status, candidate: JSON.parse(row.candidate_json),
        outcome: row.outcome_json === null ? null : JSON.parse(row.outcome_json),
        verification: row.verification_json === null ? null : JSON.parse(row.verification_json),
      }));
  }

  /**
   * Recovery reserve accounting, called inside the caller's transaction so the charge and the refusal
   * decision see one snapshot. The reserve exists so a stopped run can be reconciled or compensated
   * without spending business budget, and it has to actually bound that work: a declared limit that is
   * never read would let recovery run unbounded while every test stayed green.
   *
   * The window starts at the first recovery action and is measured against `recoveryTimeoutMs`.
   */
  #chargeRecoveryWithinTx(taskId, { column, limitName, kind }) {
    const row = this.#row(taskId);
    const budget = validateBudget(JSON.parse(row.task_json).budget);
    const now = this.#now();
    const startedAt = row.recovery_started_at ?? now;
    const overCount = row[column] + 1 > budget[limitName];
    const overTime = now - startedAt > budget.recoveryTimeoutMs;
    if (overCount || overTime) {
      // Carry the reason on the error: callers must not re-derive it from message text.
      const exhaustion = error('recovery_exhausted', `The ${kind} reserve is exhausted.`);
      exhaustion.recoveryReason = overCount ? 'count' : 'timeout';
      throw exhaustion;
    }
    this.#db.prepare(`UPDATE runs SET ${column} = ${column} + 1, recovery_started_at = ?,
      version = version + 1, updated_at = ? WHERE task_id = ?`).run(startedAt, now, taskId);
    this.#event(taskId, null, 'recovery_charged', { kind, used: row[column] + 1, limit: budget[limitName] });
    return true;
  }

  /**
   * A refused recovery action is recorded in its own commit after the failed transaction rolled back, so
   * the exhaustion is visible in persisted state instead of only living in a thrown error.
   */
  #recordRecoveryExhaustion(taskId, { kind, reason }) {
    return this.#transaction(() => {
      const row = this.#row(taskId);
      const budget = validateBudget(JSON.parse(row.task_json).budget);
      const column = kind === 'recoveryRead' ? 'recovery_reads_used' : 'compensations_used';
      const limitName = kind === 'recoveryRead' ? 'maxRecoveryReads' : 'maxCompensations';
      // Only a stopped run is handed to a human; work still running or already resolved is left alone.
      const nextStatus = row.status === 'reconciling' ? 'waiting_human' : row.status;
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(nextStatus, 'recovery_exhausted', this.#now(), taskId);
      this.#event(taskId, null, 'recovery_exhausted', { kind, used: row[column],
        limit: budget[limitName], timedOut: reason === 'timeout', timeoutMs: budget.recoveryTimeoutMs });
      return this.getRun(taskId);
    });
  }

  /**
   * A run frozen as `reconciling` whose reconciliation cannot be performed must surface as
   * work for a human instead of sitting in a state that reads as "in progress" forever.
   * This does not claim the effect is known; it moves the decision to the only actor who
   * can make it, and records why.
   */
  escalateUnreconcilable(taskId, { expectedVersion, reason } = {}) {
    requireString(reason, 'escalation reason');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'reconciling') {
        throw error('invalid_escalation', 'Only a reconciling run may be escalated.');
      }
      this.#db.prepare(`UPDATE runs SET status = 'waiting_human', reason = ?, version = version + 1,
        updated_at = ? WHERE task_id = ?`).run(reason, this.#now(), taskId);
      this.#event(taskId, null, 'reconciliation_escalated', { reason });
      return this.getRun(taskId);
    });
  }

  /** Reconciliation is unavailable until per-attempt terminal evidence is authenticated by the host. */
  reconcileAttempt(taskId, attemptId, { expectedVersion, resolution, evidenceRef, note = null } = {}) {
    if (this.getAcceptanceBinding(taskId)) throw error('acceptance_recovery_unavailable', 'Bound task reconciliation is unavailable.');
    requireString(attemptId, 'attemptId');
    requireString(evidenceRef, 'reconciliation evidence reference');
    if (!['applied', 'absent'].includes(resolution)) {
      throw error('invalid_reconciliation', 'Reconciliation must state whether the effect was applied or absent.');
    }
    if (note !== null && typeof note !== 'string') throw error('invalid_reconciliation', 'A reconciliation note must be text.');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const attempt = this.#db.prepare('SELECT * FROM attempts WHERE task_id = ? AND attempt_id = ?').get(taskId, attemptId);
      if (!attempt) throw error('invalid_attempt_state', 'The attempt does not belong to this task.');
      if (!['started', 'unknown', 'reserved'].includes(attempt.status)) {
        throw error('invalid_attempt_state', 'Only unresolved work may be reconciled.');
      }
      throw error('reconciliation_unavailable', 'Authenticated per-attempt terminal evidence is unavailable.');
    });
  }

  /** True when this tool and key already applied an effect that passed verification. */
  idempotencyClaimed(taskId, key, toolName) {
    requireString(key, 'idempotencyKey');
    requireString(toolName, 'toolName');
    this.#row(taskId);
    return this.#db.prepare(`SELECT 1 FROM attempts WHERE task_id = ?
      AND json_extract(candidate_json, '$.toolName') = ?
      AND json_extract(candidate_json, '$.idempotencyKey') = ?
      AND (status = 'reconciled_applied'
        OR (status = 'settled' AND json_extract(outcome_json, '$.status') = 'succeeded'
          AND json_extract(verification_json, '$.status') = 'pass'))
      LIMIT 1`).get(taskId, toolName, key) !== undefined;
  }

  getMetaFreeze(taskId) {
    const row = this.#db.prepare(`SELECT event_id, kind, attempt_id, payload_json, created_at FROM events
      WHERE task_id = ? AND kind IN ('outcome_recorded','run_stopped') ORDER BY sequence DESC LIMIT 1`).get(taskId);
    return row && { eventId: row.event_id, kind: row.kind, attemptId: row.attempt_id,
      payload: JSON.parse(row.payload_json), createdAt: row.created_at };
  }

  recentAttemptProgress(taskId) {
    return this.#db.prepare(`SELECT status, json_extract(candidate_json,'$.progressKey') AS key,
      json_extract(verification_json,'$.progress') AS progress FROM attempts WHERE task_id = ?
      ORDER BY rowid DESC LIMIT 3`).all(taskId);
  }

  countBridgeFailures(task, caseRef, from, to) {
    return this.#db.prepare(`SELECT COUNT(DISTINCT c.case_ref) AS failures
      FROM meta_checks k JOIN meta_cases c ON c.case_ref=k.case_ref JOIN runs r ON r.task_id=c.task_id
      WHERE c.case_ref <> ? AND json_extract(r.task_json,'$.workspaceRoot')=? AND json_extract(r.task_json,'$.scopeRef')=?
      AND json_extract(k.check_json,'$.from_axis')=? AND json_extract(k.check_json,'$.to_axis')=?
      AND json_extract(k.check_json,'$.bridge_check.checked')=1
      AND json_extract(k.check_json,'$.bridge_check.result') IN ('blocked','construct_first','context_construct_first')`)
      .get(caseRef, task.workspaceRoot, task.scopeRef, from, to).failures;
  }

  getMetaCase(taskId, freezeId) {
    const row = this.#db.prepare(`SELECT * FROM meta_cases WHERE task_id = ? AND freeze_id = ?`).get(taskId, freezeId);
    if (!row) return null;
    const checks = this.#db.prepare('SELECT check_id, check_json FROM meta_checks WHERE case_ref = ? ORDER BY ordinal')
      .all(row.case_ref).map(item => ({ checkId: item.check_id, ...JSON.parse(item.check_json) }));
    return { caseRef: row.case_ref, trigger: row.trigger, checks, analysisId: row.analysis_id,
      pattern: JSON.parse(row.pattern_json) };
  }

  reserveMetaReassessment(taskId, meta, { expectedVersion }) {
    const checkId = randomUUID();
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const prior = meta.checks[0];
      const snapshot = JSON.stringify({ route: 'human_review', reason: 'reassessment_interrupted',
        answers: { lacksEvidence: null, repeatsFrame: null, changesAcrossFrames: null, requiresHuman: true, reassessed: true }, observation: null });
      const reserved = this.#db.prepare(`INSERT INTO meta_checks(check_id,case_ref,ordinal,check_json)
        SELECT ?, c.case_ref, 1, ? FROM meta_cases c JOIN meta_checks k ON k.case_ref=c.case_ref
        WHERE c.task_id=? AND c.case_ref=? AND k.check_id=? AND k.ordinal=0
        AND json_extract(k.check_json,'$.route') IN ('downgrade','re_attribution')`)
        .run(checkId, snapshot, taskId, meta.caseRef, prior.checkId);
      if (row.status !== 'waiting_analysis' || !reserved.changes) throw error('stale_meta_check', 'The reassessment is unavailable.');
      this.#db.prepare(`UPDATE runs SET status='waiting_human',reason='reassessment_interrupted',version=version+1,updated_at=? WHERE task_id=?`)
        .run(this.#now(), taskId);
      this.#event(taskId, null, 'meta_reassessment_reserved', { caseRef: meta.caseRef, metaCheckId: checkId });
      return { checkId, version: row.version + 1 };
    });
  }

  /**
   * Persist one meta check. `attempt` may be null for a run stopped before dispatch: there is no
   * settled attempt to describe, and the freeze event itself carries the stopped run identity.
   */
  recordMetaCheck(taskId, { caseRef, freeze, trigger, attempt, check, finalizeCheck, reservation, expectedVersion }) {
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const prior = this.getMetaCase(taskId, freeze.eventId);
      const reserved = Boolean(reservation && prior?.checks.length === 2 && prior.caseRef === caseRef
        && prior.checks[1].checkId === reservation.checkId && row.reason === 'reassessment_interrupted');
      if ((prior ? !reserved : row.status !== 'waiting_analysis') || this.getMetaFreeze(taskId)?.eventId !== freeze.eventId) {
        throw error('stale_meta_check', 'The case changed.');
      }
      if (!prior) {
        this.#db.prepare('INSERT INTO meta_cases(case_ref,task_id,freeze_id,trigger) VALUES (?,?,?,?)')
          .run(caseRef, taskId, freeze.eventId, trigger);
        const eventId = randomUUID();
        const createdAt = this.#now();
        this.#event(taskId, attempt?.attemptId ?? null, 'exception_frozen', { schemaVersion: 1, eventId,
          taskId, stepRef: attempt?.attemptId ?? `stopped:${freeze.eventId}`, attemptId: attempt?.attemptId ?? null,
          trigger, createdAt, caseRef,
          ruleVersions: { meta: '1', recipe: attempt?.candidate?.source?.version ?? null },
          observation: { status: attempt?.outcome?.status ?? 'not_started',
            verification: attempt?.verification?.status ?? null },
          evidenceRefs: [freeze.eventId] }, eventId, createdAt);
      }
      if (finalizeCheck) check = finalizeCheck(check);
      const action = check.action ?? check.route;
      const checkId = reservation?.checkId ?? randomUUID();
      if (reserved) {
        this.#db.prepare('UPDATE meta_checks SET check_json=? WHERE check_id=?').run(JSON.stringify(check), checkId);
      } else {
        this.#db.prepare('INSERT INTO meta_checks(check_id,case_ref,ordinal,check_json) VALUES (?,?,0,?)')
          .run(checkId, caseRef, JSON.stringify(check));
      }
      this.#event(taskId, attempt?.attemptId ?? null, 'meta_checked', { caseRef, metaCheckId: checkId, ...check });
      this.#db.prepare(`UPDATE runs SET version=version+1, updated_at=?,
        status=?, reason=? WHERE task_id=?`)
        .run(this.#now(), action === 'human_review' ? 'waiting_human' : 'waiting_analysis',
          action === 'human_review' ? 'meta_human_review'
            : reserved ? (freeze.payload.reason ?? attempt?.verification?.reason ?? trigger) : row.reason, taskId);
      return this.getMetaCase(taskId, freeze.eventId);
    });
  }

  #recordContextObservation(taskId, expectedVersion, eventId, decision, disposition) {
    const observation = decision?.context_match_result?.observation;
    const match = decision?.context_match_result;
    const validDisposition = disposition === 'matched' ? decision?.hit === true && match?.matched === true
      : disposition === 'human_review' ? decision?.hit === false && match?.matched === false && match?.action === 'human_review'
        : disposition === 'mismatch' && decision?.hit === false && match?.matched === false && match?.action !== 'human_review';
    const binding = this.getNativeContextBinding(taskId);
    if (!validDisposition || !binding || observation?.taskId !== taskId || observation.runVersion !== expectedVersion
      || observation.patternId !== decision.patternId || observation.patternVersion !== decision.patternVersion
      || typeof observation.patternId !== 'string' || !observation.patternId || typeof observation.patternVersion !== 'string'
      || !observation.patternVersion || typeof observation.attemptId !== 'string'
      || this.getLatestAttempt(taskId)?.attemptId !== observation.attemptId
      || !['original_problem', 'context', 'reference_frame', 'premises'].every(key =>
        observation.checks?.[key]?.observed === sha256(JSON.stringify(binding.context[key])))) return;
    const raw = JSON.stringify(storageSnapshot(observation));
    if (Buffer.byteLength(raw) > 32768) return;
    this.#db.prepare(`INSERT INTO consumed_context_observations
      (event_id, task_id, attempt_id, run_version, pattern_id, pattern_version, registration_version, task_json, observation_json, observation_sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(eventId, taskId, observation.attemptId, expectedVersion,
        observation.patternId, observation.patternVersion, binding.registrationVersion, this.#row(taskId).task_json, raw, sha256(raw));
  }

  recordPatternContextReview(taskId, meta, decision, { expectedVersion }) {
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'waiting_analysis' || !this.#db.prepare('SELECT 1 FROM meta_cases WHERE task_id=? AND case_ref=?')
        .get(taskId, meta.caseRef)) throw error('stale_meta_check', 'The context review case changed.');
      const eventId = this.#event(taskId, null, 'pattern_context_review', { caseRef: meta.caseRef, decision });
      this.#recordContextObservation(taskId, expectedVersion, eventId, decision, 'human_review');
      this.#db.prepare("UPDATE runs SET status='waiting_human', reason='pattern_context_invalidated', version=version+1, updated_at=? WHERE task_id=?")
        .run(this.#now(), taskId);
      return this.getRun(taskId);
    });
  }

  recordMetaPattern(taskId, meta, decision, { expectedVersion }) {
    return this.#transaction(() => {
      this.#version(this.#row(taskId), expectedVersion);
      if (!this.#db.prepare(`UPDATE meta_cases SET pattern_json=? WHERE case_ref=? AND task_id=?
        AND pattern_json IS NULL AND analysis_id IS NULL`).run(JSON.stringify(decision), meta.caseRef, taskId).changes) {
        throw error('stale_meta_check', 'The pattern decision was already claimed.');
      }
      const eventId = this.#event(taskId, null, 'pattern_applied', { ...decision, caseRef: meta.caseRef, metaCheckId: meta.checks.at(-1).checkId });
      this.#recordContextObservation(taskId, expectedVersion, eventId, decision, 'matched');
      this.#db.prepare('UPDATE runs SET version=version+1, updated_at=? WHERE task_id=?').run(this.#now(), taskId);
      return this.getRun(taskId);
    });
  }

  putEvidence(taskId, label, value, { expectedVersion, caseRef } = {}) {
    requireString(label, 'evidence label');
    const raw = JSON.stringify(storageSnapshot(value));
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > EVIDENCE_LIMIT) throw error('evidence_too_large', 'Evidence exceeds the 4 MiB JSON limit.');
    const hash = sha256(raw);
    if (caseRef !== undefined && !this.#db.prepare('SELECT 1 FROM meta_cases WHERE task_id=? AND case_ref=?').get(taskId, caseRef)) {
      throw error('invalid_evidence_refs', 'The evidence case must belong to this task.');
    }
    const ref = caseRef ? `evidence:${caseRef}:${hash}` : `runtime-evidence:${randomUUID()}#sha256:${hash}`;
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      this.#db.prepare(`INSERT INTO evidence (ref, task_id, label, raw_json, sha256, bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(ref, taskId, label, raw, hash, bytes, this.#now());
      this.#event(taskId, null, 'evidence_stored', { ref, label, bytes });
      this.#db.prepare('UPDATE runs SET version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(this.#now(), taskId);
      return { ref, bytes, run: this.getRun(taskId) };
    });
  }

  #pendingAnalysis(row, analysisId) {
    const analysis = this.#db.prepare('SELECT * FROM analyses WHERE task_id = ? AND analysis_id = ?')
      .get(row.task_id, analysisId);
    if (row.status !== 'analyzing' || !analysis || analysis.status !== 'pending') {
      throw error('invalid_analysis_state', 'Only the active pending analysis may change.');
    }
    return analysis;
  }

  reserveAnalysis(taskId, { expectedVersion, analysisId = randomUUID(), caseRef, checkId } = {}) {
    requireString(analysisId, 'analysisId');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      if (row.status !== 'waiting_analysis') throw error('invalid_analysis_state', 'The run is not waiting for analysis.');
      if (this.#db.prepare("SELECT 1 FROM attempts WHERE task_id = ? AND status IN ('reserved', 'started', 'unknown')").get(taskId)) {
        throw error('attempt_unresolved', 'Business effects must be resolved before analysis.');
      }
      if (this.#db.prepare("SELECT 1 FROM analyses WHERE task_id = ? AND status IN ('pending', 'proposed') AND consumed_at IS NULL").get(taskId)) {
        throw error('analysis_unresolved', 'Resolve the previous analysis before reserving another.');
      }
      const task = JSON.parse(row.task_json);
      if (this.#now() >= task.deadlineAt || row.analysis_calls_used >= validateBudget(task.budget).maxAnalysisCalls) {
        throw error('budget_exceeded', 'The task has no analysis budget remaining.');
      }
      this.#db.prepare(`INSERT INTO analyses (analysis_id, task_id, status, created_at, updated_at)
        VALUES (?, ?, 'pending', ?, ?)`).run(analysisId, taskId, this.#now(), this.#now());
      this.#db.prepare(`UPDATE runs SET status = 'analyzing', reason = NULL,
        analysis_calls_used = analysis_calls_used + 1, version = version + 1, updated_at = ? WHERE task_id = ?`)
        .run(this.#now(), taskId);
      if (caseRef !== undefined && !this.#db.prepare(`UPDATE meta_cases SET analysis_id=? WHERE case_ref=? AND task_id=?
        AND pattern_json IS NULL AND analysis_id IS NULL AND EXISTS (SELECT 1 FROM meta_checks
          WHERE case_ref=? AND check_id=? AND COALESCE(json_extract(check_json,'$.action'),json_extract(check_json,'$.route'))='pass')`)
        .run(analysisId, caseRef, taskId, caseRef, checkId).changes) throw error('stale_meta_check', 'The case cannot reserve analysis.');
      this.#event(taskId, null, 'analysis_reserved', { analysisId, ...(caseRef === undefined ? {} : { caseRef, metaCheckId: checkId }) });
      return { analysisId, run: this.getRun(taskId) };
    });
  }

  bindAnalysisEvidence(taskId, analysisId, refs, { expectedVersion } = {}) {
    if (!Array.isArray(refs) || refs.length > 32 || new Set(refs).size !== refs.length) {
      throw error('invalid_evidence_refs', 'Analysis evidence must contain at most 32 unique references.');
    }
    for (const ref of refs) requireString(ref, 'evidence ref');
    const snapshot = [...refs];
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      this.#pendingAnalysis(row, analysisId);
      this.#db.prepare('UPDATE analyses SET evidence_refs_json = ?, updated_at = ? WHERE analysis_id = ?')
        .run(JSON.stringify(snapshot), this.#now(), analysisId);
      this.#db.prepare('UPDATE runs SET version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(this.#now(), taskId);
      this.#event(taskId, null, 'analysis_evidence_bound', { analysisId, refs: snapshot });
      return this.getRun(taskId);
    });
  }

  readAnalysisEvidence(taskId, analysisId, ref, { expectedVersion, maxBytes = 16_384 } = {}) {
    requireString(ref, 'evidence ref');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > READ_LIMIT) {
      throw error('invalid_evidence_limit', 'Evidence reads require a byte limit from 1 to 32768.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const analysis = this.#pendingAnalysis(row, analysisId);
      const caseRef = /^evidence:([0-9a-f-]{36}):[0-9a-f]{64}$/.exec(ref)?.[1];
      const boundCase = caseRef && this.#db.prepare('SELECT 1 FROM meta_cases WHERE task_id=? AND analysis_id=? AND case_ref=?')
        .get(taskId, analysisId, caseRef);
      if (!JSON.parse(analysis.evidence_refs_json).includes(ref) || !(boundCase || /^runtime-evidence:[0-9a-f-]{36}#sha256:[0-9a-f]{64}$/.test(ref))) {
        throw error('evidence_not_allowed', 'The reference is not readable analysis evidence.');
      }
      const task = JSON.parse(row.task_json);
      if (this.#now() >= task.deadlineAt || row.io_operations_used >= validateBudget(task.budget).maxIoOperations) {
        throw error('budget_exceeded', 'The task has no evidence I/O budget remaining.');
      }
      if (analysis.reads_used >= 2 || analysis.bytes_read >= READ_LIMIT) {
        throw error('analysis_read_limit', 'The analysis has exhausted its evidence reads.');
      }
      // Select metadata before loading raw evidence so foreign rows cannot enter this read path.
      const metadata = this.#db.prepare('SELECT label, bytes, sha256 FROM evidence WHERE task_id = ? AND ref = ?').get(taskId, ref);
      if (!metadata) throw error('evidence_not_allowed', 'Evidence must belong to the analysis task.');
      const { raw_json: raw } = this.#db.prepare('SELECT raw_json FROM evidence WHERE task_id = ? AND ref = ?').get(taskId, ref);
      if (sha256(raw) !== metadata.sha256 || !ref.endsWith(`:${metadata.sha256}`)
        || Buffer.byteLength(raw, 'utf8') !== metadata.bytes) {
        throw error('evidence_integrity_error', 'Stored evidence failed its SHA-256 integrity check.');
      }
      const buffer = Buffer.from(raw, 'utf8');
      let end = Math.min(buffer.length, maxBytes, READ_LIMIT - analysis.bytes_read);
      // A UTF-8 prefix ends before an incomplete code point, without replacement characters.
      while (end < buffer.length && end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
      const text = buffer.subarray(0, end).toString('utf8');
      this.#db.prepare(`UPDATE analyses SET reads_used = reads_used + 1, bytes_read = bytes_read + ?,
        updated_at = ? WHERE analysis_id = ?`).run(end, this.#now(), analysisId);
      this.#db.prepare(`UPDATE runs SET io_operations_used = io_operations_used + 1,
        version = version + 1, updated_at = ? WHERE task_id = ?`).run(this.#now(), taskId);
      this.#event(taskId, null, 'analysis_evidence_read', { analysisId, ref, bytes: end, omittedBytes: metadata.bytes - end });
      return { ref, label: metadata.label, text, bytes: end, omittedBytes: metadata.bytes - end, run: this.getRun(taskId) };
    });
  }

  /** Bounded recent evidence metadata for reuse by a later analysis package. */
  listEvidence(taskId, { limit = 8 } = {}) {
    this.#row(taskId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) {
      throw error('invalid_evidence_limit', 'Evidence listing must be from 1 to 16 entries.');
    }
    return this.#db.prepare(`SELECT ref, label, bytes, created_at FROM evidence WHERE task_id = ?
      ORDER BY rowid DESC LIMIT ?`).all(taskId, limit)
      .map((row) => ({ ref: row.ref, label: row.label, bytes: row.bytes, createdAt: row.created_at }));
  }

  recordAnalysis(taskId, analysisId, input, { expectedVersion } = {}) {
    const result = storageSnapshot(input);
    const statuses = ['proposed', 'analysis_parse_failed', 'analysis_timeout', 'analysis_cancelled', 'analysis_failed', 'analysis_package_failed'];
    if (!result || Array.isArray(result) || !statuses.includes(result.status)
      || Object.keys(result).some((key) => !['status', result.status === 'proposed' ? 'repair' : 'error'].includes(key))) {
      throw error('invalid_analysis_result', 'An explicit bounded analysis result is required.');
    }
    if (result.status !== 'proposed') {
      if (!result.error || Array.isArray(result.error) || typeof result.error !== 'object'
        || Object.keys(result.error).some((key) => !['code', 'message'].includes(key))) {
        throw error('invalid_analysis_result', 'Analysis errors require a bounded code and message.');
      }
      requireString(result.error.code, 'analysis error code');
      requireString(result.error.message, 'analysis error message');
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') >= READ_LIMIT) {
      throw error('invalid_analysis_result', 'Analysis results must be smaller than 32 KiB.');
    }
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const analysis = this.#pendingAnalysis(row, analysisId);
      if (result.status === 'proposed') {
        result.repair = validateRepairAction(result.repair, { allowedEvidenceRefs: JSON.parse(analysis.evidence_refs_json) });
      }
      const status = result.status === 'proposed'
        ? result.repair.requiresHumanReview ? 'waiting_human' : 'waiting_analysis'
        : result.status === 'analysis_cancelled' ? 'cancelled' : 'waiting_human';
      const reason = result.status === 'proposed' ? 'repair_proposed' : result.status;
      this.#db.prepare('UPDATE analyses SET status = ?, result_json = ?, updated_at = ? WHERE analysis_id = ?')
        .run(result.status, JSON.stringify(result), this.#now(), analysisId);
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(status, reason, this.#now(), taskId);
      this.#event(taskId, null, 'analysis_recorded', { analysisId, result });
      return this.getRun(taskId);
    });
  }

  getAnalysis(taskId, analysisId) {
    this.#row(taskId);
    const row = this.#db.prepare(`SELECT analysis_id, status, evidence_refs_json, result_json, reads_used,
      bytes_read, created_at, updated_at, consumed_at FROM analyses WHERE task_id = ? AND analysis_id = ?`).get(taskId, analysisId);
    return row ? { analysisId: row.analysis_id, status: row.status, evidenceRefs: JSON.parse(row.evidence_refs_json),
      result: row.result_json === null ? null : JSON.parse(row.result_json), readsUsed: row.reads_used,
      bytesRead: row.bytes_read, createdAt: row.created_at, updatedAt: row.updated_at, consumedAt: row.consumed_at } : null;
  }

  startRepair(taskId, analysisId, { expectedVersion, signature, repairId = randomUUID() } = {}) {
    if (this.getAcceptanceBinding(taskId)) throw error('acceptance_recovery_unavailable', 'Bound task repair is unavailable.');
    if (this.#db.prepare('SELECT 1 FROM recipe_run_bindings WHERE task_id = ?').get(taskId)) {
      throw error('recipe_recovery_unavailable', 'Recipe-bound task repair is unavailable until identity drift can be checked.');
    }
    requireString(analysisId, 'analysisId');
    requireString(repairId, 'repairId');
    // The trusted runtime supplies this stable signature, never the analyzer response.
    requireString(signature, 'signature');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const analysis = this.getAnalysis(taskId, analysisId);
      if (row.status !== 'waiting_analysis' || row.reason !== 'repair_proposed'
        || !analysis || analysis.status !== 'proposed' || analysis.consumedAt !== null) {
        throw error('invalid_repair_state', 'Only an unconsumed proposal waiting for repair may start.');
      }
      if (this.listUnresolved(taskId).length) throw error('attempt_unresolved', 'Resolve business work before repair.');
      const action = validateRepairAction(analysis.result?.repair, { allowedEvidenceRefs: analysis.evidenceRefs });
      if (action.requiresHumanReview) throw error('repair_requires_review', 'The repair requires human review.');
      // A rollback is a state restore, so it is admissible here; the scheduler plans it against recorded
      // checkpoints and refuses effects that cannot be undone. Persisting it is what makes the branch real.
      const task = JSON.parse(row.task_json);
      if (this.getRepairFailures(taskId, signature) >= 2) throw error('repair_limit', 'This repair signature has failed twice.');
      if (this.#now() >= task.deadlineAt || (action.kind === 'retry_with'
        && (row.attempts_used >= task.budget.maxAttempts || row.tool_calls_used >= task.budget.maxToolCalls))) {
        throw error('budget_exceeded', 'The task has no repair budget remaining.');
      }
      const now = this.#now();
      const floor = this.#db.prepare('SELECT coalesce(max(rowid), 0) AS floor FROM attempts').get().floor;
      const aborted = action.kind === 'abort';
      this.#db.prepare(`INSERT INTO repairs (repair_id, analysis_id, task_id, signature, kind, status,
        candidate_json, attempt_floor, outcome_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(repairId, analysisId, taskId, signature, action.kind, aborted ? 'settled' : 'reserved',
          action.kind === 'retry_with' ? JSON.stringify(action.candidate) : null, floor,
          aborted ? JSON.stringify({ reason: action.reason }) : null, now, now);
      this.#db.prepare('UPDATE analyses SET consumed_at = ? WHERE analysis_id = ?').run(now, analysisId);
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(aborted ? 'cancelled' : 'running', aborted ? action.reason : null, now, taskId);
      this.#event(taskId, null, aborted ? 'repair_aborted' : 'repair_started',
        { repairId, analysisId, signature, kind: action.kind });
      return { repairId, repair: { ...action, id: repairId, signature }, run: this.getRun(taskId) };
    });
  }

  getRepair(taskId, repairId) {
    this.#row(taskId);
    const row = this.#db.prepare('SELECT * FROM repairs WHERE task_id = ? AND repair_id = ?').get(taskId, repairId);
    return row ? { id: row.repair_id, analysisId: row.analysis_id, kind: row.kind, signature: row.signature,
      status: row.status, candidate: row.candidate_json === null ? null : JSON.parse(row.candidate_json),
      attemptId: row.attempt_id, outcome: row.outcome_json === null ? null : JSON.parse(row.outcome_json),
      createdAt: row.created_at, updatedAt: row.updated_at } : null;
  }

  getRepairFailures(taskId, signature) {
    this.#row(taskId);
    requireString(signature, 'signature');
    return this.#db.prepare('SELECT failures FROM repair_failures WHERE task_id = ? AND signature = ?')
      .get(taskId, signature)?.failures ?? 0;
  }

  /** Bounded repair history for the next candidate decision; never includes raw model output. */
  readRepairTrace(taskId, { limit = 3 } = {}) {
    this.#row(taskId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
      throw error('invalid_repair_trace', 'Repair trace limit must be from 1 to 10.');
    }
    return this.#db.prepare(`SELECT repair_id, analysis_id, kind, signature, status, attempt_id, outcome_json
      FROM repairs WHERE task_id = ? ORDER BY rowid DESC LIMIT ?`).all(taskId, limit).reverse().map((row) => {
      const outcome = row.outcome_json === null ? null : JSON.parse(row.outcome_json);
      return { repairId: row.repair_id, analysisId: row.analysis_id, kind: row.kind, signature: row.signature,
        status: row.status, attemptId: row.attempt_id,
        succeeded: typeof outcome?.succeeded === 'boolean' ? outcome.succeeded : null };
    });
  }

  /**
   * Cross-task repair evidence grouped by repair signature.
   *
   * This is the only read path that spans tasks, and it exists so a pattern can be justified by many
   * independent runs instead of one task repairing itself. It returns signatures only 鈥?no pattern text 鈥?   * so nothing here can authorize a rule; the resolver still needs a confirmed approval and a registered
   * body. `independentTasks` is counted by DISTINCT task id, which is what makes self-repair worthless
   * as evidence.
   */
  listPatternEvidence({ limit = 500 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) {
      throw error('invalid_pattern_evidence', 'Pattern evidence limit must be from 1 to 2000.');
    }
    const rows = this.#db.prepare(`SELECT signature, task_id, repair_id, status, outcome_json
      FROM repairs WHERE status IN ('settled', 'blocked', 'restored') ORDER BY rowid DESC LIMIT ?`).all(limit);
    const bySignature = new Map();
    for (const row of rows) {
      const outcome = row.outcome_json === null ? null : JSON.parse(row.outcome_json);
      const entry = bySignature.get(row.signature) ?? { signature: row.signature, repairs: [] };
      entry.repairs.push({ repairId: row.repair_id, taskId: row.task_id, status: row.status,
        succeeded: typeof outcome?.succeeded === 'boolean' ? outcome.succeeded : null });
      bySignature.set(row.signature, entry);
    }
    return [...bySignature.values()].map((entry) => Object.freeze({
      patternId: entry.signature,
      samples: entry.repairs.length,
      independentTasks: new Set(entry.repairs.map((item) => item.taskId)).size,
      repairs: Object.freeze(entry.repairs.map((item) => Object.freeze(item))),
    }));
  }

  finishRepair(taskId, repairId, { attemptId, status, succeeded, reason, expectedVersion } = {}) {
    requireString(repairId, 'repairId');
    if (!['settled', 'blocked', 'unknown', 'observed', 'restored'].includes(status) || (succeeded !== undefined && typeof succeeded !== 'boolean')) {
      throw error('invalid_repair_outcome', 'A valid repair status and optional boolean success are required.');
    }
    if (attemptId !== undefined) requireString(attemptId, 'attemptId');
    if (reason !== undefined) requireString(reason, 'reason');
    return this.#transaction(() => {
      const row = this.#row(taskId);
      this.#version(row, expectedVersion);
      const repair = this.#db.prepare('SELECT * FROM repairs WHERE task_id = ? AND repair_id = ?').get(taskId, repairId);
      if (!repair || repair.status !== 'reserved') throw error('invalid_repair_state', 'Only a reserved same-task repair may finish.');
      const analysis = this.#db.prepare('SELECT 1 FROM analyses WHERE task_id = ? AND analysis_id = ? AND consumed_at IS NOT NULL')
        .get(taskId, repair.analysis_id);
      if (!analysis) throw error('invalid_repair_state', 'Repair evidence requires its consumed same-task analysis.');
      let actualSuccess = false;
      let storedAttempt = null;
      let storedOutcome = null;
      let storedVerification = null;
      if (status === 'observed') {        // Evidence gathering observes; it neither dispatches business work nor proves success.
        if (attemptId !== undefined || succeeded !== undefined || row.status !== 'running'
          || this.#db.prepare('SELECT 1 FROM attempts WHERE task_id = ? AND rowid > ?').get(taskId, repair.attempt_floor)) {
          throw error('invalid_repair_outcome', 'Observed repair work must not dispatch or claim an outcome.');
        }
      } else if (status === 'restored') {
        // A rollback restores a recorded cursor; it produces no attempt of its own, so it must not be able to
        // claim a success that only a freshly verified attempt could justify.
        if (attemptId !== undefined || succeeded === true || row.status !== 'running') {
          throw error('invalid_repair_outcome', 'A restored repair settles a cursor, not an attempt.');
        }
        actualSuccess = true;
      } else if (status === 'blocked') {
        if (attemptId !== undefined || succeeded === true || row.status !== 'running'
          || this.#db.prepare('SELECT 1 FROM attempts WHERE task_id = ? AND rowid > ?').get(taskId, repair.attempt_floor)) {
          throw error('invalid_repair_outcome', 'A blocked repair must have no attempted work.');
        }
      } else {
        const attempt = this.#db.prepare('SELECT rowid AS ordinal, * FROM attempts WHERE task_id = ? AND attempt_id = ?')
          .get(taskId, attemptId ?? null);
        if (!attempt || attempt.ordinal <= repair.attempt_floor
          || (repair.candidate_json !== null && !isDeepStrictEqual(JSON.parse(attempt.candidate_json), JSON.parse(repair.candidate_json)))) {
          throw error('invalid_repair_attempt', 'Repair work must match a newer same-task attempt.');
        }
        if (this.#db.prepare('SELECT 1 FROM repairs WHERE attempt_id = ? AND repair_id <> ?').get(attemptId, repairId)) {
          throw error('invalid_repair_attempt', 'An attempt cannot attest to more than one repair.');
        }
        const candidate = validateCandidate(JSON.parse(attempt.candidate_json));
        const task = JSON.parse(row.task_json);
        if (candidate.source.recipeId !== task.recipeId || candidate.source.version !== task.recipeVersion) {
          throw error('invalid_repair_attempt', 'Repair evidence must belong to the stored task recipe version.');
        }
        storedAttempt = { ...attempt, candidate };
        storedOutcome = attempt.outcome_json === null ? null : JSON.parse(attempt.outcome_json);
        storedVerification = attempt.verification_json === null ? null : validateVerification(JSON.parse(attempt.verification_json));
        if (status === 'unknown') {
          if (attempt.status === 'settled' || row.status !== 'reconciling' || succeeded !== undefined) {
            throw error('invalid_repair_outcome', 'Unknown repair work must remain unresolved and reconciling.');
          }
        } else {
          if (!['running', 'completed', 'waiting_analysis', 'reconciling', 'failed', 'waiting_human', 'cancelled'].includes(row.status)
            || attempt.status !== 'settled' || !attempt.outcome_json || !attempt.verification_json) {
            throw error('invalid_repair_outcome', 'Settled repair work requires a stored settled outcome and verification.');
          }
          const outcome = storedOutcome;
          const verification = storedVerification;
          if (!['succeeded', 'failed', 'not_started'].includes(outcome.status)
            || verification.status === 'unknown'
            || (outcome.status !== 'succeeded' && verification.status === 'pass')) {
            throw error('invalid_repair_outcome', 'Settled repair work requires an actual execution outcome.');
          }
          actualSuccess = outcome.status === 'succeeded' && verification.status === 'pass'
            && (verification.goalSatisfied === true || verification.progress === 'advanced');
          if (succeeded !== undefined && succeeded !== actualSuccess) {
            throw error('invalid_repair_outcome', 'Claimed repair success disagrees with stored verification.');
          }
        }
      }
      const failed = status === 'blocked' || (status === 'settled' && !actualSuccess && row.status !== 'cancelled');
      if (failed) this.#db.prepare(`INSERT INTO repair_failures (task_id, signature, failures) VALUES (?, ?, 1)
        ON CONFLICT(task_id, signature) DO UPDATE SET failures = failures + 1`).run(taskId, repair.signature);
      const limited = this.getRepairFailures(taskId, repair.signature) >= 2;
      const now = this.#now();
      const metadata = { ...(['unknown', 'observed'].includes(status) ? {} : { succeeded: actualSuccess }), ...(reason === undefined ? {} : { reason }) };
      this.#db.prepare('UPDATE repairs SET status = ?, attempt_id = ?, outcome_json = ?, updated_at = ? WHERE repair_id = ?')
        .run(status, attemptId ?? null, JSON.stringify(metadata), now, repairId);
      const nextStatus = row.status === 'reconciling' ? row.status : limited ? 'waiting_human'
        : status === 'observed' ? 'waiting_analysis'
        : status === 'restored' ? 'waiting_analysis'
        : status === 'blocked' ? 'failed' : failed && row.status === 'running' ? 'waiting_analysis' : row.status;
      const nextReason = row.status === 'reconciling' ? row.reason : limited ? 'repair_limit'
        : status === 'observed' ? 'evidence_gathered'
        : status === 'restored' ? 'checkpoint_restored'
        : status === 'blocked' ? reason ?? 'repair_blocked'
          : failed && row.status === 'running' ? 'repair_no_progress' : row.reason;
      this.#db.prepare('UPDATE runs SET status = ?, reason = ?, version = version + 1, updated_at = ? WHERE task_id = ?')
        .run(nextStatus, nextReason, now, taskId);
      // This projection attests only to stored producer facts. References are not independently
      // resolved here, and neither a verifier pass nor a restored cursor grants governance authority.
      const task = JSON.parse(row.task_json);
      const declarations = validateTaskProvenance(task);
      const evidence = {
        schemaVersion: 1,
        status: status !== 'settled' ? status : actualSuccess ? 'verified_success'
          : storedOutcome.status === 'failed' || storedVerification.status === 'fail' ? 'verified_failure' : 'no_progress',
        attestation: 'producer', reviewStatus: 'unreviewed', governanceEligible: false,
        taskId, repairId, analysisId: repair.analysis_id, attemptId: storedAttempt?.attempt_id ?? null,
        settlementStatus: status,
        attemptStatus: storedAttempt?.status ?? 'unavailable',
        executionStatus: storedOutcome?.status ?? 'unavailable',
        verificationStatus: storedVerification?.status ?? 'unavailable',
        verifier: storedVerification === null ? null
          : { id: storedVerification.verifierId, version: storedVerification.verifierVersion },
        progress: storedVerification?.progress ?? 'unknown',
        goalSatisfied: storedVerification?.goalSatisfied ?? null,
        evidenceRefs: storedVerification?.evidenceRefs ?? [],
        provenance: {
          source: storedAttempt === null ? null
            : { recipeId: storedAttempt.candidate.source.recipeId, version: storedAttempt.candidate.source.version },
          recipe: { id: task.recipeId, version: task.recipeVersion },
          tool: storedAttempt === null ? null : { name: storedAttempt.candidate.toolName, version: null },
          toolVersionStatus: 'unavailable', origin: declarations.origin ?? 'unknown',
          ...(Object.hasOwn(declarations, 'origin') ? { originStatus: 'declared' } : {}),
          principleRefs: declarations.principleRefs ?? null,
          principleRefsStatus: Object.hasOwn(declarations, 'principleRefs') ? 'declared' : 'unavailable',
        },
      };
      const eventId = this.#event(taskId, attemptId ?? null, 'repair_finished', { repairId, status, ...metadata, evidence });
      // The immutable event owns the full envelope; the bounded outbox row only marks delivery.
      // This keeps valid long task identifiers from making repair settlement fail.
      this.#db.prepare('INSERT INTO event_outbox (event_id, payload_json, created_at) VALUES (?, ?, ?)')
        .run(eventId, JSON.stringify({ status }), now);
      return this.getRun(taskId);
    });
  }

  getNativeContextBinding(taskId) {
    requireString(taskId, 'taskId');
    const row = this.#db.prepare('SELECT native_ref, registration_version, context_json FROM native_context_bindings WHERE task_id = ?').get(taskId);
    if (!row) return null;
    if (typeof row.context_json !== 'string' || Buffer.byteLength(row.context_json) > 32768) throw error('invalid_native_context_binding', 'Stored native context is invalid.');
    const binding = validateNativeContextBinding({ nativeRef: row.native_ref, registrationVersion: row.registration_version, context: JSON.parse(row.context_json) });
    if (binding.nativeRef !== taskId) throw error('invalid_native_context_binding', 'Stored native context identity differs.');
    return binding;
  }

  getNativeContextSnapshot({ taskId, attemptId, runVersion, registrationVersion } = {}) {
    const unknown = reason => ({ status: 'unknown', reason });
    try {
      requireString(taskId, 'taskId');
      requireString(attemptId, 'attemptId');
      if (!Number.isSafeInteger(runVersion) || runVersion < 0 || !/^[a-f0-9]{64}$/.test(registrationVersion)) return unknown('invalid_identity');
      return this.#transaction(() => {
        const run = this.#row(taskId);
        if (run.version !== runVersion) return unknown('run_version_changed');
        const binding = this.getNativeContextBinding(taskId);
        if (!binding) return unknown('binding_unavailable');
        if (binding.registrationVersion !== registrationVersion) return unknown('registration_changed');
        const attempt = this.getLatestAttempt(taskId);
        if (!attempt || attempt.attemptId !== attemptId) return unknown('attempt_changed');
        const task = validateTask(JSON.parse(run.task_json));
        if (task.taskId !== taskId) return unknown('task_identity_changed');
        return { status: 'known', taskId, attemptId, runVersion, binding, task };
      });
    } catch { return unknown('snapshot_unavailable'); }
  }

  getConsumedContextObservation({ taskId, attemptId, runVersion, patternId, patternVersion, registrationVersion } = {}) {
    const unknown = reason => ({ status: 'unknown', reason, authentication: 'not_established', semanticTruth: 'not_established' });
    try {
      for (const value of [taskId, attemptId, patternId, patternVersion, registrationVersion]) {
        if (typeof value !== 'string' || !value || value.length > 512) return unknown('invalid_identity');
      }
      if (!Number.isSafeInteger(runVersion) || runVersion < 0 || !/^[a-f0-9]{64}$/.test(registrationVersion)) return unknown('invalid_identity');
      return this.#transaction(() => {
        const rows = this.#db.prepare(`SELECT c.*, e.kind, e.payload_json, a.task_id AS attempt_task
          FROM consumed_context_observations c JOIN events e ON e.event_id=c.event_id
          JOIN attempts a ON a.attempt_id=c.attempt_id
          WHERE c.task_id=? AND c.attempt_id=? AND c.run_version=? AND c.pattern_id=?
            AND c.pattern_version=? AND c.registration_version=? LIMIT 2`)
          .all(taskId, attemptId, runVersion, patternId, patternVersion, registrationVersion);
        if (rows.length !== 1) return unknown('consumption_unavailable');
        const row = rows[0];
        const dispositions = { pattern_applied: 'matched', pattern_context_review: 'human_review', pattern_abstained: 'mismatch' };
        const disposition = dispositions[row.kind];
        if (!disposition || row.attempt_task !== taskId || typeof row.observation_json !== 'string'
          || Buffer.byteLength(row.observation_json) > 32768 || sha256(row.observation_json) !== row.observation_sha256
          || typeof row.task_json !== 'string' || Buffer.byteLength(row.task_json) > 65536) return unknown('record_mismatch');
        const observation = JSON.parse(row.observation_json);
        const event = JSON.parse(row.payload_json);
        const decision = disposition === 'matched' ? event : disposition === 'human_review' ? event.decision : event.contextDecision;
        const validDisposition = disposition === 'matched' ? decision?.hit === true && decision?.context_match_result?.matched === true
          : disposition === 'human_review' ? decision?.hit === false && decision?.context_match_result?.matched === false && decision?.context_match_result?.action === 'human_review'
            : decision?.hit === false && decision?.context_match_result?.matched === false && decision?.context_match_result?.action !== 'human_review';
        const current = this.#row(taskId);
        const binding = this.getNativeContextBinding(taskId);
        const savedTask = validateTask(JSON.parse(row.task_json));
        if (savedTask.taskId !== taskId || current.task_json !== row.task_json || !binding
          || binding.registrationVersion !== registrationVersion || !validDisposition
          || JSON.stringify(decision.context_match_result?.observation) !== JSON.stringify(observation)
          || observation.taskId !== taskId || observation.attemptId !== attemptId || observation.runVersion !== runVersion
          || observation.patternId !== patternId || observation.patternVersion !== patternVersion
          || !['original_problem', 'context', 'reference_frame', 'premises'].every(key =>
            observation.checks?.[key]?.observed === sha256(JSON.stringify(binding.context[key])))) return unknown('record_mismatch');
        if (disposition === 'matched') {
          const meta = this.#db.prepare('SELECT pattern_json FROM meta_cases WHERE task_id=? AND case_ref=?').get(taskId, event.caseRef);
          if (!meta || JSON.stringify(JSON.parse(meta.pattern_json)) !== JSON.stringify(Object.fromEntries(
            Object.entries(event).filter(([key]) => key !== 'caseRef' && key !== 'metaCheckId')))) return unknown('decision_mismatch');
        }
        return { status: 'known', disposition, taskId, attemptId, runVersion, patternId, patternVersion, registrationVersion,
          eventId: row.event_id, binding, task: savedTask, checks: observation.checks,
          basis: 'current_persisted_records_agree', authentication: 'not_established', semanticTruth: 'not_established' };
      });
    } catch { return unknown('snapshot_unavailable'); }
  }

  getLatestAttempt(taskId) {
    this.#row(taskId);
    const row = this.#db.prepare(`SELECT attempt_id, candidate_json, outcome_json, verification_json, status
      FROM attempts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1`).get(taskId);
    return row ? { attemptId: row.attempt_id, candidate: JSON.parse(row.candidate_json), status: row.status,
      outcome: row.outcome_json === null ? null : JSON.parse(row.outcome_json),
      verification: row.verification_json === null ? null : JSON.parse(row.verification_json) } : null;
  }

  readRecentTrace(taskId, { limit = 3 } = {}) {
    this.#row(taskId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) {
      throw error('invalid_trace_limit', 'Recent trace limit must be from 1 to 10.');
    }
    return this.#db.prepare(`SELECT event_id, sequence, kind, attempt_id, created_at
      FROM events WHERE task_id = ? ORDER BY sequence DESC LIMIT ?`).all(taskId, limit)
      .reverse().map((row) => ({ eventId: row.event_id, sequence: row.sequence, kind: row.kind,
        attemptId: row.attempt_id, createdAt: row.created_at }));
  }

  readEvents(taskId) {
    this.#row(taskId);
    return this.#db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY sequence').all(taskId)
      .map((row) => ({ sequence: row.sequence, eventId: row.event_id, attemptId: row.attempt_id,
        kind: row.kind, payload: JSON.parse(row.payload_json), createdAt: row.created_at }));
  }
}
