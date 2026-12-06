import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';
import { approvalApplies, patternVersionOf, proposeApproval } from './pattern-approval.js';
import { patternIdentity, PATTERN_EVIDENCE_THRESHOLD } from './repair-patterns.js';

export const MAINLINE_BUILD = 'mainline-build';
const TIME_LIMIT_MS = 10 * 60_000;
const HASH = /^[a-f0-9]{64}$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const scriptName = 'scripts/mainline-build.mjs';
const hostVersion = sha256(JSON.stringify(['./mainline-build.js', './mainline-build-evidence.js', './store.js', './pattern-approval.js',
  './repair-patterns.js'].map((name) => sha256(readFileSync(new URL(name, import.meta.url))))));

// Bind the dispatcher, writer, verifier and target planner to the same policy version.
function implementationDigest(root) {
  const readFile = (name) => {
    const path = join(root, name);
    if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error('invalid_implementation');
    return readFileSync(path);
  };
  try {
    const manifestBytes = readFile('packages/dsh-mind-system/build.manifest.json');
    const manifest = JSON.parse(manifestBytes);
    if (manifest.rewritesFile !== 'scripts/build/rewrites.mjs') return null;
    const files = [scriptName, 'scripts/build-combined.mjs', 'scripts/verify-combined.mjs',
      'scripts/build/plan.mjs', manifest.rewritesFile];
    return sha256(JSON.stringify(['mainline-build:target-guard:v1', hostVersion, sha256(manifestBytes),
      ...files.map((name) => sha256(readFile(name)))]));
  } catch { return null; }
}

export function mainlineBuildReceipt(run) {
  return { taskId: run.task.taskId, taskRef: MAINLINE_BUILD, status: run.status, reason: run.reason,
    trigger: run.task.inputs?.trigger ?? 'unknown', phase: run.state.phase ?? null, steps: run.state.steps ?? [], selection: run.state.selection ?? null };
}

async function invoke(root, args, signal) {
  const script = join(root, scriptName);
  const check = args[0] === '--check';
  const result = { started: false, exitCode: null, signal: null, error: null };
  try {
    signal.throwIfAborted();
    if (realpathSync(script) !== script || !statSync(script).isFile()) throw new Error('invalid_script');
    const child = spawn(process.execPath, [script, ...args], { cwd: root, windowsHide: true,
      stdio: ['ignore', check ? 'pipe' : 'ignore', 'ignore'], shell: false, signal, killSignal: 'SIGKILL' });
    const chunks = [];
    let bytes = 0;
    child.stdout?.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= 1024 * 1024) chunks.push(chunk);
    });
    await new Promise((resolve) => {
      child.once('spawn', () => { result.started = true; });
      child.on('error', (error) => { result.error = error.code ?? 'spawn_failed'; });
      child.once('close', (code, termination) => { result.exitCode = code; result.signal = termination; resolve(); });
    });
    if (check && bytes <= 1024 * 1024 && [0, 3].includes(result.exitCode)) {
      const prefix = 'DSH_TARGET_SHA256=';
      const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter((line) => line.startsWith(prefix));
      const digest = lines.length === 1 ? lines[0].slice(prefix.length) : '';
      if (HASH.test(digest)) result.targetSha256 = digest;
    }
  } catch (error) { result.error = error.code ?? 'invocation_failed'; }
  if (signal.aborted) result.error = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'aborted';
  return result;
}

export function observeMainlineDecision(observer, identity) {
  const unknown = { status: 'unknown', identity, declarationSource: 'host_declared', semanticProof: false };
  if (typeof observer !== 'function') return unknown;
  try {
    const result = observer(Object.freeze({ ...identity }));
    const keys = Object.keys(identity);
    if (!result || !result.identity || Object.keys(result.identity).length !== keys.length
      || !keys.every((key) => result.identity[key] === identity[key])) return unknown;
    const dimensions = ['original_problem', 'context', 'reference_frame', 'premises'];
    const checks = {};
    for (const dimension of dimensions) {
      const item = result.checks?.[dimension];
      if (!item || !HASH.test(item.expected) || !HASH.test(item.observed)
        || typeof item.evidenceRef !== 'string' || !item.evidenceRef.trim() || item.evidenceRef.length > 512) return unknown;
      checks[dimension] = { expected: item.expected, observed: item.observed, evidenceRef: item.evidenceRef };
    }
    return { status: 'observed', identity, checks, declarationSource: 'host_declared', semanticProof: false };
  } catch { return unknown; }
}

export function diagnoseMainlineContext(pattern, observation) {
  const unknown = reason => ({ context_status: 'unknown', context_mismatch: null, current_context: null,
    genesis_context: null, context_delta: null, mismatch_reason: reason, basis: 'host_declared_digest_comparison',
    semanticProof: false, authorization: false });
  const source = pattern.source_context;
  const genesis = source?.genesis;
  const known = value => typeof value === 'string' && !!value.trim() && value.trim().toLowerCase() !== 'unknown';
  if (!genesis) return unknown('no_genesis');
  const complete = known(genesis.original_problem) && known(genesis.origin_reference_frame)
    && typeof genesis.creator_context === 'string' && !!genesis.creator_context.trim()
    && Array.isArray(genesis.explicit_premises) && genesis.explicit_premises.length > 0
    && genesis.explicit_premises.every(known) && Array.isArray(genesis.unknown_boundaries)
    && genesis.unknown_boundaries.every(value => typeof value === 'string' && value.trim())
    && typeof source.last_context_check === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(source.last_context_check)
    && Number.isFinite(Date.parse(source.last_context_check));
  if (!complete) return unknown('incomplete_genesis');
  const valid = values => Array.isArray(values) && values.length <= 64 && values.every(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 256);
  if (!valid(source.validated_in) || !valid(source.invalidated_in)) return unknown('invalid_context');
  const fields = ['scopeRef', 'trigger', 'toolName', 'recipeId', 'recipeVersion'];
  const identifiers = new Set(fields.map(key => `${key}:${pattern[key]}`));
  const invalidated = source.invalidated_in.filter(value => identifiers.has(value));
  if (invalidated.length) return { ...unknown('invalidated_context_identifier'), context_status: 'mismatch',
    context_mismatch: true, context_delta: invalidated, boundary_action: 'human_review' };
  if (source.invalidated_in.some(value => !/^(scopeRef|trigger|toolName|recipeId|recipeVersion):.+$/.test(value))) {
    return unknown('uncomparable_invalidated_context');
  }
  if (!known(genesis.creator_context)) return unknown('four_dimensions_unverified');
  if (observation?.status !== 'observed') return unknown('context_unknown');
  const expected = { original_problem: genesis.original_problem, context: genesis.creator_context,
    reference_frame: genesis.origin_reference_frame, premises: genesis.explicit_premises };
  const dimensions = Object.keys(expected);
  if (dimensions.some(key => observation.checks?.[key]?.expected !== sha256(JSON.stringify(expected[key])))) {
    return unknown('expected_digest_mismatch');
  }
  const delta = dimensions.filter(key => observation.checks[key].expected !== observation.checks[key].observed);
  return { context_status: delta.length ? 'mismatch' : 'match', context_mismatch: delta.length > 0,
    current_context: observation.checks.context.observed, genesis_context: observation.checks.context.expected,
    context_delta: delta, ...(delta.length ? { mismatch_reason: 'registered_identifiers_differ' } : {}),
    basis: 'host_declared_digest_comparison', semanticProof: false, authorization: false };
}

export function mainlineRuleUsage(patternId, patternVersion, diagnostic) {
  const { current_context, genesis_context, context_delta, context_status, context_mismatch, mismatch_reason } = diagnostic;
  return { rule_id: patternId, rule_version: patternVersion, current_context, genesis_context, context_delta,
    context_status, context_mismatch, ...(mismatch_reason ? { mismatch_reason } : {}) };
}

export function registerMainlineBuild(configuredRoot, store, { patterns = [], approvals = [], observeMainlineContext = null } = {}) {
  if (typeof configuredRoot !== 'string' || !isAbsolute(configuredRoot)
    || (process.platform === 'win32' && parse(configuredRoot).root.length <= 1)) return null;
  let root;
  try {
    root = realpathSync(configuredRoot);
    if (!statSync(root).isDirectory()) return null;
  } catch { return null; }
  const key = sha256(process.platform === 'win32' ? root.toLowerCase() : root);
  const lock = join(tmpdir(), `dsh-mainline-build-${key}.lock`);
  function inspectLearning(implementationSha256 = implementationDigest(root)) {
    const storeIdentity = store.getStoreIdentity();
    const base = { storeIdentity, workspaceSha256: key, implementationSha256, threshold: PATTERN_EVIDENCE_THRESHOLD };
    let evidence;
    try { evidence = store.getMainlineBuildEvidence({ workspaceRoot: root, implementationSha256 }); }
    catch { return { ...base, status: 'evidence_unavailable' }; }
    if (!implementationSha256 || storeIdentity.status !== 'available') return { ...base, evidence, status: 'identity_unavailable' };
    const context = { scopeRef: `${MAINLINE_BUILD}:${key}:${storeIdentity.identity}`, trigger: 'confirmed_build_drift',
      toolName: 'repair-target', recipeId: MAINLINE_BUILD, recipeVersion: implementationSha256,
      verifierId: 'mainline-build-check', verifierVersion: implementationSha256 };
    const { patternId } = patternIdentity(context);
    const pattern = { ...context, patternId,
      statement: 'Repair confirmed build drift only for the checked target digest. Evidence counts distinct target snapshots; task independence is unknown.',
      negativeType: 'out_of_scope_scenario', keywords: ['mainline-build', '--repair-target'], requiresHumanReview: true,
      source_context: { genesis: { original_problem: 'unknown', creator_context: 'unknown', origin_reference_frame: 'unknown',
        explicit_premises: ['unknown'], unknown_boundaries: ['unknown'] }, validated_in: [], invalidated_in: [],
        last_context_check: 'unknown' } };
    const thresholdMet = evidence.thresholdMet === true;
    return { ...base, evidence, status: thresholdMet ? 'candidate' : 'insufficient_evidence',
      ...(thresholdMet ? { candidate: { ...pattern, patternVersion: patternVersionOf(pattern), activatable: false } } : {}) };
  }
  function selectRepair(implementationSha256, targetSha256, run) {
    const learning = inspectLearning(implementationSha256);
    const fallback = { source: 'builtin_fallback', args: ['--repair'], targetSha256: targetSha256 ?? null, learning };
    if (!targetSha256 || !learning.candidate) return { ...fallback, reason: targetSha256 ? learning.status : 'target_unknown' };
    const candidate = learning.candidate;
    const registered = patterns.filter((entry) => entry?.patternId === candidate.patternId);
    const tickets = approvals.filter((ticket) => ticket?.patternId === candidate.patternId);
    const approved = registered[0];
    const ticket = tickets[0];
    let hit = false;
    if (registered.length === 1 && tickets.length === 1 && ticket.status === 'confirmed' &&
        Number.isSafeInteger(ticket.expiresAt) && typeof ticket.confirmedBy === 'string' && ticket.confirmedBy.trim() &&
        !ticket.confirmedBy.startsWith('automation:') && typeof ticket.approvalId === 'string' && ticket.approvalId &&
        typeof ticket.reviewTicket === 'string' && HASH.test(ticket.reviewTicket)) {
      try {
        hit = ['scopeRef', 'recipeId', 'recipeVersion', 'toolName', 'trigger', 'verifierId', 'verifierVersion'].every(
            (field) => approved[field] === candidate[field]) &&
          approvalApplies(ticket, approved).applies;
      } catch { /* Malformed registered bodies cannot authorize a dispatch. */ }
    }
    if (hit) {
      // Observation reports declarations only and never authorizes a different repair.
      const source = approved.source_context;
      const genesis = source?.genesis;
      const known = value => typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'unknown';
      const complete = genesis && known(genesis.original_problem) && known(genesis.origin_reference_frame)
        && typeof genesis.creator_context === 'string' && !!genesis.creator_context.trim()
        && Array.isArray(genesis.explicit_premises) && genesis.explicit_premises.length > 0
        && genesis.explicit_premises.every(known) && Array.isArray(genesis.unknown_boundaries)
        && genesis.unknown_boundaries.every(value => typeof value === 'string' && value.trim())
        && typeof source.last_context_check === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(source.last_context_check)
        && Number.isFinite(Date.parse(source.last_context_check));
      const reason = !genesis ? 'no_genesis' : complete ? 'context_unknown' : 'incomplete_genesis';
      const identity = { kind: 'mainline_phase_decision', taskId: run.task.taskId, runVersion: run.version,
        phase: 'repair', implementationSha256, targetSha256, patternId: approved.patternId, patternVersion: ticket.patternVersion };
      const mainline_context_observation = observeMainlineDecision(observeMainlineContext, identity);
      const diagnostic = diagnoseMainlineContext(approved, mainline_context_observation);
      return { ...fallback, reason: diagnostic.context_status === 'unknown' ? reason :
          diagnostic.context_status === 'match' ? 'context_declared_match' : 'context_mismatch', mainline_context_observation,
        context_diagnostic: diagnostic, rule_usage: mainlineRuleUsage(approved.patternId, ticket.patternVersion, diagnostic) };
    }
    return { ...fallback, reason: 'human_approval_required', nomination: proposeApproval(candidate, { requestedBy: MAINLINE_BUILD }) };
  }
  async function runMainlineBuild(callerSignal, trigger = 'runtime_run') {
    const taskId = `${MAINLINE_BUILD}:${randomUUID()}`;
    const deadlineAt = Date.now() + TIME_LIMIT_MS;
    const timeout = AbortSignal.timeout(TIME_LIMIT_MS);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    const implementationSha256 = implementationDigest(root);
    let run = store.createRun({ taskId, recipeId: MAINLINE_BUILD, recipeVersion: '1', scopeRef: MAINLINE_BUILD,
      workspaceRoot: root, goal: 'Verify the mainline build and repair confirmed drift.', inputs: { trigger }, deadlineAt },
    { mainlineBuild: true, ...(implementationSha256 ? { implementationSha256 } : {}) });
    const steps = [];
    let selection = null;
    const finish = (status, reason) => mainlineBuildReceipt(store.recordMainlineBuildState(taskId,
      { phase: null, steps, selection }, status, reason, run.version));
    try { mkdirSync(lock); }
    catch (error) { return finish('failed', error.code === 'EEXIST' ? 'repository_busy' : 'lock_unavailable'); }
    // Preserve the repository lock while descendants of an interrupted repair could still be writing.
    let releaseLock = true;
    try {
      for (const phase of ['initial_check', 'repair', 'verification']) {
        const currentDigest = implementationDigest(root);
        if (implementationSha256 !== currentDigest) return finish('failed', 'implementation_changed');
        run = store.setState(taskId, { phase, steps, selection }, { expectedVersion: run.version });
        if (phase === 'repair') {
          selection = selectRepair(implementationSha256, steps[0].targetSha256, run);
          run = store.setState(taskId, { phase, steps, selection }, { expectedVersion: run.version });
        }
        const result = await invoke(root, phase === 'repair' ? selection.args : ['--check'], signal);
        steps.push({ phase, ...result });
        if (result.error || result.signal !== null || result.exitCode === null) {
          if (phase === 'repair' && result.started) {
            releaseLock = false;
            return finish('reconciling', 'repair_interrupted_lock_retained');
          }
          return finish('failed', `${phase}_error`);
        }
        if (implementationSha256 !== implementationDigest(root)) return finish('failed', 'implementation_changed');
        if (phase === 'initial_check' && result.exitCode === 0) return finish('completed', 'already_current');
        if (phase === 'verification' && result.exitCode === 0) {
          return steps[1].exitCode === 0 ? finish('completed', 'repair_verified') : finish('failed', 'repair_failed');
        }
        // A repair reporting residual drift still needs an independent check against its target.
        if (phase === 'repair' && result.exitCode === 3) continue;
        if (result.exitCode !== (phase === 'initial_check' ? 3 : 0)) return finish('failed', `${phase}_failed`);
      }
    } finally { if (releaseLock) rmdirSync(lock); }
  }
  return Object.assign(runMainlineBuild, { inspectLearning });
}
