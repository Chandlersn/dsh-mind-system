import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPhase1Exception, serializePhase1Exception, OBSERVATION_FACT } from '../src/exception-projection.js';
import { context, evidenceRef } from './helpers/phase1-analysis.js';

const local = () => ({ attemptId: 'attempt', evidenceRefs: [evidenceRef] });

test('only case-bound observations can reach serialization', () => {
  const valid = projectPhase1Exception(local(), context());
  const injected = 'C:/private/token/TICKET';
  for (const bad of [structuredClone(valid), { ...valid, private: injected }, { ...valid, observed: { ...valid.observed, code: injected } }]) {
    assert.throws(() => serializePhase1Exception(bad));
  }
  for (const change of [{ caseRef: injected }, { caseRef: '8dee3708-c560-4ec3-ab79-d93dad57725d' },
    { attempt: { ...context().attempt, attemptId: 'another' } }, { trigger: 'decision_abstained' },
    { phase1Evidence: [] }, { phase1Evidence: [{ ref: evidenceRef, fact: injected }] }]) {
    assert.throws(() => projectPhase1Exception(local(), { ...context(), ...change }));
  }
  assert.throws(() => projectPhase1Exception({ ...local(), evidenceRefs: [] }, context()));
});

test('the UTF-8 budget drops optional evidence before shortening required summaries', () => {
  const facts = Array.from({ length: 10 }, (_, index) => ({ fact: OBSERVATION_FACT,
    ref: `evidence:${context().caseRef}:${index.toString(16).padStart(64, '0')}` }));
  const pack = maxBytes => projectPhase1Exception({ ...local(), evidenceRefs: facts.map(item => item.ref) },
    { ...context(), phase1Evidence: facts, maxBytes });
  const full = pack(8192);
  assert.equal(full.evidence.length, 8);
  const atLimit = Buffer.byteLength(serializePhase1Exception(full));
  assert.equal(pack(atLimit).evidence.length, 8);
  const smaller = pack(atLimit - 1);
  assert.equal(smaller.evidence.length, 7);
  assert.equal(smaller.observed.summary, full.observed.summary);
  const one = Buffer.byteLength(JSON.stringify({ ...full, evidence: [facts[0]] }));
  const shortened = pack(one - 1);
  assert.equal(shortened.evidence.length, 1);
  assert.ok(Buffer.byteLength(serializePhase1Exception(shortened)) < one);
  assert.throws(() => pack(Buffer.byteLength(serializePhase1Exception(shortened)) - 1));
});
