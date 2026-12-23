// The CLI side of "watch the agent team in the panel".
//
// The reporter is handed to the team engines (team-run.mjs, team-parallel.mjs) as deps.onPiece / deps.onWhole and listens
// where the events already are: a piece queued, its check started, its agent started (the run's cancel token, then the
// `started` event), its check, its end, a retry, a merge, the whole-goal check, the run's end. After every change it posts
// the FULL snapshot of the run (D3: the run header, the members, every piece) to the local harness route
//   POST /v1/team-report {runId, folder, update, pieceRuns}
// which maps the folder to the shared project, scans the text, signs and sends it (S3a-1, S3a-2). The CLI holds no key.
//
// Facts, never words: the run's engine and mode, each piece's state, the check as a kind word and a digest (never its
// command or output), where it ran (the piece's worktree, the folder, or none), its exit and whether it timed out,
// uncheckedWhy and stopWord as closed words read from the branch that decided them (team-run.mjs attemptPiece), the
// merge's own state (parallel) or 'not_applicable' (serial), and the cancel token of each piece's run (pieceRuns),
// from which the harness fills the family and the confirmed model (D11). The server works out every proof word.
//
// Never in the way of the work (D14, I14): onPiece only records and schedules; posts go one at a time in the background,
// the newest snapshot replacing an older one that has not left, each bounded by its deadline; a post that fails is counted,
// never thrown (a post still unanswered when the run ends is counted too: it may never land). While the run is unfinished
// the snapshot is re-posted every REPORT_REPOST_MS (D4, M-2: the harness
// heartbeats a run only while its CLI posted within 90 s, and the check runner is asynchronous, so this fires during a
// check). The final snapshot is the exception: it waits for its answer (a client timeout of at least 30 s, CR-7: the
// route holds a final for up to 25 s) and finalSent is read.
//
// What the person is told: "this folder is not shared ..." once, "the panel did not get the final state", and
// "N updates not sent" (the harness's own count of updates that did not land, plus each post that got no answer: a status 0
// is a cut socket or a timeout, CR-5, and any refusal). {queued: false} is the harness saying the run already ended
// (CR-7): not a failure, and nothing more is re-posted.
import { createHash } from 'node:crypto';
import { hostMember } from './team-host.mjs';

/** D14 SEND_TIMEOUT_MS: a non-final post that has not answered by then is not sent. */
export const REPORT_SEND_TIMEOUT_MS = 10_000;
/** The final is posted with at least 30 s (harnessRequest's default is 15 s; the route holds a final up to 25 s). */
export const REPORT_FINAL_TIMEOUT_MS = 40_000;
/**
 * D4: the snapshot is re-posted this often while the run is unfinished (30-60 s; the harness's liveness window is 90 s).
 * 45 s (review m8): inside the window with room for one missed post, without doubling D4's one message a minute.
 */
export const REPORT_REPOST_MS = 45_000;
/** A post that the client does not end by its own timeout (an injected one) is given up this much later. */
const BOUND_EXTRA_MS = 1_000;
export const NOT_SHARED_TEXT = 'this folder is not shared, so the panel does not show this team (choose "Share my progress" for it first)';
export const FINAL_LOST_TEXT = 'the panel did not get the final state';
export const notSentText = (n) => `${n} ${n === 1 ? 'update' : 'updates'} not sent to the panel`;

/** The test commands (agent-job.ts TEST_COMMANDS): a check given as exactly one of them is that word, else 'custom'. */
const TEST_COMMANDS = Object.freeze(['npm test', 'cargo test', 'go test ./...', 'pytest', 'make test']);
export function checkKindOf(cmd) {
  if (typeof cmd !== 'string' || cmd.trim() === '') return 'none';
  const t = cmd.trim();
  return TEST_COMMANDS.includes(t) ? t : 'custom';
}
/** The first 16 hex digits of the command's sha256: which check it was, without its text. */
export const digest16 = (cmd) => (typeof cmd === 'string' && cmd.trim() !== '' ? createHash('sha256').update(cmd, 'utf8').digest('hex').slice(0, 16) : null);

/** The row statuses of the engines (team-run.mjs, team-parallel.mjs) as the panel's closed states. */
const STATE_OF_STATUS = Object.freeze({
  passed: 'passed', unchecked: 'unchecked', failed: 'failed', stopped: 'stopped', 'not run': 'not_run', 'not merged': 'not_merged', 'merge state unknown': 'merge_unknown',
  reviewed: 'reviewed', // A review piece's own end
});
const TERMINAL = new Set(['passed', 'unchecked', 'failed', 'stopped', 'not_run', 'not_merged', 'merge_unknown', 'reviewed']);
const RUN_ENDED = new Set(['done', 'partly', 'stopped', 'failed']);
const MAX_MEMBERS = 6;
const MAX_NAMES = 8;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** member_capability@1 as far as Part A knows it: Claude's confined piece edits today; agy cannot; others unproven. */
export function capabilityOf(family) {
  if (family === 'claude') return { edit: 'yes', reason: 'claude_confined' };
  if (family === 'antigravity') return { edit: 'no', reason: 'agy_reads_by_commands' };
  return { edit: 'not_proven', reason: 'no_edit_proof' };
}

/**
 * The reporter of one run. opts: {runId, job: {folder, goal, pieces, waves, assigned, checks, wholeCheck}, post(body,
 * ms) -> Promise<{status, body}>, print(line), now() -> ms, repostMs?, sendTimeoutMs?, finalTimeoutMs?, members? (:
 * the team named with --members, [{index, family, model, role}]; job.assigned then carries each piece's `member`;:
 * noReviewText (--no-review-text) keeps every review answer on this computer: the piece is reported without its
 * text;: host {model} is the person's nesyModel, the NeSy member's model; every snapshot carries that member at index
 * 6)}. Returns {onPiece(id, patch), onWhole({exit, timedOut}), start(engine), finish(result | null) ->
 * Promise<lines>, stats()}.
 */
export function createTeamReporter(opts) {
  const { runId, job } = opts;
  const post = opts.post;
  const say = (t) => { try { opts.print?.(t); } catch { /* the terminal is the person's; a fault there is not the run's */ } };
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const repostMs = opts.repostMs ?? REPORT_REPOST_MS;
  const sendTimeoutMs = opts.sendTimeoutMs ?? REPORT_SEND_TIMEOUT_MS;
  const finalTimeoutMs = opts.finalTimeoutMs ?? REPORT_FINAL_TIMEOUT_MS;
  const checks = isObj(job.checks) ? job.checks : {};
  const assigned = job.assigned instanceof Map ? job.assigned : new Map(Object.entries(job.assigned ?? {}));
  const planPieces = Array.isArray(job.pieces) ? job.pieces : [];
  const known = new Set(planPieces.map((p) => p.id));
  const waveOf = new Map();
  (Array.isArray(job.waves) ? job.waves : []).forEach((w, i) => { for (const id of Array.isArray(w) ? w : [w]) if (!waveOf.has(id)) waveOf.set(id, i + 1); });
  const wholeCmd = typeof job.wholeCheck === 'string' && job.wholeCheck.trim() !== '' ? job.wholeCheck : null;
  // Scarloop's own NeSy member is on every team, at index 6, besides the up to 6 chosen members
  const hostModel = opts.host?.model ?? null;

  const pieces = new Map(planPieces.map((p) => {
    const a = assigned.get(p.id) ?? null;
    const check = typeof checks[p.id] === 'string' && checks[p.id].trim() !== '' ? checks[p.id] : null;
    return [p.id, {
      id: p.id, doText: String(p.do ?? ''), writes: Array.isArray(p.writes) ? p.writes.map(String) : [],
      after: (Array.isArray(p.after) ? p.after : []).filter((x) => known.has(x)), wave: Math.min(waveOf.get(p.id) ?? 1, 12),
      family: a?.family ?? null, model: a?.model ?? null, attempt: 1, state: 'queued', startedAt: null, endedAt: null,
      changed: [], changedCount: 0, outside: [], check, exit: null, timedOut: false, uncheckedWhy: null, stopWord: null,
      mergeState: null, restorePoint: false, blockedBy: null, token: null, member: Number.isInteger(a?.member) ? a.member : null,
      kind: p.kind === 'review' ? 'review' : 'edit', reviewText: null, reviewedWhat: null, reviewRefusals: 0, reads: null,
    }];
  }));
  // A team named with --members reports every named member by its own index, the same pair twice included, each with
  // its role; a retry goes to another named member, so no pair is ever added.
  const named = Array.isArray(opts.members) ? opts.members.filter((m) => m && Number.isInteger(m.index)).slice(0, MAX_MEMBERS) : null;
  // The members: each {family, model} pair the run uses, in the order first seen (the plan's assignment, then retries).
  const pairs = named ? named.map((m) => ({ key: `member ${m.index}`, family: m.family, model: m.model ?? null, role: m.role === 'review' ? 'review' : 'edit', index: m.index })) : [];
  const pairKey = (f, m) => `${f}\u0000${m ?? ''}`;
  const addPair = (f, m) => {
    if (named || typeof f !== 'string' || pairs.some((x) => x.key === pairKey(f, m))) return;
    if (pairs.length < MAX_MEMBERS) pairs.push({ key: pairKey(f, m), family: f, model: m ?? null });
  };
  for (const p of pieces.values()) addPair(p.family, p.model);

  let engine = null;
  let started = false;
  let finishing = false;
  let ended = false; // the harness said this run already ended ({queued: false})
  let runState = 'running';
  let whole = null; // {exit, timedOut} of the whole-goal check once it ran
  let editPassed = null; // the engine's own count, at the end
  let timer = null;
  let pending = false;
  let inFlight = null;
  let current = null; // the non-final post now on its way: {lost, settled}
  let posts = 0;
  let localNotSent = 0;
  let harnessNotSent = 0;
  let finalSent = null;
  let notShared = false;
  let saidNotShared = false;

  // A piece belongs to the member of the pair it runs on now; past six pairs, to the member of the pair it was planned on.
  const memberOf = (p) => {
    if (named) return pairs.findIndex((x) => x.index === p.member);
    const cur = pairs.findIndex((x) => x.key === pairKey(p.family, p.model));
    if (cur !== -1) return cur;
    const a = assigned.get(p.id);
    return pairs.findIndex((x) => x.key === pairKey(a?.family, a?.model));
  };

  // The answer of a review piece leaves this computer only for a review member the person NAMED (a team with no
  // --members has no review piece at all), and never with --no-review-text.
  const reviewMember = (p) => named !== null && named.some((m) => m.index === p.member && m.role === 'review');
  const editWrites = () => {
    const names = [];
    for (const q of pieces.values()) if (q.kind !== 'review') for (const w of q.writes) if (!names.includes(w)) names.push(w);
    return names;
  };

  function reviewOut(p) {
    const read = p.reads ?? editWrites(); // the files it was handed (S5b-2b: attemptReview's `included`), else the plan's declared paths
    const sendText = opts.noReviewText !== true && reviewMember(p) && p.reviewText !== null;
    return {
      id: p.id, kind: 'review', doText: p.doText, reads: { names: read.slice(0, MAX_NAMES), count: read.length },
      wave: p.wave, after: [], family: p.family ?? 'claude', askedModel: p.model ?? 'default', confirmedModel: null,
      attempt: p.attempt, state: p.state, startedAt: p.startedAt, endedAt: p.endedAt,
      changed: [], changedCount: 0, outside: [],
      check: { kind: 'none', digest16: null, where: 'none', exit: null, timedOut: false }, uncheckedWhy: null,
      mergeState: 'not_applicable', restorePoint: false, stopWord: p.stopWord, blockedBy: p.blockedBy,
      reviewText: sendText ? p.reviewText : null, reviewedWhat: p.reviewedWhat, reviewRefusals: p.reviewRefusals,
    };
  }

  function pieceOut(p) {
    if (p.kind === 'review') return reviewOut(p);
    const where = p.check === null ? 'none' : (engine === 'worktrees' ? 'worktree' : 'folder');
    return {
      id: p.id, kind: 'edit', doText: p.doText, writes: { names: p.writes.slice(0, MAX_NAMES), count: p.writes.length },
      wave: p.wave, after: p.after, family: p.family ?? 'claude', askedModel: p.model ?? 'default', confirmedModel: null,
      attempt: p.attempt, state: p.state, startedAt: p.startedAt, endedAt: p.endedAt,
      changed: p.changed.slice(0, MAX_NAMES), changedCount: Math.max(p.changedCount, p.changed.length), outside: p.outside.slice(0, MAX_NAMES),
      check: { kind: checkKindOf(p.check), digest16: digest16(p.check), where, exit: p.exit, timedOut: p.timedOut },
      uncheckedWhy: p.uncheckedWhy,
      mergeState: engine === 'worktrees' ? (p.mergeState ?? 'not_merged') : 'not_applicable',
      restorePoint: p.restorePoint, stopWord: p.stopWord, blockedBy: p.blockedBy,
      reviewText: null, reviewedWhat: null, reviewRefusals: 0,
    };
  }

  /** The whole run as one snapshot (D3): every piece, every member, the header. */
  function snapshot(final) {
    const all = [...pieces.values()];
    const members = pairs.map((x, index) => ({
      index: named ? x.index : index, family: x.family, askedModel: x.model ?? 'default', role: x.role ?? 'edit', capability: capabilityOf(x.family),
      pieces: all.filter((p) => memberOf(p) === index).map((p) => p.id),
    }));
    members.push(hostMember(hostModel));
    const editAll = all.filter((p) => p.kind !== 'review');
    const reviewAll = all.filter((p) => p.kind === 'review');
    const passed = editAll.filter((p) => p.state === 'passed').length;
    const update = {
      run: {
        goalSaid: String(job.goal ?? ''), mode: engine === 'worktrees' ? 'parallel in worktrees' : 'one at a time', engine,
        workItemId: null, state: final ? runState : 'running',
        wholeCheck: wholeCmd === null ? null : { kind: checkKindOf(wholeCmd), exit: whole?.exit ?? null, timedOut: whole?.timedOut === true },
        editPassed: final && editPassed !== null ? Math.min(editPassed, editAll.length) : passed, editTotal: editAll.length,
        reviewDone: reviewAll.filter((p) => p.state === 'reviewed').length, reviewTotal: reviewAll.length,
      },
      members,
      pieces: all.map(pieceOut),
    };
    const pieceRuns = {};
    for (const p of all) if (typeof p.token === 'string' && p.token !== '') pieceRuns[p.id] = p.token;
    return { runId, folder: job.folder, update, pieceRuns };
  }

  /**
   * One post, bounded even when the client never ends it. Returns what it came to; never throws (a snapshot that cannot be
   * built is a post not sent, too). `slot` ({lost, settled}) is the non-final post's own record (review m4).
   */
  async function send(final, slot = null) {
    const ms = final ? finalTimeoutMs : sendTimeoutMs;
    posts += 1;
    let r = null;
    let bound = null;
    try {
      const body = snapshot(final);
      r = await Promise.race([
        Promise.resolve().then(() => post(body, ms)),
        new Promise((resolve) => {
          bound = setTimeout(() => resolve({ status: 0, body: {} }), ms + BOUND_EXTRA_MS);
          // the final's bound is waited on, so it keeps the process alive; a non-final one never holds the CLI after the
          // table (review m4: bin/scarloop.mjs only sets exitCode)
          if (!final) bound.unref?.();
        }),
      ]);
    } catch {
      r = null;
    } finally { clearTimeout(bound); }
    return read(r, final, slot);
  }

  /** What one answer means for the person. */
  function read(r, final, slot = null) {
    if (slot) {
      slot.settled = true;
      if (slot.lost) return 'lost'; // already counted when the run ended without its answer
    }
    const status = Number.isInteger(r?.status) ? r.status : 0;
    const b = isObj(r?.body) ? r.body : {};
    if (status === 200 && b.queued === false) {
      // The harness already holds this run's end (a re-post after the final): not a failure, and nothing more is due
      ended = true;
      stopTimer();
      return 'ended';
    }
    if (status === 200) {
      if (Number.isSafeInteger(b.notSent) && b.notSent > harnessNotSent) harnessNotSent = b.notSent;
      notShared = false;
      if (final) finalSent = b.finalSent === true;
      return 'queued';
    }
    if (status === 409 && b.code === 'NOT_SHARED') {
      notShared = true;
      if (!saidNotShared) { saidNotShared = true; say(NOT_SHARED_TEXT); }
      return 'not_shared';
    }
    // A status 0 (no answer, a cut socket, the deadline) and every refusal are an update not sent
    localNotSent += 1;
    return 'failed';
  }

  /** Posts one at a time, the newest snapshot each time (an older one that has not left is replaced). */
  function schedule() {
    if (!started || finishing || ended) return undefined;
    pending = true;
    if (inFlight === null) {
      inFlight = (async () => {
        while (pending && !finishing && !ended) {
          pending = false;
          const slot = { lost: false, settled: false };
          current = slot;
          await send(false, slot);
          if (current === slot) current = null;
        }
      })().catch(() => undefined).finally(() => { inFlight = null; });
    }
    return undefined;
  }

  function stopTimer() {
    if (timer !== null) { clearInterval(timer); timer = null; }
  }

  return {
    /** A piece changed (the engines call this through team-run.mjs `tell`). Records; never waits for a post. */
    onPiece(id, patch) {
      const p = pieces.get(id);
      if (!p || !isObj(patch)) return undefined;
      if (typeof patch.attempt === 'number' && patch.attempt !== p.attempt) {
        // a retry: a new attempt starts from nothing (its own check, its own token)
        Object.assign(p, { attempt: patch.attempt, exit: null, timedOut: false, uncheckedWhy: null, stopWord: null, changed: [], changedCount: 0, outside: [], endedAt: null, token: null, restorePoint: false });
      }
      if (typeof patch.family === 'string') { p.family = patch.family; p.model = patch.model ?? null; addPair(p.family, p.model); }
      if (Number.isInteger(patch.member)) p.member = patch.member; // The named member it runs on now
      if (typeof patch.token === 'string') p.token = patch.token;
      const a = isObj(patch.result) ? patch.result : null;
      if (a) {
        if (Array.isArray(a.kinds)) { p.changed = a.kinds.filter((c) => isObj(c) && typeof c.path === 'string'); p.changedCount = a.kinds.length; }
        if (Array.isArray(a.outsideNames)) p.outside = a.outsideNames.map(String);
        p.exit = Number.isInteger(a.checkExit) ? a.checkExit : null;
        p.timedOut = a.checkTimedOut === true;
        p.uncheckedWhy = typeof a.uncheckedWhy === 'string' ? a.uncheckedWhy : null;
        p.stopWord = typeof a.stopWord === 'string' ? a.stopWord : null;
        if (typeof a.restorePoint === 'string' && a.restorePoint !== '') p.restorePoint = true;
        if (p.kind === 'review') { // The review's own facts (a text is kept only as long as the piece reviewed)
          p.reviewText = typeof a.reviewText === 'string' && a.reviewText !== '' ? a.reviewText : null;
          p.reviewedWhat = a.reviewedWhat === 'files' || a.reviewedWhat === 'plan' ? a.reviewedWhat : null;
          p.reviewRefusals = Number.isInteger(a.reviewRefusals) && a.reviewRefusals > 0 ? a.reviewRefusals : 0;
          if (Array.isArray(a.reviewIncluded)) p.reads = a.reviewIncluded.map(String);
        }
      }
      if (typeof patch.stopWord === 'string') p.stopWord = patch.stopWord;
      if (typeof patch.mergeState === 'string') p.mergeState = patch.mergeState;
      if (typeof patch.restorePoint === 'boolean') p.restorePoint = patch.restorePoint;
      if (typeof patch.blockedBy === 'string' && pieces.has(patch.blockedBy)) p.blockedBy = patch.blockedBy;
      if (typeof patch.state === 'string') {
        p.state = patch.state;
        if (patch.state === 'starting' && p.startedAt === null) p.startedAt = now();
        if (TERMINAL.has(patch.state)) { if (p.endedAt === null) p.endedAt = now(); } else p.endedAt = null;
      }
      return schedule();
    },
    /** The whole-goal check's result (finishTeam). */
    onWhole(w) {
      if (!isObj(w)) return undefined;
      whole = { exit: Number.isInteger(w.exit) ? w.exit : null, timedOut: w.timedOut === true };
      return schedule();
    },
    /** The engine is decided (it is fixed for the run on the server): the first post, and the re-post timer. */
    start(which) {
      if (started) return;
      engine = which === 'worktrees' ? 'worktrees' : 'serial';
      started = true;
      // D4, M-2: re-posted while unfinished, a long check included (the runner is asynchronous, so this fires during it)
      timer = setInterval(() => { schedule(); }, repostMs);
      timer.unref?.();
      schedule();
    },
    /**
     * The run ended (result: the engine's result, or null when the engine threw). Posts the final snapshot and waits for
     * its answer (CR-7). Returns the lines to print: never throws.
     */
    async finish(result) {
      stopTimer();
      if (!started) {
        engine = result?.mode === 'parallel in worktrees' ? 'worktrees' : 'serial';
        started = true;
      }
      finishing = true;
      pending = false;
      if (isObj(result) && Array.isArray(result.rows)) {
        for (const row of result.rows) {
          const p = pieces.get(row?.id);
          if (!p) continue;
          const state = STATE_OF_STATUS[row.status] ?? 'failed';
          p.state = state;
          if (p.endedAt === null) p.endedAt = now();
          if (typeof row.agent === 'string' && row.agent !== p.family) { p.family = row.agent; addPair(p.family, p.model); }
          if (engine === 'worktrees') p.mergeState = row.merged === true ? 'merged' : (row.merged === null ? 'unknown' : 'not_merged');
          p.restorePoint = typeof row.restorePoint === 'string' && row.restorePoint !== '';
        }
        if (Number.isInteger(result.passed)) editPassed = result.passed;
      }
      runState = isObj(result) && RUN_ENDED.has(result.state) ? result.state : 'failed';
      const lines = [];
      // send() never throws (its catch is the one guard: a second one here would hide it, I14)
      const outcome = await send(true);
      if (outcome === 'failed' || (outcome === 'queued' && finalSent !== true)) lines.push(FINAL_LOST_TEXT);
      // review m4: a non-final post still unanswered now may never land, and nothing waits for it after this: not sent
      if (current !== null && !current.settled) { current.lost = true; localNotSent += 1; }
      const n = harnessNotSent + localNotSent;
      if (n > 0) lines.push(notSentText(n));
      return lines;
    },
    /** For tests and the live check: what the posts came to. */
    stats() {
      return { posts, localNotSent, harnessNotSent, finalSent, notShared, ended, engine };
    },
  };
}
