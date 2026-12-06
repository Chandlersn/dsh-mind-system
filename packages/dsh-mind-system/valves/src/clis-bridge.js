/**
 * CLIS 历史消费 —— II-5：提名与裁决成对留痕（零配合）。
 *
 * ## 为什么读历史文件而不是让 clis 发事件
 *
 * clis_run writes history to clis-history.json (fingerprint → entries[]).
 * 这是现成的零配合元数据：
 * 消费它不需要 clis 改一行代码，未来的 clis 版本只要保持这个文件形态就
 * 自动被覆盖。「全系统能力需零配合层」。
 *
 * ## 提名与裁决怎么分
 *
 * - **提名** = 历史条目本身：agent 当时给的四问答案经 clis 规则打分得出
 *   causal_type——那是"LLM 作答 + 规则裁决"的既成事实，本模块不重判因果。
 * - **裁决** = 本模块把每条历史当作 ClisNomination 校验：类型在契约白名单
 *   内？证据（fingerprint+时间）可回查？然后按 signal_type 分流：
 *   - type_misjudged → 误判候选（负向线索：该因果解释被真实结果推翻）
 *   - achieved=false 且非 baseline 且 ineffective → 无效线索（只计数，不提名——
 *     一次无效不够格，聚合同 fingerprint ≥2 才值得提）
 *   - baseline → 只计数（首轮仅判断未动手，不是效果证据）
 *
 * ## 诚实边界
 *
 * achieved=0 的历史（当前真实状态：44 条全 false）不能提炼出"有效的因果
 * 判据"——本模块如实输出 effectiveness 统计，不编造成功率。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unknownGenesis } from './predicates.js';

/** 契约承认的因果类型（与 meta/tools.js KNOWN_CAUSAL_TYPES 同一张表的镜像——
 * 那边是工具白名单，这边是历史校验白名单；上游契约变更时两处都要对）。 */
export const CAUSAL_TYPES = ['structural_duality', 'cyclic', 'unidirectional', 'nested', 'unknown'];

/**
 * 读 clis 历史。ENOENT → 空表；解析失败 → undefined（没读成 ≠ 没历史）。
 */
export async function readClisHistory(storageDir) {
	let text;
	try {
		text = await readFile(join(storageDir, 'clis-history.json'), 'utf8');
	} catch (err) {
		if (err?.code === 'ENOENT') return { version: 1, records: {} };
		return undefined;
	}
	try {
		const parsed = JSON.parse(text);
		// typeof null === 'object' 是 JS 老坑：records 为 null 时若不显式挡，
		// 会被当成"空历史"放行——读坏了要说读坏了。
		if (parsed === null || typeof parsed !== 'object' || parsed.records === null || typeof parsed.records !== 'object') return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * 消费历史 → 提名/裁决成对记录 + 有效性统计。
 *
 * @param history readClisHistory 的输出。
 * @returns {
 *   nominations: Array<{fingerprint, at, nominated_type, verdict, reason, evidence}>,
 *   misjudged: Array<{fingerprint, at, from_type, evidence}>,
 *   quarantined: Array<{fingerprint, at, verdict, reason}>,
 *   stats: { entries, baseline, achieved, ineffective, off_contract, by_type }
 * }
 * Identity-ambiguous entries count in entries but not in the other statistics.
 * The records key supplies legacy fingerprints when record.fingerprint is absent.
 * Invalid identities never reach nominations, misjudged, or the ledger cursor.
 */
function validHistoryTime(value) {
	if (typeof value !== 'string') return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
	if (!match || !Number.isFinite(Date.parse(value))) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	return month >= 1 && month <= 12 && day >= 1 && day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function consumeClisHistory(history) {
	const nominations = [];
	const misjudged = [];
	const quarantined = [];
	const stats = { entries: 0, baseline: 0, achieved: 0, ineffective: 0, off_contract: 0, by_type: {} };
	if (!history?.records) return { nominations, misjudged, quarantined, stats, error: 'history_unreadable' };

	for (const [fingerprint, record] of Object.entries(history.records)) {
		const entries = Array.isArray(record?.entries) ? record.entries : [];
		const counts = new Map();
		for (const entry of entries) {
			if (validHistoryTime(entry?.at)) counts.set(entry.at, (counts.get(entry.at) ?? 0) + 1);
		}
		for (const entry of entries) {
			stats.entries++;
			const identityReason = !fingerprint.trim() || fingerprint === 'undefined' || fingerprint === 'null' ||
				(record.fingerprint !== undefined && record.fingerprint !== fingerprint)
				? 'invalid_fingerprint' : !validHistoryTime(entry?.at) ? 'invalid_time' :
					counts.get(entry.at) > 1 ? 'ambiguous_identity' : null;
			if (identityReason) {
				quarantined.push({ fingerprint, at: entry?.at, verdict: 'unknown', reason: identityReason });
				continue;
			}
			const type = String(entry.causal_type ?? '');
			stats.by_type[type] = (stats.by_type[type] ?? 0) + 1;
			if (entry.baseline === true) stats.baseline++;
			if (entry.achieved === true) stats.achieved++;
			if (entry.signal_type === 'ineffective' && entry.baseline !== true) stats.ineffective++;

			const evidence = [`clis-history.json#${fingerprint} @ ${entry.at}`];
			const inContract = CAUSAL_TYPES.includes(type);
			if (!inContract) stats.off_contract++;
			nominations.push({
				fingerprint,
				at: entry.at,
				nominated_type: type,
				// 裁决只判"提名是否合规"，不重判因果本身（生成/判断分离：
				// 因果结论是 clis 规则打分给的，这里校验它的形态与可回查性）。
				verdict: inContract ? 'accepted' : 'rejected',
				reason: inContract ? 'in_contract_traceable' : 'off_contract_type',
				evidence,
			});
			if (entry.signal_type === 'type_misjudged') {
				misjudged.push({
					fingerprint,
					at: entry.at,
					from_type: type,
					detail: typeof entry.detail === 'string' ? entry.detail : '',
					evidence,
				});
			}
		}
	}
	return { nominations, misjudged, quarantined, stats };
}

/**
 * II-3 辅助：从 insights 文件的「来源」行聚合真实覆盖数据。
 *
 * 输入是磁盘上的 insights 正文数组（调用方读盘），输出每条原则的
 * criterion 候选量化字段——**只数可数的**：
 * - skill_coverage ← 来源功能域数（functions/ 回链，每个域是一个"术"单元）
 * - scenario_coverage ← 来源域数（同一保守口径：一个域至少一个场景；
 *   不编造"场景"计数，README 里如实声明这是下界）
 * - anti_example_count / predict_rate ← 无数据源，缺省不填（阀门会 downgrade）
 *
 * 「## 阀门证据」节（2026-11-09 II-3 收口）：memory_insight 显式提供的
 * valve_evidence 持久化在该节（可检验路径/量化 JSON/证据引用）。这里读回：
 * - 可检验路径 → verifiable_by（人工写的，不是编的）
 * - 量化 JSON → 白名单字段覆盖（人工声明优先于回链下界）
 * - 证据引用 → 并入 evidence（保留回链，去重）
 * 节不存在 → 行为与旧版一致（downgrade not_externally_verifiable）。
 *
 * 这不替代人工判断——它把"可以从磁盘数出来的"数出来，把数不出来的留空。
 */
export function parseValveEvidenceSection(text) {
	const section = text.split('## 阀门证据')[1]?.split(/\n## /)[0];
	if (!section) return undefined;
	const out = {};
	const by = /^- 可检验路径：(.+)$/m.exec(section)?.[1];
	if (by?.trim()) out.verifiable_by = by.trim();
	const quantRaw = /^- 量化：(.+)$/m.exec(section)?.[1];
	if (quantRaw) {
		try {
			const quant = JSON.parse(quantRaw);
			for (const k of ['skill_coverage', 'scenario_coverage', 'anti_example_count', 'predict_rate', 'overlap']) {
				if (quant[k] !== undefined) out[k] = quant[k];
			}
		} catch {
			/* 量化行坏了就当没有——不猜数字 */
		}
	}
	const refs = [...section.matchAll(/^- 证据：(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean);
	if (refs.length) out.evidence = refs;
	return Object.keys(out).length ? out : undefined;
}

/**
 * Collide-note → candidate adapter (VI-5, 2026-11-19).
 *
 * ## Why this is a separate function and not just "feed notes to the insights parser"
 *
 * A collide note is deliberately FREE-FORM: the user decided on 2026-11-16 that
 * the experimental layer must not be forced into the distillation template. So it
 * has no `> 来源：` line and no `## 核心原则` section. Running one through
 * criterionEvidenceFromInsights yields statement = the title, coverage 0,
 * evidence [] — measured, and the valve then rejects it with `no_evidence_record`.
 *
 * That rejection is CORRECT (an unsupported claim must not reach canon), but it
 * would mean the experimental layer can never flow back at all. The missing piece
 * is not a looser gate — it is a translation that carries whatever evidence the
 * note actually contains, and reports honestly when there is none.
 *
 * ## What it refuses to do
 *
 * It never invents coverage numbers, anti-example counts or a verifiable_by. If a
 * note does not contain them, the candidate goes out incomplete and the valve
 * downgrades or rejects it — which is the honest outcome, and the thing that gets
 * recorded. Filling those in "so the note can pass" would make the experimental
 * layer a back door into canon.
 *
 * ## What it does extract
 *
 * - quantified observations the author actually wrote (`三比零`, `5/5`, `91.7%`)
 * - a deliberately failing observation ("留一条会失败的观测" — the author's own
 *   falsification hook, which is the single most valuable thing a note can carry)
 * - the note's own path as provenance, so the ledger can always say where the
 *   claim came from
 */
export function collideNoteToCandidate(note) {
	const theme = String(note?.theme ?? '').trim();
	const text = typeof note?.text === 'string' ? note.text : '';
	if (!theme) return null;
	// Superseded material never nominates (same rule as insights).
	if (text.includes('⚠️ 已被取代')) return null;

	// Quantified observations actually present in the prose. Kept verbatim: a
	// paraphrase would be the adapter putting words in the author's mouth.
	//
	// NARROW ON PURPOSE. A first draft matched any A/B or percentage and counted
	// "10:00" (a scheduled time in the note about the weekly patrol) as evidence.
	// A time is not a measurement, and a false observation inflates
	// skill_coverage — the very number the gate uses. So require either an
	// explicit ratio form (A比B / A/B) or a percentage, and exclude clock times.
	const isClock = (s) => /^\d{1,2}[:：]\d{2}$/.test(s);
	const observations = [...text.matchAll(/(\d+\s*[／/比:：]\s*\d+|\d+(?:\.\d+)?\s*%)/g)]
		.map((m) => m[0].replace(/\s+/g, ''))
		.filter((s) => !isClock(s));

	// Chinese numerals in the same ratio shape (`三比零`, `五比五`). These are
	// measurements the author actually wrote down — the real note says "三比零"
	// where the rest of it says "5/5", and matching only ASCII digits silently
	// dropped one of its two observations, understating coverage against a gate
	// that counts exactly this number. Narrow on purpose: a numeral before 比 and
	// another after, so ordinary prose containing 比 ("compared to") is untouched.
	const cnDigits = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
	const cnNumeral = (s) => [...s].reduce((n, ch) => n * 10 + cnDigits[ch], 0);
	const cnObservations = [...text.matchAll(/([零一二三四五六七八九十]+)\s*比\s*([零一二三四五六七八九十]+)/g)]
		.map((m) => `${cnNumeral(m[1])}:${cnNumeral(m[2])}`);

	const uniqueObs = [...new Set([...observations, ...cnObservations])];

	// The author's own falsification hook — the strongest evidence a free-form
	// note can offer, because it states what would prove the note wrong.
	//
	// Tolerates the shapes people actually write. The real note says
	// "留一条会失败的观测在这儿：" — words sit BETWEEN the phrase and the colon,
	// and a strict `：`-immediately-after match missed it (measured: verifiable_by
	// came out undefined on the one note that has this hook).
	const falsifier = /会失败的观测[^：:\n]{0,12}[：:]\s*([^\n]+)/.exec(text)?.[1]?.trim() ?? null;

	const evidence = [
		...(note?.source ? [`collide:${note.source}`] : []),
		...uniqueObs.map((o) => `collide-observation:${o}`),
	];

	return {
		candidate_id: `nom-collide-${theme.slice(0, 48)}`,
		kind: 'positive',
		rule_type: 'criterion',
		genesis: unknownGenesis(),
		statement: theme,
		// Coverage counts only what is demonstrably present. A note that mentions
		// no quantified observation gets 0, not a guess — the valve then refuses,
		// and that refusal is the record we want.
		skill_coverage: uniqueObs.length,
		scenario_coverage: uniqueObs.length,
		evidence,
		// Deliberately omitted (not defaulted): the valve downgrades on missing
		// verifiable_by / anti_example_count, and that downgrade is the honest账.
		...(falsifier ? { verifiable_by: falsifier } : {}),
		// Where the claim came from, so a reviewer can always trace it back.
		origin: 'nomination',
		source_layer: 'experimental',
	};
}

export function criterionEvidenceFromInsights(insightFiles) {
	const out = [];
	for (const { theme, text } of insightFiles ?? []) {
		if (typeof text !== 'string') continue;
		// 已被取代的原则不再提名（历史保留但不进候选）。
		if (text.includes('⚠️ 已被取代')) continue;
		const srcLine = /^> 来源：(.*)$/m.exec(text)?.[1] ?? '';
		const sources = [...srcLine.matchAll(/functions\/([^)\s\]]+)\.md/g)].map((m) => m[1]);
		const unique = [...new Set(sources)];
		const principle = /^- (.+)$/m.exec(text.split('## 核心原则')[1]?.split('##')[0] ?? '')?.[1];
		const ve = parseValveEvidenceSection(text);
		const evidence = [...new Set([...unique.map((s) => `functions/${s}.md`), ...(ve?.evidence ?? [])])];
		out.push({
			candidate_id: `nom-criterion-${String(theme).slice(0, 48)}`,
			kind: 'positive',
			rule_type: 'criterion',
		genesis: unknownGenesis(),
			statement: principle ?? String(theme),
			skill_coverage: ve?.skill_coverage ?? unique.length,
			scenario_coverage: ve?.scenario_coverage ?? unique.length, // 保守下界，见函数头
			evidence,
			// 无阀门证据节时留空：磁盘数不出"怎么推翻这条原则"——那要人工写。
			// 阀门会如实 downgrade(not_externally_verifiable)，正是该记的账。
			...(ve?.verifiable_by === undefined ? {} : { verifiable_by: ve.verifiable_by }),
			...(ve?.anti_example_count === undefined ? {} : { anti_example_count: ve.anti_example_count }),
			...(ve?.predict_rate === undefined ? {} : { predict_rate: ve.predict_rate }),
			...(ve?.overlap === undefined ? {} : { overlap: ve.overlap }),
			origin: 'nomination',
		});
	}
	return out;
}