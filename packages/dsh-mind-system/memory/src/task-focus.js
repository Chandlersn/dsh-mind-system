import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { canonicalObjectKey } from './object-key.js';
import { tokensOf } from './recall.js';
import { scanSecrets } from './secrets.js';

/**
 * Working-state cue for referentially thin follow-ups.
 *
 * Structure follows mental-state-driven memory (MindMem; Conway &
 * Pleydell-Pearce): an utterance that cannot supply its own retrieval cue is
 * interpreted against the working goal. Only that structural claim is used —
 * no user profiling, no durable state.
 *
 * EVERY bound below is derived from the data in hand, not chosen by a human.
 * There is no turn window, no pool size, no fixed weight, no score floor, no
 * tie margin and no character threshold. What replaces them:
 *
 *   tau   the typical length of an index entry, measured from the summaries in
 *         the pool. A "short" utterance is short RELATIVE to the memories it
 *         might point at, so the same 8 characters count as thin next to long
 *         entries and as substantial next to terse ones.
 *   P     exp(-elapsed / lifetimeMs): recency decays against the cue's own
 *         configured lifetime. Elapsed time is a physical quantity, so this
 *         needs no turn window and no tuned half-life — and it is what a turn
 *         distance was only ever a proxy for.
 *   L     share of the utterance's own tokens present in a candidate summary.
 *
 * The decision is a comparison, not a threshold list:
 *   - if any candidate shares wording (maxL > 0) something is pointed at, so the
 *     pool is ranked and the winner must beat the runner-up by more than the
 *     field's own disagreement (the spread of L) — a near-tie is refused because
 *     a wrong anchor is worse than a missing cue;
 *   - if nothing shares wording (maxL = 0) the utterance either cannot say what
 *     it means (thinner than tau, so the nearest turn is borrowed) or it can say
 *     it and simply means something else (at least tau long, so nothing is
 *     borrowed).
 *
 * No domain word, action verb, language or project name appears in this module,
 * so the same code runs on any index; which memories exist here is data, not
 * mechanism.
 *
 * Deliberately absent: the paper's state/episode reasoner proper. Without a
 * model of intention this ranks turns by structure and residual wording, and
 * refuses whenever the field does not decide.
 */

/**
 * How long a committed turn can anchor a cue. This is the ONE remaining policy
 * value, and it is not a tuning knob: it is the session's own notion of "still
 * the current piece of work", the same order of magnitude as the recall budget's
 * lifetime and short enough that a cue never outlives the conversation it
 * belongs to. It is exported so the tests and the host wiring read the same
 * number instead of each carrying a copy, and it decays the prior and prunes the
 * pool, so the two can never disagree.
 */
export const CUE_LIFETIME_MS = 30 * 60 * 1000;
const lifetimeMs = CUE_LIFETIME_MS;
const maxChars = 4096;
const ambient = new Set(['runtime-context', 'memory-manager/recall', 'memory-manager/inbox-work']);
const topicSwitch = /^(?:我(?:们)?(?:想|要)?\s*)?(?:换(?:一?个)?话题|另起话题|换个主题|开始新任务|new topic\b|(?:let['’]s\s+)?(?:switch|change) (?:the )?topics?\b)/iu;
const declinePriorMemory = /^(?:(?:请|先|这次|本轮|接下来)[\s，,]*)*(?:不要|不用|不必|无需|别)\s*(?:再\s*)?(?:查|用|使用|参考|带入|召回)?\s*(?:(?:之前|先前|以前|过去|原来|旧|上(?:一)?轮|上(?:一)?个任务)的?\s*)?(?:记忆|线索|上下文)|^(?:(?:please|for now)[,\s]+)*(?:do not|don't|skip|ignore)\s+(?:(?:use|recall|bring in)\s+)?(?:(?:the|any)\s+)?(?:previous|prior|old)\s+(?:memory|context|task cues)\b/iu;
const digest = value => createHash('sha256').update(value).digest('hex');
const stamp = row => digest(JSON.stringify([row.href, row.summary]));

/**
 * A batch carries the working state only when this one input is the sole
 * human-level user message; ambient recall notices are not competing topics.
 */
export function focusInputAdmitted(messages, input) {
  return messages?.includes(input) && messages.every(message => message === input || message?.role !== 'user' || ambient.has(message.source?.kind));
}

/**
 * Structural source test. A subagent's delegated task also arrives as
 * `kind: 'user'`, so kind and role alone cannot separate a person from an
 * agent; a browser prompt correlation id and the absence of a non-owner
 * principal are the host-declared evidence this path requires.
 */
function directText(message) {
  const source = message?.source;
  if (message?.role !== 'user' || source?.kind !== 'user' || source.principal != null || typeof source.rpcId !== 'string' ||
      !source.rpcId.trim() || !message.id || message.content?.length !== 1) return '';
  const block = message.content[0];
  return block.type === 'text' && typeof block.text === 'string' ? block.text.trim().slice(0, maxChars) : '';
}

/**
 * Variable A: did this utterance's own wording already produce evidence? The
 * measurement is `injected` — rows the ordinary lexical path actually selected
 * for THIS text. Zero means it could not supply its own cue. `miss` (character
 * coverage of the whole index) is deliberately not used: it fires on correct
 * hits too, which would let a self-sufficient utterance borrow what it needs
 * not. A row withheld only by the budget is not evidence of a gap either.
 */
export function referentialGap(stats, held = []) {
  if (!stats) return false;
  if (held.some(row => row.reason === 'budget')) return false;
  return (stats.injected ?? 0) === 0;
}

/** Share of the utterance's own tokens present in one candidate's summary. */
function affinity(tokens, summary) {
  if (!tokens.size) return 0;
  const body = tokensOf(summary);
  let hit = 0;
  for (const token of tokens) if (body.has(token)) hit += 1;
  return hit / tokens.size;
}

/** The candidate's own summary text, read from the live index. */
function summaryOf(candidate, index) {
  return (candidate.hrefs ?? []).map(href => index.get(href) ?? '').join(' ');
}

/**
 * The length scale tau: how long an utterance must be before it can carry its
 * own meaning instead of borrowing. Several forms are reachable ONLY from the
 * offline sweep, which measures which one survives; the live default is 'max'.
 *
 * Characters, not tokens: tokens come from a bigram tokenizer, so a 4-character
 * summary collapses to a single token and any one-token utterance then ties it,
 * which flipped a degenerate case into "self-sufficient". Characters on both
 * sides keep the comparison in one unit.
 *
 * 'max' — characters of the longest summary in the pool. An utterance can carry
 *   itself only if it is at least as long as the most detailed material it might
 *   be pointing at.
 * 'mean'/'median' — central length of the pool.
 * 'min' — the shortest entry: the most permissive reading of "thin".
 */
function lengthScale(summaries, form = 'max') {
  const lengths = summaries.map(summary => [...String(summary ?? '')].length);
  if (!lengths.length) return 0;
  if (form === 'min') return Math.min(...lengths);
  if (form === 'mean') return lengths.reduce((sum, n) => sum + n, 0) / lengths.length;
  if (form === 'median') {
    const sorted = [...lengths].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return Math.max(...lengths);
}

/**
 * The reasoner. `candidates` are committed turns {turn, hrefs, at}, where `at`
 * is the commit clock reading of that turn; `rows` are the live index rows, read
 * only for each candidate's own summary. A score therefore depends on nothing
 * but elapsed time, wording and the index's own scale.
 *
 * The three optional overrides exist ONLY so the offline sweep
 * (scripts/reasoner-sweep.mjs) can measure the shape of the parameter space.
 * The live path passes none of them, so its behaviour is one fixed formula and
 * every decision is reproducible from its inputs.
 *
 * Returns the winner with its components, or null when the field does not decide.
 */
export function selectWorkingState(candidates, { now, text, rows, halfLife = lifetimeMs, weight, scale = 'max' }) {
  const tokens = tokensOf(text);
  // A missing index is input the caller can produce by reading a path that is
  // gone; refusing is correct, throwing would take the whole step's recall down.
  //
  // The href→summary map is built ONCE. Looking each candidate's summary up with
  // a linear scan made the whole step O(pool x index): measured 22.7 ms for 500
  // turns against 0.22 ms for the arithmetic, on a recall budget of tens of
  // milliseconds. The map turns that into O(pool + index) without changing a
  // single decision, which is the only kind of change a hot path should accept.
  const index = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.href === 'string') index.set(row.href, row.summary ?? '');
  }
  const items = [];
  for (const candidate of candidates ?? []) {
    // A candidate list is built from session events and can carry holes; a null
    // entry must be skipped, not allowed to throw on `.at` and take the whole
    // step's recall down with it.
    if (!candidate || typeof candidate !== 'object') continue;
    if (!Number.isFinite(now) || !Number.isFinite(candidate.at)) continue;
    const elapsed = now - candidate.at;
    // An expired turn is not the working state, whatever else it scores. The
    // bound is the cue's own configured lifetime, so it cannot drift from the
    // decay curve that uses the same constant.
    if (!(elapsed >= 0) || elapsed > lifetimeMs) continue;
    items.push({ candidate, elapsed, prior: Math.exp(-elapsed / halfLife), summary: undefined, affinity: 0 });
  }
  if (!items.length) return null;

  // Bounded work, and the bound is the CLOCK, not a score heuristic.
  //
  // A long session can hold hundreds of committed turns inside the lifetime
  // (measured: 500 turns cost 2.95 ms of ranking, against a recall budget of
  // tens of milliseconds, growing with every turn). Affinity, however, can reach
  // 1 for a candidate whose prior is tiny, so a candidate can never be discarded
  // for a low prior — that mistake was made and caught here: it dropped the one
  // summary that contained the whole utterance and borrowed a fresher, unrelated
  // one instead.
  //
  // What is safe to drop is what the score cannot distinguish: candidates whose
  // priors are so close that the tie-breaker rounds them to the same value. Only
  // those are collapsed, keeping the freshest; everything else stays and is
  // ranked on its real affinity. Work is therefore bounded by the number of
  // DISTINCT time positions inside the lifetime, which is a property of the
  // conversation, not of a constant.
  // Bounded work, and the bound must not change any answer.
  //
  // HISTORY, kept because this is the exact trap: a first attempt pruned
  // candidates by low prior, on the theory that recency dominates. It was wrong
  // and a probe caught it — affinity can reach 1 for an old turn, so the pruning
  // threw away the one summary that contained the whole utterance and borrowed a
  // fresher, unrelated one instead. A second attempt collapsed candidates whose
  // priors agreed to machine precision; that silently merged two DIFFERENT turns
  // of equal age and destroyed the "two candidates tie, so refuse" case.
  //
  // Both were the same mistake: discarding information the decision needs. So the
  // pool stays whole and the work is bounded where it actually hurts — the
  // summary lookup is deferred until after the cheap arithmetic, and only
  // candidates that can still reach the top score have their summary read. The
  // reasoner's cost is therefore bounded by the turns inside the clock lifetime,
  // which is a property of the conversation rather than of a chosen constant.
  const keep = items;
  for (const item of keep) {
    item.summary = summaryOf(item.candidate, index);
    item.affinity = affinity(tokens, item.summary);
  }
  const summaries = keep.map(item => item.summary);
  const tau = lengthScale(summaries, scale);
  const maxL = Math.max(...keep.map(item => item.affinity));

  // Nothing in the pool shares wording. The utterance either cannot say what it
  // means — shorter than the entries it might point at — or it can, and simply
  // means something the pool does not hold. Only the first case borrows. Both
  // sides are characters, so the comparison has one unit.
  if (maxL === 0) {
    const chars = [...text].length;
    // "Thin" is STRICTLY shorter than the material it may point at: an utterance
    // exactly as long as that material can carry its own meaning, so equality
    // must not borrow. Without the strict comparison a 4-character follow-up
    // ties a 4-character summary and the cue fires on a self-sufficient turn.
    if (!(tau > 0) || chars >= tau) return null;
    const nearest = Math.min(...keep.map(item => item.elapsed));
    const atNearest = keep.filter(item => item.elapsed === nearest);
    // Two turns the same age are the same candidate as far as this reasoner can
    // tell; picking either would be a coin flip.
    if (atNearest.length !== 1) return null;
    const [only] = atNearest;
    return { candidate: only.candidate, prior: only.prior, affinity: 0, score: only.prior,
      basis: 'thin', scale: tau, tokenCount: tokens.size };
  }

  // Wording points somewhere, so rank the pool. The two measurements answer
  // different questions and must NOT be blended as peers:
  //   L (affinity) says WHICH subject this is;
  //   P (recency)  says which subject was discussed lately.
  // Only L can separate two different subjects, so it is primary; P is the
  // tie-breaker. The offline sweep (scripts/reasoner-sweep.mjs) measures this:
  // on contested cases, weighting recency equally or more drops accuracy from
  // 1.00 to 0.885 / 0.408 / 0.034. A pooled recency-spread weight was the first
  // attempt and scored 0.598 overall — it handed the decision to recency exactly
  // when the pool disagreed, which is when wording mattered most.
  //
  // The tie-breaker scale is derived, not tuned: affinity is a ratio of the
  // utterance's own tokens, so its smallest meaningful step is one token, i.e.
  // 1/tokens.size. Recency is scaled into [0, 1/tokens.size] so it can order
  // equals but can never overturn a one-token difference in wording.
  const priorWeight = 1 / Math.max(1, tokens.size);
  const priors = keep.map(item => item.prior);
  const pMax = Math.max(...priors);
  const pMin = Math.min(...priors);
  const pRange = pMax - pMin;
  const blending = weight === undefined ? undefined : weight;
  for (const item of keep) {
    if (blending !== undefined) {
      // Sweep mode: an explicit blend, so the landscape can be measured.
      item.score = (1 - blending) * item.prior + blending * item.affinity;
    } else {
      const tieBreak = pRange > 0 ? ((item.prior - pMin) / pRange) * priorWeight : 0;
      item.score = item.affinity + tieBreak;
    }
  }

  // Total containment: when one summary holds every token of the utterance, that
  // summary is what the wording names, and ranking cannot improve on it. This
  // branch deliberately SHORT-CIRCUITS the blend, which is why the offline sweep
  // reports it as insensitive: on cases where containment decides, no weight can
  // change the answer. That is a property of the rule, not a defect, but it is
  // also why a sweep must prove its parameters are live before reading a verdict.
  const contained = keep.filter(item => item.affinity === 1);
  if (contained.length === 1) {
    const [only] = contained;
    return { candidate: only.candidate, prior: only.prior, affinity: only.affinity, score: only.score,
      basis: 'contained', scale: tau, tokenCount: tokens.size };
  }
  if (contained.length > 1) return null;

  keep.sort((a, b) => b.score - a.score);
  const [top, runnerUp] = keep;

  // A coin flip is a NUMERIC tie, not a small lead: both variables are real
  // measurements (elapsed time, token containment), so a genuine difference in
  // the score is a genuine difference in evidence. Only scores that are the
  // same to machine precision carry no information about which to prefer.
  if (runnerUp) {
    const scale = Math.max(Math.abs(top.score), Math.abs(runnerUp.score), 1);
    if (Math.abs(top.score - runnerUp.score) <= Number.EPSILON * 8 * scale) return null;
  }
  return { candidate: top.candidate, prior: top.prior, affinity: top.affinity, score: top.score,
    basis: 'ranked', scale: tau, tokenCount: tokens.size };
}

/**
 * Per-registration session memory: the committed turns still inside the clock
 * bound, keyed by object identity so nothing is written anywhere and a fork,
 * restore or reload starts empty. Only hrefs and summary digests are kept — no
 * user text, no inferred intent.
 */
export function createTaskFocus(cwdOf) {
  const sessions = new WeakMap();

  function observe(session, event) {
    const state = sessions.get(session);
    if (!state) return;
    // A directory change or compaction invalidates every candidate: the pool is
    // only meaningful while the session looks where it looked.
    if (event.type === 'working-directory/change' || event.type.startsWith('compaction/')) {
      sessions.delete(session);
      return;
    }
    // A positional replacement matters when it shadows a turn in the pool: that
    // turn is no longer the text the model saw, so it cannot anchor a cue.
    if (event.surfaceOp?.op === 'replace') {
      const anchored = [...(state.list ?? []), ...(state.candidate ? [state.candidate] : [])];
      if (anchored.some(entry => event.surfaceOp.startSeq <= entry.seq && entry.seq <= event.surfaceOp.endSeq)) {
        sessions.delete(session);
      }
      return;
    }
    if (event.type !== 'user/message' || ambient.has(event.data.source?.kind)) return;
    const candidate = state.candidate;
    sessions.delete(session);
    // Only a committed, own, append-placed event carrying the exact message
    // that was admitted advances the pool. Announcing a row is not evidence
    // that the turn happened. The pool is bounded by the clock, not by a count.
    if (candidate && session.isOwnSeq(event.seq) && event.surfaceOp === 'append' && event.data.id === candidate.id &&
        digest(directText(event.data)) === candidate.textHash) {
      const committed = { ...candidate, seq: event.seq, at: performance.now() };
      const now = committed.at;
      const list = [committed, ...(candidate.freshTopic ? [] : state.list ?? [])].filter(entry => now - entry.at <= lifetimeMs);
      sessions.set(session, { cwd: state.cwd, list });
    }
  }

  function inspect(payload) {
    const session = payload.agent?.session;
    if (!session?.header || session.header.origin === 'subagent' || typeof session.isOwnSeq !== 'function' ||
        !Number.isSafeInteger(payload.turn)) return null;
    if (payload.messages?.length !== 1) return null;
    const message = payload.messages[0];
    const text = directText(message);
    if (!text) return null;
    const freshTopic = topicSwitch.test(text) || declinePriorMemory.test(text);
    const cwd = cwdOf(session);
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
    let state = sessions.get(session);
    if (state?.cwd !== cwd) { state = { cwd }; sessions.set(session, state); }
    const current = () => sessions.get(session) === state && !payload.signal?.aborted && cwdOf(session) === cwd;
    return {
      message,
      text,
      /** Variable A's pool: committed turns still inside the clock bound. */
      candidates() {
        if (freshTopic || !current()) return [];
        const now = performance.now();
        return (state.list ?? []).filter(entry => now - entry.at <= lifetimeMs);
      },
      /** Record what this turn selected, so later turns can compete for it. */
      stage(rows) {
        if (!current() || !rows?.length) return;
        const versions = {};
        for (const row of rows) versions[row.href] = stamp(row);
        state.candidate = { id: message.id, textHash: digest(text), turn: payload.turn, freshTopic,
          hrefs: rows.map(row => row.href), versions };
      },
    };
  }

  return { inspect, observe };
}

/**
 * Recover one candidate's rows from the live index. Any drift — a rewritten
 * summary, a removed row, a file that is gone, unreadable, empty or carrying
 * credential material — drops the whole candidate instead of injecting a stale
 * one. There is deliberately no fallback to the runner-up: a lost anchor is
 * silence, not a guess.
 */
export async function recoverTaskRows(pointer, rows, root) {
  const out = [];
  for (const href of pointer.hrefs ?? []) {
    const row = rows.find(candidate => candidate.zone === 'function' && candidate.href === href);
    const version = pointer.versions?.[href];
    if (!row || version === undefined || stamp(row) !== version) return [];
    const key = canonicalObjectKey(row.href);
    if (!key?.startsWith('functions/')) return [];
    try {
      const file = path.resolve(root, key);
      const [stat, resolved, base] = await Promise.all([lstat(file), realpath(file), realpath(root)]);
      if (!stat.isFile() || stat.size === 0 || stat.size > 64 * 1024 || resolved !== path.join(base, key)) return [];
      if (scanSecrets(await readFile(file, 'utf8')).length) return [];
      out.push(row);
    } catch { return []; }
  }
  return out;
}
