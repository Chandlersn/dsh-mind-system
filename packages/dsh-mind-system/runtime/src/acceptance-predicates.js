/**
 * Independent acceptance predicates, kept free of runtime imports so the contract
 * layer can validate them without a dependency cycle.
 *
 * Why this exists (2026-11-30): the acceptance contract originally admitted only
 * `file_sha256`, i.e. it could only police tasks whose output is byte-identical
 * every run. Every real task whose artifact legitimately differs each time —
 * any report, any export of live state — was therefore impossible to govern.
 * The predicates here describe *properties* of an output instead of one frozen
 * snapshot, so a task can be governed even when its bytes are new every time.
 *
 * These are pure declarations plus a bounded comparison. They do not read files:
 * the caller supplies the already-metered bytes.
 */

/** A closed vocabulary: a caller may choose which property to require, never invent one. */
export const ACCEPTANCE_PREDICATES = Object.freeze({
  file_sha256: {
    version: 1,
    describe: 'output bytes equal a declared sha256',
    // The strongest predicate: identical bytes, identical run.
    check: ({ bytes, spec, digest }) => digest(bytes) === spec.sha256,
  },
  line_set: {
    version: 1,
    describe: 'output line set equals a declared list, order-insensitive',
    check: ({ bytes, spec }) => {
      const actual = [...new Set(decode(bytes).replace(/\n$/, '').split('\n'))].sort();
      const expected = [...new Set(spec.expectedLines)].sort();
      return actual.length === expected.length && actual.every((line, i) => line === expected[i]);
    },
  },
  structure: {
    version: 1,
    describe: 'output parses as JSON and satisfies a declared shape',
    check: ({ bytes, spec }) => {
      let value;
      try { value = JSON.parse(decode(bytes)); } catch { return false; }
      const rule = spec.rule;
      if (rule.type === 'array') {
        if (!Array.isArray(value)) return false;
        if (rule.minItems !== undefined && value.length < rule.minItems) return false;
        if (rule.maxItems !== undefined && value.length > rule.maxItems) return false;
        if (rule.nonEmptyStrings && !rule.nonEmptyStrings.every((key) =>
          value.every((item) => item && typeof item[key] === 'string' && item[key].length > 0))) return false;
        if (rule.uniqueBy !== undefined) {
          const seen = new Set();
          for (const item of value) {
            const key = item?.[rule.uniqueBy];
            if (key === undefined || seen.has(key)) return false;
            seen.add(key);
          }
        }
        return true;
      }
      if (rule.type === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        return (rule.requiredKeys ?? []).every((key) => Object.hasOwn(value, key));
      }
      if (rule.type === 'string') return typeof value === 'string';
      return false;
    },
  },
  json_fields: {
    version: 1,
    describe: 'output JSON carries the declared top-level field values',
    check: ({ bytes, spec }) => {
      let value;
      try { value = JSON.parse(decode(bytes)); } catch { return false; }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      return Object.entries(spec.expected).every(([key, expected]) =>
        Object.hasOwn(value, key) && JSON.stringify(value[key]) === JSON.stringify(expected));
    },
  },
  sorted_lines: {
    version: 1,
    describe: 'output lines are in non-decreasing order',
    check: ({ bytes, spec }) => {
      const lines = decode(bytes).replace(/\n$/, '').split('\n');
      // A single line (or none) is trivially ordered; comparing the whole set with
      // its sorted copy would reject duplicates, which is not what "sorted" means.
      for (let i = 1; i < lines.length; i += 1) {
        if (spec.expectAscending === false ? lines[i - 1] < lines[i] : lines[i - 1] > lines[i]) return false;
      }
      return true;
    },
  },
  sorted_line_permutation: {
    version: 1,
    describe: 'output lines are sorted and preserve every occurrence of each input line',
    check: checkSortedLinePermutation,
  },
});

export const ACCEPTANCE_PREDICATE_IDS = Object.freeze(Object.keys(ACCEPTANCE_PREDICATES));

/** Evaluate a validated predicate with the bytes and digest from one evidence read. */
export function checkAcceptanceProperty(predicate, bytes, sha256, inputBytes) {
  return ACCEPTANCE_PREDICATES[predicate.id].check({ bytes, inputBytes, spec: predicate.spec, digest: () => sha256 });
}

function decode(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function* logicalLines(text) {
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    if (newline === -1) {
      yield text.slice(start);
      return;
    }
    const end = newline > start && text[newline - 1] === '\r' ? newline - 1 : newline;
    yield text.slice(start, end);
    start = newline + 1;
  }
}

function checkSortedLinePermutation({ bytes, inputBytes, spec }) {
  if (!(bytes instanceof Uint8Array) || !(inputBytes instanceof Uint8Array)) {
    throw new TypeError('Verified input and output bytes are required.');
  }
  // Only line delimiters are normalized. A BOM and a standalone carriage return are line content.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const counts = new Map();
  for (const line of logicalLines(decoder.decode(inputBytes))) counts.set(line, (counts.get(line) ?? 0) + 1);

  let previous;
  for (const line of logicalLines(decoder.decode(bytes))) {
    if (previous !== undefined && (spec.expectAscending === false ? previous < line : previous > line)) return false;
    const count = counts.get(line);
    if (count === undefined) return false;
    if (count === 1) counts.delete(line);
    else counts.set(line, count - 1);
    previous = line;
  }
  return counts.size === 0;
}
