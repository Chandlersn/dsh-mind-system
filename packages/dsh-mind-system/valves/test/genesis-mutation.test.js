import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { admitUpward } from '../src/predicates.js';

test('removing the genesis admission guard changes the required refusal', async () => {
  const url = new URL('../src/predicates.js', import.meta.url);
  let source = await readFile(url, 'utf8');
  source = source.replace("from './thresholds.js'", `from '${new URL('../src/thresholds.js', import.meta.url).href}'`);
  const original = "if (!genesis.ok) return { ...reject('missing_or_incomplete_genesis'), missing_fields: genesis.missing_fields };";
  assert.equal(source.split(original).length, 2);
  const mutated = source.replace(original, "if (false) return { ...reject('missing_or_incomplete_genesis'), missing_fields: genesis.missing_fields };");
  const mutant = await import(`data:text/javascript;base64,${Buffer.from(mutated).toString('base64')}`);
  const candidate = { kind: 'positive', rule_type: 'axiom', evidence: ['trace'], verifiable_by: 'check trace' };
  const expected = evaluate => assert.equal(evaluate('L1', 'L0', candidate).reason, 'missing_or_incomplete_genesis');
  expected(admitUpward);
  assert.throws(() => expected(mutant.admitUpward), { code: 'ERR_ASSERTION' });
});
