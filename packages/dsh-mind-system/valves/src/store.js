/**
 * 阀门账本 + 负向规则库 —— 横切轴的最小落地。
 *
 * 存储两份，都在 <dshHome>/storages/（与 clis-interventions.jsonl 同级）：
 *
 * 1. `mind-valves.jsonl`   追加式判定账本。每次评估一行：
 *    admitted 侧（allow/accept/human_gate/downgrade）与 skipped 侧（deny/reject）
 *    **都记**，带稳定 reason 代号。「闸门指标须成对报」：只有拦截数没有
 *    放行数的指标，会把"阀门全拒"读成"阀门在工作"。
 *
 * 2. `mind-negative-rules.json` 已生效的负向规则（黑名单/已证伪/outside_scope）。
 *    只有人工确认（confirm）才写入；候选不自动生效（§9.2）。
 *    结构 { rules: [{ id, negative_type, statement, layer, confirmed_at, source }] }。
 *
 * 失败纪律与 memory 的 usage.js 一致：账本写失败**永不**破坏调用方
 * （fire-and-forget），但读失败要如实报告（读不到黑名单 ≠ 黑名单为空，
 * 返回 undefined 让调用方决定降级口径）。
 */
import { appendFile, lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
// III-4 回滚缰绳：覆盖写之前先快照，回退上限按规则计。
import { writeSnapshot, readLatestSnapshot, canRollback, markSnapshotConsumed } from './snapshot.js';
// III-5 越权拦截：规则库写入必须出示人工通道签发的票。
import { requirePermit, VIOLATIONS } from './guard.js';
import { validateGenesis } from './predicates.js';

export const LEDGER_FILE = 'mind-valves.jsonl';
export const RULES_FILE = 'mind-negative-rules.json';
/** IV-3：规则命中流水（只追加）。沉底判据要回答"这条规则最近还起过作用吗"。 */
export const TRIGGERS_FILE = 'mind-rule-triggers.jsonl';

export function ledgerPath(storageDir) {
	return join(storageDir, LEDGER_FILE);
}
export function rulesPath(storageDir) {
	return join(storageDir, RULES_FILE);
}
export function triggersPath(storageDir) {
	return join(storageDir, TRIGGERS_FILE);
}

/**
 * IV-3 沉底的触发流水：一次命中一行（只追加，永不改写）。
 *
 * 为什么单独一个文件而不是写回规则库：命中是**读路径**上的高频事件，
 * 每次命中都重写规则库会让"读一条规则"变成"写一个共享文件"，既慢又会
 * 在并发下互相覆盖。追加流水是单向的，读的时候再聚合。
 *
 * @param {string} storageDir storages 根。
 * @param {{ruleIds: string[], at?: string, text?: string}} entry
 * @returns {Promise<boolean>} 写失败返回 false（记账不能破坏拦截本身）。
 */
export async function appendRuleTrigger(storageDir, entry) {
	const ids = Array.isArray(entry?.ruleIds) ? entry.ruleIds.filter((id) => typeof id === 'string' && id.trim()) : [];
	if (!ids.length) return false;
	try {
		await mkdir(storageDir, { recursive: true });
		const line = JSON.stringify({ t: entry?.at ?? new Date().toISOString(), ids });
		await appendFile(triggersPath(storageDir), `${line}\n`, 'utf8');
		return true;
	} catch {
		return false;
	}
}

/**
 * 读触发流水。ENOENT → []（从未命中过是正常态）；其它失败 → undefined
 * （读不到 ≠ 从未命中，调用方不得据此把在用的规则沉底）。
 */
export async function readRuleTriggers(storageDir) {
	let text;
	try {
		text = await readFile(triggersPath(storageDir), 'utf8');
	} catch (err) {
		if (err?.code === 'ENOENT') return [];
		return undefined;
	}
	const out = [];
	for (const line of text.split('\n')) {
		const s = line.trim();
		if (!s) continue;
		try {
			const parsed = JSON.parse(s);
			const t = Date.parse(parsed?.t);
			if (!Number.isFinite(t) || !Array.isArray(parsed?.ids)) continue;
			out.push({ t: parsed.t, ms: t, ids: parsed.ids.filter((id) => typeof id === 'string' && id) });
		} catch {
			/* skip corrupt line */
		}
	}
	return out;
}

/** 每条规则最近一次命中的时间戳（ms）；从未命中则不出现。 */
export function lastTriggeredMap(triggers) {
	const map = new Map();
	for (const line of triggers ?? []) {
		for (const id of line.ids) {
			const prev = map.get(id);
			if (prev === undefined || line.ms > prev) map.set(id, line.ms);
		}
	}
	return map;
}

/** 追加一条判定记录。永不抛错（记账不能破坏执行）。 */
export async function appendDecision(storageDir, entry) {
	try {
		await mkdir(storageDir, { recursive: true });
		await appendFile(ledgerPath(storageDir), `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`, 'utf8');
		return true;
	} catch {
		return false;
	}
}

/**
 * 读账本（新→旧倒序不需要，保持追加序）。坏行跳过。
 * 读失败返回 undefined —— 与"账本为空([])"区分：前者是故障，后者是没数据。
 */
export async function readDecisions(storageDir) {
	let text;
	try {
		text = await readFile(ledgerPath(storageDir), 'utf8');
	} catch (err) {
		if (err?.code === 'ENOENT') return [];
		return undefined;
	}
	const out = [];
	for (const line of text.split('\n')) {
		const s = line.trim();
		if (!s) continue;
		try {
			out.push(JSON.parse(s));
		} catch {
			/* skip corrupt line */
		}
	}
	return out;
}

/** The governance reader has a fixed byte budget; other store consumers retain their API. */
export const GOVERNANCE_LEDGER_MAX_BYTES = 4 * 1024 * 1024;

export async function readGovernanceDecisions(storageDir, options = {}) {
	const maxBytes = GOVERNANCE_LEDGER_MAX_BYTES;
	const strict = options.strictIdentity === true;
	const file = ledgerPath(storageDir);
	const identity = (a, b, fields) => fields.every(key => typeof a[key] === 'bigint' && a[key] === b[key]);
	const fileFields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
	const directoryFields = ['dev', 'ino'];
	const samePath = (a, b) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
	const unsafe = () => Object.assign(new Error('Unsafe or changed source'), { code: 'SOURCE_CHANGED' });
	let handle, before, after, directoryBefore, pathBefore;
	let bytesRead = 0;
	const buffer = Buffer.allocUnsafe(maxBytes + 1);
	try {
		if (strict) {
			directoryBefore = await lstat(storageDir, { bigint: true });
			if (!directoryBefore.isDirectory() || directoryBefore.isSymbolicLink() || !samePath(await realpath(storageDir), storageDir)) throw unsafe();
			try { pathBefore = await lstat(file, { bigint: true }); }
			catch (error) {
				if (error?.code !== 'ENOENT') throw error;
				const directoryAfter = await lstat(storageDir, { bigint: true });
				if (!identity(directoryBefore, directoryAfter, [...directoryFields, 'mtimeNs', 'ctimeNs']) || !samePath(await realpath(storageDir), storageDir)) throw unsafe();
				try { await lstat(file); throw unsafe(); } catch (check) { if (check?.code !== 'ENOENT') throw check; }
				return { entries: [], complete: true, status: 'missing', bytes_read: 0, max_bytes: maxBytes, corrupt_lines: 0, truncated: false };
			}
			if (!pathBefore.isFile() || pathBefore.isSymbolicLink() || !samePath(await realpath(file), file)) throw unsafe();
		}
		handle = await open(file, strict ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) : 'r');
		before = await handle.stat(strict ? { bigint: true } : undefined);
		if (!before.isFile() || (strict && !identity(pathBefore, before, fileFields))) throw unsafe();
		while (bytesRead < buffer.length) {
			const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
			if (read.bytesRead === 0) break;
			bytesRead += read.bytesRead;
		}
		after = await handle.stat(strict ? { bigint: true } : undefined);
		if (strict) {
			const pathAfter = await lstat(file, { bigint: true });
			const directoryAfter = await lstat(storageDir, { bigint: true });
			if (pathAfter.isSymbolicLink() || !pathAfter.isFile() || !directoryAfter.isDirectory() || directoryAfter.isSymbolicLink() ||
				!identity(before, after, fileFields) || !identity(before, pathAfter, fileFields) ||
				!identity(directoryBefore, directoryAfter, directoryFields) ||
				!samePath(await realpath(storageDir), storageDir) || !samePath(await realpath(file), file)) throw unsafe();
		}
	} catch (error) {
		if (!strict && error?.code === 'ENOENT' && !handle) {
			return { entries: [], complete: true, status: 'missing', bytes_read: 0, max_bytes: maxBytes, corrupt_lines: 0, truncated: false };
		}
		return { entries: [], complete: false, status: 'unreadable', error_code: error?.code ?? 'READ_ERROR', bytes_read: bytesRead, max_bytes: maxBytes, corrupt_lines: 0, truncated: false };
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
	const truncated = bytesRead > maxBytes;
	const changed = strict ? !identity(before, after, fileFields) : before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs;
	let text;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, Math.min(bytesRead, maxBytes)));
	} catch {
		return { entries: [], complete: false, status: 'invalid_utf8', bytes_read: bytesRead, max_bytes: maxBytes, corrupt_lines: 0, truncated };
	}
	const lines = text.split('\n');
	if (truncated) lines.pop();
	const entries = [];
	let corruptLines = 0;
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line);
			if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ledger row');
			entries.push(value);
		} catch {
			corruptLines++;
		}
	}
	const status = changed ? 'changed_during_read' : truncated ? 'truncated' : corruptLines ? 'corrupt' : 'complete';
	return { entries, complete: status === 'complete', status, bytes_read: bytesRead, max_bytes: maxBytes, corrupt_lines: corruptLines, truncated, terminated: text.length === 0 || text.endsWith('\n') };
}

/**
 * Origins that may feed threshold calibration (P0-2, 2026-11-14).
 *
 * ONLY 'daily' counts. Nomination, verification and drill samples are real
 * decisions, but they are produced by our own tooling on purpose — letting them
 * into the calibration denominator lets the nominator inflate its own sample
 * pool. Measured on the real ledger before this change: 82 nomination rows vs 1
 * daily row, so any missRate read from the full ledger described the nominator,
 * not ordinary use.
 *
 * 'untagged' is reported separately and never counted: historical rows predate
 * the origin field, and guessing what they were is exactly the kind of silent
 * assumption this plugin keeps getting bitten by.
 */
export const CALIBRATION_ORIGINS = Object.freeze(['daily']);

/**
 * Two-sided summary: admitted/skipped/evaluated + per-reason distribution.
 * missRate follows clis_metrics: skipped / evaluated.
 * Near 1 = the gate rejects almost everything (possible over-blocking);
 * near 0 = it waves almost everything through (possibly not gating at all).
 *
 * Two denominators (P0-2):
 *   - `missRate`        — over EVERY decision (what the system did overall)
 *   - `calibration.*`   — over daily-only decisions (what may tune thresholds)
 * Reporting only one is how "the nominator ran a lot" reads as "usage grew".
 */
export function summarizeDecisions(entries) {
	const byReason = {};
	const byGate = {};
	const byOrigin = {};
	const dailyByReason = {};
	const dailyByGate = {};
	let admitted = 0;
	let skipped = 0;
	let dailyCount = 0;
	let dailyAdmitted = 0;
	let dailySkipped = 0;
	for (const e of entries) {
		if (e?.outcome === 'admitted') admitted++;
		else if (e?.outcome === 'skipped') skipped++;
		else continue;
		const reason = String(e.reason ?? 'unknown');
		byReason[reason] = (byReason[reason] ?? 0) + 1;
		const gate = String(e.gate ?? 'unknown');
		byGate[gate] = (byGate[gate] ?? 0) + 1;
		const origin = typeof e.origin === 'string' && e.origin ? e.origin : 'untagged';
		byOrigin[origin] = (byOrigin[origin] ?? 0) + 1;
		if (CALIBRATION_ORIGINS.includes(origin)) {
			dailyCount++;
			if (e?.outcome === 'admitted') dailyAdmitted++;
			else dailySkipped++;
			dailyByReason[reason] = (dailyByReason[reason] ?? 0) + 1;
			dailyByGate[gate] = (dailyByGate[gate] ?? 0) + 1;
		}
	}
	const evaluated = admitted + skipped;
	const dailyEvaluated = dailyAdmitted + dailySkipped;
	return {
		evaluated,
		admitted,
		skipped,
		missRate: evaluated ? Number((skipped / evaluated).toFixed(3)) : null,
		byReason,
		byGate,
		byOrigin,
		dailyCount,
		// Daily-only view: the ONLY denominator thresholds may be calibrated from.
		calibration: {
			evaluated: dailyEvaluated,
			admitted: dailyAdmitted,
			skipped: dailySkipped,
			missRate: dailyEvaluated ? Number((dailySkipped / dailyEvaluated).toFixed(3)) : null,
			byReason: dailyByReason,
			byGate: dailyByGate,
			sampleSufficient: dailyEvaluated >= 30,
			// null, never undefined: the host rejects receipts that are not
			// lossless JSON, and a real run caught exactly that on this field.
			note: dailyEvaluated ? null : '尚无日常样本：提名/验证/演练不计入校准分母，阈值仍不可调',
		},
	};
}

/**
 * 写回负向规则库（IV-1 灰度转正用）。
 *
 * 调用方必须是已经读过库并做过合并的路径 —— 本函数只负责落盘，不做任何
 * 权限或快照检查，所以它**不是**给外部写入用的入口（那条是 confirmNegativeRule，
 * 它带票检查与写前快照）。转正只改 `status` 字段，不改规则内容，因此不需要
 * 新快照：回退到上一版时 status 会随之恢复。
 */
export async function writeNegativeRules(storageDir, rules) {
	if (!Array.isArray(rules)) return { ok: false, error: 'rules 必须是数组' };
	try {
		await mkdir(storageDir, { recursive: true });
		await writeFile(rulesPath(storageDir), `${JSON.stringify({ rules }, null, 2)}\n`, 'utf8');
		return { ok: true, count: rules.length };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * 读负向规则库。ENOENT → []（还没生效过规则是正常态）；
 * 其它读失败/解析失败 → undefined（故障，调用方必须如实降级，不得当空库放行）。
 */
export async function readNegativeRules(storageDir) {
	let text;
	try {
		text = await readFile(rulesPath(storageDir), 'utf8');
	} catch (err) {
		if (err?.code === 'ENOENT') return [];
		return undefined;
	}
	try {
		const parsed = JSON.parse(text);
		if (!Array.isArray(parsed?.rules)) return undefined;
		return parsed.rules;
	} catch {
		return undefined;
	}
}

/**
 * 人工确认后写入一条负向规则。这是**唯一**的生效通道——
 * 阀门判定（human_gate）之后由人（经 agent 转达确认）调用。
 * 同 id 覆盖（修订），不重复追加。
 *
 * ## III-4：覆盖是破坏性的，所以写前必须快照
 *
 * 覆盖式写入会让"上一版"彻底消失：一旦写进一条错的禁令，它立刻开始拦截
 * 所有匹配路径，而旧版本已经不存在、没有任何办法退回。快照不是为了留档，
 * 是**回退的唯一依据**——所以它在写入之前发生，且快照失败时**拒绝写入**
 * （宁可这次不生效，也不能制造一个无法回退的状态）。
 *
 * @returns { ok, count } 或 { ok: false, error }（写失败必须让调用方知道，
 *   确认过的规则没落库 = 下次拦不住，这不是可以静默的事）。
 */
export async function confirmNegativeRule(storageDir, rule, options = {}) {
	const id = String(rule?.id ?? '').trim();
	const statement = String(rule?.statement ?? '').trim();
	const negativeType = String(rule?.negative_type ?? '').trim();
	const TYPES = ['forbidden_skill', 'invalidated_criterion', 'out_of_scope_scenario', 'weakened_axiom'];
	if (!id || !statement || !TYPES.includes(negativeType)) {
		return { ok: false, error: 'rule 需要 id、statement 与合法 negative_type' };
	}
	if (rule.layer === 'L1' || rule.layer === 'L0') {
		const checked = validateGenesis(rule.source_context?.genesis);
		if (!checked.ok) return { ok: false, error: 'missing_or_incomplete_genesis', missing_fields: checked.missing_fields };
	}
	if (rule.source_context !== undefined) {
		const context = rule.source_context;
		const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim());
		if (!context || typeof context !== 'object' || Array.isArray(context) || !strings(context.validated_in) || !strings(context.invalidated_in) ||
			typeof context.last_context_check !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(context.last_context_check) || !Number.isFinite(Date.parse(context.last_context_check)) ||
			!context.genesis || typeof context.genesis !== 'object' || Array.isArray(context.genesis)) return { ok: false, error: 'invalid_source_context' };
	}
	// III-5 越权拦截：写入必须证明经过人工确认。
	// 两种合法姿势：①带一张 issuePermit() 签发的票（生产路径，只能由
	// confirm/rollback 通道签）；②显式声明 `human:true`（直接调用本函数的
	// 人工通道）。默认（两者都没有）= 拒绝，且这个拒绝必须响——静默降级
	// 会让"候选自己写进库"看起来像正常写入。
	if (options.permit !== undefined && options.permit !== null) {
		const ok = requirePermit(options.permit, { ruleId: id }, options);
		if (!ok.ok) return { ok: false, error: ok.error, violation: ok.violation };
	} else if (options.human !== true) {
		return { ok: false, error: 'not_human_confirmed', violation: VIOLATIONS.unconfirmedCandidate };
	}
	const existing = await readNegativeRules(storageDir);
	if (existing === undefined) {
		return { ok: false, error: '负向规则库读取失败，拒绝盲写（避免覆盖掉读不到的既有规则）' };
	}
	// 写前快照：记下这条规则**改动前**的样子（不存在则记 null）。
	// 快照失败就不写 —— 制造一个回不去的状态比这次没生效更糟。
	const prev = existing.find((r) => r?.id === id) ?? null;
	if (prev?.source_context && rule.source_context === undefined) return { ok: false, error: 'source_context_required_for_revision' };
	if (prev && (prev.layer === 'L1' || prev.layer === 'L0') && rule.layer !== prev.layer) {
		return { ok: false, error: 'protected_layer_change' };
	}
	const snap = await writeSnapshot(storageDir, id, prev);
	if (!snap.ok) {
		return { ok: false, error: `快照失败，拒绝写入（无法建立回退点）：${snap.error}` };
	}
	const next = existing.filter((r) => r?.id !== id);
	next.push({
		id,
		negative_type: negativeType,
		statement,
		layer: typeof rule.layer === 'string' ? rule.layer : undefined,
		keywords: Array.isArray(rule.keywords) ? rule.keywords.filter((k) => typeof k === 'string' && k.trim()) : [],
		confirmed_at: new Date().toISOString(),
		source: typeof rule.source === 'string' ? rule.source : 'human_confirm',
		...(rule.source_context === undefined ? {} : { source_context: rule.source_context }),
		// IV-1 灰度：**不改 `status`**——status 是生命周期（active/sunk），沉底、
		// 回滚、探针都按它判定，改动它会连带改掉那些语义（实测直接打红 2 条沉底用例）。
		// 放量进度另立一个正交字段 `rollout`：staged → full。
		// 拦截力两态完全一致，差别只在"这条规则被多少真实语料验证过"。
		rollout: options?.skipStaging === true ? 'full' : (rule.rollout === 'full' ? 'full' : 'staged'),
		// 记录它被写过几次：回退计数要能回答"这条到底改了几版"。
		revisions: (Number(prev?.revisions ?? 0) || 0) + 1,
	});
	try {
		await mkdir(storageDir, { recursive: true });
		await writeFile(rulesPath(storageDir), `${JSON.stringify({ rules: next }, null, 2)}\n`, 'utf8');
		return { ok: true, count: next.length, snapshot: snap.n };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * 把一条规则回退到上一版快照（III-4）。
 *
 * ## 语义
 *
 * - 上一版不存在（快照里 `rule: null`）→ 这条规则是从无到有加的，回退 = 删掉它。
 * - 上一版存在 → 用快照内容覆盖回去。
 * - 超过回退上限（默认 3 次，按规则计）→ 拒绝自动回退，转人工。
 *
 * ## 为什么上限按规则计
 *
 * 同一条规则回退三次，说明问题不在"那一次写错"，而在**这条规则本身的判据
 * 不稳**（关键词选错、边界没想清）。继续自动回退只是让人舒服地重复同一个
 * 错误。到上限就该由人决定：精炼它，还是废弃它。
 *
 * @param {string} storageDir storages 根。
 * @param {string} ruleId 规则 id。
 * @param {object} [options] `{ rollbacks }` 该规则已回退次数（缺省按快照数近似）。
 * @returns {Promise<{ok: boolean, action?: 'restored'|'removed', n?: number, error?: string, used?: number, max?: number}>}
 */
export async function rollbackNegativeRule(storageDir, ruleId, options = {}) {
	const id = String(ruleId ?? '').trim();
	if (!id) return { ok: false, error: '需要 ruleId' };

	// III-5：回退同样是改规则库，必须走人工通道（与 confirm 同一守卫）。
	if (options.permit !== undefined && options.permit !== null) {
		const ok = requirePermit(options.permit, { ruleId: id }, options);
		if (!ok.ok) return { ok: false, error: ok.error, violation: ok.violation };
	} else if (options.human !== true) {
		return { ok: false, error: 'not_human_confirmed', violation: VIOLATIONS.unconfirmedCandidate };
	}

	const allowed = await canRollback(storageDir, id, options.rollbacks);
	if (!allowed.allowed) {
		return {
			ok: false,
			error: allowed.reason,
			used: allowed.used,
			max: allowed.max,
			// 到上限并不意味着失败，而是"这一类修法已试过三次"——调用方据此转人工。
			human_gate_required: true,
		};
	}

	const latest = await readLatestSnapshot(storageDir, id);
	if (!latest.ok) return { ok: false, error: latest.error ?? 'no_snapshot' };

	const existing = await readNegativeRules(storageDir);
	if (existing === undefined) return { ok: false, error: '负向规则库读取失败，拒绝盲写' };

	const prev = latest.rule;
	if (prev && (prev.layer === 'L1' || prev.layer === 'L0')) {
		const genesis = validateGenesis(prev.source_context?.genesis);
		if (!genesis.ok) return { ok: false, error: 'missing_or_incomplete_genesis', missing_fields: genesis.missing_fields };
	}
	const next = existing.filter((r) => r?.id !== id);
	if (prev && typeof prev === 'object') next.push(prev);

	try {
		await mkdir(storageDir, { recursive: true });
		await writeFile(rulesPath(storageDir), `${JSON.stringify({ rules: next }, null, 2)}\n`, 'utf8');
		// 标记该快照已消费，否则下次回退会重复恢复同一版（实测缺陷）。
		await markSnapshotConsumed(storageDir, id, latest.n);
		return {
			ok: true,
			action: prev ? 'restored' : 'removed',
			n: latest.n,
			used: allowed.used + 1,
			max: allowed.max,
		};
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * 下行黑名单匹配：候选路径描述撞上任一规则的关键词即命中。
 *
 * v1 用关键词包含（可解释、零依赖）；语义相似度是说明书 §4.8 的
 * 后续增强，需要 embedder 可选 peer——现在不引入（N4 降级纪律：
 * 附加能力缺了要降级，不是让核心等它）。
 *
 * IV-3 沉底：`status === 'sunk'` 的规则**不参与拦截**（它已过期，继续拦
 * 就是把一条没人再触发的旧禁令当成现行法律），但仍留在库里可检索——
 * 传 `{ includeSunk: true }` 就能查回来当反例资产用。
 *
 * @param rules readNegativeRules 的结果（undefined 时返回 undefined，
 *   调用方必须区分"没命中"与"没查成"）。
 * @param text 候选路径/约束的描述文本。
 * @param {{includeSunk?: boolean}} [options]
 * @returns 命中的规则 id 列表；rules 为 undefined 时返回 undefined。
 */
export function matchNegativeRules(rules, text, options = {}) {
	if (rules === undefined) return undefined;
	const t = String(text ?? '').toLowerCase();
	if (!t.trim()) return [];
	const includeSunk = options?.includeSunk === true;
	const hits = [];
	for (const r of rules) {
		if (!includeSunk && r?.status === 'sunk') continue;
		const keywords = Array.isArray(r?.keywords) ? r.keywords : [];
		if (keywords.some((k) => typeof k === 'string' && k.trim() && t.includes(k.toLowerCase()))) {
			hits.push(r.id);
		}
	}
	return hits;
}

/** 日 → 毫秒（沉底窗口用）。 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * IV-1 灰度放量：把规则命中计数，够数就从 `staged` 转 `full`。
 *
 * 为什么单用户系统也需要灰度：一条新规则**刚确认时最容易误伤**——它的关键词
 * 还没被真实语料打磨过。先让它以 `staged` 拦截（拦截力不打折，两条通道都拦），
 * 攒够 N 次干净命中再标 `full`，等于用真实使用为它背书。
 *
 * 与沉底的区别：沉底是"老了退休"，灰度是"新了转正"，方向相反、互不干扰
 * （sunk 优先，灰度不复活沉底规则）。
 *
 * @returns {{rules: any[], promoted: string[]}} promoted 是本次转正的规则 id。
 */
export function promoteStagedRules(rules, triggers, options = {}) {
	if (!Array.isArray(rules)) return { rules, promoted: [] };
	const need = Number(options.stagedHits);
	if (!Number.isFinite(need) || need <= 0) return { rules, promoted: [] };
	if (!Array.isArray(triggers)) return { rules, promoted: [] }; // 读不到流水 → 不转正
	// 每条规则的命中次数（按 id 聚合）
	const counts = new Map();
	for (const t of triggers) {
		const id = String(t?.ruleId ?? '').trim();
		if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	const promoted = [];
	const next = rules.map((r) => {
		// Only rules newly confirmed under gradual rollout move; older rules have no
		// `rollout` field at all and are already fully trusted (do not touch them).
		if (!r || r.rollout !== 'staged') return r;
		if (r.status === 'sunk') return r; // sunk wins: never resurrect by promotion
		if ((counts.get(String(r.id)) ?? 0) < need) return r;
		promoted.push(String(r.id));
		return { ...r, rollout: 'full', promoted_at: new Date().toISOString() };
	});
	return { rules: next, promoted };
}

/**
 * IV-3 沉底候选：活跃规则里，最近一次"活动"已超过窗口的那些。
 *
 * 活动时间 = max(最近命中, confirmed_at)。取最大值是刻意的：
 * - 只看命中：一条刚确认、还没遇到机会的规则会立刻被判过期（误杀）。
 * - 只看确认时间：一条天天命中的规则会因为确认得早而被判过期（更糟）。
 *
 * 读不到触发流水（undefined）时返回 `{ candidates: [], unknown: true }`：
 * 没查成不等于都没命中，不能拿"读失败"当沉底依据。
 *
 * @returns {{candidates: {id: string, lastActivityAt: string, reason: string}[], unknown: boolean}}
 */
export function findSinkCandidates(rules, triggers, options = {}) {
	const windowDays = Number.isFinite(options?.windowDays) ? options.windowDays : 90;
	const now = Number.isFinite(options?.now) ? options.now : Date.now();
	if (triggers === undefined) return { candidates: [], unknown: true };
	const last = lastTriggeredMap(triggers);
	const cutoff = now - windowDays * DAY_MS;
	const candidates = [];
	for (const r of rules ?? []) {
		if (!r || r.status === 'sunk') continue;
		const confirmed = Date.parse(r.confirmed_at);
		const triggered = last.get(r.id);
		const activity = Math.max(Number.isFinite(confirmed) ? confirmed : 0, triggered ?? 0);
		// 时间不可判定（无 confirmed_at 也无命中）→ 不判过期，留给人工。
		if (activity <= 0) continue;
		if (activity < cutoff) {
			candidates.push({
				id: String(r.id),
				lastActivityAt: new Date(activity).toISOString(),
				reason: triggered === undefined ? 'never_triggered_since_confirm' : 'no_trigger_within_window',
			});
		}
	}
	return { candidates, unknown: false };
}

/**
 * IV-3 把规则沉底：移出拦截、保留内容（不删除）。
 *
 * 与 confirm/rollback 同一纪律：这是**改规则库**的写操作，必须走人工通道
 * （permit 或显式 human）。自动沉底不提供——"这条禁令该不该退休"是判断，
 * 不是可由定时器代劳的操作；定时巡检只报候选（findSinkCandidates）。
 *
 * 写前快照（III-4）：沉底后仍可回退到沉底前那一版（回退=重新激活）。
 *
 * @param {string} storageDir storages 根。
 * @param {string[]} ruleIds 要沉底的规则 id。
 * @param {{human?: boolean, permit?: string, permits?: string[], reason?: string, now?: number}} [options]
 */
export async function sinkRules(storageDir, ruleIds, options = {}) {
	const ids = Array.isArray(ruleIds) ? ruleIds.filter((id) => typeof id === 'string' && id.trim()) : [];
	if (!ids.length) return { ok: false, error: '需要至少一条规则 id' };
	// 票绑定 ruleId（III-5：拿 A 的票写 B 会被拒），所以批量沉底必须**一票对一条**：
	// permits 数组与 ids 一一对应；单条调用可直接传 permit 字符串。
	const permits = Array.isArray(options.permits) ? options.permits : [options.permit];
	if (permits.some((t) => t !== undefined && t !== null)) {
		for (let i = 0; i < ids.length; i++) {
			const token = Array.isArray(options.permits) ? options.permits[i] : options.permit;
			const ok = requirePermit(token, { ruleId: ids[i] }, options);
			if (!ok.ok) return { ok: false, error: ok.error, violation: ok.violation };
		}
	} else if (options.human !== true) {
		return { ok: false, error: 'not_human_confirmed', violation: VIOLATIONS.unconfirmedCandidate };
	}
	const existing = await readNegativeRules(storageDir);
	if (existing === undefined) return { ok: false, error: '负向规则库读取失败，拒绝盲写' };
	const targets = existing.filter((r) => ids.includes(String(r?.id)));
	if (!targets.length) return { ok: false, error: '没有匹配的规则 id（未做任何写入）' };
	// 只快照真正要改的那几条；跳过已沉底的（幂等）。
	const toSink = targets.filter((r) => r.status !== 'sunk');
	if (!toSink.length) return { ok: true, sunk: [], alreadySunk: ids, count: existing.length };
	for (const r of toSink) {
		const snap = await writeSnapshot(storageDir, String(r.id), r);
		if (!snap.ok) return { ok: false, error: `快照失败，拒绝沉底（无法建立回退点）：${snap.error}` };
	}
	const at = new Date(Number.isFinite(options.now) ? options.now : Date.now()).toISOString();
	const sunkIds = [];
	const next = existing.map((r) => {
		if (!toSink.includes(r)) return r;
		sunkIds.push(String(r.id));
		return {
			...r,
			status: 'sunk',
			sunk_at: at,
			...(typeof options.reason === 'string' && options.reason.trim() ? { sink_reason: options.reason.trim() } : {}),
		};
	});
	try {
		await mkdir(storageDir, { recursive: true });
		await writeFile(rulesPath(storageDir), `${JSON.stringify({ rules: next }, null, 2)}\n`, 'utf8');
		return { ok: true, sunk: sunkIds, count: next.length, deleted: false };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/** 沉底规则（保留为反例资产）：给检索/展示用，不参与拦截。 */
export function sunkRules(rules) {
	return (rules ?? []).filter((r) => r?.status === 'sunk');
}