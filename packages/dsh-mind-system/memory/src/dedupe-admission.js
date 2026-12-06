/**
 * Layered duplicate admission.
 *
 * WHY PER LAYER: measurements on the real memory root (scripts/dedupe-report.mjs,
 * 2026-12-03) show each layer repeats for a different reason, so one threshold
 * cannot serve all four:
 *
 *   dao          0 duplicates in 13 content lines. A proposition is either
 *                superseded or it is not; two may never sit side by side.
 *   insights     9 real restatements in 95 lines, all of the form "the same
 *                principle with a date prefix added". Threshold 0.90.
 *   functions    1 pair in 216 lines, and even that is two DIFFERENT blocks
 *                (`[2026-10-23]` vs `[2026-10-23补]`). Similarity is only a
 *                defect inside one file AND one day; across days it is history.
 *   capabilities 1 pair in 96 lines. Compare the invocation, after removing the
 *                shared template line that every file carries.
 *
 * The first attempt at this measured 154 "duplicates" in capabilities/ and 121 in
 * insights/, which were entirely the per-file header line ("用途：任务开始前查这张
 * 台账…" / "性质：可重套的原则…"). Deduplicating on that number would have collapsed
 * every file into one and reported a huge saving. Hence step 1 below.
 *
 * Pure and read-only: no IO, no state, never throws on ordinary input.
 */

/** Characters that carry no meaning for similarity in CJK prose. */
const NOISE = /[\s，。、；：！？“”"'（）()【】《》、·—…\u3000]/g;

/** A line present in more than half the files of a zone is a template, not content. */
export function templateLines(perFileLines) {
  const files = Math.max(1, perFileLines.length);
  const seen = new Map();
  for (const lines of perFileLines) {
    for (const line of new Set(lines)) {
      const key = normalizeForCompare(line);
      if (!key) continue;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  const limit = Math.ceil(files / 2);
  return new Set([...seen.entries()].filter(([, n]) => n > limit).map(([k]) => k));
}

/**
 * Strip what is metadata rather than content: list markers, bold markers, a
 * leading date (optionally 补/N), the "adjusted to"/"added" verb that follows such
 * a date, a bracket tag, and parenthesised asides.
 *
 * The verb must be removed WITH the date. Measured: with the date stripped but
 * "调整为" left behind, a restatement scored 0.875 instead of ~1.0 and slipped
 * under the 0.90 threshold — the date prefix disguised the duplicate even after
 * the date itself was gone.
 */
export function normalizeForCompare(line) {
  return String(line ?? '')
    // List/heading markers. The digit class is deliberately absent: it would eat
    // the leading year of a date ("2026-11-16…" became "11-16…"), making the same
    // text normalise differently depending on whether a label preceded it.
    .replace(/^\s*[-*>#\s]+/, '')
    .replace(/\*\*/g, '')
    // A block FIELD label is metadata: `素材：…` is the field name, not content.
    // Strip it here too, so a field line and the same text written as prose
    // normalise alike — otherwise the two guards below would appear to work while
    // the difference actually came from the label surviving normalisation.
    .replace(/^(概括|素材|选日理由[^：:]*|改动|原因|验证|结果|待观察)\s*[:：]\s*/, '')
    // date (+ optional 补N) AND the verb that introduces a restatement. The date is
    // only a prefix when it is followed by the verb or a separator; a list of dates
    // inside a sentence must survive, which is why this requires the verb.
    .replace(/^\d{4}-\d{2}-\d{2}\s*(?:补\d*)?\s*(?:调整为|改为|补充|新增|记录)\s*[:：]?\s*/, '')
    .replace(/^(?:调整为|改为)\s*[:：]?\s*/, '')
    .replace(/^\[[^\]]*\]\s*/, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(NOISE, '')
    .trim();
}

/** Structural fields of an iteration block: they are labels, not conclusions. */
const BLOCK_FIELD = /^(概括|素材|选日理由[^：:]*|改动|原因|验证|结果|待观察)\s*[:：]/;

export function isBlockField(line) {
  const bare = String(line ?? '').replace(/^\s*[-*]\s*/, '').replace(/\*\*/g, '');
  return BLOCK_FIELD.test(bare);
}

function bigrams(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** Character-bigram Jaccard; language-agnostic enough for mixed CJK/latin. */
export function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit += 1;
  return hit / (A.size + B.size - hit);
}

/**
 * Containment: share of the SHORTER text's bigrams found in the longer one.
 *
 * Jaccard is the wrong measure for the shape that actually occurs here. Measured
 * on insights/分页游标绑定快照身份.md: `## 待观察` holds the same "待验证" sentence
 * twice, the second time with an extra "边界：…" clause appended. Jaccard scored
 * that pair 0.383 — far below any threshold — because the added clause inflates
 * the denominator. The shorter line is nevertheless entirely contained in the
 * longer one, which is what a restatement-with-an-addition looks like.
 *
 * Containment is only meaningful when the lengths differ substantially. If the
 * two texts are nearly the same length, a high containment just means they are
 * near-identical, which Jaccard already reports; and a pure TAIL REPLACEMENT
 * ("…仍无法检测。" → "…ＺＺＺ") keeps most bigrams and would score high while
 * saying something different. The ratio guard makes the measure apply only to
 * the shape it was introduced for: a short sentence absorbed into a longer one.
 */
export function containment(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  const [small, large] = A.size <= B.size ? [A, B] : [B, A];
  // Require the longer text to be at least 1.5x the shorter: below that the two
  // are peers, and absorption is not a distinction worth making.
  if (large.size < small.size * 1.5) return 0;
  let hit = 0;
  for (const g of small) if (large.has(g)) hit += 1;
  return hit / small.size;
}

/** Per-layer rule. `day`/`file` are only consulted where the rule says so. */
export const LAYER_RULES = Object.freeze({
  dao: { threshold: 0.9, containment: 0.9, scope: 'zone', action: 'supersede' },
  insights: { threshold: 0.9, containment: 0.9, scope: 'zone', action: 'merge' },
  functions: { threshold: 0.95, containment: 0.95, scope: 'file-day', action: 'replace' },
  capabilities: { threshold: 0.95, containment: 0.95, scope: 'zone', action: 'merge' },
});

/**
 * Decide whether `candidate` duplicates anything already present.
 *
 * @param zone        one of dao|insights|functions|capabilities
 * @param candidate   { text, file?, day? }
 * @param existing    array of { text, file?, day? }
 * @param options     { templates?: Set<string> } computed by the caller from the
 *                    zone's files; when omitted, the candidate is still compared
 *                    but template lines in `existing` are skipped when detectable
 * @returns { duplicate: boolean, matches: Array, rule, reason }
 */
export function checkDuplicate(zone, candidate, existing, { templates } = {}) {
  const rule = LAYER_RULES[zone];
  if (!rule) return { duplicate: false, matches: [], rule: null, reason: 'unknown zone' };

  const raw = String(candidate?.text ?? '');
  if (isBlockField(raw)) {
    return { duplicate: false, matches: [], rule, reason: 'block field, not a conclusion' };
  }
  const target = normalizeForCompare(raw);
  if (target.length < 20) {
    return { duplicate: false, matches: [], rule, reason: 'too short to compare' };
  }

  const matches = [];
  for (const other of existing ?? []) {
    if (other === candidate) continue;
    const rawOther = String(other?.text ?? '');
    if (isBlockField(rawOther)) continue;
    const key = normalizeForCompare(rawOther);
    if (!key || key.length < 20) continue;
    if (templates?.has(key)) continue; // per-file header, not content
    if (rule.scope === 'file-day') {
      if (candidate?.file !== other?.file) continue;
      if (!candidate?.day || !other?.day || candidate.day !== other.day) continue;
    }
    const score = similarity(target, key);
    // A restatement that ADDS a clause scores poorly on Jaccard but is still the
    // same sentence. Judge the shorter side's containment for that shape; Jaccard
    // still governs when neither contains the other.
    const contained = containment(target, key);
    if (score >= rule.threshold || (contained >= rule.containment && key.length >= 20)) {
      matches.push({ text: rawOther, file: other?.file, day: other?.day,
        score: Math.max(score, contained), jaccard: score, containment: contained });
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return {
    duplicate: matches.length > 0,
    matches,
    rule,
    reason: matches.length
      ? `restates ${matches.length} existing line(s) at >=${rule.threshold}; use ${rule.action} instead of appending`
      : 'no duplicate',
  };
}

/** One-line, model-facing message for a refused write. */
export function duplicateMessage(result) {
  if (!result?.duplicate) return '';
  const first = result.matches[0];
  const where = first.file ? `${first.file}${first.day ? ` @ ${first.day}` : ''}` : 'an existing line';
  return `疑似重复（重合 ${(first.score * 100).toFixed(0)}%，${where}）：` +
    `「${String(first.text).slice(0, 60)}…」。这是复述不是新增——请用 ${result.rule.action} 改写那一条，或说明差异后重写。`;
}
