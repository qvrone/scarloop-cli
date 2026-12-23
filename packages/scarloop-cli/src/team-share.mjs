// The harness side of "watch the agent team in the panel". The CLI (S3b) posts each FULL snapshot of a `scarloop team`
// run to the local route
//   POST /v1/team-report {runId, folder, update, pieceRuns}
// and the harness, which holds the device key and the sharing choice (progress-share.json) that the CLI does not:
//   1. maps the run's folder to the Code project the person shares it with (its real path, as the choice was kept);
//      a folder that is not shared is 409 NOT_SHARED and nothing is sent;
//   2. scans the text before anything is signed: the goal, each piece's `do` and a review's answer are cleaned of
//      control characters, cut to their caps, and replaced by WITHHELD when the outbound scan (or the cut text's scan)
//      finds a secret; a secret-looking or odd file name is left out (its count is kept); then the whole snapshot is
//      scanned once more and refused (400 OUTBOUND_SECRET) if a secret is still in a field that is not text;
//   3. queues it, keeping only the NEWEST waiting snapshot per run (every snapshot is whole, so the newest repairs all
//      that an older one would have said), at most one send per run every TEAM_RUN_GAP_MS and TEAM_DEVICE_PER_MINUTE
//      sends a minute from this computer;
//   4. signs it WHEN IT IS SENT, never when it is queued, so a snapshot that waited never travels with a stale
//      timestamp, over
//        qvrone.team-run.v1\n{deviceId}\n{workspaceId}\n{timestamp}\n{sha256 hex of canonicalJson({projectId, runId, seq, heartbeat, update})}
//      with every id in lowercase (the server's uuid schema lowercases them before it checks the signature), and posts
//      it to POST /api/computers/devices/:id/team with a send deadline. A failure is counted, never retried here: the
//      next snapshot repairs it, and the route's answer {queued, notSent} tells the CLI how many were not sent.
//
// The route answers as soon as the snapshot is queued: reporting never delays a piece (D14).
//
//   - seq = max(previous + 1, now) per run, the previous one kept ON DISK per run (team-seq.json, at most TEAM_MAX_RUNS
//     runs), written before the message travels, so a restarted harness sends above what it sent before (I29) even on a
//     clock that was stepped back; {stored: false, lastSeq} raises seq above lastSeq and the snapshot is sent once more;
//   - the liveness heartbeat: the harness's timer (TEAM_TICK_MS) sends a running run's newest snapshot with
//     heartbeat: true when nothing was sent for TEAM_HEARTBEAT_MS, and only while the CLI posted within
//     TEAM_LIVENESS_MS (a killed CLI's card goes stale, M-2); never once the run ended;
//   - the final update (run.state ended) is the one that waits for its send: at most TEAM_FINAL_TRIES tries and
//     TEAM_FINAL_WAIT_MS, then the route answers {queued, notSent, finalSent}; if it did not land the harness keeps
//     retrying the ended run's newest snapshot with backoff for TEAM_FINAL_RETRY_MS; a refusal (401 a device check,
//     403 NOT_SHARED, 400) is never sent again (B-C14). A final is sticky: once a run ended, no heartbeat and no non-final
//     re-post replaces it (CR-4), also across a restart (the ended mark is kept beside the seq);
//   - the run record (B-C6, D11): the harness's own record of each agent run it started (family = the program, and the
//     model the agent confirmed), by cancel token, outliving the live run, at most TEAM_RECORD_MAX; each piece's family
//     and confirmed model are filled from it by the `pieceRuns` tokens, never taken from the CLI.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signB64url } from './device-login.mjs';
import { HIDDEN_PATH, ProgressShareError, canonicalJson, sha256Hex } from './progress-share.mjs';
import { isOwnModel } from './agent-route.mjs';
import { hostRuleError } from './team-host.mjs';

export const TEAM_REPORT_PATH = '/v1/team-report';
/** The cloud takes 256 KB (computers.routes.ts TEAM_BODY); a snapshot is usually 3-10 KB. */
export const TEAM_REPORT_MAX_BODY_BYTES = 256 * 1024;
/** D14 SEND_TIMEOUT_MS: a send that has not answered by then is given up and counted as not sent. */
export const TEAM_SEND_TIMEOUT_MS = 10_000;
/** §3.1: at most one send per run every 5 s. */
export const TEAM_RUN_GAP_MS = 5_000;
/** §3.1: at most 30 team sends a minute from this computer (the cloud's own team bucket is 30 a minute). */
export const TEAM_DEVICE_PER_MINUTE = 30;
/** The queues kept at once; the oldest idle one goes first. */
export const TEAM_MAX_RUNS = 50;
export const TEAM_GOAL_MAX = 300;
export const TEAM_DO_MAX = 200;
export const TEAM_REVIEW_MAX = 2000;
export const TEAM_MAX_NAMES = 8;
export const TEAM_MAX_PATH = 300;
export const TEAM_MAX_MEMBERS = 6;
/** The up to 6 chosen members plus Scarloop's own NeSy member at index 6 (device-team.ts TEAM_MAX_ROWS). */
export const TEAM_MAX_ROWS = TEAM_MAX_MEMBERS + 1;
export const TEAM_MAX_PIECES = 12;
/** D5: what a text that looks like it holds a secret becomes. */
export const WITHHELD = 'withheld: looks like a secret';
/** D4: a running run is heartbeated when nothing was sent for it this long... */
export const TEAM_HEARTBEAT_MS = 60_000;
/** ...and only while the CLI posted it to /v1/team-report within this long (M-2: a dead CLI's card must go stale). */
export const TEAM_LIVENESS_MS = 90_000;
/** How often the harness's timer looks for runs to heartbeat. */
export const TEAM_TICK_MS = 10_000;
/** §3.1, I15b: the final update waits for its send at most this long, and at most TEAM_FINAL_TRIES tries. */
export const TEAM_FINAL_WAIT_MS = 25_000;
export const TEAM_FINAL_TRIES = 2;
/** A final that did not land is retried for this long after it was posted, with this backoff (the last repeats). */
export const TEAM_FINAL_RETRY_MS = 10 * 60_000;
export const TEAM_FINAL_BACKOFF_MS = Object.freeze([15_000, 30_000, 60_000, 120_000]);
/** The run states that end a run (device-team.ts RUN_ENDED_STATES): a snapshot in one of them is the final update. */
export const TEAM_ENDED_STATES = Object.freeze(['done', 'partly', 'stopped', 'failed']);
/** The agent runs the harness keeps a record of (family, confirmed model by cancel token); the oldest goes first. */
export const TEAM_RECORD_MAX = 50;
/** The server's model id (device-team.ts MODEL_ID): a confirmed model that is not one is kept as none. */
const MODEL_ID = /^[A-Za-z0-9._-]{1,100}$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RUNS = /[\u0000-\u001f\u007f]+/g;
/** A review answer keeps its tabs and new lines; \r and every other control character go. */
// eslint-disable-next-line no-control-regex
const REVIEW_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export class TeamShareError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The bytes the device signs for one team snapshot: the team prefix, never progress's or a heartbeat's. */
export const teamRunMessage = (deviceId, workspaceId, timestamp, digestHex) =>
  `qvrone.team-run.v1\n${deviceId}\n${workspaceId}\n${timestamp}\n${digestHex}`;
/** sha256 hex of the canonical JSON of {projectId, runId, seq, heartbeat, update}: what the signature binds the content by. */
export const teamDigest = (projectId, runId, seq, heartbeat, update) => sha256Hex(canonicalJson({ projectId, runId, seq, heartbeat, update }));

/** Ids as the server reads them: its uuid schema lowercases every one before it checks the signature. */
const id = (value) => String(value).toLowerCase();

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A POST /v1/team-report body, checked for shape: {runId, folder, update}. Throws TeamShareError 400. */
export function parseTeamReport(body) {
  const bad = (message) => new TeamShareError(400, 'BAD_REQUEST', message);
  if (!isObject(body)) throw bad('body must be {runId, folder, update, pieceRuns}');
  if (typeof body.runId !== 'string' || !UUID.test(body.runId)) throw bad('runId must be the run id (a UUID)');
  if (typeof body.folder !== 'string' || !body.folder.startsWith('/') || body.folder.length > 4096 || CONTROL.test(body.folder)) throw bad('folder must be the run\'s full path');
  const u = body.update;
  if (!isObject(u) || !isObject(u.run) || !Array.isArray(u.members) || !Array.isArray(u.pieces)) throw bad('update must be {run, members, pieces}');
  if (u.members.length < 1 || u.members.length > TEAM_MAX_ROWS || !u.members.every(isObject)) throw bad(`members must be 1 to ${TEAM_MAX_ROWS} members (up to ${TEAM_MAX_MEMBERS} chosen and the Scarloop NeSy member)`);
  // Every report this device signs holds exactly one NeSy member, in its place (the CLI's reporter always adds it)
  const hostWhy = hostRuleError(u.members, { isOwnModel });
  if (hostWhy !== null) throw bad(hostWhy);
  if (u.pieces.length > TEAM_MAX_PIECES || !u.pieces.every(isObject)) throw bad(`pieces must be at most ${TEAM_MAX_PIECES} pieces`);
  // pieceRuns (piece id -> the cancel token of the agent run that did it): read against the harness's run record (D11).
  if (body.pieceRuns !== undefined && body.pieceRuns !== null && !isObject(body.pieceRuns)) throw bad('pieceRuns must be {pieceId: token}');
  // One run is one queue whatever the case the CLI wrote its id in (the wire lowercases it too; review m3).
  return { runId: body.runId.toLowerCase(), folder: body.folder, update: u, pieceRuns: isObject(body.pieceRuns) ? body.pieceRuns : null };
}

/**
 * The last seq each run sent, kept on disk (scarloopHome/team-seq.json) so a restarted harness sends above it, with
 * whether the run already ended (a final stays sticky across a restart). At most `max` runs: the least recently
 * written goes first. A file that is missing or damaged reads as empty (the clock and {stored:false} still heal the
 * seq); a write that fails is not fatal (reporting never fails a piece, D14).
 */
export function teamSeqStore(scarloopHome, max = TEAM_MAX_RUNS) {
  const file = join(scarloopHome, 'team-seq.json');
  let runs = null; // runId (lowercase) -> {seq, final}, in the order last written
  const load = () => {
    if (runs) return runs;
    runs = new Map();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(isObject(parsed?.runs) ? parsed.runs : {})) {
        if (UUID.test(k) && Number.isSafeInteger(v?.seq) && v.seq > 0) runs.set(k.toLowerCase(), { seq: v.seq, final: v.final === true });
      }
    } catch { /* none yet, or damaged: read as empty */ }
    return runs;
  };
  return {
    file,
    /** {seq, final} last written for the run, or null. */
    get(runId) {
      const v = load().get(String(runId).toLowerCase());
      return v ? { seq: v.seq, final: v.final } : null;
    },
    /** Keeps {seq, final} for the run (written through, replaced atomically). Returns false when the write failed. */
    put(runId, { seq, final }) {
      const m = load();
      const key = String(runId).toLowerCase();
      m.delete(key);
      m.set(key, { seq, final: final === true });
      while (m.size > max) m.delete(m.keys().next().value);
      try {
        mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify({ v: 1, runs: Object.fromEntries(m) }) + '\n', { mode: 0o600 });
        renameSync(tmp, file);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * D11: the harness's own record of each agent run it started (POST /v1/acp-runs), by cancel token: the program it
 * started (`family`) and the model the agent confirmed. It outlives the live run (liveRuns forgets a run when it
 * ends; a team snapshot names pieces that ended long ago). At most `max` runs; the oldest goes first.
 */
export function createTeamRunRecord(max = TEAM_RECORD_MAX) {
  const runs = new Map();
  return {
    start(token, family) {
      runs.delete(token);
      runs.set(token, { family, confirmedModel: null });
      while (runs.size > max) runs.delete(runs.keys().next().value);
    },
    /** The model the agent confirmed (its `started` event); one that is not a model id is kept as none. */
    confirm(token, model) {
      const r = runs.get(token);
      if (r) r.confirmedModel = typeof model === 'string' && MODEL_ID.test(model) ? model : null;
    },
    get(token) {
      const r = typeof token === 'string' ? runs.get(token) : undefined;
      return r ? { family: r.family, confirmedModel: r.confirmedModel } : null;
    },
  };
}

/**
 * D11: a copy of the snapshot whose pieces carry the family and confirmed model of the agent run that did them, from the
 * harness's record by the piece's cancel token in `pieceRuns`; never the CLI's say. A piece with no recorded run (not
 * started yet, or a token this harness did not start) has the family of the member it belongs to and no confirmed model;
 * one that no member lists has no family at all (review m3: the server's strict schema then refuses the snapshot,
 * rather than store the CLI's word).
 */
export function fillFromRecord(input, pieceRuns, record) {
  const update = JSON.parse(JSON.stringify(input));
  const memberOf = new Map();
  for (const m of update.members) if (Array.isArray(m.pieces)) for (const pid of m.pieces) if (!memberOf.has(pid)) memberOf.set(pid, m);
  for (const p of update.pieces) {
    const token = isObject(pieceRuns) && Object.hasOwn(pieceRuns, p.id) ? pieceRuns[p.id] : undefined;
    const rec = record ? record.get(token) : null;
    if (rec) {
      p.family = rec.family;
      p.confirmedModel = rec.confirmedModel;
    } else {
      const member = memberOf.get(p.id);
      if (member) p.family = member.family;
      else delete p.family;
      p.confirmedModel = null;
    }
  }
  return update;
}

/** True only when the scan answers {ok: true}: a scanner that throws, answers nothing or is missing never lets text through. */
function scanOk(scan, text) {
  if (typeof scan !== 'function') return false;
  try { return scan(text)?.ok === true; } catch { return false; }
}

/**
 * A copy of the snapshot that is safe to sign: the goal and each piece's `do` with control characters made spaces and
 * cut to their caps, a review's answer with only tabs and new lines kept and cut; any of them WITHHELD when the scan of
 * the text (whole or cut) finds a secret; file names that look secret, odd or too long left out (counts kept).
 * Returns {update, withheld, leftOut}. Never changes its input.
 */
export function cleanUpdate(input, scan) {
  const update = JSON.parse(JSON.stringify(input));
  let withheld = 0;
  let leftOut = 0;
  const text = (value, max, review = false) => {
    if (typeof value !== 'string') return value;
    // Well-formed first: a lone half of a surrogate pair is stored as U+FFFD (UTF-8), so it is made one before signing,
    // and the text the server reads back by value is the text that was signed (review m1).
    const flat = (review ? value.replace(REVIEW_CONTROL, '') : value.replace(CONTROL_RUNS, ' ').trim()).toWellFormed();
    // A cut counts UTF-16 units: a pair split at the cap leaves its first half, which is dropped, never kept alone.
    const cut = flat.slice(0, max).replace(/[\ud800-\udbff]$/, '');
    if (cut === '') return cut;
    if (!scanOk(scan, flat) || !scanOk(scan, cut)) { withheld += 1; return WITHHELD; }
    return cut;
  };
  const nameOk = (p) => typeof p === 'string' && p.length > 0 && p.length <= TEAM_MAX_PATH && p.isWellFormed()
    && !CONTROL.test(p) && !HIDDEN_PATH.test(p) && scanOk(scan, p);
  const names = (list) => {
    if (!Array.isArray(list)) return list;
    const kept = list.filter(nameOk);
    leftOut += list.length - kept.length;
    return kept.slice(0, TEAM_MAX_NAMES);
  };
  update.run.goalSaid = text(update.run.goalSaid, TEAM_GOAL_MAX);
  for (const p of update.pieces) {
    p.doText = text(p.doText, TEAM_DO_MAX);
    if (p.reviewText !== undefined && p.reviewText !== null) p.reviewText = text(p.reviewText, TEAM_REVIEW_MAX, true);
    for (const key of ['writes', 'reads']) if (isObject(p[key])) p[key].names = names(p[key].names);
    if (Array.isArray(p.changed)) {
      const kept = p.changed.filter((c) => isObject(c) && nameOk(c.path));
      leftOut += p.changed.length - kept.length;
      p.changed = kept.slice(0, TEAM_MAX_NAMES);
    }
    p.outside = names(p.outside);
  }
  return { update, withheld, leftOut };
}

/**
 * The sender. opts: {signIn: {apiOrigin, workspaceId, deviceId}, privateKey, fetch, now, sleep?, canSend?,
 * sendTimeoutMs?, seqStore?, heartbeatMs?, livenessMs?, finalWaitMs?, finalRetryMs?, isShared?(folder, projectId)}. submit() queues and returns at once
 * (a final update: a promise of the answer after its send); one pump per run sends the newest waiting snapshot; tick()
 * queues the liveness heartbeats.
 */
export function createTeamSharer(opts) {
  // runId (as the CLI sent it) -> {pending, pump, lastSentAt, lastSeq, savedSeq, sent, notSent, lastStatus, latest,
  // lastPostAt, ended, fin, notBefore, heartbeats}
  const runs = new Map();
  const sentAt = []; // this computer's team sends in the last minute
  const stopper = new AbortController();
  let stopped = false;
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }));
  const deadlineMs = opts.sendTimeoutMs ?? TEAM_SEND_TIMEOUT_MS;
  const heartbeatMs = opts.heartbeatMs ?? TEAM_HEARTBEAT_MS;
  const livenessMs = opts.livenessMs ?? TEAM_LIVENESS_MS;
  const finalWaitMs = opts.finalWaitMs ?? TEAM_FINAL_WAIT_MS;
  const finalRetryMs = opts.finalRetryMs ?? TEAM_FINAL_RETRY_MS;
  const store = opts.seqStore ?? null;

  const runOf = (runId) => {
    let r = runs.get(runId);
    if (!r) {
      // What this run sent before a restart (its seq, and whether it already ended), read once from disk.
      let saved = null;
      try { saved = store ? store.get(id(runId)) : null; } catch { saved = null; }
      r = {
        pending: null, pump: null, lastSentAt: null, lastSeq: 0, sent: 0, notSent: 0, lastStatus: null,
        savedSeq: saved?.seq ?? 0,
        ended: saved?.final === true,
        latest: null, lastPostAt: null, fin: null, notBefore: 0, heartbeats: 0,
      };
      runs.set(runId, r);
      if (runs.size > TEAM_MAX_RUNS) {
        const idle = [...runs.entries()].find(([k, x]) => k !== runId && !x.pump && !x.pending);
        if (idle) runs.delete(idle[0]);
      }
    }
    return r;
  };
  const startPump = (runId, r) => {
    if (!r.pump && !stopped) r.pump = pump(runId, r).catch(() => { r.notSent += 1; }).finally(() => { r.pump = null; });
  };
  /** The run's last seq (and whether it ended), on disk before a message with it travels. */
  const keep = (runId, r) => { try { store?.put(id(runId), { seq: r.lastSeq, final: r.ended }); } catch { /* the clock and {stored:false} still heal it */ } };

  /** How long until this computer may send again (TEAM_DEVICE_PER_MINUTE in any minute). */
  const deviceWait = (t) => {
    while (sentAt.length && sentAt[0] <= t - 60_000) sentAt.shift();
    return sentAt.length >= TEAM_DEVICE_PER_MINUTE ? sentAt[0] + 60_000 - t : 0;
  };

  /** One POST with a deadline that does not depend on fetch honouring its signal. {status, stored, late, lastSeq}. */
  async function post(url, body) {
    const none = { status: 0, stored: false, late: false, lastSeq: null };
    const signal = AbortSignal.any([AbortSignal.timeout(deadlineMs), stopper.signal]);
    const given = new Promise((resolve) => {
      if (signal.aborted) resolve(none);
      else signal.addEventListener('abort', () => resolve(none), { once: true });
    });
    const call = (async () => {
      try {
        const res = await opts.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal });
        let answer = null;
        // An answer cut short (a cut socket) is no answer: not stored, whatever its status said.
        try { answer = await res.json(); } catch { answer = null; }
        const ok = res.status >= 200 && res.status < 300;
        const lastSeq = Number.isSafeInteger(answer?.lastSeq) ? answer.lastSeq : null;
        return { status: res.status, stored: res.status >= 200 && res.status < 300 && answer?.stored === true, late: ok && answer?.stored === false && lastSeq !== null, lastSeq };
      } catch {
        return none;
      }
    })();
    return Promise.race([call, given]);
  }

  /**
   * One post of one snapshot: 'stored'; 'late' ({stored: false}: the server holds a seq at or above it; this run's seq is
   * raised above it); 'refused' (a 4xx other than 408 and 429: 401 a device check, 403 NOT_SHARED, 400; never sent
   * again, B-C14); 'unshared' (the folder is no longer shared on this computer: nothing posted, never sent again);
   * 'failed' (no answer, a cut socket, a deadline, a 429 or a 5xx).
   */
  async function sendOne(runId, r, snap) {
    if (opts.canSend && !opts.canSend()) { r.lastStatus = 0; return 'failed'; }
    // Review m2 (consent): the folder must still be shared with this project as the message leaves. The person may have
    // turned sharing off since it was queued: no heartbeat and no retry of a final goes out after they said stop.
    if (opts.isShared && !opts.isShared(snap.folder, snap.projectId)) { r.lastStatus = 0; return 'unshared'; }
    // Signed NOW, at send time: the timestamp the server checks against its clock is the moment the message leaves.
    const t = opts.now();
    // Above every seq this run sent, here or before a restart (kept on disk), and never below the clock.
    const seq = Math.max(Math.max(r.lastSeq, r.savedSeq) + 1, t);
    // The server's schema takes a safe integer only; a seq above it is never sent.
    if (!Number.isSafeInteger(seq)) { r.lastStatus = 0; return 'failed'; }
    r.lastSeq = seq;
    keep(runId, r);
    r.lastSentAt = t;
    sentAt.push(t);
    const deviceId = id(opts.signIn.deviceId);
    const workspaceId = id(opts.signIn.workspaceId);
    const projectId = id(snap.projectId);
    const run = id(runId);
    const heartbeat = snap.heartbeat === true;
    const signature = signB64url(opts.privateKey, teamRunMessage(deviceId, workspaceId, t, teamDigest(projectId, run, seq, heartbeat, snap.update)));
    const answer = await post(`${opts.signIn.apiOrigin}/api/computers/devices/${encodeURIComponent(deviceId)}/team`,
      { workspaceId, timestamp: t, projectId, runId: run, seq, heartbeat, update: snap.update, signature });
    r.lastStatus = answer.status;
    if (answer.stored) return 'stored';
    if (answer.late) {
      r.lastSeq = Math.max(r.lastSeq, answer.lastSeq);
      keep(runId, r);
      return 'late';
    }
    return answer.status >= 400 && answer.status < 500 && answer.status !== 408 && answer.status !== 429 ? 'refused' : 'failed';
  }

  /** The route's answer to a final update: finalSent; a final that did not land is counted as not sent, once. */
  function finalAnswer(r, landed) {
    if (!r.fin) return;
    if (!landed && !r.fin.counted) { r.fin.counted = true; r.notSent += 1; }
    for (const w of r.fin.waiters.splice(0)) w(landed);
  }
  function finalOutcome(r, outcome) {
    r.fin.outcome = outcome;
    finalAnswer(r, outcome === 'landed');
  }

  /** What one post came to, for its snapshot. */
  function settle(r, snap, outcome) {
    r.notBefore = 0;
    const newer = r.pending !== null; // a newer snapshot already waits: it repairs whatever this one said
    if (outcome === 'stored') {
      if (snap.heartbeat) r.heartbeats += 1; else r.sent += 1;
      if (snap.final && !newer) finalOutcome(r, 'landed');
      return;
    }
    if (!snap.final) {
      // {stored: false} is not sent: sent once more, above the server's lastSeq (raised in sendOne).
      if (outcome === 'late' && !snap.resent && !newer) { r.pending = { ...snap, resent: true }; return; }
      // A heartbeat is not an update the CLI posted: it is not counted in the CLI's "N updates not sent".
      if (!snap.heartbeat) r.notSent += 1;
      return;
    }
    if (newer) return; // a newer final replaced this one: that one must land
    if (outcome === 'refused') { finalOutcome(r, 'refused'); return; } // Never sent again
    if (outcome === 'unshared') { finalOutcome(r, 'not_shared'); return; } // review m2: the person turned sharing off
    r.fin.tries += 1;
    if (r.fin.tries < TEAM_FINAL_TRIES) { r.pending = snap; return; }
    finalAnswer(r, false); // the tries are spent: the route answers finalSent: false
    // The ended run's newest snapshot is retried with backoff, never past TEAM_FINAL_RETRY_MS after it was posted.
    const next = opts.now() + TEAM_FINAL_BACKOFF_MS[Math.min(r.fin.tries - TEAM_FINAL_TRIES, TEAM_FINAL_BACKOFF_MS.length - 1)];
    if (next <= r.fin.until) { r.pending = snap; r.notBefore = next; return; }
    finalOutcome(r, 'lost');
  }

  async function pump(runId, r) {
    while (r.pending && !stopped) {
      const t = opts.now();
      const wait = Math.max(0, r.lastSentAt === null ? 0 : r.lastSentAt + TEAM_RUN_GAP_MS - t, deviceWait(t), r.notBefore - t);
      // After a sleep, look again: several runs may wake for one freed slot of the minute (review m4).
      if (wait > 0) { await sleep(wait); continue; }
      // The newest waiting snapshot: whatever replaced an older one while this pump waited or sent.
      const snap = r.pending;
      r.pending = null;
      // A throw is an update not sent, never a silent one; the pump goes on to whatever waits behind it (review m2).
      let outcome = 'failed';
      try { outcome = await sendOne(runId, r, snap); } catch { outcome = 'failed'; }
      settle(r, snap, outcome);
    }
  }

  return {
    /**
     * Queues the newest snapshot of a run (an older one still waiting is replaced, never sent) and returns at once
     * {queued, notSent}. A final update (run.state ended) returns a promise of {queued, notSent, finalSent}, settled when
     * it landed, was refused, spent its tries, or waited finalWaitMs. Once a run ended, a non-final snapshot is not
     * queued: {queued: false, notSent}.
     */
    submit({ runId, projectId, update, folder = null }) {
      const r = runOf(runId);
      const t = opts.now();
      const final = TEAM_ENDED_STATES.includes(update?.run?.state);
      r.lastPostAt = t; // D4, M-2: the CLI is alive
      // A final is sticky. A late re-post (or a heartbeat) would put the ended run back to running on the server.
      if (r.ended && !final) return { queued: false, notSent: r.notSent };
      r.latest = { projectId, update, folder };
      r.pending = { projectId, update, folder, heartbeat: false, final };
      r.notBefore = 0;
      if (final) {
        r.ended = true;
        r.fin = { tries: 0, until: t + finalRetryMs, outcome: null, counted: false, waiters: r.fin?.waiters ?? [] };
      }
      startPump(runId, r);
      if (!final) return { queued: true, notSent: r.notSent };
      // D14: the final update is the one that waits for its send (no next snapshot exists to repair it). Review m5:
      // this final's own record; a newer final replaces r.fin, and this one's timer must not count that one.
      const fin = r.fin;
      return new Promise((resolve) => {
        let done = false;
        const finish = (landed) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve({ queued: true, notSent: r.notSent, finalSent: landed });
        };
        const timer = setTimeout(() => {
          if (!fin.counted) { fin.counted = true; r.notSent += 1; }
          finish(false);
        }, finalWaitMs);
        timer.unref?.();
        fin.waiters.push(finish);
        if (stopped) finalAnswer(r, false);
      });
    },
    /**
     * D4: queues a heartbeat (the run's newest snapshot, heartbeat: true) for each running run that sent nothing for
     * heartbeatMs, only while its CLI posted within livenessMs, never once it ended. Returns how many were queued.
     */
    tick() {
      if (stopped) return 0;
      const t = opts.now();
      let queued = 0;
      for (const [runId, r] of runs) {
        if (!r.latest || r.pending || r.pump) continue;
        if (r.ended) continue;
        if (opts.isShared && !opts.isShared(r.latest.folder, r.latest.projectId)) continue;
        if (r.lastPostAt === null || t - r.lastPostAt > livenessMs) continue;
        if (r.lastSentAt !== null && t - r.lastSentAt < heartbeatMs) continue;
        r.pending = { ...r.latest, heartbeat: true, final: false };
        startPump(runId, r);
        queued += 1;
      }
      return queued;
    },
    /** What a run's sends came to: {sent, notSent, lastStatus}, or null for a run never seen. */
    view(runId) {
      const r = runs.get(runId);
      return r ? { sent: r.sent, notSent: r.notSent, lastStatus: r.lastStatus } : null;
    },
    /** {heartbeats, lastSeq, ended, final: null | 'waiting' | 'landed' | 'refused' | 'not_shared' | 'lost'} of a run, or null. */
    runInfo(runId) {
      const r = runs.get(runId);
      return r ? { heartbeats: r.heartbeats, lastSeq: r.lastSeq, ended: r.ended, final: r.fin ? (r.fin.outcome ?? 'waiting') : null } : null;
    },
    /** Resolves when no run has a send in flight or waiting (tests, and a stopping harness). */
    async settled() {
      for (;;) {
        const pumps = [...runs.values()].map((r) => r.pump).filter(Boolean);
        if (!pumps.length) return;
        await Promise.all(pumps);
      }
    },
    /** Nothing more is sent: waiting snapshots are dropped, a send in flight is given up, a waiting final is answered. */
    stop() {
      stopped = true;
      for (const r of runs.values()) {
        r.pending = null;
        if (r.fin && r.fin.outcome === null) finalAnswer(r, false);
      }
      stopper.abort();
    },
  };
}

/**
 * The route: a promise of {status, body}. ctx: {store (progress-share.json), projectDirOf(folder), scan(text), sharer,
 * canSend(), runRecord}. 400 a bad body or a secret where no text belongs; 409 signed out or NOT_SHARED; 200
 * {queued, notSent}, at once; a final update 200 {queued, notSent, finalSent} after its send (I15b).
 */
export async function handleTeamReport(body, ctx) {
  try {
    const ask = parseTeamReport(body);
    if (ctx.canSend && !ctx.canSend()) throw new TeamShareError(409, 'SIGNED_OUT', 'this computer is signed out: run scarloop login');
    // The run's folder, by its real path (as the sharing choice was kept), to the Code project it is shared with.
    const folder = ctx.projectDirOf(ask.folder);
    const entry = folder ? ctx.store.load().folders[folder] : undefined;
    if (!entry) throw new TeamShareError(409, 'NOT_SHARED', 'this folder is not shared: choose "Share my progress" for it first');
    // D11: each piece's family and confirmed model from the harness's own record of its run, before the scan reads them.
    const { update } = cleanUpdate(fillFromRecord(ask.update, ask.pieceRuns, ctx.runRecord ?? null), ctx.scan);
    // The last look: a secret still in a field that is not text (a model id, a word) cannot be withheld in place.
    if (!scanOk(ctx.scan, JSON.stringify(update))) {
      throw new TeamShareError(400, 'OUTBOUND_SECRET', 'the team update holds something that looks like a secret outside its text: it was not sent');
    }
    return { status: 200, body: await ctx.sharer.submit({ runId: ask.runId, projectId: entry.projectId, update, folder }) };
  } catch (error) {
    if (error instanceof TeamShareError) return { status: error.status, body: { error: error.message, code: error.code } };
    if (error instanceof ProgressShareError) return { status: error.status, body: { error: error.message, code: 'NOT_SHARED' } };
    return { status: 500, body: { error: 'the team update could not be queued', code: 'FAILED' } };
  }
}
