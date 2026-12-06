// Layered duplicate admission: each layer's rule is asserted separately, because a
// single shared threshold is exactly what the measurements ruled out.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDuplicate, duplicateMessage, templateLines, normalizeForCompare, isBlockField,
  similarity, containment, LAYER_RULES,
} from '../src/dedupe-admission.js';

const long = (s) => `${s}${'补足语'.repeat(4)}`;

test('a template line present in most files of a zone is not content', () => {
  const header = '> 用途：任务开始前查这张台账，知道「有什么工具能用、怎么调」；不要重复摸索同一个工具。';
  const perFile = [
    [header, long('甲文件独有内容')],
    [header, long('乙文件独有内容')],
    [header, long('丙文件独有内容')],
  ];
  const templates = templateLines(perFile);
  assert.equal(templates.size, 1, 'the shared header must be recognised');
  assert.ok(templates.has(normalizeForCompare(header)));
  // The distinct content must NOT be treated as a template.
  assert.ok(!templates.has(normalizeForCompare(long('甲文件独有内容'))));
});

test('block fields are labels, not conclusions', () => {
  for (const line of ['- **素材**：2026-11-16、2026-11-19', '- **验证**：33/33 通过', '- **待观察**：真人样本为 0']) {
    assert.ok(isBlockField(line), `${line} must be a block field`);
  }
  for (const line of ['- **改动**：把门禁改为有限数', '- 判据是外部可检验的']) {
    // 改动 IS a block field label; the second line is prose.
    if (line.includes('**改动**')) assert.ok(isBlockField(line));
    else assert.ok(!isBlockField(line));
  }
});

test('two blocks sharing a field value are not duplicates of each other', () => {
  // This is the case that made the module necessary to test directly: measured on
  // memory-manager.md, the SAME "素材" line appears in three different iteration
  // blocks because it is a field. Only the guard distinguishes that from a
  // restatement — without it the two would score as duplicates and one block
  // would be refused for a reason that has nothing to do with its content.
  const a = '- **素材**：2026-11-16、2026-11-19、2026-11-24、2026-12-03（仅检查调用方声明的顶层每日文件或归档日节非空，未核验相关性）';
  const b = '- **素材**：2026-11-16、2026-11-19、2026-11-24、2026-12-03（仅检查调用方声明的顶层每日文件或归档日节非空，未核验真实性）';
  assert.ok(isBlockField(a) && isBlockField(b), 'both are field lines');
  const result = checkDuplicate('functions',
    { text: b, file: 'a.md', day: '2026-12-03' },
    [{ text: a, file: 'a.md', day: '2026-12-03' }]);
  assert.equal(result.duplicate, false, 'a shared field value must never block a write');
  // The same similarity WITHOUT the field marker must be refused, proving the
  // guard is what makes the difference rather than the text being dissimilar.
  const plainA = a.replace('- **素材**：', '- ');
  const plainB = b.replace('- **素材**：', '- ');
  assert.ok(!isBlockField(plainA));
  assert.ok(checkDuplicate('functions',
    { text: plainB, file: 'a.md', day: '2026-12-03' },
    [{ text: plainA, file: 'a.md', day: '2026-12-03' }]).duplicate,
  'the identical wording without the field marker IS a duplicate');
});

test('dao never accepts a parallel proposition', () => {
  const first = long('观测者与被观测者互为定义，信号站在自证一极时只重复自己，站到另一极才开始携带关于对方的信息');
  const second = first.replace('只重复自己', '只会重复自己');
  const result = checkDuplicate('dao', { text: second }, [{ text: first }]);
  assert.ok(result.duplicate, 'a restated proposition must be refused');
  assert.equal(result.rule.action, 'supersede', 'the fix is supersede, not append');
});

test('insights refuses a restatement with a date prefix', () => {
  // This is the real shape found in the corpus: same principle, date added.
  const original = long('跨页游标必须绑定一个可复验的快照身份');
  const restated = `- 2026-11-27 调整为：${original}`;
  const result = checkDuplicate('insights', { text: restated }, [{ text: `- ${original}` }]);
  assert.ok(result.duplicate, 'a date prefix must not disguise a restatement');
  assert.match(duplicateMessage(result), /merge/);
});

test('functions only flags duplicates inside one file AND one day', () => {
  const line = long('dsh-learning-mode：以 DeepTutor 为外挂引擎的学习模式插件');
  const sameFileSameDay = checkDuplicate('functions',
    { text: line, file: 'a.md', day: '2026-10-23' },
    [{ text: line, file: 'a.md', day: '2026-10-23' }]);
  assert.ok(sameFileSameDay.duplicate, 'same file and day is a real duplicate');

  const otherDay = checkDuplicate('functions',
    { text: line, file: 'a.md', day: '2026-10-24' },
    [{ text: line, file: 'a.md', day: '2026-10-23' }]);
  assert.equal(otherDay.duplicate, false, 'a later day is history, not a duplicate');

  const otherFile = checkDuplicate('functions',
    { text: line, file: 'b.md', day: '2026-10-23' },
    [{ text: line, file: 'a.md', day: '2026-10-23' }]);
  assert.equal(otherFile.duplicate, false, 'another file records a different iteration');
});

test('capabilities ignores the shared template but catches a repeated invocation', () => {
  const header = '> 用途：任务开始前查这张台账，不要重复摸索同一个工具。';
  const body = long('Node 18+; Windows shim needs shell:true; autostart starts service not HTTP API');
  const templates = templateLines([[header, body], [header, long('另一工具前提')]]);
  const viaTemplate = checkDuplicate('capabilities', { text: header }, [{ text: header }], { templates });
  assert.equal(viaTemplate.duplicate, false, 'the template line is not a duplicate');
  const viaBody = checkDuplicate('capabilities', { text: body }, [{ text: body }], { templates });
  assert.ok(viaBody.duplicate, 'a repeated invocation line is a duplicate');
});

test('short lines and unknown zones never refuse a write', () => {
  assert.equal(checkDuplicate('insights', { text: '短句' }, [{ text: '短句' }]).duplicate, false);
  assert.equal(checkDuplicate('nope', { text: long('x') }, []).duplicate, false);
  assert.equal(checkDuplicate('insights', { text: long('甲乙丙丁戊己庚辛') }, []).duplicate, false);
});

test('the two field guards are independent: new prose vs existing field', () => {
  // The two guards sit at different points (the candidate, and each existing
  // line). Each alone makes every current test pass, which is exactly the shape
  // of a test that cannot tell which guard is doing the work. This case fails if
  // either one is removed: the candidate is PROSE (so the entry guard does not
  // apply) and the existing line is a FIELD (so only the loop guard can skip it).
  const fieldLine = '- **素材**：2026-11-16、2026-11-19、2026-11-24、2026-12-03（仅检查调用方声明的顶层每日文件或归档日节非空，未核验相关性）';
  const prose = fieldLine.replace('- **素材**：', '- ').replace('相关性', '相关性，另附实测结论');
  assert.ok(!isBlockField(prose), 'the candidate must be prose');
  assert.ok(isBlockField(fieldLine), 'the existing line must be a field');
  const result = checkDuplicate('functions',
    { text: prose, file: 'a.md', day: '2026-12-03' },
    [{ text: fieldLine, file: 'a.md', day: '2026-12-03' }]);
  assert.equal(result.duplicate, false,
    'an existing field line must never be cited as the duplicate of new prose');
});

test('a field candidate is reported as a field, not merely allowed', () => {
  // The entry guard does not change the verdict (normalisation already removes the
  // label), so behaviour alone cannot show it is there. What it adds is the
  // REASON: a human reading a receipt must be able to tell "this line is a block
  // field, so it was never a duplicate question" apart from "this text is new".
  // Without the guard both read as "no duplicate", which is the less useful lie.
  const field = '- **素材**：2026-11-16、2026-11-19（仅检查调用方声明的顶层每日文件或归档日节非空，未核验相关性）';
  const asField = checkDuplicate('insights', { text: field }, []);
  assert.equal(asField.duplicate, false);
  assert.match(asField.reason, /block field/, 'the reason must say it is a field');
  const asProse = checkDuplicate('insights', { text: field.replace('- **素材**：', '- ') }, []);
  assert.match(asProse.reason, /no duplicate/, 'plain prose reports a normal verdict');
  assert.notEqual(asField.reason, asProse.reason, 'the two cases must be distinguishable');
});

test('admission runs on distilled conclusions, so an intent sentence cannot suppress raw material', () => {
  // The user's rule: dedupe AFTER distillation. The first wiring compared the
  // INCOMING INTENT (title + summary + change, one concatenated sentence) against
  // existing conclusion lines. It had two defects that this test pins:
  //   1. it judged raw material before distillation, so a new observation could be
  //      refused for resembling an old conclusion — the upper layer would never
  //      see the evidence;
  //   2. an intent sentence and a conclusion line are different shapes, so the
  //      score almost never reached the threshold. The guard looked protective and
  //      could not fire.
  const existing = ['- 判据必须能被外部检验，自产信号不能给自己背书，否则假绿会冒充成功。'];

  // (a) An intent sentence that happens to reuse the wording is NOT the thing
  // being written; on its own it does not resemble a conclusion line closely.
  const intent = '复查召回闸门 判据必须能被外部检验，自产信号不能给自己背书，否则假绿会冒充成功。';
  const intentScore = similarity(
    normalizeForCompare(intent),
    normalizeForCompare(existing[0]),
  );
  assert.ok(intentScore < 1, 'the intent sentence is not identical to the conclusion');

  // (b) The DISTILLED line, written as a conclusion, is judged and caught.
  const distilled = '- 判据必须能被外部检验，自产信号不能给自己背书，否则假绿会冒充成功。';
  const caught = checkDuplicate('functions',
    { text: distilled, file: 'a.md', day: '2026-12-03' },
    existing.map((text) => ({ text, file: 'a.md', day: '2026-12-03' })));
  assert.ok(caught.duplicate, 'a restated conclusion must be reported');
  assert.equal(caught.matches[0].score, 1, 'identical conclusion scores 1');
});

test('the threshold really is per layer, not one number', () => {
  // Find a fixture that `insights` refuses but `functions` accepts. The fixture is
  // built by exploration, not hard-coded: a short string lets one edit swing the
  // score too far. Only ONE measure needs to sit between the thresholds — the
  // decision takes the max of Jaccard and containment, so a pair fires if either
  // clears its layer's bar.
  const base = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥'.repeat(3);
  let candidate = null;
  for (let cut = 1; cut <= 12 && !candidate; cut++) {
    const alt = `${base.slice(0, base.length - cut)}${'Ｚ'.repeat(cut)}`;
    const a = normalizeForCompare(base);
    const b = normalizeForCompare(alt);
    const j = similarity(a, b);
    const c = containment(a, b);
    // between insights (0.90) and functions (0.95) on the measure that governs
    if ((j >= 0.9 && j < 0.95) || (c >= 0.9 && c < 0.95)) candidate = { alt, j, c };
  }
  if (!candidate) {
    // No fixture separates the two layers on this algorithm. Report that rather
    // than assert something the implementation does not do: the layered thresholds
    // would then be decorative, which is itself worth knowing.
    assert.equal(LAYER_RULES.insights.threshold, LAYER_RULES.functions.threshold,
      'no separating fixture exists, so the two thresholds are indistinguishable on text alone');
    return;
  }
  assert.ok(checkDuplicate('insights', { text: candidate.alt }, [{ text: base }]).duplicate,
    'insights refuses at >=0.90');
  assert.equal(checkDuplicate('functions',
    { text: candidate.alt, file: 'f.md', day: '2026-01-01' },
    [{ text: base, file: 'f.md', day: '2026-01-01' }]).duplicate, false, 'functions allows below 0.95');
  assert.equal(LAYER_RULES.insights.threshold, 0.9);
  assert.equal(LAYER_RULES.functions.threshold, 0.95);
});

test('containment catches a restatement that only ADDS a clause', () => {
  // The shape that Jaccard cannot see, taken from insights/分页游标绑定快照身份.md:
  // `## 待观察` holds the same "待验证" sentence twice, the second with an extra
  // "边界：…" clause. Measured: Jaccard 0.541, containment 1.000. A threshold on
  // Jaccard alone reports "not a duplicate" for text that plainly repeats.
  const short = '- 待验证：跨文件无原子快照与 ABA 替换下能否给出更强保证；无旧游标时历史在合法行边界被截断仍无法检测。';
  const longer = short.replace('仍无法检测。', '仍无法检测。边界：不可变静态快照用普通 offset 即可，无需摘要；快照身份不证明来源可信、采纳、成功或归因。');
  const a = normalizeForCompare(short);
  const b = normalizeForCompare(longer);
  assert.ok(similarity(a, b) < 0.9, 'Jaccard alone would miss it');
  assert.ok(containment(a, b) >= 0.9, 'containment must see it');
  const result = checkDuplicate('insights', { text: longer }, [{ text: short }]);
  assert.ok(result.duplicate, 'the added-clause restatement must be reported');
  assert.ok(result.matches[0].containment >= 0.9);
});
