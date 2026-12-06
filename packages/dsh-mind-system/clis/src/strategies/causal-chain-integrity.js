export const POLICY_VERSION = 'causal-chain-integrity/1.1.0';
const EXPLORATION_VERSION = 'bridge-exploration/1';

const axis = value => typeof value === 'string' && value.trim().length > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

const explorationQuestions = {
  structural_duality: [
    '两端是否依赖同一条定义或约束？写出移除一端后另一端仍成立的预测。',
    '两端是否各自成立，只是在共同条件下同时变化？写出该条件改变时的预测。',
  ],
  cyclic: [
    '中间节点是否控制反馈增益或延迟？固定上游状态，比较其中一个条件改变后的结果。',
    '结果差异能否由时间窗口或共同输入解释？写出与杠杆点假设不同的预测。',
  ],
  unidirectional: [
    '中间步骤的完成状态是否决定下游结果？用已记录的完成与未完成场景形成预测。',
    '结果是否由更上游的条件决定？对同样的中间步骤写出上游条件改变后的预测。',
  ],
  nested: [
    '跨模块缺少的是状态或身份对应吗？检查上游输出与下游输入能否绑定到同一对象和版本。',
    '跨模块缺少的是时序或验收条件吗？预测同一上游输出在不同下游条件下的结果。',
  ],
};

function explorationPlan(causalType, from, to, intermediate) {
  return {
    version: EXPLORATION_VERSION,
    status: 'evidence_required',
    causal_type: causalType,
    from_axis: from,
    to_axis: to,
    missing_intermediate: intermediate,
    questions: [...explorationQuestions[causalType]],
    review_tool: 'clis_bridge_explore',
    instructions: [
      '给出 2–4 个可观测的中间维度假设，为同一上游状态下结果不同的案例逐一写出预测。',
      '可用 frame.observer 和 frame.criterion 声明观察者和判断标准，用 baseline_id 指定已登记的基线假设。',
      '发现组打平时，可用单列的 selection 案例对照基线并选出候选。用独立的 validation 案例复核候选，记录反例、回退与保留用例。',
      '用全部案例检查同一 source_state 是否对应不同结果。未观察到反例时，投影的充分性仍未知。比较结果仅描述所报告的预测。',
    ],
  };
}

const boundedText = (value, limit) => axis(value) && value.length <= limit && value === value.trim();

function observation({ id, evidence_ref, observed_outcome, phase }) {
  return { id, evidence_ref, observed_outcome, phase };
}

function projectionWitness(cases) {
  const firstBySource = new Map();
  for (const item of cases) {
    const first = firstBySource.get(item.source_state);
    if (!first) firstBySource.set(item.source_state, item);
    else if (first.observed_outcome !== item.observed_outcome) {
      return { source_state: item.source_state, cases: [observation(first), observation(item)] };
    }
  }
  return null;
}

function comparePredictions(validation, candidate_id, baseline_id) {
  const disagreements = [];
  const agreements = [];
  for (const item of validation) {
    const candidate_prediction = item.predictions[candidate_id];
    const baseline_prediction = item.predictions[baseline_id];
    const candidateMatches = candidate_prediction === item.observed_outcome;
    const baselineMatches = baseline_prediction === item.observed_outcome;
    let classification = 'both_mismatch';
    if (candidateMatches) classification = baselineMatches ? 'retained' : 'baseline_counterexample';
    else if (baselineMatches) classification = 'regression';
    const group = candidate_prediction === baseline_prediction ? agreements : disagreements;
    group.push({ ...observation(item), candidate_prediction, baseline_prediction, classification });
  }
  let regression = 'unknown';
  if (validation.length) regression = disagreements.some(row => row.classification === 'regression')
    ? 'observed' : 'not_observed';
  return { basis: 'reported_predictions', candidate_id, baseline_id, disagreements, agreements, regression };
}

/** Compare caller-declared predictions with separate discovery, selection and validation observations. */
export function reviewBridgeHypotheses({ hypotheses, cases, frame, baseline_id } = {}) {
  if (!Array.isArray(hypotheses) || hypotheses.length < 2 || hypotheses.length > 4
      || !hypotheses.every(h => record(h) && boundedText(h.id, 64) && boundedText(h.axis, 256))
      || new Set(hypotheses.map(h => h.id)).size !== hypotheses.length
      || !Array.isArray(cases) || cases.length > 24) throw new TypeError('Invalid bridge hypotheses or cases.');

  const ids = new Set(hypotheses.map(h => h.id));
  if (frame !== undefined && (!record(frame) || !boundedText(frame.observer, 256) || !boundedText(frame.criterion, 256))) {
    throw new TypeError('Frame requires an observer and criterion.');
  }
  if (baseline_id !== undefined && !ids.has(baseline_id)) throw new TypeError('Unknown baseline hypothesis ID.');
  const caseIds = new Set();
  const refs = new Set();
  const groups = new Map([['discovery', []], ['selection', []], ['validation', []]]);
  const discovery = groups.get('discovery');
  const selection = groups.get('selection');
  const validation = groups.get('validation');
  for (const item of cases) {
    if (!record(item) || !boundedText(item.id, 64) || caseIds.has(item.id)
        || !boundedText(item.evidence_ref, 512) || refs.has(item.evidence_ref)
        || !groups.has(item.phase)
        || !boundedText(item.source_state, 256) || !boundedText(item.observed_outcome, 256)
        || !record(item.predictions) || Object.keys(item.predictions).length !== ids.size
        || !Object.entries(item.predictions).every(([id, value]) => ids.has(id) && boundedText(value, 256))) {
      throw new TypeError('Each bridge case needs a unique ID, evidence reference and prediction for every hypothesis.');
    }
    caseIds.add(item.id);
    refs.add(item.evidence_ref);
    groups.get(item.phase).push(item);
  }

  const witness = projectionWitness(cases);
  // The comparison is only meaningful under an explicit observation frame.
  // Requiring the frame makes it a gate input, not a decorative echo.
  const comparisonEnabled = Boolean(frame && baseline_id);
  const report = (status, reason, extra = {}) => {
    const candidate = extra.candidate_id;
    const comparison = comparisonEnabled && candidate && candidate !== baseline_id
      ? comparePredictions(validation, candidate, baseline_id) : null;
    return {
      version: EXPLORATION_VERSION, status, reason,
      basis: frame ? 'caller_declared_with_frame' : 'caller_declared',
      discovery_cases: discovery.length, selection_cases: selection.length, validation_cases: validation.length,
      judgement_frame: frame ? { observer: frame.observer, criterion: frame.criterion } : null,
      projection: { status: witness ? 'counterexample_observed' : 'no_counterexample_observed', witness },
      behavior_comparison: comparison,
      ...extra,
    };
  };
  if (!projectionWitness(discovery)) return report('needs_evidence', 'missing_source_contrast');

  const matchesId = (item, id) => item.predictions[id] === item.observed_outcome;
  let fitted = hypotheses.filter(h => discovery.every(item => matchesId(item, h.id)));
  let tieBroken = false;
  // The selection group can break a discovery tie. Validation stays unused until a candidate is fixed.
  if (fitted.length > 1 && comparisonEnabled && selection.length) {
    const scored = fitted.map(h => {
      const comparison = comparePredictions(selection, h.id, baseline_id);
      return {
        h,
        regressions: comparison.disagreements.filter(row => row.classification === 'regression').length,
        improvements: comparison.disagreements.filter(row => row.classification === 'baseline_counterexample').length,
        matches: selection.filter(item => matchesId(item, h.id)).length,
      };
    });
    const best = scored.slice().sort((a, b) =>
      (a.regressions - b.regressions) || (b.improvements - a.improvements) || (b.matches - a.matches))[0];
    const unique = scored.filter(s => s.regressions === best.regressions
      && s.improvements === best.improvements && s.matches === best.matches).length === 1;
    if (unique && best.regressions === 0 && best.improvements > 0) {
      fitted = [best.h];
      tieBroken = true;
    }
  }
  if (fitted.length !== 1) return report('inconclusive', fitted.length ? 'multiple_discovery_matches' : 'no_discovery_match');
  const [candidate] = fitted;
  const selected = { candidate_id: candidate.id, candidate_axis: candidate.axis,
    ...(tieBroken ? {
      tie_broken_by: 'selection_baseline_comparison',
      selection_comparison: comparePredictions(selection, candidate.id, baseline_id),
    } : {}) };
  if (!validation.length) return report('needs_evidence', 'missing_validation', selected);
  if (!validation.every(item => matchesId(item, candidate.id))) return report('inconclusive', 'validation_mismatch', selected);
  const alternatives = hypotheses.filter(h => h !== candidate);
  if (alternatives.some(h => validation.every(item => matchesId(item, h.id)))) {
    return report('needs_evidence', 'validation_does_not_distinguish', selected);
  }
  return report('candidate_supported', 'discovery_and_validation_agree', selected);
}

/**
 * bridge_evidence describes the proposed from-to segment, supplied by its caller.
 * path is the complete ordered segment including its endpoints. known_axes is unordered.
 * irreversible is { status: 'none' | 'unresolved' | 'identified', axis?: string }.
 * Optional context_adaptation is { from_context, to_context, adaptation? }.
 * Different contexts require adaptation: { status: 'required' | 'complete', evidence_ref,
 * missing_intermediate? }; required additionally needs a nonempty missing_intermediate.
 * Omission preserves the legacy decision; these fields are caller-declared evidence.
 * from_independent_without_to is the observed result of removing the target axis.
 * modules is an array of { name, axes, causal_type, bridge_evidence?, clis_hints? }.
 * A nested module supplies its own evidence and hints for the same two endpoints.
 * pathPosition may implement a different deterministic path policy. Its return values
 * are 'inside', 'endpoint', 'outside', or 'unknown'. Use a new policyVersion for overrides.
 */
export function checkCausalChainIntegrity(input, options = {}) {
  const { policyVersion = POLICY_VERSION, maxDepth = 8, maxPathNodes = 256,
    dualityBridgeType = 'structural_duality', pathPosition } = options;
  if (!axis(policyVersion) || !axis(dualityBridgeType) || !positiveInteger(maxDepth)
      || !positiveInteger(maxPathNodes) || (pathPosition !== undefined && typeof pathPosition !== 'function')) {
    throw new TypeError('Invalid bridge policy configuration.');
  }

  const evidence = [];
  function verdict(result, reason, extra = {}) {
    return { result, reason, evidence: [...evidence], policy_version: policyVersion, ...extra };
  }
  const blocked = reason => verdict('blocked', reason);
  const { from_axis: from, to_axis: to, known_axes: axes, existing_bridges: bridges } = input ?? {};
  const construct = (missing_intermediate, reason, causalType) => verdict('construct_first', reason, {
    missing_intermediate, exploration: explorationPlan(causalType, from, to, missing_intermediate),
  });
  function evaluate(type, facts, hints, depth) {
    evidence.push(`causal_type=${type}`);
    if (type === 'unknown') return verdict('blocked', '因果类型未知，禁止桥接', { causal_type_misjudged: true });
    if (!axis(from) || !axis(to) || from === to || !axis(input?.proposed_bridge)
        || !Array.isArray(axes) || !axes.every(axis) || !axes.includes(from) || !axes.includes(to)
        || !Array.isArray(bridges) || !bridges.every(b => record(b) && axis(b.from) && axis(b.to) && axis(b.type))
        || !record(facts) || !record(hints)) return blocked('桥接输入或端点证据不完整');

    function position(node) {
      if (node === from || node === to) return 'endpoint';
      if (pathPosition) {
        const result = pathPosition({ node, from, to, facts, known_axes: axes, maxPathNodes });
        return ['inside', 'outside', 'unknown'].includes(result) ? result : 'unknown';
      }
      const path = facts.path;
      if (!Array.isArray(path) || path.length < 2 || path.length > maxPathNodes || path[0] !== from
          || path.at(-1) !== to || !path.every(n => axis(n) && axes.includes(n))
          || path.slice(1, -1).some(n => n === from || n === to)) return 'unknown';
      return path.includes(node) ? 'inside' : 'outside';
    }

    function oneWay() {
      const upstream = hints.upstream_cause;
      let misjudged = false;
      if (upstream !== undefined) {
        if (!axis(upstream)) return blocked('上游原因标识无效');
        const located = position(upstream);
        evidence.push(`upstream=${upstream}:${located}`);
        if (located === 'unknown') return blocked('上游原因与桥接路径的关系未验证');
        misjudged = located === 'outside';
      }
      const step = facts.irreversible;
      evidence.push(`irreversible=${step?.status ?? 'unknown'}`);
      let result;
      if (step?.status === 'none') result = verdict('direct_bridge', '已确认路径上无不可逆中间环节');
      else if (step?.status === 'identified' && axis(step.axis) && position(step.axis) === 'inside') {
        evidence.push(`intermediate=${step.axis}`);
        result = construct(step.axis, '先展开已识别的不可逆中间环节', 'unidirectional');
      } else if (step?.status === 'unresolved' || step?.status === 'identified') {
        result = blocked('中间环节不可逆但未展开');
      } else result = blocked('路径的不可逆性未验证');
      return misjudged ? { ...result, causal_type_misjudged: true } : result;
    }

    switch (type) {
      case 'structural_duality': {
        evidence.push(`duality_check=${hints.duality_check ?? 'unknown'}`,
          `from_independent_without_to=${facts.from_independent_without_to ?? 'unknown'}`);
        if (hints.duality_check === false) return construct('对偶关系未验证', '对偶复核未通过', type);
        if (facts.from_independent_without_to === true) {
          return { ...oneWay(), causal_type_misjudged: true };
        }
        if (facts.from_independent_without_to !== false && hints.duality_check !== true) {
          return construct('对偶关系未验证', '缺少相互定义的证据', type);
        }
        const prior = bridges.find(b => b.type === dualityBridgeType);
        if (!prior) return verdict('direct_bridge', '对偶成立，未发现同类型既有桥接');
        evidence.push(`prior=${prior.from}->${prior.to}:${prior.type}`);
        return verdict('transfer', '可迁移已有的同类型对偶桥接');
      }
      case 'cyclic': {
        const node = hints.leverage_point;
        if (!axis(node)) return blocked('杠杆点未识别，无法判断桥接是否绕过关键节点');
        const located = position(node);
        evidence.push(`leverage_point=${node}:${located}`);
        if (node === to) return verdict('transfer', '目标维度即杠杆点');
        if (located === 'inside') return construct(node, '先展开路径中的杠杆点', type);
        if (located === 'unknown') return blocked('杠杆点与桥接路径的关系未验证');
        return verdict('direct_bridge', '桥接未绕过路径中的杠杆点');
      }
      case 'unidirectional': return oneWay();
      case 'nested': {
        const modules = facts.modules;
        if (!Array.isArray(modules) || !modules.every(m => record(m) && axis(m.name)
            && Array.isArray(m.axes) && m.axes.every(axis)) || new Set(modules.map(m => m.name)).size !== modules.length) {
          return blocked('子模块证据缺失或标识不唯一');
        }
        const left = modules.filter(m => m.axes.includes(from));
        const right = modules.filter(m => m.axes.includes(to));
        if (left.length !== 1 || right.length !== 1) return blocked('端点的子模块归属未确定');
        const [a] = left, [b] = right;
        evidence.push(`modules=${a.name}:${a.causal_type}->${b.name}:${b.causal_type}`);
        if (a !== b) {
          const known = ['cyclic', 'unidirectional', 'structural_duality', 'nested'];
          if (known.includes(a.causal_type) && known.includes(b.causal_type) && a.causal_type !== b.causal_type) {
            return construct('跨类型接口层', '端点分属不同因果类型的子模块', type);
          }
          return blocked('跨模块桥接缺少接口证据');
        }
        if (depth >= maxDepth) return blocked('子模块复核达到策略深度上限');
        return evaluate(a.causal_type, a.bridge_evidence ?? {}, a.clis_hints ?? {}, depth + 1);
      }
      default: return blocked('无效的因果类型');
    }
  }
  const context = input?.bridge_context;
  const hints = input?.clis_hints ?? {};
  const effectiveHints = record(hints) && hints.leverage_point === undefined && axis(context?.leverage_point_hint)
    ? { ...hints, leverage_point: context.leverage_point_hint } : hints;
  const decision = evaluate(input?.causal_type, input?.bridge_evidence ?? {}, effectiveHints, 0);
  if (context?.has_unresolved_intermediate === true && ['direct_bridge', 'transfer'].includes(decision.result)) {
    evidence.push('bridge_context.has_unresolved_intermediate=true');
    return { ...decision, result: 'blocked', reason: '分类上下文仍有未展开的中间环节', evidence: [...evidence] };
  }
  if (!['direct_bridge', 'transfer'].includes(decision.result)) return decision;
  const contextual = input?.bridge_evidence?.context_adaptation;
  if (contextual === undefined) return decision;
  if (!record(contextual) || !axis(contextual.from_context) || !axis(contextual.to_context)) {
    return blocked('情境适配证据不完整');
  }
  evidence.push(`context_adaptation=${contextual.from_context}->${contextual.to_context}`);
  if (contextual.from_context === contextual.to_context) return { ...decision, evidence: [...evidence] };
  const adaptation = contextual.adaptation;
  if (!record(adaptation) || !['required', 'complete'].includes(adaptation.status)
      || !axis(adaptation.evidence_ref)
      || (adaptation.status === 'required' && !axis(adaptation.missing_intermediate))) {
    return blocked('不同情境的适配证据不完整');
  }
  evidence.push(`context_adaptation.status=${adaptation.status}`, `context_adaptation.evidence_ref=${adaptation.evidence_ref}`);
  if (adaptation.status === 'complete') return { ...decision, evidence: [...evidence] };
  return { ...decision, result: 'context_construct_first', reason: '不同情境需要先构建适配环节',
    evidence: [...evidence], missing_intermediate: adaptation.missing_intermediate,
    exploration: explorationPlan(input.causal_type, from, to, adaptation.missing_intermediate) };
}
