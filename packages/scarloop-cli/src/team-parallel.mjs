// Team mode runs the pieces of a wave AT THE SAME TIME, each in its own git worktree, and merges the passed ones back
// through POST /v1/team-merge (one key per piece).
//   Preflight, once, before wave 1 (each failing step answers {fallback: 'S3a', reason}, and the caller runs S3a instead):
//   a wave with two pieces; a clean tree (D4.1); room on the disk; and PARITY (D2.6): each check gives the same exit code in the
//   main folder and in a fresh worktree of HEAD.
//   Per wave: the base SHA once; one worktree per piece; every file merged so far copied in from the main folder; the piece's
//   S3a attempt (team-run.mjs attemptPiece) with folder = the worktree run folder and no put back (a failed worktree is just
//   discarded); at most maxRuns pieces at once; then the merges ONE AFTER ANOTHER in plan order; the worktrees removed in a
//   `finally`. After the last wave the whole-goal check runs in the main folder, as in S3a.
// Host side only: git with fixed argument lists (team-git.mjs), never text from the goal.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statfsSync } from 'node:fs';
import path from 'node:path';
import { loadLimitPatterns, loadOutcomeTable } from './agent-route.mjs';
import { defaultTeamGit, gitSnapshot, snapshotDiff } from './team-git.mjs';
import { UNVOUCHED_TEXT, attemptPiece, finishTeam, memberOf, noRetryTextOf, plain, retryExclusion, stateOfAttempt, tell } from './team-run.mjs';
import { samePair } from './team-members.mjs';
import { isReviewPiece, prepareReviews } from './team-review.mjs';
import { cleanTree, copyPredecessors, createWorktrees, diskOk } from './team-worktree.mjs';

export const PARALLEL_MODE_TEXT = 'parallel in worktrees';
export const NO_WIDE_WAVE_TEXT = 'no wave has two pieces';
export const DIRTY_TREE_TEXT = 'the folder has changes that are not committed (parallel pieces need a clean tree; one at a time copes with it)';
export const DEFAULT_MAX_RUNS = 3;
export const MERGE_MAX_BYTES = 1024 * 1024;
export const MERGE_MAX_FILES = 50;
/** The merge answers that end the whole team (besides status 0 and a `skipped` restore). */
export const MERGE_STOP_CODES = Object.freeze(['KEY_USED', 'SIGNIN_STALE', 'AUDIT_UNAVAILABLE', 'PLANNER_OPEN']);
/** The row status of a merge request that got no answer (status 0 or timed out): it may have been written. */
export const MERGE_UNKNOWN_STATUS = 'merge state unknown';
const MAX_LIST = 8;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const listOf = (paths) => {
  const l = paths.map(plain);
  return l.length > MAX_LIST ? l.slice(0, MAX_LIST).join(', ') + ` and ${l.length - MAX_LIST} more` : l.join(', ');
};
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The merge key of one piece: 'tm' + the run id's first 8 characters + '-' + the piece id as [A-Za-z0-9_-], cut to 40. */
export function mergeKeyOf(runId, pieceId) {
  return 'tm' + String(runId).slice(0, 8) + '-' + (String(pieceId ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'piece');
}

/** The plan's waves as lists of known piece ids, each piece once; a piece in no wave gets its own wave at the end. */
export function wavesOf(job) {
  const pieces = Array.isArray(job.pieces) ? job.pieces : [];
  const known = new Set(pieces.map((p) => p.id));
  const seen = new Set();
  const out = [];
  for (const w of Array.isArray(job.waves) && job.waves.length ? job.waves : [pieces.map((p) => p.id)]) {
    const ids = [];
    for (const id of Array.isArray(w) ? w : [w]) if (known.has(id) && !seen.has(id)) { seen.add(id); ids.push(id); }
    if (ids.length) out.push(ids);
  }
  for (const p of pieces) if (!seen.has(p.id)) { seen.add(p.id); out.push([p.id]); }
  return out;
}

/** True when some wave of the plan holds two pieces or more (the command's first test, before any git work). */
export const hasWideWave = (job) => wavesOf(job).some((w) => w.length > 1);

function gitText(git, folder, args) {
  const r = git(folder, args);
  return r && r.status === 0 ? String(r.stdout ?? '') : null;
}

const exitOf = (r) => (r?.timedOut === true ? 'timed out' : (typeof r?.exitCode === 'number' ? r.exitCode : 'none'));

// Runs fn over ids with at most `limit` at once, in order of the list. fn never rejects (the caller catches inside it).
async function pool(ids, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next];
      next += 1;
      await fn(id);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, ids.length)) }, worker));
}

/**
 * The checks done once before wave 1. Returns {ok: true, repoTop, subpath} or {ok: false, reason}.
 */
async function preflight(job, deps, { git, waves, runId }) {
  if (!waves.some((w) => w.length > 1)) return { ok: false, reason: NO_WIDE_WAVE_TEXT };
  if (typeof deps.homeDir !== 'string' || deps.homeDir === '') return { ok: false, reason: 'no home folder was given for the worktrees' };
  const top = gitText(git, job.folder, ['rev-parse', '--show-toplevel']);
  const prefix = gitText(git, job.folder, ['rev-parse', '--show-prefix']);
  if (top === null || prefix === null || top.trim() === '') return { ok: false, reason: 'git did not name the top of the repository' };
  const repoTop = top.trim();
  const subpath = prefix.trim();
  if (!cleanTree(repoTop, git)) return { ok: false, reason: DIRTY_TREE_TEXT };
  const widest = Math.max(...waves.map((w) => w.length));
  const disk = diskOk({ repoTop, count: widest, homeDir: deps.homeDir, git, statfs: deps.statfs ?? statfsSync });
  if (!disk.ok) return { ok: false, reason: disk.reason };
  const head = (gitText(git, repoTop, ['rev-parse', '--verify', '-q', 'HEAD']) ?? '').trim();
  if (!head) return { ok: false, reason: 'git did not name HEAD' };
  // PARITY (D2.6): every distinct check, once in the main folder and once in a fresh worktree of HEAD
  const checks = isObj(job.checks) ? job.checks : {};
  const firstOf = new Map();
  for (const p of job.pieces) {
    const c = typeof checks[p.id] === 'string' && checks[p.id].trim() !== '' ? checks[p.id] : null;
    if (c !== null && !firstOf.has(c)) firstOf.set(c, p.id);
  }
  let i = 0;
  for (const [cmd, id] of firstOf) {
    i += 1;
    const inMain = await deps.runCheck(cmd, job.folder);
    const wt = createWorktrees({ repoTop, runId, pieceIds: ['parity-' + i], baseSha: head, homeDir: deps.homeDir, git });
    let inFresh;
    try {
      const rf = path.join(wt.dirOf('parity-' + i), subpath);
      mkdirSync(rf, { recursive: true });
      inFresh = await deps.runCheck(cmd, rf);
    } finally {
      wt.dispose();
    }
    if (exitOf(inMain) !== exitOf(inFresh)) {
      return { ok: false, reason: `the check of ${plain(id)} gives exit ${exitOf(inMain)} in your folder and exit ${exitOf(inFresh)} in a fresh worktree (files git ignores, such as node_modules, are not in a worktree)` };
    }
  }
  return { ok: true, repoTop, subpath };
}

/**
 * Runs the team in parallel worktrees. job: as runTeam (team-run.mjs). deps: as runTeam plus homeDir, uuid(), git, statfs,
 * mergeRequest(body) -> {status, body}, maxRuns (default 3), onMode(text) (called once preflight passed).
 * Returns {fallback: 'S3a', reason} when preflight fails (nothing was run), else runTeam's result plus `mode` and per row `merged`.
 */
export async function runTeamParallel(job, deps) {
  const git = typeof deps.git === 'function' ? deps.git : defaultTeamGit;
  const table = deps.outcomeTable ?? loadOutcomeTable();
  const patterns = deps.limitPatterns ?? loadLimitPatterns();
  const say = (t) => { if (typeof deps.print === 'function') deps.print(plain(t) + '\n'); };
  const badge = typeof deps.badge === 'function' ? deps.badge : (n) => '[' + n + ']';
  // the runs in flight right now (all of one wave): while one is, a sibling's AGENTS_BUSY is our own team holding the slots
  let inFlight = 0;
  const runDeps = {
    ...deps,
    ...(typeof deps.runOne === 'function' ? {
      runOne: async (plan) => {
        inFlight += 1;
        try { return await deps.runOne(plan); } finally { inFlight -= 1; }
      },
    } : {}),
    snapshot: typeof deps.snapshot === 'function' ? deps.snapshot : (f) => gitSnapshot(f, { git }),
    diff: typeof deps.diff === 'function' ? deps.diff : snapshotDiff,
    sleep: typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((done) => setTimeout(done, ms)),
  };
  const folder = job.folder;
  const pieces = Array.isArray(job.pieces) ? job.pieces : [];
  const byId = new Map(pieces.map((p) => [p.id, p]));
  const planIndex = new Map(pieces.map((p, i) => [p.id, i]));
  const checks = isObj(job.checks) ? job.checks : {};
  const assigned = job.assigned instanceof Map ? job.assigned : new Map(Object.entries(job.assigned ?? {}));
  const waves = wavesOf(job);
  const runId = String(typeof deps.uuid === 'function' ? deps.uuid() : randomUUID());
  const maxRuns = Number.isInteger(deps.maxRuns) && deps.maxRuns > 0 ? deps.maxRuns : DEFAULT_MAX_RUNS;

  let pre;
  try {
    pre = await preflight({ ...job, pieces }, runDeps, { git, waves, runId });
  } catch (err) {
    pre = { ok: false, reason: 'the worktree test broke: ' + plain(err?.message ?? err).slice(0, 300) };
  }
  if (!pre.ok) return { fallback: 'S3a', reason: pre.reason };
  const { repoTop, subpath } = pre;
  if (typeof deps.onMode === 'function') deps.onMode(PARALLEL_MODE_TEXT);

  const order = waves.flat();
  const rows = new Map(order.map((id) => {
    const a = assigned.get(id) ?? null;
    const c = typeof checks[id] === 'string' && checks[id].trim() !== '' ? checks[id] : null;
    return [id, { id, agent: a?.family ?? null, model: a?.model ?? null, retried: false, status: 'not run', why: '', changed: [], restorePoint: null, check: c, putBack: false, merged: false, review: isReviewPiece(byId.get(id)) }];
  }));
  // The review prompts are built once, before wave 1: the main folder holds the files as they were before the edits
  const reviews = prepareReviews({ folder, goal: job.goal, pieces });
  const notes = [];
  let stop = null;
  const setStop = (t) => { if (stop === null) stop = plain(t); };
  // a stop caused by a MERGE (the main folder's state is in doubt): nothing further is merged
  let mergeStopped = false;
  const stopMerge = (t) => {
    mergeStopped = true;
    stop = stop === null ? plain(t) : stop + '; then ' + plain(t);
  };
  const mergedSoFar = new Set(); // run-folder-relative paths merged by earlier pieces (copied into every later worktree)
  const runFolderOf = (dir) => {
    const rf = path.join(dir, subpath);
    mkdirSync(rf, { recursive: true });
    return rf;
  };
  const notMerged = (row, reason, stopWord = null) => {
    row.status = 'not merged';
    row.merged = plain(reason);
    row.why = (row.why ? row.why + '; ' : '') + 'not merged: ' + plain(reason);
    say(`${row.id}: not merged (${plain(reason)})`);
    tell(deps, row.id, { state: 'not_merged', mergeState: 'not_merged', ...(stopWord ? { stopWord } : {}) });
  };

  for (const wave of waves) {
    if (stop !== null) break;
    const ready = [];
    for (const id of wave) {
      const piece = byId.get(id);
      const row = rows.get(id);
      const blocker = (Array.isArray(piece.after) ? piece.after : []).find((a) => !['passed', 'unchecked'].includes(rows.get(a)?.status));
      if (blocker !== undefined) {
        row.why = `waits for ${blocker}, which did not pass`; say(`${id}: not run (${row.why})`);
        tell(deps, id, { state: 'not_run', blockedBy: blocker });
        continue;
      }
      const choice = assigned.get(id) ?? null;
      if (!choice || typeof choice.family !== 'string') { setStop(`piece ${id} has no agent`); row.why = stop; break; }
      ready.push(id);
    }
    if (stop !== null || ready.length === 0) continue;
    const baseSha = (gitText(git, repoTop, ['rev-parse', '--verify', '-q', 'HEAD']) ?? '').trim();
    if (!baseSha) { setStop('git did not name HEAD'); break; }
    const predecessors = [...mergedSoFar].sort();
    const results = new Map();
    let wt = null;
    try {
      // a review piece changes no file: it gets no worktree and runs in the folder
      wt = createWorktrees({ repoTop, runId, pieceIds: ready.filter((id) => !isReviewPiece(byId.get(id))), baseSha, homeDir: deps.homeDir, git });
      await pool(ready, maxRuns, async (id) => {
        if (stop !== null) { rows.get(id).why = 'not started: the team stopped'; return; }
        try {
          results.set(id, isReviewPiece(byId.get(id)) ? await runReview(id) : await runPiece(id, wt, baseSha, predecessors));
        } catch (err) {
          const row = rows.get(id);
          row.status = 'failed';
          row.why = 'its worktree could not be used: ' + plain(err?.message ?? err).slice(0, 300);
          say(`${id}: failed (${row.why})`);
        }
      });
      // the merges, one after another in plan order. A stop set while the wave ran came from a RUN (busy, a limit, sign-in,
      // cancel, own model, the harness gone during a run): it says nothing about the main folder, so the pieces that PASSED
      // their check in their worktree are still merged, and then the team stops. A stop from a merge merges nothing further.
      const runStopped = stop !== null;
      // a review piece is never merged: it changed no file
      const toMerge = ready.filter((id) => results.get(id) && !isReviewPiece(byId.get(id))).sort((a, b) => planIndex.get(a) - planIndex.get(b));
      for (const id of toMerge) {
        const row = rows.get(id);
        if (mergeStopped) { notMerged(row, 'the team stopped before its merge'); continue; }
        if (runStopped && row.status !== 'passed') { notMerged(row, 'the team stopped and no check of it passed'); continue; }
        await mergePiece(id, results.get(id), baseSha);
      }
    } catch (err) {
      setStop('the worktrees broke: ' + plain(err?.message ?? err).slice(0, 300));
      for (const id of ready) {
        const row = rows.get(id);
        if (results.get(id) && row.merged !== true && typeof row.merged !== 'string' && row.status !== MERGE_UNKNOWN_STATUS) notMerged(row, 'the team stopped before its merge');
      }
    } finally {
      if (wt !== null) for (const n of wt.dispose().notes) notes.push(n);
      else {
        const r = git(repoTop, ['worktree', 'prune']);
        if (!r || r.status !== 0) notes.push('git worktree prune failed');
      }
    }
  }

  const result = await finishTeam({ rows: order.map((id) => rows.get(id)), stop, notes, wholeCheck: job.wholeCheck, folder, deps: runDeps, say });
  return { ...result, mode: PARALLEL_MODE_TEXT };

  // A review piece: one read-only run in the folder, ended as a result (team-run.mjs attemptReview). It joins
  // `results` so the wave sees it ran, and the merge step then skips it.
  async function runReview(id) {
    const piece = byId.get(id);
    const row = rows.get(id);
    const choice = assigned.get(id);
    tell(deps, id, { attempt: 1, family: choice.family, model: choice.model ?? null, ...memberOf(choice) });
    const a = await attemptPiece({ deps: runDeps, table, patterns, say, badge, folder, putBack: null, keepWaiting: () => inFlight > 0, reviews, job: { folder, goal: job.goal, pieces } }, piece, choice, null);
    tell(deps, id, { state: stateOfAttempt(a.kind), result: { ...a, restorePoint: null }, mergeState: 'not_applicable' });
    row.agent = choice.family;
    row.model = a.model ?? choice.model ?? null;
    row.why = a.why;
    Object.assign(row, { reviewedWhat: a.reviewedWhat ?? null, reviewRefusals: a.reviewRefusals ?? 0, reviewText: a.reviewText ?? null });
    if (a.kind === 'stop') { row.status = 'stopped'; setStop(a.stopText); say(`${id}: stopped: ${a.stopText}`); return null; }
    row.status = a.kind;
    say(`${id}: ${a.kind}${a.why ? ' (' + a.why + ')' : ''}`);
    return { kind: a.kind, rf: folder, changed: [], baseHashes: new Map(), review: true };
  }

  // One piece in its worktree: the copy of the merged files, the S3a attempt there, one retry on a fresh worktree.
  // Returns {kind, rf, changed, baseHashes, missing} for a piece to merge, or null.
  async function runPiece(id, wt, baseSha, predecessors) {
    const piece = byId.get(id);
    const row = rows.get(id);
    let choice = assigned.get(id);
    for (let n = 1; ; n += 1) {
      const rf = runFolderOf(wt.dirOf(id));
      // D4.1: the predecessors' files first, so the piece's own base snapshot (taken in attemptPiece) already holds them
      const copy = copyPredecessors({ from: folder, to: rf, files: predecessors });
      const baseHashes = new Map(copy.copied.map((c) => [c.path, c.sha256]));
      for (const m of copy.missing) baseHashes.set(m, null);
      tell(deps, id, { attempt: n, family: choice.family, model: choice.model ?? null, ...memberOf(choice) });
      const a = await attemptPiece({ deps: runDeps, table, patterns, say, badge, folder: rf, putBack: null, keepWaiting: () => inFlight > 0 }, piece, choice, row.check);
      // A piece that passed in its worktree waits for its merge ('merging'); the merge's own answer ends it
      tell(deps, id, { state: stateOfAttempt(a.kind, { parallel: true }), result: { ...a, restorePoint: null }, ...(a.kind === 'failed' || a.kind === 'stop' ? { mergeState: 'not_merged' } : {}) });
      row.agent = choice.family;
      row.model = a.model ?? choice.model ?? null;
      row.changed = a.changed;
      row.restorePoint = null; // the run's own restore point is of the worktree; the main folder's undo is the merge key
      row.putBack = false;
      row.why = a.why;
      if (a.kind === 'stop') { row.status = 'stopped'; setStop(a.stopText); say(`${id}: stopped: ${a.stopText}`); return null; }
      row.status = a.kind;
      if (a.kind === 'failed') {
        row.why = a.why + '; its worktree is discarded, nothing is copied back';
        say(`${id}: failed (${row.why})`);
        if (a.retryable && n === 1 && stop === null) {
          // This engine's own copy of the retry, judged by {family, model} as in team-run.mjs
          const alt = typeof deps.repick === 'function' ? await deps.repick(piece, retryExclusion(choice)) : null;
          if (alt && typeof alt.family === 'string' && !samePair(alt, choice)) {
            say(`${id}: one retry on ${badge(alt.family)} ${alt.family} (${alt.model ?? 'its default model'}) in a fresh worktree`);
            row.retried = true;
            choice = alt;
            wt.drop(id);
            wt.add(id);
            continue;
          }
          row.why += '; ' + noRetryTextOf(deps);
        }
        return null;
      }
      say(`${id}: ${a.kind} in its worktree${a.why ? ' (' + a.why + ')' : ''}`);
      return { kind: a.kind, rf, changed: [...a.changed], baseHashes };
    }
  }

  // The base of a path for the merge: what the piece's worktree held when it was cut (D2.7: "every target must still hash to its
  // base"): the copied predecessor's bytes, else the file at the base commit, else null (absent).
  function baseHashOf(res, p, baseSha) {
    if (res.baseHashes.has(p)) return res.baseHashes.get(p);
    const r = git(repoTop, ['cat-file', 'blob', `${baseSha}:${subpath}${p}`]);
    if (!r || r.status !== 0) return null;
    return sha256(Buffer.from(String(r.stdout ?? ''), 'utf8'));
  }

  async function mergePiece(id, res, baseSha) {
    const row = rows.get(id);
    const changed = res.changed;
    if (changed.length === 0) { row.merged = true; say(`${id}: nothing to merge`); tell(deps, id, { state: row.status, mergeState: 'merged' }); return; }
    if (changed.length > MERGE_MAX_FILES) { notMerged(row, `it changed ${changed.length} files; one merge takes at most ${MERGE_MAX_FILES}`); return; }
    const files = [];
    for (const p of changed) {
      const abs = path.join(res.rf, p);
      let st;
      try { st = lstatSync(abs); } catch { notMerged(row, `${p} was deleted (a delete is not merged)`); return; }
      if (st.isSymbolicLink()) { notMerged(row, `${p} is a link (only files are merged)`); return; }
      if (!st.isFile()) { notMerged(row, `${p} is not a file`); return; }
      if (st.size > MERGE_MAX_BYTES) { notMerged(row, `${p} is over 1 MiB`); return; }
      const buf = readFileSync(abs);
      if (buf.length > MERGE_MAX_BYTES) { notMerged(row, `${p} is over 1 MiB`); return; }
      let content;
      try {
        if (buf.includes(0)) throw new Error('nul');
        content = UTF8.decode(buf);
      } catch { notMerged(row, `${p} is a binary file`); return; }
      files.push({ path: p, content, baseSha256: baseHashOf(res, p, baseSha) });
    }
    const key = mergeKeyOf(runId, id);
    let r;
    try { r = await deps.mergeRequest({ cwd: folder, key, files }); } catch (err) { r = { status: 0, body: { error: plain(err?.message ?? err) } }; }
    const status = Number(r?.status ?? 0);
    const body = isObj(r?.body) ? r.body : {};
    const code = typeof body.code === 'string' ? body.code : null;
    const error = plain(body.error ?? '').slice(0, 300);
    if (!r || status === 0 || r.timedOut === true) {
      // the request may have reached the harness and been written: the state is unknown, not "not merged"
      const text = `merge state unknown: check the files, then scarloop undo ${key}`;
      row.status = MERGE_UNKNOWN_STATUS;
      row.merged = null;
      row.restorePoint = key;
      row.why = (row.why ? row.why + '; ' : '') + text;
      say(`${id}: ${text}`);
      tell(deps, id, { state: 'merge_unknown', mergeState: 'unknown', restorePoint: true });
      stopMerge(`${id}: ${text} (the harness is not running, or stopped answering: run scarloop start)`);
      return;
    }
    if (status !== 200) {
      const text = `the merge was refused (${status}${code ? ', ' + plain(code) : ''})${error ? ': ' + error : ''}`;
      notMerged(row, text, MERGE_STOP_CODES.includes(code) ? code : null);
      if (MERGE_STOP_CODES.includes(code) || status === 409 || status === 503) stopMerge(text);
      return;
    }
    const skipped = Array.isArray(body.skipped) ? body.skipped : [];
    if (skipped.length > 0) {
      const what = listOf(skipped.map((s) => `${s?.path ?? '?'} (${s?.why ?? s?.reason ?? 'no reason'})`));
      notMerged(row, 'the merge failed and could not be put back: ' + what, 'put_back_failed');
      stopMerge(`a merge could not be put back (${id}: ${what}): ${UNVOUCHED_TEXT}`);
      return;
    }
    if (isObj(body.failed)) {
      const f = body.failed;
      notMerged(row, `${plain(f.path ?? '?')}: ${plain(f.reason ?? 'no reason given')}` + (body.restored === true ? '; what was written is put back' : ''), body.restored === true ? null : 'put_back_failed');
      if (body.restored !== true) stopMerge(`a merge could not be put back (${id}): ${UNVOUCHED_TEXT}`);
      return;
    }
    row.merged = true;
    row.restorePoint = key;
    tell(deps, id, { state: row.status, mergeState: 'merged', restorePoint: true });
    for (const f of files) mergedSoFar.add(f.path);
    say(`${id}: merged ${listOf(files.map((f) => f.path))} (scarloop undo ${key})`);
  }
}
