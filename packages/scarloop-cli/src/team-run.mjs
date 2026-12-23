// Run a checked team plan in waves of ONE piece, in the main folder. Per piece: precheck, snapshot A, one confined
// auto run, snapshot B, the host's failure rules, the person's check, and on a failure the put back (/v1/undo)
// verified against snapshot A. A judged check failure is retried once on another family. Every outside effect is an
// injected dep (runOne, runCheck, snapshot, diff, request, repick, sleep, print), so tests use fakes.
import {
  PRECHECK_PASSED_TEXT, classifyAttempt, isOwnModel, limitHit, limitText, loadLimitPatterns, loadOutcomeTable, noChange, ownModelRefusedText,
} from './agent-route.mjs';
import { insideWrites } from './team-git.mjs';
import { samePair } from './team-members.mjs';
import { WITHHELD_UNASKED_TEXT, WITHHELD_UNCONFIRMED_TEXT, buildReviewPrompt, isReviewPiece, modeOfPiece, prepareReviews, reviewTextOf } from './team-review.mjs';

// The codes that end the whole team at once: never a retry, never the piece's failure. AGENTS_BUSY is a stop only after the wait.
export const TEAM_STOP_CODES = Object.freeze(['AGENTS_BUSY', 'PLANNER_OPEN', 'SIGNIN_STALE', 'AUDIT_UNAVAILABLE', 'OWN_MODEL', 'MODEL_NOT_CONFIRMED']);
export const BUSY_CODE = 'AGENTS_BUSY';
export const WAIT_FIRST_MS = 2000;
export const WAIT_TOTAL_MS = 2 * 60_000;
export const UNVOUCHED_TEXT = 'later pieces would run on a tree nobody can vouch for';
export const IGNORED_NOTE = 'ignored folders (node_modules...) were not checked';
export const PRUNE_NOTE = 'restore points are kept for the last 20 runs: the undo lines of older pieces may already be gone';
const LIMIT_OUTCOMES = Object.freeze(['limited', 'limited_task']);
// The outcomes before the check that mean the check is not run (the router's o.r1 to o.r5, agent-route.mjs EARLY_OUTCOMES).
const EARLY_OUTCOMES = Object.freeze(['cancelled', 'no_harness', 'not_offered', 'not_installed', 'limited', 'refused']);
const MAX_LIST = 8;

export const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const passedOf = (r) => Boolean(r) && r.exitCode === 0 && r.timedOut !== true;
const listOf = (paths) => {
  const l = paths.map(plain);
  return l.length > MAX_LIST ? l.slice(0, MAX_LIST).join(', ') + ` and ${l.length - MAX_LIST} more` : l.join(', ');
};
const noStopWord = (t) => plain(t).replace(/^stopped:\s*/i, '');

/**
 * Tells the reporter (team-report.mjs, given as deps.onPiece) that a piece changed. Reporting never delays or fails a
 * piece (D14, I14): the reporter only records and schedules, and a fault in it stays here.
 */
export function tell(deps, id, patch) {
  if (typeof deps?.onPiece !== 'function') return undefined;
  try { return deps.onPiece(id, patch); } catch { return undefined; }
}

/** The closed word for what git says a changed path became (the after snapshot's status code, team-git.mjs). */
export function changeOf(snap, rel) {
  const key = (typeof snap?.prefix === 'string' ? snap.prefix : '') + rel;
  if (snap?.files instanceof Map && snap.files.get(key) === null) return 'deleted';
  const code = snap?.codes instanceof Map ? String(snap.codes.get(key) ?? '') : '';
  if (code.includes('??')) return 'untracked';
  if (code.includes('R')) return 'renamed';
  if (code.includes('A')) return 'added';
  if (code.includes('D')) return 'deleted';
  return 'modified';
}

/**
 * What a retry hands to repick: the failed family (the router's repick excludes the whole family, as before) and the
 * failed {family, model} pair (a named team's repick, team-members.mjs namedRepick). Shared with S3b.
 */
export const retryExclusion = (choice) => ({ exclude: [choice.family], excludePairs: [{ family: choice.family, model: choice.model ?? null }] });
/** Why a failed piece was not retried (a named team says it in its own words). */
export const noRetryTextOf = (deps) => (typeof deps?.noRetryText === 'string' ? deps.noRetryText : 'no other agent at this size to retry on');
/** The named member a choice runs on, for the reporter (a router's choice has none). */
export const memberOf = (choice) => (Number.isInteger(choice?.member) ? { member: choice.member } : {});

/** An attempt's kind as the panel's state (a parallel piece that passed waits for its merge: 'merging'). */
export const stateOfAttempt = (kind, { parallel = false } = {}) => (kind === 'stop' ? 'stopped' : (parallel && (kind === 'passed' || kind === 'unchecked') ? 'merging' : kind));

/** The prompt one piece's agent gets: its own `do` and its own paths, nothing of other pieces. */
export function piecePrompt(piece) {
  const writes = Array.isArray(piece.writes) ? piece.writes : [];
  const where = writes.some((w) => String(w).trim() === '.' || String(w).trim() === './')
    ? 'any file inside this folder'
    : 'only these paths (relative to this folder): ' + writes.join(', ');
  return String(piece.do ?? '') + '\n\n'
    + `Team rules for this task: change ${where}. Do not change any other file. Do not commit and do not run git commands that `
    + 'change the repository. Every change you make is checked afterwards, and a change outside these paths fails the task.';
}

// Calls start() again while isWait says so, sleeping 2 s, 4 s, 8 s ... up to WAIT_TOTAL_MS in all; then gives up.
// Shared with the S3b engine (team-parallel.mjs), where each piece waits on its own. S3b passes keepWaiting(): while it says
// true (a sibling of the same wave is still running, so our own team holds the slots) the wait has no total limit and each
// sleep is at most WAIT_HOLD_MAX_MS; once it says false the normal rule starts again from 2 s and 2 minutes. S3a passes none.
// `waited` is all the time slept.
export const WAIT_HOLD_MAX_MS = 8000;
export async function withWait(start, isWait, deps, keepWaiting = null) {
  let waited = 0;
  let counted = 0;
  let next = WAIT_FIRST_MS;
  let held = false;
  for (;;) {
    const r = await start();
    if (!isWait(r)) return { r, waited, exhausted: false };
    if (typeof keepWaiting === 'function' && keepWaiting() === true) {
      const ms = Math.min(next, WAIT_HOLD_MAX_MS);
      await deps.sleep(ms);
      waited += ms;
      next = Math.min(next * 2, WAIT_HOLD_MAX_MS);
      held = true;
      continue;
    }
    if (held) { held = false; counted = 0; next = WAIT_FIRST_MS; }
    if (counted >= WAIT_TOTAL_MS) return { r, waited, exhausted: true };
    const ms = Math.min(next, WAIT_TOTAL_MS - counted);
    await deps.sleep(ms);
    waited += ms;
    counted += ms;
    next *= 2;
  }
}

/**
 * Runs the team. job {folder, goal, pieces, waves, assigned: Map id -> {family, model}, checks: {id: command|null}, wholeCheck}.
 * Returns {state: 'done'|'partly'|'stopped', stoppedBecause, rows, whole, notes, passed, total}.
 */
export async function runTeam(job, deps) {
  const table = deps.outcomeTable ?? loadOutcomeTable();
  const patterns = deps.limitPatterns ?? loadLimitPatterns();
  const say = (t) => { if (typeof deps.print === 'function') deps.print(plain(t) + '\n'); };
  const badge = typeof deps.badge === 'function' ? deps.badge : (n) => '[' + n + ']';
  const folder = job.folder;
  const pieces = Array.isArray(job.pieces) ? job.pieces : [];
  const byId = new Map(pieces.map((p) => [p.id, p]));
  const checks = isObj(job.checks) ? job.checks : {};
  const assigned = job.assigned instanceof Map ? job.assigned : new Map(Object.entries(job.assigned ?? {}));
  const order = [];
  for (const w of Array.isArray(job.waves) && job.waves.length ? job.waves : [pieces.map((p) => p.id)]) {
    // A wave of several pieces runs them one after another, in order
    for (const id of Array.isArray(w) ? w : [w]) if (byId.has(id) && !order.includes(id)) order.push(id);
  }
  for (const p of pieces) if (!order.includes(p.id)) order.push(p.id);
  const rows = new Map(order.map((id) => {
    const a = assigned.get(id) ?? null;
    const c = typeof checks[id] === 'string' && checks[id].trim() !== '' ? checks[id] : null;
    return [id, { id, agent: a?.family ?? null, model: a?.model ?? null, retried: false, status: 'not run', why: '', changed: [], restorePoint: null, check: c, putBack: false, review: isReviewPiece(byId.get(id)) }];
  }));
  const notes = [];
  let stop = null;
  // Every review prompt is built HERE, before the first piece runs, so a review reads the files as they were before
  // the edits (the order below is one flat list, and a review piece runs after the edit pieces of its wave)
  const reviews = prepareReviews({ folder, goal: job.goal, pieces });
  const cx = { deps, table, patterns, say, badge, folder, putBack, reviews, job: { folder, goal: job.goal, pieces } };
  const attempt = (piece, choice, check) => attemptPiece(cx, piece, choice, check);

  for (const id of order) {
    if (stop !== null) break;
    const piece = byId.get(id);
    const row = rows.get(id);
    const blocker = (Array.isArray(piece.after) ? piece.after : []).find((a) => !['passed', 'unchecked'].includes(rows.get(a)?.status));
    if (blocker !== undefined) {
      row.why = `waits for ${blocker}, which did not pass`; say(`${id}: not run (${row.why})`);
      tell(deps, id, { state: 'not_run', blockedBy: blocker });
      continue;
    }
    let choice = assigned.get(id) ?? null;
    if (!choice || typeof choice.family !== 'string') { stop = `piece ${id} has no agent`; row.why = stop; break; }
    for (let n = 1; ; n += 1) {
      tell(deps, id, { attempt: n, family: choice.family, model: choice.model ?? null, ...memberOf(choice) });
      const a = await attempt(piece, choice, row.check);
      tell(deps, id, { state: stateOfAttempt(a.kind), result: a });
      row.agent = choice.family;
      row.model = a.model ?? choice.model ?? null;
      row.changed = a.changed;
      row.restorePoint = a.restorePoint;
      row.putBack = a.putBack === true;
      row.why = a.why;
      if (row.review) Object.assign(row, { reviewedWhat: a.reviewedWhat ?? null, reviewRefusals: a.reviewRefusals ?? 0, reviewText: a.reviewText ?? null });
      if (a.kind === 'stop') { row.status = 'stopped'; stop = a.stopText; say(`${id}: stopped: ${a.stopText}`); break; }
      row.status = a.kind;
      say(`${id}: ${a.kind}${a.why ? ' (' + a.why + ')' : ''}`);
      if (a.stopTeam) { stop = a.stopTeam; break; }
      if (a.kind === 'failed' && a.retryable && n === 1) {
        // The retry is judged by {family, model}, so claude:opus and claude:sonnet can retry each other (the router's
        // own repick still excludes the whole family, as before; a named team's repick reads excludePairs)
        const alt = typeof deps.repick === 'function' ? await deps.repick(piece, retryExclusion(choice)) : null;
        if (alt && typeof alt.family === 'string' && !samePair(alt, choice)) {
          say(`${id}: one retry on ${badge(alt.family)} ${alt.family} (${alt.model ?? 'its default model'})`);
          row.retried = true;
          choice = alt;
          continue;
        }
        row.why += '; ' + noRetryTextOf(deps);
      }
      break;
    }
  }

  return finishTeam({ rows: [...rows.values()], stop, notes, wholeCheck: job.wholeCheck, folder, deps, say });

  async function putBack({ restorePoint, snapA, changed, headMoved, unasked }) {
    const stopWith = (text) => ({ ok: false, text: '; ' + text, stopTeam: `${text}: ${UNVOUCHED_TEXT}` });
    if (headMoved) return stopWith('a commit cannot be put back by an undo; the commit and the files are left as they are');
    if (restorePoint === null) {
      if (changed.length === 0 && unasked === 0) return { ok: true, did: false, text: '' };
      return stopWith('files changed but the run left no restore point; files left changed: ' + (listOf(changed) || 'unknown'));
    }
    const res = await withWait(
      () => deps.request('POST', '/v1/undo', { run: restorePoint }),
      (x) => x?.status === 409 && Number(x?.body?.inFlight) > 0,
      deps,
    );
    if (res.exhausted) return stopWith('the put back waited 2 minutes for another run to finish; files left changed: ' + listOf(changed));
    const u = res.r;
    if (!u || u.status !== 200) {
      return stopWith(`the put back was refused (${plain(u?.status ?? 0)}${u?.body?.error ? ': ' + plain(u.body.error).slice(0, 200) : ''}); files left changed: ${listOf(changed)}`);
    }
    const v = isObj(u.body?.value) ? u.body.value : {};
    const skipped = Array.isArray(v.skipped) ? v.skipped : [];
    if (skipped.length > 0) {
      return stopWith('the put back skipped ' + listOf(skipped.map((s) => `${s?.path ?? '?'} (${s?.why ?? 'no reason'})`)) + '; files left changed');
    }
    const snapC = await deps.snapshot(folder);
    const dc = deps.diff(snapA, snapC);
    if (dc.headMoved || dc.changed.length > 0 || dc.outside.length > 0) {
      return stopWith('after the put back the files still differ from before the piece; files left changed: ' + (listOf([...dc.changed, ...dc.outside]) || 'HEAD'));
    }
    if (unasked > 0) return { ...stopWith('changes made without asking are not covered by a put back'), ok: true, did: true, text: '; put back (scarloop undo ' + restorePoint + '), but changes made without asking are not covered by it' };
    return { ok: true, did: true, text: '; put back' };
  }
}

/**
 * The end of a team (S3a and S3b alike): the whole-goal check in the main folder, only when the team did not stop, then the
 * state. rows: the finished rows in plan order. Returns {state, stoppedBecause, rows, whole, notes, passed, total}.
 */
export async function finishTeam({ rows, stop, notes, wholeCheck: given, folder, deps, say }) {
  let whole = null;
  const wholeCheck = typeof given === 'string' && given.trim() !== '' ? given : null;
  if (stop !== null) {
    if (wholeCheck !== null) whole = { ran: false, passed: false };
    notes.push('the whole-goal check was not run: the team stopped');
  } else if (wholeCheck !== null) {
    say('whole goal: running your check');
    const w = await deps.runCheck(wholeCheck, folder);
    whole = { ran: true, passed: passedOf(w) };
    if (typeof deps.onWhole === 'function') { try { deps.onWhole({ exit: Number.isInteger(w?.exitCode) ? w.exitCode : null, timedOut: w?.timedOut === true }); } catch {  } }
    say(`whole goal: check ${whole.passed ? 'passed' : 'failed' + (w?.timedOut ? ' (timed out)' : ' (exit ' + plain(w?.exitCode) + ')')}`);
  } else {
    notes.push('no whole-goal check was given, so the goal is never called done');
  }
  const list = rows;
  // Only EDIT pieces count toward done; a review piece is reported on its own (reviewDone/reviewTotal)
  const editRows = list.filter((r) => r.review !== true);
  const reviewRows = list.filter((r) => r.review === true);
  const passed = editRows.filter((r) => r.status === 'passed').length;
  const total = editRows.length;
  const reviewDone = reviewRows.filter((r) => r.status === 'reviewed').length;
  const reviewTotal = reviewRows.length;
  const state = stop !== null ? 'stopped' : (passed === total && whole?.passed === true ? 'done' : 'partly');
  if (list.some((r) => r.status === 'unchecked')) notes.push('a piece that is unchecked is never counted as passed');
  return { state, stoppedBecause: stop, rows: list, whole, notes, passed, total, reviewDone, reviewTotal };
}

/**
 * One attempt of one piece: steps 1 to 6 (precheck, snapshot A, the confined auto run, snapshot B, the host's rules, the check).
 * cx {deps, table, patterns, say, badge, folder, putBack, keepWaiting?}: `folder` is where the piece runs and is checked (the main
 * folder in S3a, the piece's worktree run folder in S3b); `putBack` is S3a's restore, or null in S3b (a failed worktree is
 * discarded); `keepWaiting` (S3b only) is withWait's "a sibling still runs" test for the AGENTS_BUSY wait.
 * Returns {kind: 'passed'|'unchecked'|'failed'|'stop', why, model, changed, restorePoint, retryable?, putBack?, stopTeam?, stopText?}.
 */
export async function attemptPiece(cx, piece, choice, check) {
  if (isReviewPiece(piece)) return attemptReview(cx, piece, choice); // A review has no check, no snapshot, no put back
  const { deps, table, patterns, say, badge, folder } = cx;
  {
    const family = choice.family;
    let precheckPassed = false;
    if (check !== null) {
      tell(deps, piece.id, { state: 'checking' }); // the person's check before the piece
      const pre = await deps.runCheck(check, folder);
      precheckPassed = passedOf(pre);
      if (precheckPassed) say(`${piece.id}: ${PRECHECK_PASSED_TEXT}`);
    }
    const snapA = await deps.snapshot(folder);
    say(`${badge(family)} ${family} starts ${piece.id}${choice.model ? ' (' + choice.model + ')' : ''}`);
    tell(deps, piece.id, { state: 'starting' });
    let sawStarted = false;
    let startedModel = null;
    let thrown = null;
    const plan = {
      agent: family, model: choice.model ?? null, mode: modeOfPiece(piece), folder, prompt: piecePrompt(piece), confine: true,
      print: deps.print, badge, askYesNo: async () => false,
      onEvent: (e) => {
        // The run's cancel token, from which the harness fills the family and the confirmed model
        if (e && e.type === 'run' && typeof e.cancelToken === 'string') tell(deps, piece.id, { token: e.cancelToken });
        if (e && e.type === 'started') { sawStarted = true; startedModel = e.model ?? startedModel; tell(deps, piece.id, { state: 'working' }); }
      },
      ...(typeof deps.onInterrupt === 'function' ? { onInterrupt: deps.onInterrupt } : {}),
    };
    const ran = await withWait(async () => {
      thrown = null;
      try { return await deps.runOne(plan); } catch (err) { thrown = err ?? new Error('the run broke'); return null; }
    }, (x) => thrown === null && x !== null && x.code === BUSY_CODE, deps, cx.keepWaiting ?? null);
    const r = ran.r;
    const snapB = await deps.snapshot(folder);
    const d = deps.diff(snapA, snapB);
    const changed = [...d.changed, ...d.outside];

    const status = thrown ? null : (r?.status ?? null);
    const body = thrown ? null : (r?.body ?? null);
    const code = thrown ? (thrown.acpCode ?? null) : (r?.code ?? (status !== 200 && typeof body?.code === 'string' ? body.code : null));
    if (!thrown && Array.isArray(r?.started) && r.started.length > 0) { sawStarted = true; startedModel = startedModel ?? r.started[0]?.model ?? null; }
    const confirmed = status === 200 && typeof body?.model === 'string' ? body.model : startedModel;
    const denyHit = typeof confirmed === 'string' && isOwnModel(confirmed);
    const stopReason = status === 200 ? (body?.stopReason ?? null) : null;
    const unasked = status === 200 && Array.isArray(body?.unasked) ? body.unasked : [];
    const refusedBy = status === 200 && isObj(body?.permissions?.refusedBy) ? body.permissions.refusedBy : {};
    const outsideRefused = Number(refusedBy.edit_outside_run) > 0 ? Number(refusedBy.edit_outside_run) : 0;
    const restorePoint = typeof body?.restorePoint?.run === 'string' && body.restorePoint.run !== '' ? body.restorePoint.run : null;
    const model = typeof confirmed === 'string' ? confirmed : (choice.model ?? null);
    const errorText = thrown ? plain(thrown.message ?? thrown) : (typeof body?.error === 'string' ? body.error : null);
    // the facts of runTask (agent-route.mjs), with the team's own changed-files read and, per D4.2, editRefused from the
    // edit_outside_run row only (a refused command is not a refused edit)
    const facts = {
      interrupted: r?.interrupted === true, status, code, started: sawStarted, thrown: thrown !== null, stopReason, denyHit,
      checkGiven: check !== null, checkPassed: null, checkTimedOut: false, precheckPassed,
      noChange: status === 200
        ? noChange({ restorePoint: body?.restorePoint ?? null, writes: d.headMoved ? [...changed, 'HEAD'] : changed, unasked, gitBefore: JSON.stringify(snapA?.status ?? null), gitAfter: JSON.stringify(snapB?.status ?? null) })
        : false,
      limitText12: false, limitText3: false, editRefused: outsideRefused > 0,
    };
    const agentText = thrown ? '' : (typeof r?.text === 'string' ? r.text : '');
    const scanOf = (checkFailed) => limitText({ code, error: errorText, started: sawStarted, stopReason, noChange: facts.noChange, checkFailed, text: agentText });
    const hitOf = (s) => s.kind !== null && limitHit(s.text, patterns).hit;
    let scan = thrown ? { kind: null, text: null } : scanOf(false);
    facts.limitText12 = (scan.kind === 'text1' || scan.kind === 'text2') && hitOf(scan);
    const early = classifyAttempt({ ...facts, checkGiven: false, limitText3: false }, table);

    // The facts the panel reads: each changed path with its closed change word, and the names outside the piece's part
    // (outside the folder, or not in its writes), computed once here from the host's own diff
    const kinds = d.changed.map((p) => ({ path: p, change: changeOf(snapB, p) }));
    const outsideNames = [...d.changed.filter((p) => !insideWrites(p, piece.writes)), ...d.outside];
    const base = { model, changed, restorePoint, kinds, outsideNames, checkExit: null, checkTimedOut: false };
    const left = changed.length || d.headMoved
      ? `; the files it changed are left as they are${restorePoint ? ' (put them back: scarloop undo ' + restorePoint + ')' : ''}`
      : '';
    // step 3: the stops
    let stopText = null;
    let stopWord = null;
    if (ran.exhausted) { stopText = `${noStopWord(table.harnessTexts?.[BUSY_CODE] ?? 'the harness is busy')} (waited ${Math.round(ran.waited / 1000)} s)`; stopWord = BUSY_CODE; }
    else if (facts.interrupted) stopText = 'the run was cancelled';
    else if (thrown) stopText = 'the run broke: ' + errorText;
    else if (status === 0) stopText = 'the harness is not running, or stopped answering: run scarloop start';
    else if (TEAM_STOP_CODES.includes(code)) {
      const known = typeof table.harnessTexts?.[code] === 'string' ? table.harnessTexts[code] : null;
      stopText = noStopWord(known ?? `the harness refused the run (${status}, ${code}): ${plain(errorText ?? '')}`);
      stopWord = code;
    } else if (denyHit) { stopText = noStopWord(ownModelRefusedText(confirmed)); stopWord = 'OWN_MODEL'; }
    else if (LIMIT_OUTCOMES.includes(early.outcome)) { stopText = `${family} looks limited; try again later`; stopWord = 'limited'; }
    if (stopText !== null) return { ...base, kind: 'stop', stopText: plain(stopText), why: plain(stopText) + left, stopWord };

    // step 4: the host's failure rules
    const reasons = [];
    const words = [];
    if (status !== 200) { reasons.push(`the run was refused (${status}${code ? ', ' + plain(code) : ''}): ${plain(errorText ?? 'no reason given').slice(0, 300)}`); words.push('refused_run'); }
    if (d.headMoved) { reasons.push('committed: team pieces never commit'); words.push('committed'); }
    if (d.outside.length > 0) { reasons.push('wrote outside the team folder: ' + listOf(d.outside)); words.push('wrote_outside_folder'); }
    const stray = d.changed.filter((p) => !insideWrites(p, piece.writes));
    if (stray.length > 0) { reasons.push('wrote outside its part: ' + listOf(stray)); words.push('wrote_outside_plan'); }
    if (unasked.length > 0) { reasons.push('changed things without asking'); words.push('changed_without_asking'); }
    if (outsideRefused > 0) { reasons.push('tried to edit outside the folder'); words.push('edit_refused'); }

    // step 5: the person's check, in the main folder, only on a run that ended end_turn and broke no rule
    let checkResult = null;
    if (reasons.length === 0 && check !== null && stopReason === 'end_turn' && !EARLY_OUTCOMES.includes(early.outcome)) {
      tell(deps, piece.id, { state: 'checking' });
      checkResult = await deps.runCheck(check, folder);
      facts.checkPassed = passedOf(checkResult);
      facts.checkTimedOut = checkResult?.timedOut === true;
      base.checkExit = Number.isInteger(checkResult?.exitCode) ? checkResult.exitCode : null;
      base.checkTimedOut = facts.checkTimedOut;
    }
    if (!thrown && scan.kind === null && facts.checkPassed === false) scan = scanOf(true);
    facts.limitText3 = scan.kind === 'text3' && hitOf(scan);
    const cls = classifyAttempt(facts, table);
    if (reasons.length === 0 && LIMIT_OUTCOMES.includes(cls.outcome)) {
      const t = `${family} looks limited; try again later`;
      return { ...base, kind: 'stop', stopText: t, why: t + left, stopWord: 'limited' };
    }

    if (reasons.length === 0) {
      // uncheckedWhy is the branch that decided it
      if (cls.outcome === 'passed') return { ...base, kind: 'passed', why: 'your check passes' };
      if (cls.outcome === 'unchecked') return { ...base, kind: 'unchecked', why: check === null ? 'no check was given' : PRECHECK_PASSED_TEXT, uncheckedWhy: check === null ? 'no_check_given' : 'already_passing' };
      if (cls.outcome === 'unclear') return { ...base, kind: 'unchecked', why: plain(cls.text), uncheckedWhy: 'unclear' };
      if (cls.outcome === 'check_failed') {
        reasons.push(`check failed (${checkResult?.timedOut ? 'timed out' : 'exit ' + plain(checkResult?.exitCode)})`);
        words.push('check_failed');
      } else {
        reasons.push(plain(cls.text.replace(/\{(\w+)\}/g, (_, k) => ({ stopReason, status, code, family, model: choice.model, refused: outsideRefused })[k] ?? '')));
        words.push(cls.outcome === 'refused' ? 'refused_run' : (cls.outcome === 'edit_refused' ? 'edit_refused' : null));
      }
    }
    // D2.8 as D4.2 amends it: only a judged attempt that failed its CHECK, with no host rule broken, is retried
    const retryable = cls.judged === true && cls.outcome === 'check_failed' && reasons.length === 1 && outsideRefused === 0 && unasked.length === 0;

    // step 6: put back, then vouch for the tree against snapshot A
    const why = reasons.join('; ');
    const back = typeof cx.putBack === 'function'
      ? await cx.putBack({ restorePoint, snapA, changed, headMoved: d.headMoved, unasked: unasked.length })
      : { ok: true, did: false, text: '' };
    return {
      ...base, kind: 'failed', retryable: retryable && !back.stopTeam, why: why + back.text, putBack: back.ok === true && back.did === true, stopTeam: back.stopTeam ?? null,
      stopWord: back.ok === false ? 'put_back_failed' : (words[0] ?? null),
    };
  }
}

/**
 * One attempt of a REVIEW piece. The prompt was built before the first piece ran (cx.reviews); the run is mode read,
 * confined, in the folder; no check, no snapshot (it changes no file), no put back. The piece ENDS as a result, never
 * as a team stop, unless the team itself must stop (the stop codes, the busy wait, the harness gone, a cancel, one of
 * Scarloop's own models): with text -> `reviewed`; without -> `stopped` / `agent_cannot_read`. A refused command does
 * not end it: it is counted (reviewRefusals) and the piece ends when the turn ends. Returns the same shape as
 * attemptPiece, plus {reviewText, reviewedWhat, reviewRefusals}.
 */
export async function attemptReview(cx, piece, choice) {
  const { deps, table, say, badge, folder } = cx;
  const family = choice.family;
  const built = cx.reviews?.get(piece.id) ?? buildReviewPrompt({ folder, goal: cx.job?.goal, pieces: cx.job?.pieces ?? [] });
  say(`${badge(family)} ${family} starts ${piece.id}${choice.model ? ' (' + choice.model + ')' : ''}`);
  tell(deps, piece.id, { state: 'starting' });
  let startedModel = null;
  let thrown = null;
  const plan = {
    agent: family, model: choice.model ?? null, mode: modeOfPiece(piece), folder, prompt: built.prompt, confine: true, review: true,
    print: deps.print, badge, askYesNo: async () => false,
    onEvent: (e) => {
      if (e && e.type === 'run' && typeof e.cancelToken === 'string') tell(deps, piece.id, { token: e.cancelToken });
      if (e && e.type === 'started') { startedModel = e.model ?? startedModel; tell(deps, piece.id, { state: 'working' }); }
    },
    ...(typeof deps.onInterrupt === 'function' ? { onInterrupt: deps.onInterrupt } : {}),
  };
  const ran = await withWait(async () => {
    thrown = null;
    try { return await deps.runOne(plan); } catch (err) { thrown = err ?? new Error('the run broke'); return null; }
  }, (x) => thrown === null && x !== null && x.code === BUSY_CODE, deps, cx.keepWaiting ?? null);
  const r = ran.r;
  const status = thrown ? null : (r?.status ?? null);
  const body = thrown ? null : (r?.body ?? null);
  const code = thrown ? (thrown.acpCode ?? null) : (r?.code ?? (status !== 200 && typeof body?.code === 'string' ? body.code : null));
  if (!thrown && Array.isArray(r?.started) && r.started.length > 0) startedModel = startedModel ?? r.started[0]?.model ?? null;
  const confirmed = status === 200 && typeof body?.model === 'string' ? body.model : startedModel;
  const denyHit = typeof confirmed === 'string' && isOwnModel(confirmed);
  const refusedBy = status === 200 && isObj(body?.permissions?.refusedBy) ? body.permissions.refusedBy : {};
  const refusedSum = Object.values(refusedBy).reduce((n, v) => n + (Number(v) > 0 ? Number(v) : 0), 0);
  const reviewRefusals = Math.max(refusedSum, status === 200 && Number(body?.permissions?.refused) > 0 ? Number(body.permissions.refused) : 0);
  const model = typeof confirmed === 'string' ? confirmed : (choice.model ?? null);
  const errorText = thrown ? plain(thrown.message ?? thrown) : (typeof body?.error === 'string' ? body.error : null);
  const base = { model, changed: [], restorePoint: null, kinds: [], outsideNames: [], checkExit: null, checkTimedOut: false, reviewedWhat: built.reviewedWhat, reviewRefusals, reviewIncluded: Array.isArray(built.included) ? [...built.included] : [] };
  // the stops that end the whole team (D8): the same ones as an edit piece's
  let stopText = null;
  let stopWord = null;
  if (ran.exhausted) { stopText = `${noStopWord(table.harnessTexts?.[BUSY_CODE] ?? 'the harness is busy')} (waited ${Math.round(ran.waited / 1000)} s)`; stopWord = BUSY_CODE; }
  else if (r?.interrupted === true) stopText = 'the run was cancelled';
  else if (thrown) stopText = 'the run broke: ' + errorText;
  else if (status === 0) stopText = 'the harness is not running, or stopped answering: run scarloop start';
  else if (TEAM_STOP_CODES.includes(code)) {
    const known = typeof table.harnessTexts?.[code] === 'string' ? table.harnessTexts[code] : null;
    stopText = noStopWord(known ?? `the harness refused the run (${status}, ${code}): ${plain(errorText ?? '')}`);
    stopWord = code;
  } else if (denyHit) { stopText = noStopWord(ownModelRefusedText(confirmed)); stopWord = 'OWN_MODEL'; }
  if (stopText !== null) return { ...base, kind: 'stop', stopText: plain(stopText), why: plain(stopText), stopWord };
  const who = family === 'antigravity' ? 'agy' : plain(family);
  if (status !== 200) {
    const why = `${who} could not work: the run was refused (${status}${code ? ', ' + plain(code) : ''}): ${plain(errorText ?? 'no reason given').slice(0, 300)}`;
    return { ...base, kind: 'stopped', why, stopWord: 'refused_run' };
  }
  const refusedWords = reviewRefusals > 0 ? ` (${reviewRefusals === 1 ? '1 command was refused' : reviewRefusals + ' commands were refused'})` : '';
  // The answer is withheld when the harness did not say the fence was applied (an older harness would run the review
  // with no fence at all), or when the reviewer made any read, search or fetch it was not asked about: such a read may
  // have reached outside the prompt, and the answer may quote it. Nothing of the answer is kept; the piece is a
  // result, not a team stop.
  if (body?.review !== true || !Array.isArray(body?.unaskedReads)) {
    return { ...base, kind: 'stopped', why: WITHHELD_UNCONFIRMED_TEXT + refusedWords, stopWord: 'review_fence_unconfirmed' };
  }
  // A command or a change the reviewer ran in its own process without asking is the same breach (a shell can read any file): the
  // harness's unasked list (changes and commands) counts with the unasked looks.
  const unaskedChanges = Array.isArray(body?.unasked) ? body.unasked.length : 0;
  if (body.unaskedReads.length + unaskedChanges > 0) {
    return { ...base, kind: 'stopped', why: WITHHELD_UNASKED_TEXT + refusedWords, stopWord: 'review_read_unasked' };
  }
  const text = reviewTextOf(r?.text);
  if (text !== '') return { ...base, kind: 'reviewed', why: (built.reviewedWhat === 'plan' ? 'reviewed the plan, not files' : 'reviewed the files') + refusedWords, reviewText: text };
  // No text is a piece's result. It is never the attempt kind `stop` (that ends the team and the edit pieces after
  // it).
  return { ...base, kind: 'stopped', why: `${who} could not work: it gave no answer${refusedWords}`, stopWord: 'agent_cannot_read' };
}

/** The finish table as plain text lines, no colours. */
export function renderTeamTable(result, { badge = (n) => '[' + n + ']' } = {}) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const out = ['piece  agent  files changed  check  result  restore point'];
  for (const r of rows) {
    const who = r.agent ? `${plain(badge(r.agent))} ${plain(r.agent)}${r.model ? ' ' + plain(r.model) : ''}` : 'no agent';
    const files = Array.isArray(r.changed) && r.changed.length ? listOf(r.changed) : 'none';
    // S3b rows carry `merged`: true, false (never got that far) or the reason it was not merged; S3a rows do not
    const mergedText = r.merged === true ? ' (merged)' : (typeof r.merged === 'string' && r.status !== 'not merged' ? ' (not merged)' : '');
    const res = plain(r.status) + (r.retried ? ' (retried)' : '') + (r.putBack ? ' (put back)' : '') + mergedText;
    out.push(`${plain(r.id)}  ${who}  ${files}  ${r.check ? plain(r.check) : 'no check'}  ${res}  ${r.restorePoint ? 'scarloop undo ' + plain(r.restorePoint) : '-'}`);
    if (r.why) out.push('    ' + plain(r.why));
  }
  if (typeof result?.mode === 'string' && result.mode) out.push('mode: ' + plain(result.mode));
  const w = result?.whole;
  out.push('whole-goal check: ' + (w ? (w.ran ? (w.passed ? 'passed' : 'failed') : 'not run') : 'none given'));
  for (const n of Array.isArray(result?.notes) ? result.notes : []) out.push('note: ' + plain(n));
  if (Number(result?.reviewTotal) > 0) out.push(`review: ${Number(result.reviewDone) || 0} of ${Number(result.reviewTotal)} reviewed (a review is not counted toward done)`);
  out.push(IGNORED_NOTE);
  out.push(PRUNE_NOTE);
  const total = result?.total ?? rows.length;
  const passed = result?.passed ?? rows.filter((r) => r.status === 'passed').length;
  out.push(result?.state === 'done' ? 'done' : result?.state === 'stopped' ? 'stopped: ' + plain(result.stoppedBecause ?? 'no reason given') : `partly done: ${passed} of ${total}`);
  return out.join('\n');
}
