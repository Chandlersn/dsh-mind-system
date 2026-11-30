import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { apply as applyClis } from '../packages/dsh-mind-system/clis/index.js';
import { apply as applyMemory } from '../packages/dsh-mind-system/memory/server.js';
import { createRuntime as createValves } from '../packages/dsh-mind-system/valves/index.js';
import { plugin as executionRuntime } from '../packages/dsh-mind-system/runtime/src/host-plugin.js';
import { createHost, hostRoot } from '../packages/dsh-mind-system/runtime/test/helpers/host.js';

// Point DSH_INSTALL_DIR and DSH_SEAM_HOST_ROOT to the installed harness.
// Usage: node scripts/audit-growth-reuse.mjs <source-runtime.sqlite>
const feature = 'runtime-audit';
const candidate = `area:${feature}`;
const summary = 'runtime-audit：状态清单按字典序排列并保留重复行，使用 sorted_lines 验收。';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const toFile = lines => lines.join('\n') + '\n';

function readHistory(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // The case uses run status only. Do not read task text, inputs, or artifact paths.
    const rows = db.prepare(`SELECT date(created_at / 1000, 'unixepoch', '+8 hours') AS day, status
      FROM runs WHERE status IN ('completed', 'failed', 'waiting_analysis', 'waiting_human', 'reconciling')
      ORDER BY created_at, rowid`).all();
    const byDay = new Map();
    for (const { day, status } of rows) {
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(status);
    }
    return [...byDay].map(([day, lines]) => ({ day, lines }))
      .filter(({ lines }) => new Set(lines).size < lines.length);
  } finally {
    db.close();
  }
}

const dbPath = process.argv[2];
if (!dbPath) throw new Error('Usage: node scripts/audit-growth-reuse.mjs <source-runtime.sqlite>');

test('recalled guidance changes acceptance and the host objective distinguishes verifier faults', async t => {
  const history = readHistory(path.resolve(dbPath));
  assert.ok(history.length >= 5, 'The audit needs five dated exports with repeated run statuses.');
  const [source1, source2, source3, validation, reuse] = history.slice(0, 5);
  const sources = [source1, source2, source3];
  let valves, disposeMemory;
  t.after(() => { try { disposeMemory?.(); } finally { valves?.dispose(); } });
  const host = await createHost(t);
  const distillationGoals = Object.fromEntries([
    ['validation-complete', validation], ['reuse-set-baseline', reuse], ['reuse-deduplicated', reuse],
    ['reuse-complete', reuse], ['reuse-windows-input', reuse], ['revision-normalized-input', source2],
    ['revision-recalled', source1],
  ].map(([taskId, source]) => {
    const counts = Map.groupBy(source.lines, status => status);
    const canonical = [...counts.keys()].sort().flatMap(status => counts.get(status));
    return [taskId, { candidate, contract: { schemaVersion: 1, predicate: { id: 'file_sha256', version: 1 },
      output: { path: `${taskId}.output.txt`, sha256: hash(toFile(canonical)) } } }];
  }));
  await host.ctx.plugin(executionRuntime, { enabled: true, workspaceRoot: host.storage,
    stateDir: path.join(host.storage, 'runtime'), distillationGoals }).await();
  const agent = await host.agent('runtime-status-export');

  const memoryRoot = path.join(host.storage, 'memory');
  const skillRoot = path.join(host.storage, 'skills');
  const functionPath = `functions/${feature}.md`;
  await mkdir(path.join(memoryRoot, 'functions'), { recursive: true });
  await mkdir(skillRoot);
  await writeFile(path.join(memoryRoot, functionPath), `# ${feature}\n`);
  await writeFile(path.join(memoryRoot, 'MEMORY.md'), '# 审计记忆\n');
  for (const { day, lines } of sources) {
    await writeFile(path.join(memoryRoot, `${day}.md`), `## ${feature}\n`
      + `活动库按上海时区归档的运行状态清单（${lines.length} 行）。每行对应一次运行，同一状态可出现多次。`
      + `按日期导出用于核对运行分布；整理排序时可按状态聚组，仍须保留每次运行。原始行序：${lines.join('、')}。\n`);
  }

  const tools = new Map(), services = new Map(), hooks = new Map();
  const noop = () => {};
  const ctx = { tools: { register(tool) { tools.set(tool.name, tool); return noop; } },
    get: key => services.get(key), provide: (key, value) => services.set(key, value),
    on(name, fn) { hooks.set(name, fn); return noop; }, inject(_keys, fn) { fn({}); },
    systemPrompt: { getSectionOrder: () => 0, section: () => noop } };
  applyClis(ctx);
  const valveDir = path.join(host.storage, 'valves');
  valves = createValves({ storageDir: valveDir,
    getDistillationVerifier: () => host.ctx.get('executionDistillationEvidence'),
    getDistillationReview: () => services.get('clisDistillationReview') });
  services.set('valves', valves);
  disposeMemory = applyMemory(ctx, { memoryRoot, skillRoot, dshRoot: hostRoot }, {
    sagSearch: async () => ({ ok: false, reason: 'audit_index_only' }),
  });

  const execute = (name, args) => tools.get(name).execute(args, {});
  const review = args => execute('memory_distill_review', { candidate, ...args });
  async function draft({ title, summary, sourceDays, conclusion, verification }) {
    const { candidates: [material] } = await review({ action: 'list' });
    const { materialVersion } = material;
    await review({ action: 'review', materialVersion, conclusion });
    const { distillation } = await execute('memory_write', { feature, date: reuse.day, title,
      summary, currentState: summary, sources: sourceDays, distillVersion: materialVersion,
      sourceReason: conclusion, verification });
    return distillation;
  }

  const sourceDays = sources.map(({ day }) => day);
  const distillation = await draft({ title: '状态清单保留重复行', summary, sourceDays,
    conclusion: '三个归档日均有重复状态。每行代表一次独立运行，去重后无法按行计数。',
    verification: '比较相同输入下完整排序与去重排序的验收结果，再用独立日期进行复验。' });

  const cases = [];
  async function run(taskId, source, primitive, { dropDuplicates = false, distillationUse, lineEnding = '\n' } = {}) {
    const expected = [...source.lines].sort();
    const content = toFile(dropDuplicates ? [...new Set(expected)] : expected);
    const inputFile = `${taskId}.input.txt`;
    const outputFile = `${taskId}.output.txt`;
    const input = source.lines.join(lineEnding) + lineEnding;
    await writeFile(path.join(host.storage, inputFile), input);
    const parameters = primitive === 'line_set' ? { expectedLines: expected } : { expectAscending: true };
    const result = await host.execute('runtime_execute', { agent, arguments: {
      taskId, goal: `Export the ${source.day} run statuses in order, preserving every run and using LF.`, origin: 'drill',
      recipe: { recipeId: taskId, tool: 'runtime_write_text', effect: 'reversible_write', verifier: { primitive, parameters },
        arguments: { path: '{{workspaceRoot}}/{{outputFile}}', content, createOnly: true } },
      inputs: { inputFile, outputFile, ...(distillationUse ? { distillationUse } : {}) },
    } });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const output = await readFile(path.join(host.storage, outputFile), 'utf8');
    assert.equal(output, content);
    const outputLines = output.trimEnd().split('\n');
    const counts = Map.groupBy(source.lines, status => status);
    const independentlyCorrect = outputLines.length === source.lines.length
      && outputLines.every((status, index) => index === 0 || outputLines[index - 1] <= status)
      && [...Map.groupBy(outputLines, status => status)]
        .every(([status, matching]) => counts.get(status)?.length === matching.length);
    const evidence = { taskId, day: source.day, primitive, inputLines: source.lines.length,
      outputLines: outputLines.length, inputEnding: lineEnding === '\r\n' ? 'CRLF' : 'LF',
      materialVersion: distillationUse?.materialVersion, inputSha256: hash(input), outputSha256: hash(output),
      independentlyCorrect, status: result.value.status, reason: result.value.reason ?? null,
      independentAcceptance: result.value.independentAcceptance };
    cases.push(evidence);
    return evidence;
  }

  const discoveryFull = await run('discovery-complete', source3, 'sorted_lines');
  const discoveryLoss = await run('discovery-deduplicated', source3, 'sorted_lines', { dropDuplicates: true });
  const validationFull = await run('validation-complete', validation, 'sorted_lines', { distillationUse: distillation });
  const validationLoss = await run('validation-deduplicated', validation, 'sorted_lines', { dropDuplicates: true });
  for (const result of [discoveryFull, validationFull]) assert.equal(result.status, 'completed');
  for (const result of [discoveryLoss, validationLoss]) assert.match(result.reason, /^line_counts_differ:/);
  const observation = (row, phase, predictions) => ({ id: row.taskId, phase, source_state: row.day,
    observed_outcome: row.status === 'completed' ? 'accept' : 'reject', evidence_ref: `runtime:${row.taskId}`,
    predictions });
  const countPrediction = multiplicity => ({ multiplicity, distinct_values: 'accept' });
  const indexInput = { zone: 'functions', name: feature, summary, distillEvidence: { ...distillation,
    validationTaskId: validationFull.taskId, hypotheses: [
      { id: 'multiplicity', axis: '行的重复次数影响验收' }, { id: 'distinct_values', axis: '只要不同状态的集合一致即可验收' },
    ], cases: [observation(discoveryFull, 'discovery', countPrediction('accept')),
      observation(discoveryLoss, 'discovery', countPrediction('reject')),
      observation(validationFull, 'validation', countPrediction('accept')),
      observation(validationLoss, 'validation', countPrediction('reject'))] } };
  await execute('memory_index', indexInput);

  let turn = 0;
  async function recall() {
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${feature} 状态清单验证` }] };
    const reply = await hooks.get('agent/pre-step')({ agent: { id: `audit-recall-${++turn}` }, turn, messages: [message] },
      async () => ({ kind: 'enter', messages: [message] }));
    return reply.messages.filter(item => item.source?.kind === 'memory-manager/recall')
      .flatMap(item => item.content.map(block => block.text)).join('\n');
  }
  const recalled = await recall();
  assert.ok(recalled.includes(functionPath), recalled);
  const recalledPrimitive = recalled.match(/使用 (\w+) 验收/)?.[1];
  assert.equal(recalledPrimitive, 'sorted_lines', recalled);
  const baseline = await run('reuse-set-baseline', reuse, 'line_set', { dropDuplicates: true });
  const blocked = await run('reuse-deduplicated', reuse, recalledPrimitive,
    { dropDuplicates: true, distillationUse: distillation });
  const repaired = await run('reuse-complete', reuse, recalledPrimitive, { distillationUse: distillation });
  assert.equal(baseline.outputSha256, blocked.outputSha256);
  assert.equal(baseline.status, 'waiting_human');
  assert.equal(baseline.reason, 'independent_acceptance_false_accept');
  assert.equal(baseline.independentlyCorrect, false);
  assert.equal(baseline.independentAcceptance.reason, 'false_accept');
  assert.match(blocked.reason, /^line_counts_differ:/);
  assert.equal(blocked.independentAcceptance.status, 'fail');
  assert.equal(repaired.status, 'completed');
  assert.equal(repaired.independentlyCorrect, true);

  const crlf = { lineEnding: '\r\n' };
  const counterexample = await run('reuse-windows-input', reuse, recalledPrimitive, { ...crlf, distillationUse: distillation });
  assert.equal(counterexample.outputSha256, repaired.outputSha256);
  assert.equal(counterexample.independentlyCorrect, true);
  assert.equal(counterexample.status, 'waiting_human');
  assert.equal(counterexample.reason, 'independent_acceptance_false_reject');
  assert.equal(counterexample.independentAcceptance.reason, 'false_reject');
  const challenge = await review({ action: 'challenge', materialVersion: distillation.materialVersion, taskId: counterexample.taskId });
  assert.equal(challenge.note, 'distillation_verifier_disagreement (false_reject)');
  const unattributed = await review({ action: 'challenge', materialVersion: distillation.materialVersion, taskId: blocked.taskId });
  assert.equal(unattributed.note, 'distillation_needs_review (independent_failure_unattributed)');
  assert.ok((await recall()).includes(summary), 'The two observations must leave the approved version available.');

  const revisedSummary = 'runtime-audit：先将输入快照换行统一为 LF，再按字典序排序，保留重复行并使用 sorted_lines 验收。';
  await writeFile(path.join(memoryRoot, `${reuse.day}.md`), `## ${feature}\n`
    + `${counterexample.taskId} 的 Windows CRLF 输入与 LF 输出有相同的行内容。`
    + '独立检查通过，运行时报告 line_multiset_differs。用 LF 输入快照重验通过。\n');
  const revised = await draft({ title: '补充 Windows 换行边界', summary: revisedSummary, sourceDays: [...sourceDays, reuse.day],
    conclusion: '三个归档日支持保留重复行，第四天补充同一正确产物在混合换行下被拒的证据。',
    verification: '对独立日期的同一产物分别核对 CRLF 输入与经 LF 规范化后的输入快照。' });
  assert.notEqual(revised.materialVersion, distillation.materialVersion);
  assert.ok(!(await recall()).includes(functionPath), 'The revision needs its own verified publication.');
  const rawInput = await run('revision-windows-input', source2, recalledPrimitive, crlf);
  const normalized = await run('revision-normalized-input', source2, recalledPrimitive, { distillationUse: revised });
  assert.equal(rawInput.outputSha256, normalized.outputSha256);
  assert.equal(rawInput.reason, 'line_multiset_differs');
  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.independentlyCorrect, true);
  const endingPrediction = matching_endings => ({ matching_endings, logical_lines: 'accept' });
  await execute('memory_index', { zone: 'functions', name: feature, summary: revisedSummary, distillEvidence: { ...revised,
    validationTaskId: normalized.taskId, hypotheses: [
      { id: 'matching_endings', axis: '运行时验收要求输入与输出换行表示一致' },
      { id: 'logical_lines', axis: '运行时验收忽略换行差异，只核对逻辑行内容' },
    ], cases: [observation(repaired, 'discovery', endingPrediction('accept')),
      observation(counterexample, 'discovery', endingPrediction('reject')),
      observation(rawInput, 'validation', endingPrediction('reject')),
      observation(normalized, 'validation', endingPrediction('accept'))] } });
  const recalledRevision = await recall();
  const revisedInstruction = recalledRevision.match(/输入快照换行统一为 (LF).*使用 (\w+) 验收/);
  assert.deepEqual(revisedInstruction?.slice(1), ['LF', 'sorted_lines']);
  assert.ok(!recalledRevision.includes(summary), 'Only the approved revision should return to recall.');
  const [, revisedEnding, revisedPrimitive] = revisedInstruction;
  const revisedReuse = await run('revision-recalled', source1, revisedPrimitive,
    { distillationUse: revised, lineEnding: { LF: '\n' }[revisedEnding] });
  assert.equal(revisedReuse.status, 'completed');
  assert.equal(revisedReuse.independentlyCorrect, true);

  const ledger = new DatabaseSync(path.join(valveDir, 'distillation-governance.sqlite'), { readOnly: true });
  let decisions;
  try {
    decisions = ledger.prepare('SELECT material_version, status, evidence_json FROM distillation_events ORDER BY rowid').all()
      .map(({ material_version: materialVersion, status, evidence_json }) => ({ materialVersion, status, evidence: JSON.parse(evidence_json) }));
  } finally { ledger.close(); }
  assert.deepEqual(decisions.map(row => [row.materialVersion, row.status]), [
    [distillation.materialVersion, 'approved'], [revised.materialVersion, 'approved'],
  ]);
  assert.equal(decisions[0].evidence.acceptance.taskId, validationFull.taskId);
  assert.equal(decisions[1].evidence.acceptance.taskId, normalized.taskId);
  console.log(JSON.stringify({ source: 'historical run status only, read-only',
    scope: 'controlled calls using the installed Cordis executor and isolated memory, CLIS and valves',
    selection: 'the audit driver applies instructions from index recall', candidate, distillation, revised,
    sources: sources.map(({ day, lines }) => ({ day, lines: lines.length })), recalledPrimitive, cases, decisions,
    challenges: [challenge.note, unattributed.note], revisedVersionRecalled: true }));
});
