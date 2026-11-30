import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAcceptanceProperty } from '../src/acceptance-predicates.js';

const predicate = (expectAscending = true) => ({ id: 'sorted_line_permutation', version: 1, spec: { expectAscending } });
const check = (input, output, expectAscending) => checkAcceptanceProperty(predicate(expectAscending),
  Buffer.from(output), undefined, Buffer.from(input));

test('the sorted permutation must preserve every occurrence as well as order', () => {
  const rows = ['z', 'a', 'b', 'a', 'c', 'a', 'a', 'z', 'b', 'c', 'a', 'c', 'a', 'a', 'b', 'b', 'c', 'a', 'z'];
  const input = rows.join('\r\n') + '\r\n';
  const sorted = rows.slice().sort();
  assert.equal(check(input, sorted.join('\n')), true);
  assert.equal(check(input, [...new Set(sorted)].join('\n')), false);
  assert.equal(check(input, sorted.slice(1).join('\n') + '\nz\n'), false, 'same set and count with changed multiplicities');
  assert.equal(check(input, sorted.slice().reverse().join('\n')), false);
  assert.equal(check(input, sorted.slice().reverse().join('\n'), false), true);
});

test('only CRLF and LF are equivalent delimiters, and blank lines are records', () => {
  assert.equal(check('', ''), true);
  assert.equal(check('', '\n'), false);
  assert.equal(check('\n', ''), false);
  assert.equal(check('b\r\n\r\na\r\n', '\na\nb\n'), true);
  assert.equal(check('b\r\n\r\na\r\n', 'a\nb\n'), false);
  assert.equal(check('a\r', 'a\r\r\n'), true);
  assert.equal(check('a\r', 'a\r\n'), false);
  assert.equal(check('\ufeffa\n', 'a\n'), false);
});

test('missing bytes and malformed UTF-8 keep the relation unobservable', () => {
  const malformed = Buffer.from([0xc3, 0x28]);
  assert.throws(() => checkAcceptanceProperty(predicate(), Buffer.alloc(0), undefined, malformed), TypeError);
  assert.throws(() => checkAcceptanceProperty(predicate(), malformed, undefined, Buffer.alloc(0)), TypeError);
  assert.throws(() => checkAcceptanceProperty(predicate(), Buffer.alloc(0)), /Verified input and output bytes/);
});
