import { lstatSync, readFileSync, readdirSync, realpathSync, watch } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const manifestPath = 'packages/dsh-mind-system/build.manifest.json';

function cleanPath(value) {
  if (typeof value !== 'string' || value.includes('\\') || value.includes(':') ||
      value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid manifest path: ${value}`);
  }
  return value;
}

function readScope(root) {
  const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'));
  const output = resolve(root, cleanPath(manifest.packageRoot));
  if (!Array.isArray(manifest.members) || !manifest.members.length) throw new Error('Missing manifest members');
  const members = manifest.members.map(member => {
    const name = cleanPath(member.package);
    const dir = join(root, 'packages', name);
    const insideOutput = relative(output, dir);
    if (name.includes('/') || ['node_modules', '.git'].includes(name) ||
        (!insideOutput || !insideOutput.startsWith(`..${sep}`) && insideOutput !== '..')) {
      throw new Error(`Invalid source member: ${name}`);
    }
    const excluded = new Set((member.exclude ?? []).map(item => cleanPath(item.path)));
    return { dir, excluded };
  });
  return { members, output };
}

/** Observe managed regular files in the startup manifest. Callback invocations never overlap. */
export function startMainlineSourceWatch(root, onChange, { debounceMs = 100 } = {}) {
  if (typeof onChange !== 'function') throw new TypeError('onChange must be a function');
  if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 2147483647) throw new RangeError('Invalid debounceMs');
  root = realpathSync(root);
  const { members, output } = readScope(root);
  const watches = new Map();
  const pending = new Set();
  let files = new Map();
  let status = 'watching';
  let lastError = null;
  let failures = 0;
  let batches = 0;
  let timer = null;
  let active = null;

  function recordError(phase, error) {
    failures++;
    lastError = { phase, message: String(error?.message ?? error), code: error?.code ?? null };
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
    for (const { watcher } of watches.values()) watcher.close();
    watches.clear();
    pending.clear();
  }

  function failWatch(error) {
    if (status !== 'watching') return;
    recordError('watch', error);
    status = 'failed';
    stop();
  }

  function dispatch() {
    if (status !== 'watching' || active || !pending.size) return;
    const batch = [...pending].sort();
    pending.clear();
    batches++;
    active = Promise.resolve().then(() => onChange(batch))
      .catch(error => recordError('callback', error)).finally(() => {
        active = null;
        dispatch();
      });
  }

  function schedule() {
    if (status !== 'watching' || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        const next = scan();
        for (const [path, signature] of next) if (files.get(path) !== signature) pending.add(path);
        for (const path of files.keys()) if (!next.has(path)) pending.add(path);
        files = next;
        dispatch();
      } catch (error) { failWatch(error); }
    }, debounceMs);
  }

  function scan() {
    const visited = new Set();
    const next = new Map();
    function visit(dir, prefix, excluded) {
      const info = lstatSync(dir, { bigint: true });
      if (!info.isDirectory()) throw new Error(`Expected source directory: ${dir}`);
      const id = `${info.dev}/${info.ino}`;
      visited.add(dir);
      if (watches.get(dir)?.id !== id) {
        watches.get(dir)?.watcher.close();
        const watcher = watch(dir, schedule);
        watches.set(dir, { id, watcher });
        function lost(error) {
          if (watches.get(dir)?.watcher !== watcher) return;
          // Windows may report EPERM when a watched subdirectory is removed.
          try {
            const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
            if (!current?.isDirectory() || `${current.dev}/${current.ino}` !== id) {
              watches.delete(dir);
              watcher.close();
              schedule();
              return;
            }
          } catch (statError) { failWatch(statError); return; }
          failWatch(error);
        }
        watcher.on('error', lost);
        watcher.on('close', () => lost(new Error(`Watch closed: ${dir}`)));
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix + entry.name;
        const path = join(dir, entry.name);
        if (entry.name === '.git' || entry.name === 'node_modules' || excluded.has(rel) || relative(output, path) === '') continue;
        if (entry.isDirectory()) {
          try { visit(path, `${rel}/`, excluded); }
          catch (error) {
            if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
            schedule();
          }
        } else if (entry.isFile()) {
          const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
          if (stat?.isFile()) next.set(relative(root, path).split(sep).join('/'), `${stat.dev}/${stat.ino}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`);
        }
      }
    }
    for (const { dir, excluded } of members) {
      if (relative(realpathSync(dir), dir) !== '') throw new Error(`Linked source member: ${dir}`);
      visit(dir, '', excluded);
    }
    for (const [dir, { watcher }] of watches) {
      if (!visited.has(dir)) { watches.delete(dir); watcher.close(); }
    }
    return next;
  }

  try { files = scan(); } catch (error) { stop(); throw error; }
  return {
    async close() {
      status = 'closed';
      stop();
      await active;
    },
    snapshot() {
      return { status, directories: watches.size, files: files.size, pending: pending.size,
        running: active !== null, batches, failures, lastError: lastError && { ...lastError } };
    },
  };
}
