import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { validateRepairAction } from './analyzer.js';
import { createProbeRegistry, probeIo, runEvidenceProbe } from './probes.js';
import { isAbsolute, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { validateAuthoritySnapshot } from './store.js';
import { recipeIdentity } from './recipe-factory.js';
import { admitCandidate } from './admission.js';
import { selectUniqueRuleFallback } from './decision-client.js';
import { createStepDecisions, validateStepDecisionPolicy } from './step-decisions.js';
import { RuntimeContractError, failureCode, jsonSnapshot, requireString, validateCandidate, validateTask, validateVerification } from './contracts.js';
import { createCheckpoint, planRollbackTo, settleRollback } from './rollback.js';

const fail = (code, message) => { throw new RuntimeContractError(code, message); };
const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};
const snapshot = (value) => deepFreeze(jsonSnapshot(value));
const within = (root, target) => {
  const name = relative(root, target);
  return name === '' || (name !== '..' && !name.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(name));
};

/** Trusted recipe callbacks are registered by the embedding application, never by a model. */
function registerRecipe(input) {
  requireString(input?.id, 'recipe.id');
  requireString(input.version, 'recipe.version');
  requireString(input.ruleVersion, 'recipe.ruleVersion');
  requireString(input.verifier?.id, 'verifier.id');
  requireString(input.verifier?.version, 'verifier.version');
  if (!Array.isArray(input.allowedTools) || !input.allowedTools.length
    || !Array.isArray(input.requiredPreconditionIds) || !Array.isArray(input.postconditionIds)
    || !input.postconditionIds.length || typeof input.candidates !== 'function'
    || typeof input.verifier.verify !== 'function' || !input.preconditions
    || !Number.isSafeInteger(input.verificationIoReserve) || input.verificationIoReserve < 0) {
    fail('invalid_recipe', 'Recipe callbacks, conditions, tools, and verifier reservation must be registered.');
  }
  for (const id of [...input.allowedTools, ...input.requiredPreconditionIds, ...input.postconditionIds]) requireString(id, 'recipe identifier');
  if (!input.toolEffects || typeof input.toolEffects !== 'object'
    || input.allowedTools.some((name) => !Object.hasOwn(input.toolEffects, name)
      || !['read', 'reversible_write'].includes(input.toolEffects[name]))) {
    fail('invalid_recipe', 'Each tool needs a trusted supported effect declaration.');
  }
  for (const id of input.requiredPreconditionIds) {
    if (typeof input.preconditions[id] !== 'function') fail('invalid_recipe', 'Every mandatory precondition needs a callback.');
  }
  return Object.freeze({ ...input, allowedTools: Object.freeze([...input.allowedTools]),
    requiredPreconditionIds: Object.freeze([...input.requiredPreconditionIds]),
    postconditionIds: Object.freeze([...input.postconditionIds]),
    fallbackRule: input.fallbackRule === undefined ? null : snapshot(input.fallbackRule),
    toolEffects: Object.freeze({ ...input.toolEffects }),
    preconditions: Object.freeze({ ...input.preconditions }), verifier: Object.freeze({ ...input.verifier }) });
}

export class RuntimeScheduler {
  #store;
  #recipes = new Map();
  #recipeIdentities = new Map();
  #executor;
  #tools;
  #validateArguments;
  #decisionClient;
  #decisionPolicy;
  #admit;
  #now;
  #monotonicNow;
  #active = new Set();
  #probes = [];
  #nativeBinding;
  #nativeTask;
  #nativeContextBinding;
  #nativeContextTask;
  #bindGeneratedRecipes;

  constructor({ store, recipes, executor, tools, validateArguments, decisionClient = null,
    decisionPolicy = null, admission = admitCandidate, probes = [], now = Date.now, monotonicNow = () => performance.now(),
    nativeBinding = undefined, nativeTask = undefined, nativeAuthority = undefined, bindGeneratedRecipes = false,
    nativeContextBinding = undefined, nativeContextTask = undefined }) {
    if (!store || !executor || typeof executor.execute !== 'function' || !Array.isArray(recipes)
      || typeof admission !== 'function' || typeof validateArguments !== 'function') {
      fail('invalid_runtime', 'Store, registered recipes, executor, admission and argument validation are required.');
    }
    if (typeof bindGeneratedRecipes !== 'boolean') fail('invalid_runtime', 'Recipe binding mode must be a boolean.');
    this.#bindGeneratedRecipes = bindGeneratedRecipes;
    this.#store = store;
    if ((nativeContextBinding === undefined) !== (nativeContextTask === undefined)) fail('invalid_runtime', 'Native context binding and task must be supplied together.');
    this.#nativeContextTask = nativeContextTask === undefined ? undefined : snapshot(validateTask(nativeContextTask));
    this.#nativeContextBinding = nativeContextBinding === undefined ? undefined : snapshot(nativeContextBinding);
    if (this.#nativeContextBinding && this.#nativeContextBinding.nativeRef !== this.#nativeContextTask.taskId) {
      fail('native_task_drift', 'Native context binding and task must match.');
    }
    this.#nativeTask = nativeTask === undefined ? undefined : snapshot(validateTask(nativeTask));
    if ((nativeBinding === undefined) !== (this.#nativeTask === undefined)
      || (nativeBinding === undefined) !== (nativeAuthority === undefined)) fail('invalid_runtime', 'Native binding, task and authority must be supplied together.');
    this.#nativeBinding = nativeBinding === undefined ? undefined : snapshot({ ...nativeBinding,
      authority: validateAuthoritySnapshot(nativeAuthority) });
    if (this.#nativeBinding && (this.#nativeBinding.nativeRef !== this.#nativeTask.taskId
      || this.#nativeBinding.authority.scopeRef !== this.#nativeTask.scopeRef)) fail('native_task_drift', 'Native binding and task must match.');
    this.#executor = executor;
    this.#tools = tools;
    this.#validateArguments = validateArguments;
    this.#decisionClient = decisionClient;
    this.#decisionPolicy = decisionPolicy === null ? null : snapshot(decisionPolicy);
    if (this.#decisionPolicy?.version === 'decision.v1') validateStepDecisionPolicy(this.#decisionPolicy, decisionClient);
    this.#admit = admission;
    this.#now = now;
    this.#monotonicNow = monotonicNow;
    this.#probes = createProbeRegistry(probes);
    for (const input of recipes) {
      const recipe = registerRecipe(input);
      const key = `${recipe.id}:${recipe.version}`;
      if (this.#recipes.has(key)) fail('duplicate_recipe', 'A recipe version may be registered only once.');
      const identity = recipeIdentity(input);
      if (identity === null && input.ruleVersion.startsWith('generated:')) fail('recipe_identity_unverifiable', 'Generated recipe identity is unavailable.');
      this.#recipes.set(key, recipe);
      if (identity !== null) this.#recipeIdentities.set(key, identity);
    }
  }

  async run(input, options) { return this.#run(input, options); }

  async repair(taskId, analysisId, options) {
    requireString(analysisId, 'analysisId');
    if (this.#store.getAcceptanceBinding?.(taskId)) fail('acceptance_recovery_unavailable', 'Bound task repair is unavailable.');
    const recipeOutcome = this.#store.getRecipeOutcome?.(taskId);
    if (recipeOutcome && recipeOutcome.coverage !== 'unbound') {
      fail('recipe_recovery_unavailable', 'Recipe-bound task repair is unavailable until identity drift can be checked.');
    }
    return this.#run(this.#store.getRun(taskId).task, options, analysisId);
  }

  /** Reject caller-declared reconciliation until the host can authenticate terminal attempt evidence. */
  reconcile(taskId, { authority, signal = new AbortController().signal, resolutions } = {}) {
    const run = this.#store.getRun(taskId);
    if (this.#store.getAcceptanceBinding?.(taskId)) fail('acceptance_recovery_unavailable', 'Bound task reconciliation is unavailable.');
    if (!authority || authority.scopeRef !== run.task.scopeRef || !authority.agent
      || authority.agent !== this.#executor.agent) {
      fail('authority_agent_mismatch', 'Reconciliation requires the explicit task caller.');
    }
    if (!(signal instanceof AbortSignal)) fail('invalid_runtime', 'A caller-owned AbortSignal is required.');
    signal.throwIfAborted();
    if (run.status !== 'reconciling') fail('not_reconciling', 'Only a frozen run needs reconciliation.');
    const unresolved = new Map(this.#store.listUnresolved(taskId).map((item) => [item.attemptId, item]));
    if (!Array.isArray(resolutions) || !resolutions.length) fail('invalid_reconciliation', 'Explicit per-attempt resolutions are required.');
    if (resolutions.length !== unresolved.size || new Set(resolutions.map((item) => item?.attemptId)).size !== resolutions.length) {
      fail('invalid_reconciliation', 'Every frozen attempt needs exactly one resolution.');
    }
    for (const item of resolutions) {
      if (!unresolved.has(item?.attemptId)) fail('invalid_reconciliation', 'The resolution names an attempt that is not frozen.');
      if (typeof item.evidenceRef !== 'string' || !item.evidenceRef || item.evidenceRef.length > 1024) {
        fail('invalid_reconciliation', 'Every resolution needs a bounded external evidence reference.');
      }
      if (!['applied', 'absent'].includes(item.resolution)) fail('invalid_reconciliation', 'Invalid reconciliation resolution.');
    }
    fail('reconciliation_unavailable', 'Authenticated per-attempt terminal evidence is unavailable.');
  }

  /** Bounded persisted repair state for the next candidate decision; does not start or resume work. */
  nextRepairContext(taskId, { authority } = {}) {
    const run = this.#store.getRun(taskId);
    if (!authority || authority.scopeRef !== run.task.scopeRef || !authority.agent
      || authority.agent !== this.#executor.agent) {
      fail('authority_agent_mismatch', 'Persisted repair state requires the explicit task caller.');
    }
    return Object.freeze({ taskId, status: run.status, reason: run.reason,
      history: Object.freeze(this.#store.readRepairTrace(taskId).map((item) => Object.freeze(item))) });
  }

  async #run(input, { authority, signal = new AbortController().signal, decisionMode = 'rules', distillationGoal } = {}, repairAnalysisId = null) {
    const task = snapshot(validateTask(input));
    if (this.#nativeTask && JSON.stringify(task) !== JSON.stringify(this.#nativeTask)) fail('native_task_drift', 'The native task changed.');
    if (this.#nativeContextTask && !isDeepStrictEqual(task, this.#nativeContextTask)) fail('native_task_drift', 'The native context task changed.');
    const baseRecipe = this.#recipes.get(`${task.recipeId}:${task.recipeVersion}`);
    if (!baseRecipe) fail('recipe_not_registered', 'The task recipe version is not registered.');
    let recipe = baseRecipe;
    let repairId = null;
    let repairContext = null;
    let repairCandidate = null;
    let repairHistory = Object.freeze([]);
    let probeIds = null;
    let rollbackTarget = null;
    if (!authority || authority.scopeRef !== task.scopeRef || !Array.isArray(authority.allowedTools)
      || !authority.allowedTools.length || typeof authority.workspaceRoot !== 'string') {
      fail('authority_unavailable', 'Explicit task authority is required before reading task files.');
    }
    if (!authority.agent || this.#executor.agent !== authority.agent) {
      fail('authority_agent_mismatch', 'Admission and dispatch must share the same explicit caller agent.');
    }
    const root = fs.realpathSync(authority.workspaceRoot);
    if (fs.realpathSync(task.workspaceRoot) !== root) fail('scope_denied', 'The task workspace is outside the authorized root.');
    const trustedAuthority = Object.freeze({ ...authority, workspaceRoot: root,
      allowedTools: Object.freeze([...authority.allowedTools]) });
    if (this.#nativeBinding) {
      const actual = validateAuthoritySnapshot({ schemaVersion: 1, scopeRef: trustedAuthority.scopeRef,
        workspaceRoot: root, allowedTools: trustedAuthority.allowedTools });
      if (!isDeepStrictEqual(actual, this.#nativeBinding.authority)) fail('native_authority_drift', 'Native authority changed before dispatch.');
    }
    if (!['rules', 'provider'].includes(decisionMode)) fail('invalid_decision_mode', 'An explicit supported decision mode is required.');
    if (!(signal instanceof AbortSignal)) fail('invalid_runtime', 'A caller-owned AbortSignal is required.');
    if (this.#active.has(task.taskId)) fail('run_in_progress', 'This task is already executing.');
    this.#active.add(task.taskId);
    let created = false;
    // Every write below carries this fence, so a superseded worker cannot dispatch or settle anything.
    let fence;
    const deadlineMono = this.#monotonicNow() + Math.max(0, task.deadlineAt - this.#now());
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([signal, controller.signal]);
    let timer;
    const expired = () => this.#now() >= task.deadlineAt || this.#monotonicNow() >= deadlineMono;
    const armDeadline = () => {
      if (expired()) controller.abort('runtime deadline');
      else timer = setTimeout(armDeadline, Math.max(1, Math.min(2_147_483_647, deadlineMono - this.#monotonicNow())));
    };
    const current = () => this.#store.getRun(task.taskId);
    const checkNativeBinding = () => {
      if (this.#nativeBinding && (!isDeepStrictEqual(this.#store.getAcceptanceBinding(task.taskId), this.#nativeBinding)
        || !isDeepStrictEqual(current().task, this.#nativeTask))) {
        fail('native_binding_drift', 'Persisted native binding or task changed.');
      }
      if (this.#nativeContextBinding && (!isDeepStrictEqual(this.#store.getNativeContextBinding(task.taskId), this.#nativeContextBinding)
        || !isDeepStrictEqual(current().task, this.#nativeContextTask))) {
        fail('native_context_drift', 'Persisted native context binding or task changed.');
      }
    };
    const version = () => ({ expectedVersion: current().version, ...(fence === undefined ? {} : { fence }) });
    const check = () => {
      if (expired()) fail('budget_exceeded', 'The runtime deadline has elapsed.');
      if (combinedSignal.aborted) fail('runtime_cancelled', 'The runtime was cancelled.');
    };
    const observe = (kind, payload) => this.#store.observe(task.taskId, kind, payload, version());
    const charge = (kind, amount = 1) => {
      check();
      return this.#store.reserveBudget(task.taskId, kind, amount, version());
    };
    const io = (phase, reservation = null) => {
      const invoke = (operation, target, ...args) => {
        check();
        if (typeof target !== 'string' || !within(root, resolve(target))) fail('scope_denied', 'Recipe I/O must stay inside the authorized root.');
        if (reservation) {
          if (reservation.remaining < 1) fail('io_reservation_exceeded', 'The verifier exceeded its registered I/O reservation.');
          reservation.remaining--;
        } else charge('ioOperations');
        if (operation === 'readFileSync') {
          if (args.length > 1 || (args[0] !== undefined && args[0] !== 'utf8')) {
            fail('invalid_io_options', 'Read-only recipe I/O accepts buffers or UTF-8 text, not custom file flags.');
          }
          if (!within(root, fs.realpathSync(target))) fail('scope_denied', 'Recipe I/O resolved outside the authorized root.');
          if (fs.statSync(target).size > 4 * 1024 * 1024) fail('runtime_io_limit', 'A recipe file exceeds the bounded read size.');
        } else if (args.length) fail('invalid_io_options', 'Recipe metadata operations do not accept custom options.');
        const result = fs[operation](target, ...args);
        if (operation === 'realpathSync' && !within(root, result)) fail('scope_denied', 'A canonical path escaped the authorized root.');
        observe('io_observed', { phase, operation, path: target });
        check();
        return result;
      };
      return Object.freeze(Object.fromEntries(['readFileSync', 'lstatSync', 'realpathSync']
        .map((operation) => [operation, (target, ...args) => invoke(operation, target, ...args)])));
    };
    const unknownVerification = (reason) => ({ status: 'unknown', progress: 'unknown', goalSatisfied: null,
      verifierId: recipe.verifier.id, verifierVersion: recipe.verifier.version, evidenceRefs: [], reason });
    const failVerification = (reason) => ({ ...unknownVerification(reason), status: 'fail', progress: 'unchanged', goalSatisfied: false });
    const stop = (status, reason) => this.#store.stopRun(task.taskId, status, reason, version());
    let attemptId = null;
    try {
      if (repairAnalysisId !== null) {
        check();
        const analysis = this.#store.getAnalysis(task.taskId, repairAnalysisId);
        if (!analysis?.result || analysis.status !== 'proposed') fail('repair_not_proposed', 'A persisted proposal is required.');
        const proposal = validateRepairAction(analysis.result.repair, { allowedEvidenceRefs: analysis.evidenceRefs });
        if (!['retry_with', 'abort', 'gather_evidence', 'rollback_to'].includes(proposal.kind)) fail('repair_branch_unavailable', 'This repair branch requires its dedicated native controller.');
        probeIds = proposal.kind === 'gather_evidence' ? Object.freeze([...proposal.probeIds]) : null;
        const previousAttempt = this.#store.getLatestAttempt(task.taskId);
        if (proposal.kind === 'rollback_to') {
          // Decide from recorded facts, never from the proposal's own claim of safety: the checkpoint must
          // exist for this task, and every attempt since it must declare an effect we can actually undo.
          const target = this.#store.getCheckpoint(task.taskId, proposal.checkpointId);
          if (!target) fail('invalid_rollback', 'The proposals rolled-back-to checkpoint is not recorded for this task.');
          const since = this.#store.readAttemptsAfter(task.taskId, proposal.checkpointId);
          // Only settled attempts prove what they did; an unresolved one means the world is unknown.
          if (since.some((item) => item.status !== 'settled')) {
            fail('rollback_requires_reconciliation', 'Attempts after the checkpoint must be settled before a rollback.');
          }
          const effects = since.map((item) => item.candidate?.effect).filter(Boolean);
          const blockers = [...new Set(effects.filter((effect) => !['read', 'reversible_write'].includes(effect)))];
          if (blockers.length) {
            fail('not_compensable', `Effects recorded after the checkpoint cannot be undone: ${blockers.join(', ')}.`);
          }
          rollbackTarget = Object.freeze({ checkpointId: proposal.checkpointId, checkpoint: target,
            requiresCompensation: effects.includes('reversible_write') });
        }
        if (proposal.kind === 'retry_with') {
          const policy = baseRecipe.repairPolicy;
          if (!policy || typeof policy.prepare !== 'function') fail('repair_policy_unavailable', 'A native template repair policy must be registered.');
          repairContext = await policy.prepare({ task, state: snapshot(current().state), previousAttempt });
          recipe = registerRecipe({ ...baseRecipe, allowedTools: policy.allowedTools, toolEffects: policy.toolEffects,
            requiredPreconditionIds: policy.requiredPreconditionIds, preconditions: policy.preconditions,
            postconditionIds: baseRecipe.postconditionIds, verifier: baseRecipe.verifier,
            verificationIoReserve: baseRecipe.verificationIoReserve });
          repairCandidate = snapshot(proposal.candidate);
        }
        const category = previousAttempt?.verification?.status === 'fail' && previousAttempt.outcome?.status === 'succeeded'
          ? 'verification_failed' : previousAttempt?.verification?.status === 'pass' ? 'no_progress'
            : previousAttempt ? `execution_error:${failureCode(previousAttempt.outcome?.error, 'tool_failed')}` : 'plan_gap';
        const signature = createHash('sha256').update(JSON.stringify({ recipeId: task.recipeId,
          recipeVersion: task.recipeVersion, scopeRef: task.scopeRef, verifierId: baseRecipe.verifier.id,
          verifierVersion: baseRecipe.verifier.version, category })).digest('hex');
        const reservation = this.#store.startRepair(task.taskId, repairAnalysisId, { ...version(), signature });
        repairId = reservation.repairId;
        created = true;
        if (proposal.kind === 'abort') return reservation.run;
      } else {
        const identity = this.#recipeIdentities.get(`${task.recipeId}:${task.recipeVersion}`);
        this.#store.createRun(task, { ...(this.#nativeBinding === undefined ? {} : { acceptanceBinding: this.#nativeBinding }),
          ...(this.#nativeContextBinding === undefined ? {} : { nativeContextBinding: this.#nativeContextBinding }),
          ...(distillationGoal === undefined ? {} : { distillationGoal }),
          ...(!this.#bindGeneratedRecipes || identity === undefined ? {} : { recipeBinding: { recipeId: baseRecipe.id, version: baseRecipe.version, identity } }) });
        created = true;
      }
      // Single writer: take a fenced lease so any previously running worker loses write authority.
      const leased = this.#store.acquireLease(task.taskId, { expectedVersion: current().version,
        ownerId: `scheduler:${createHash('sha256').update(`${task.taskId}:${this.#now()}:${Math.random()}`).digest('hex').slice(0, 16)}` });
      fence = leased.fence;
      armDeadline();
      check();
      if (repairId === null) {
        const initialState = recipe.prepare
          ? await recipe.prepare({ task, io: io('prepare'), signal: combinedSignal }) : {};
        check();
        this.#store.setState(task.taskId, snapshot(initialState), version());
      }
      let noProgress = 0;
      let previousProgressKey = null;
      repairHistory = Object.freeze(this.#store.readRepairTrace(task.taskId).map((item) => Object.freeze(item)));
      if (probeIds) {
        const outcome = await runEvidenceProbe({ store: this.#store, probes: this.#probes, task,
          authority: trustedAuthority, probeIds, signal: combinedSignal,
          io: probeIo({ workspaceRoot: root, charge: () => charge('ioOperations') }),
          putEvidence: (label, value) => this.#store.putEvidence(task.taskId, label, value, version()) });
        observe('repair_evidence_gathered', jsonSnapshot(outcome));
        this.#store.finishRepair(task.taskId, repairId, { ...version(), status: 'observed' });
        return this.#store.getRun(task.taskId);
      }
      if (rollbackTarget) {
        // Plan against recorded facts: the plan refuses a drifted environment or an undoable-effect class,
        // so this call is where the rollback can still legitimately turn into a refusal.
        const currentEnvironment = { recipeId: task.recipeId, recipeVersion: task.recipeVersion,
          scopeRef: task.scopeRef, workspaceRoot: root };
        const plan = planRollbackTo({ checkpoint: createCheckpoint({ taskId: task.taskId,
          stepIndex: rollbackTarget.checkpoint.stepIndex, state: rollbackTarget.checkpoint.state,
          environment: rollbackTarget.checkpoint.environment,
          evidenceRef: rollbackTarget.checkpoint.evidenceRef }), current: currentEnvironment,
          // A read-only history needs no compensation; a reversible write does, which is why it is refused
          // here rather than pretended to be restored.
          effect: rollbackTarget.requiresCompensation ? 'reversible_write' : 'read' });
        if (!plan.allowed) {
          this.#store.finishRepair(task.taskId, repairId, { ...version(), status: 'blocked', reason: plan.reason });
          observe('repair_rollback_refused', { reason: plan.reason });
          return this.#store.getRun(task.taskId);
        }
        // Restore atomically, then re-verify through the registered verifier: a rollback is never reported
        // complete on the strength of the write alone.
        // restoreCheckpoint already records the audit event, and the run version it hands back is what the
        // verification below must be pinned to.
        const restored = this.#store.restoreCheckpoint(task.taskId, rollbackTarget.checkpointId, version());
        let verification;
        try {
          verification = validateVerification(await recipe.verifier.verify({ task, state: restored.state,
            candidate: null, io: io('verification'), signal: combinedSignal }));
        } catch (failure) {
          verification = unknownVerification(failureCode(failure));
        }
        const settled = settleRollback({ plan });
        check();
        // A rollback settles as `restored` only when the restored state re-verifies. Anything else is a blocked
        // repair with the verifier's own reason: an unverified restore must not be reported as completed, and
        // `unknown` would be a lie here because the run is not reconciling an uncertain effect.
        this.#store.finishRepair(task.taskId, repairId, verification.status === 'pass' && settled.completed
          ? { ...version(), status: 'restored' }
          : { ...version(), status: 'blocked', reason: `rollback_unverified:${verification.reason ?? verification.status}` });
        observe('repair_rollback_settled', { status: verification.status === 'pass' ? settled.status : 'unverified',
          verification: verification.status });
        return this.#store.getRun(task.taskId);
      }
      while (current().status === 'running') {
        check();
        const state = snapshot(current().state);
        const generated = repairId !== null ? [repairCandidate]
          : await recipe.candidates({ task, state, repairHistory, io: io('candidate'), signal: combinedSignal });
        check();
        if (!Array.isArray(generated) || generated.length === 0) { stop('waiting_analysis', 'plan_gap'); break; }
        const candidates = generated.map((item) => snapshot(validateCandidate(item)));
        if (new Set(candidates.map((candidate) => candidate.candidateId)).size !== candidates.length) {
          fail('invalid_candidate', 'Generated candidate identities must be unique.');
        }
        for (const candidate of candidates) {
          if (candidate.postconditionIds.some((id) => !recipe.postconditionIds.includes(id))
            || recipe.postconditionIds.some((id) => !candidate.postconditionIds.includes(id))) {
            fail('verifier_binding_mismatch', 'The candidate must use the registered postconditions.');
          }
        }
        observe('candidates_generated', { candidateIds: candidates.map((candidate) => candidate.candidateId) });
        const admissionFor = async (candidate, phase) => {
          let budgetFailure = null;
          const wrappedRecipe = { ...recipe, preconditions: Object.fromEntries(Object.entries(recipe.preconditions)
            .map(([id, condition]) => [id, async (args) => {
              try { return await condition({ ...args, state, repairContext, io: io(phase) }); }
              catch (failure) {
                if (['budget_exceeded', 'runtime_cancelled'].includes(failureCode(failure))) budgetFailure = failure;
                throw failure;
              }
            }])) };
          const decision = await this.#admit({ task, candidate, authority: trustedAuthority,
            recipe: wrappedRecipe, tools: this.#tools, validateArguments: this.#validateArguments, signal: combinedSignal });
          if (budgetFailure) throw budgetFailure;
          observe('admission_decided', { candidateId: candidate.candidateId, phase, decision: jsonSnapshot(decision) });
          return decision;
        };
        const admitted = [];
        let unavailable = false;
        for (const candidate of candidates) {
          const decision = await admissionFor(candidate, 'candidate_admission');
          if (decision.verdict === 'allow') admitted.push(candidate);
          if (decision.verdict === 'unavailable') unavailable = true;
        }
        check();
        if (!admitted.length) {
          const reason = unavailable ? 'admission_unavailable' : 'admission_denied';
          if (repairId !== null) {
            this.#store.finishRepair(task.taskId, repairId, { ...version(), status: 'blocked', reason });
            repairId = null;
          } else stop(unavailable ? 'waiting_human' : 'failed', reason);
          break;
        }
        const stepDecisions = this.#decisionPolicy?.version === 'decision.v1' && repairId === null
          ? createStepDecisions({ client: this.#decisionClient, policy: this.#decisionPolicy, task, recipe,
            stepRef: `step:${current().budgetUsage.attempts + 1}`, history: repairHistory, now: this.#monotonicNow,
            remainingTaskMs: () => Math.min(deadlineMono - this.#monotonicNow(), task.deadlineAt - this.#now()),
            signal: combinedSignal, charge, observe }) : null;
        let decision;
        if (stepDecisions) {
          decision = await stepDecisions.select(admitted);
          check();
          if (decision.stop) { stop(decision.stop, decision.reason); break; }
          stepDecisions.checkDispatch();
          if (current().budgetUsage.decisionRequests >= task.budget.maxDecisionRequests) {
            fail('budget_exceeded', 'The task lacks a result decision request before dispatch.');
          }
        } else if (repairId !== null) {
          decision = { selectedCandidateId: admitted[0].candidateId, decisionSource: 'analysis_repair',
            policyVersion: baseRecipe.ruleVersion, analysisId: repairAnalysisId, repairId,
            scores: {}, confidence: null, confidenceSource: 'unavailable' };
        } else if (decisionMode === 'rules') {
          if (admitted.length !== 1) { stop('waiting_analysis', 'decision_ambiguous'); break; }
          decision = { selectedCandidateId: admitted[0].candidateId, decisionSource: 'rules', policyVersion: recipe.ruleVersion,
            scores: {}, confidence: null, confidenceSource: 'unavailable' };
        } else {
          const fallback = () => selectUniqueRuleFallback({ candidates: admitted, rule: recipe.fallbackRule, admitted: true });
          if (!this.#decisionClient || !this.#decisionPolicy) {
            decision = fallback();
            if (decision.selectedCandidateId === null) { stop('waiting_analysis', 'decision_provider_unavailable'); break; }
          } else {
            charge('decisionRequests');
            try {
              decision = await this.#decisionClient.decide({ state: { task, state }, candidates: admitted,
                signal: combinedSignal, policy: this.#decisionPolicy });
            } catch (failure) {
              check();
              if (!['decision_transport_error', 'decision_http_error', 'decision_timeout'].includes(failureCode(failure))) throw failure;
              decision = fallback();
              if (decision.selectedCandidateId === null) throw failure;
            }
          }
        }
        check();
        observe('decision_recorded', jsonSnapshot(decision));
        const candidate = admitted.find((item) => item.candidateId === decision.selectedCandidateId);
        if (!candidate) { stop('waiting_analysis', decision.selectedCandidateId === null ? 'decision_abstained' : 'decision_protocol_error'); break; }
        const verificationReservation = { remaining: recipe.verificationIoReserve };
        if (verificationReservation.remaining) charge('ioOperations', verificationReservation.remaining);
        observe('verification_reserved', { verifierId: recipe.verifier.id, ioOperations: verificationReservation.remaining });
        checkNativeBinding();
        const reserved = this.#store.reserveAttempt(task.taskId, candidate, version());
        attemptId = reserved.attemptId;
        this.#store.markStarted(task.taskId, attemptId, version());
        let outcome;
        try {
          outcome = await this.#executor.execute(candidate, { callId: attemptId, signal: combinedSignal,
            beforeDispatch: async () => {
              check();
              const repeated = await admissionFor(candidate, 'dispatch_admission');
              check();
              if (repeated.verdict !== 'allow') fail('dispatch_admission_denied', 'The selected action no longer satisfies admission.');
              checkNativeBinding();
            },
            finalDispatchGate: () => {
              check();
              stepDecisions?.checkDispatch();
              this.#store.assertDispatchAllowed(task.taskId, attemptId, { fence });
            } });
        } catch (failure) {
          outcome = { status: 'outcome_unknown', error: { code: 'executor_unavailable', message: 'The executor failed without an authoritative outcome.' } };
        }
        let verification;
        if (outcome.status === 'succeeded') {
          try {
            check();
            verification = validateVerification(await recipe.verifier.verify({ task, state, candidate,
              io: io('verification', verificationReservation), signal: combinedSignal }));
            check();
            if (verification.verifierId !== recipe.verifier.id || verification.verifierVersion !== recipe.verifier.version) {
              fail('verifier_binding_mismatch', 'Verification must come from the registered verifier version.');
            }
          } catch (failure) {
            const code = failureCode(failure, 'verification_unavailable');
            // A malformed verifier is a CALLER defect, not an incident to analyse: no amount
            // of analysis can repair a declaration the caller wrote wrong, so routing it to
            // the analyzer would spend budget on a question that has one answer.
            if (code === 'invalid_verifier_primitive') throw failure;
            verification = unknownVerification(code);
          }
        } else if (outcome.status === 'not_started' || outcome.status === 'failed') {
          verification = failVerification(outcome.error?.code ?? outcome.status);
        } else verification = unknownVerification(outcome.error?.code ?? 'outcome_unknown');
        const resultDecision = stepDecisions && outcome.status === 'succeeded' ? await stepDecisions.result(verification) : null;
        let nextState;
        if (recipe.advance && outcome.status === 'succeeded' && verification.status === 'pass') {
          try {
            nextState = snapshot(await recipe.advance({ task, state, candidate,
              outcome: snapshot(outcome), verification: snapshot(verification) }));
            check();
          } catch (failure) {
            verification = { ...unknownVerification(failureCode(failure, 'state_advance_failed')),
              evidenceRefs: verification.evidenceRefs };
            nextState = undefined;
          }
        }
        this.#store.recordOutcome(task.taskId, attemptId, outcome, verification,
          { ...version(), notStartedStatus: combinedSignal.aborted && !expired() ? 'cancelled' : 'failed', nextState,
            // The checkpoint lands inside the same transaction as the settled attempt. Two separate
            // commits left a crash window in which a verified step had no rollback target at all.
            checkpointEnvironment: { recipeId: task.recipeId, recipeVersion: task.recipeVersion,
              scopeRef: task.scopeRef, workspaceRoot: trustedAuthority.workspaceRoot } });
        if (repairId !== null) {
          this.#store.finishRepair(task.taskId, repairId, { ...version(), attemptId,
            status: current().status === 'reconciling' ? 'unknown' : 'settled' });
          repairId = null;
          repairCandidate = null;
          repairContext = null;
          recipe = baseRecipe;
          repairHistory = Object.freeze(this.#store.readRepairTrace(task.taskId).map((item) => Object.freeze(item)));
        }
        attemptId = null;
        // The checkpoint was committed by recordOutcome above, in the same transaction as the settled
        // attempt. Nothing is written here: a second commit would reopen the crash window this closed.
        if (current().status !== 'running') break;
        if (resultDecision?.status === 'cancelled') { stop('cancelled', 'decision_cancelled'); break; }
        if (previousProgressKey !== candidate.progressKey) noProgress = 0;
        previousProgressKey = candidate.progressKey;
        noProgress = verification.progress === 'advanced' ? 0 : noProgress + 1;
        if (noProgress >= 3) { stop('waiting_analysis', 'no_progress'); break; }
      }
    } catch (failure) {
      if (!created) throw failure;
      const reason = failureCode(failure);
      if (repairId !== null && current().status !== 'running') throw failure;
      if (current().status === 'running') {
        if (attemptId) {
          const reservedOnly = this.#store.getLatestAttempt(task.taskId)?.status === 'reserved';
          this.#store.recordOutcome(task.taskId, attemptId,
            { status: reservedOnly ? 'not_started' : 'outcome_unknown', error: { code: reason, message: 'The action stopped before an authoritative result.' } },
            reservedOnly ? failVerification(reason) : unknownVerification(reason), version());
          if (repairId !== null) this.#store.finishRepair(task.taskId, repairId, { ...version(), attemptId,
            status: current().status === 'reconciling' ? 'unknown' : 'settled' });
        } else if (repairId !== null) {
          this.#store.finishRepair(task.taskId, repairId, { ...version(), status: 'blocked', reason });
        } else stop(reason === 'runtime_cancelled' ? 'cancelled' : reason === 'budget_exceeded' ? 'failed' : 'waiting_analysis', reason);
      }
    } finally {
      clearTimeout(timer);
      this.#active.delete(task.taskId);
    }
    return this.#store.getRun(task.taskId);
  }
}
