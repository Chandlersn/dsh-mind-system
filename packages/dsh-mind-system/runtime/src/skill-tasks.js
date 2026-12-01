import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const validName = name => typeof name === 'string' && name.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const reject = reason => { throw new Error(reason); };
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const identity = stat => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const stat = path => lstatSync(path, { bigint: true });

// Capture bounded bytes from regular files only. The second complete inventory detects
// cooperative edits and replacement during capture. The configured root is host-owned.
function capture(root, name) {
  if (!validName(name) || !root || !isAbsolute(root) || realpathSync(root) !== resolve(root)) reject('skill_root_unavailable');
  const files = [];
  const bytes = new Map();
  const inventory = new Map();
  let total = 0;
  function scan(relative, depth, verify) {
    const filename = join(root, name, relative);
    const before = stat(filename);
    const id = identity(before);
    if (verify ? inventory.get(relative) !== id : inventory.size >= 256) reject('bundle_changed_or_oversized');
    if (!verify) inventory.set(relative, id);
    if (realpathSync(filename) !== filename || before.isSymbolicLink()) reject('unsafe_bundle_path');
    if (before.isDirectory()) {
      if (depth > 12) reject('bundle_depth_limit');
      const dir = opendirSync(filename);
      let entries = 0;
      try {
        for (let ent; (ent = dir.readSync());) {
          if (/[\\:\x00-\x1f]/.test(ent.name)) reject('unsafe_bundle_path');
          scan(relative ? `${relative}/${ent.name}` : ent.name, depth + 1, verify);
          entries++;
        }
      } finally { dir.closeSync(); }
      if (!entries) reject('empty_bundle_directory');
    } else {
      if (!before.isFile() || before.nlink !== 1n || before.size > 1048576n) reject('unsupported_bundle_file');
      if (!verify) {
        const size = Number(before.size);
        total += size;
        if (total > 4194304) reject('bundle_byte_limit');
        const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          if (identity(fstatSync(fd, { bigint: true })) !== id) reject('bundle_changed');
          const content = Buffer.alloc(size);
          for (let offset = 0; offset < size;) {
            const count = readSync(fd, content, offset, size - offset, offset);
            if (!count) reject('bundle_changed');
            offset += count;
          }
          if (identity(fstatSync(fd, { bigint: true })) !== id) reject('bundle_changed');
          files.push([relative, size, hash(content)]);
          bytes.set(relative, content);
        } finally { closeSync(fd); }
      }
    }
    if (identity(stat(filename)) !== id) reject('bundle_changed');
  }
  scan('', 0, false);
  scan('', 0, true);
  const entry = bytes.get('SKILL.md');
  if (!entry) reject('skill_entry_missing');
  files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { files, bytes, entry, version: hash(JSON.stringify(files)) };
}

function interpret(entry, input) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(entry).replaceAll('\r\n', '\n');
  const blocks = [...text.matchAll(/^```dsh-skill-v1\n([\s\S]*?)\n```[ \t]*$/gm)];
  if (blocks.length !== 1) reject('unsupported_procedure');
  const steps = JSON.parse(blocks[0][1]);
  if (!Array.isArray(steps) || !steps.length || steps.length > 16) reject('unsupported_procedure');
  let lines = input.split(/\r?\n/);
  for (const step of steps) {
    switch (step) {
      case 'trim-lines': lines = lines.map(line => line.trim()); break;
      case 'sort-lines': lines.sort(); break;
      case 'unique-lines': lines = [...new Set(lines)]; break;
      default: reject('unsupported_procedure');
    }
  }
  return lines.join('\n');
}

export function createSkillTasks({ store, root, entries = [], tasks }) {
  const registered = new Map();
  const dbCall = fn => store.withDatabase(fn);
  dbCall(db => db.exec(`CREATE TABLE IF NOT EXISTS skill_bundle_snapshots (
    version TEXT PRIMARY KEY, files_json TEXT NOT NULL, contents_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS skill_task_attempts (attempt_id TEXT PRIMARY KEY, task_ref TEXT NOT NULL,
    registration TEXT NOT NULL, version TEXT NOT NULL REFERENCES skill_bundle_snapshots(version),
    output TEXT NOT NULL, output_sha256 TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pass','fail')));
    CREATE INDEX IF NOT EXISTS skill_attempt_lookup ON skill_task_attempts(task_ref, registration);`));
  const missing = reason => ({ status: 'unknown', reason, procedureConsumed: false, principleAttribution: 'unknown' });
  const service = Object.freeze({
    snapshot(request) {
      if (!exact(request, ['name'])) return missing('invalid_request');
      try {
        const { files, version, entry } = capture(root, request.name);
        return { status: 'available', name: request.name, version, files, entrySha256: hash(entry) };
      } catch { return missing('bundle_unavailable'); }
    },
    listTasks(request) {
      if (!exact(request, ['name', 'version'])) return { tasks: [] };
      const current = service.snapshot({ name: request.name });
      if (current.status !== 'available' || current.version !== request.version) return { tasks: [] };
      return { tasks: [...registered.values()].filter(t => t.name === request.name && (!t.version || t.version === request.version))
        .map(({ taskRef, name }) => ({ taskRef, name, version: request.version })) };
    },
    inspectTask(request) {
      const fields = ['taskRef'];
      if (request?.version !== undefined) fields.push('version');
      if (request?.attemptId !== undefined) fields.push('attemptId');
      if (!exact(request, fields) || (fields.includes('version') && !validHash(request.version))
        || (fields.includes('attemptId') && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.attemptId))) {
        return missing('invalid_request');
      }
      const task = registered.get(request.taskRef);
      if (!task || (task.version && request.version && task.version !== request.version)) return missing('registration_unavailable');
      const { taskRef, name } = task;
      const version = request.version ?? task.version ?? service.snapshot({ name }).version;
      if (!version) return missing('bundle_unavailable');
      const row = dbCall(db => db.prepare(`SELECT a.attempt_id, a.output, a.output_sha256, a.status, s.files_json, s.contents_json
        FROM skill_task_attempts a JOIN skill_bundle_snapshots s USING(version)
        WHERE task_ref = ? AND registration = ? AND version = ? AND (? IS NULL OR a.attempt_id = ?)
        ORDER BY a.rowid DESC LIMIT 1`).get(taskRef, task.registration, version, request.attemptId ?? null, request.attemptId ?? null));
      if (!row) return { ...missing('attempt_unavailable'), taskRef, name, version };
      try {
        if (hash(row.files_json) !== version) return missing('evidence_mismatch');
        const files = JSON.parse(row.files_json);
        const contents = JSON.parse(row.contents_json);
        if (files.length !== contents.length) return missing('evidence_mismatch');
        let entry;
        for (const [i, [path, size, digest]] of files.entries()) {
          const bytes = Buffer.from(contents[i], 'base64');
          if (bytes.length !== size || hash(bytes) !== digest) return missing('evidence_mismatch');
          if (path === 'SKILL.md') entry = bytes;
        }
        if (!entry || interpret(entry, task.input) !== row.output) return missing('evidence_mismatch');
      } catch { return missing('evidence_mismatch'); }
      const status = hash(row.output) === task.expectedOutputSha256 ? 'pass' : 'fail';
      if (row.status !== status || hash(row.output) !== row.output_sha256) return missing('evidence_mismatch');
      return { taskRef, name, version, attemptId: row.attempt_id, status, reason: status === 'pass' ? 'sha256_match' : 'sha256_mismatch',
        procedureConsumed: true, principleAttribution: 'unknown', outputSha256: row.output_sha256 };
    },
  });
  for (const entry of entries) {
    const keys = ['taskRef', 'name', 'input', 'expectedOutputSha256'];
    if (!exact(entry, keys) && !exact(entry, [...keys, 'version'])) reject('invalid_skill_task');
    const { taskRef, name, version: pinned, input, expectedOutputSha256 } = entry;
    if (!validName(taskRef) || !validName(name) || Object.hasOwn(tasks, taskRef) || (pinned !== undefined && !validHash(pinned))
      || !validHash(expectedOutputSha256) || typeof input !== 'string' || input.includes('\0') || !input.isWellFormed()
      || Buffer.byteLength(input) > 65536) reject('invalid_skill_task');
    const registration = hash(JSON.stringify(['dsh-skill-v1', root, taskRef, name, pinned, input, expectedOutputSha256]));
    registered.set(taskRef, { taskRef, name, version: pinned, input, expectedOutputSha256, registration });
    tasks[taskRef] = () => ({ runSkillTask(signal) {
      signal?.throwIfAborted();
      const bundle = capture(root, name);
      const version = bundle.version;
      if (pinned !== undefined && version !== pinned) reject('skill_version_changed');
      const attemptId = randomUUID();
      const output = interpret(bundle.entry, input);
      const outputSha256 = hash(output);
      const status = outputSha256 === expectedOutputSha256 ? 'pass' : 'fail';
      signal?.throwIfAborted();
      dbCall(db => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const contents = bundle.files.map(([file]) => bundle.bytes.get(file).toString('base64'));
          const manifest = JSON.stringify(bundle.files);
          const snapshot = JSON.stringify(contents);
          const inserted = db.prepare('INSERT INTO skill_bundle_snapshots VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING')
            .run(version, manifest, snapshot);
          if (!inserted.changes && !db.prepare(`SELECT 1 FROM skill_bundle_snapshots
            WHERE version = ? AND files_json = ? AND contents_json = ?`).get(version, manifest, snapshot)) {
            reject('snapshot_conflict');
          }
          db.prepare('INSERT INTO skill_task_attempts VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(attemptId, taskRef, registration, version, output, outputSha256, status);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
      return { taskRef, name, version, attemptId, output, outputSha256, status, procedureConsumed: true,
        reason: status === 'pass' ? 'sha256_match' : 'sha256_mismatch', principleAttribution: 'unknown' };
    } });
  }
  return service;
}
