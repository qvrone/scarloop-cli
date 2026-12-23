// The DEVICE half of the SaaS job path for computer use. The panel started a job on the backend; here the person's own
// computer asks for it, claims it, checks it, runs it through the S2 controller and sends ONE closed result. It is
// channel (assigned-work.mjs) with a second kind, not a new one:
//   poll (signed over its kind) -> claim (signed, single use) -> lease (renewed; a renewal can say stop) -> result (signed digest).
//
// What the computer decides BY ITSELF, from files the person controls. The server never widens any of it:
//   1. the three switches `computer-use-jobs`, `team-jobs`, `report-text`: default off, read on EVERY tick, anything but exactly
//      `on: true` is off. A switch that is off means no poll at all.
//   2. the allow list `computer-use-allow.json` ({apps, sites}), default empty: the desktop app a job works in is chosen HERE from the
//      person's own list by the words they typed; an unlisted app or site is not read or touched (`not_allowed`). The brief cannot name one.
//   3. the closed brief: only {runId, kind, goal, settings, leaseMs, renewEveryMs, deadlineAt}; any other field refuses the job
//      (`brief_refused`); settings are clamped by this file's own rules (maxAtOnce at most 3).
//   4. the result: closed words and counts. There is no field for screen text. Report text is gate (a) of §8 risk 6: it needs the
//      signed brief of S5b (job-brief-trust.mjs) AND this switch; without a verified brief `report-text on` changes nothing.
//   5. read-only unless the brief is verified: the harness refuses every acting tool for a panel job (D12, gate (b)) unless the person
//      signed a brief that grants presses (S5b); a step that needs a press ends the job `waiting` with `needs: press`, not failed.
//   6. brief signing (S5b): once the person has pasted a key (`scarloop jobs trust`), only briefs signed by it run (job-brief-trust.mjs).
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signB64url } from './device-login.mjs';
import { harnessRequest } from './harness-client.mjs';
import { pollKindMessage } from './assigned-work.mjs';
import { BRIEF_WORDS, NONCE_RE, verifyBrief } from './job-brief-trust.mjs';

export const COMPUTER_USE_RUN_KIND = 'computer_use_run';
export const JOB_POLL_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

// ---- the signed messages (byte-identical to the backend's device-job.ts; each names its kind) ----

export const jobClaimMessage = (ws, dev, kind, ticketId, nonce) => `qvrone.device-job-claim.v1\n${ws}\n${dev}\n${kind}\n${ticketId}\n${nonce}`;
export const jobLeaseMessage = (ws, dev, kind, runId, ts) => `qvrone.device-job-lease.v1\n${ws}\n${dev}\n${kind}\n${runId}\n${ts}`;
export const jobResultMessage = (ws, dev, kind, runId, digest) => `qvrone.device-job-result.v1\n${ws}\n${dev}\n${kind}\n${runId}\n${digest}`;

export const JOB_STOP_WORDS = Object.freeze(['done_proven', 'needs_person', 'no_trigger', 'plan_not_covering', 'plan_unsupported', 'goal_not_covering', 'goal_vacuous',
  'not_allowed', 'model_unavailable', 'model_cap', 'step_cap', 'no_progress', 'outcome_unknown', 'not_delivered', 'no_facts_for_screen', 'check_failed',
  'said_empty', 'not_built', 'lease_lost', 'switch_off', 'brief_refused', 'deadline', ...BRIEF_WORDS, 'nothing_learned']);
/**
 * The panel's "Forget what Scarloop learned here" request is a job whose words are exactly this sentence
 * (byte-identical to the backend's FORGET_GOAL). The computer answers it by itself as local code, never with a model
 * or a screen. It retires everything the controller learned here (createComputerUseJobs `forgetLearned`) and answers
 * `done_proven`, or `nothing_learned` when nothing was held.
 */
export const FORGET_GOAL = 'Forget what Scarloop learned here (everything)';
export const JOB_NEEDS = Object.freeze(['sign_in', 'password', 'code', 'key', 'payment', 'consent', 'captcha', 'press']);
export const JOB_RUNGS = Object.freeze(['learned', 'derived', 'found', 'predicted', 'model']);
export const JOB_VERDICTS = Object.freeze(['verified', 'outcome_unknown', 'differs', 'refused', 'not_delivered']);
export const JOB_TRIGGERS = Object.freeze(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']);
const RUNG_WORD = Object.freeze({ C2: 'learned', C3: 'derived', C4: 'found', C5: 'predicted', C6: 'model' });

const zeros = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));

/** The digest the device signs: the same fixed key order as the backend's jobResultDigest. */
export function jobResultDigest(r) {
  const rows = (keys, m) => keys.map((k) => [k, m[k]]);
  return createHash('sha256').update(JSON.stringify([r.stopWord, r.needs, r.steps, rows(JOB_RUNGS, r.byRung), rows(JOB_VERDICTS, r.byVerdict), rows(JOB_TRIGGERS, r.byTrigger)])).digest('hex');
}

/** A closed result with no steps: only a word (and `needs` when the word is needs_person). */
export function closedWordResult(stopWord, needs = null) {
  return { stopWord, needs: stopWord === 'needs_person' ? (needs ?? 'press') : null, steps: 0, byRung: zeros(JOB_RUNGS), byVerdict: zeros(JOB_VERDICTS), byTrigger: zeros(JOB_TRIGGERS) };
}

const NEED_IN_WORDS = new RegExp(`\\((${JOB_NEEDS.join('|')})\\)`);

/**
 * The controller's answer (harness POST /v1/controller/run) as the closed result. Every string in the answer (element names, words
 * from the screen) is dropped here: only the stop word, the step counts by rung and verdict, and the trigger counts survive. A press the
 * read-only gate refused (`pressRefused`) ends the job `needs_person(press)` whatever word the controller found for it (D12).
 */
export function closedResult(ctl, pressRefused = 0) {
  const out = closedWordResult('check_failed');
  const steps = Array.isArray(ctl?.steps) ? ctl.steps : [];
  for (const s of steps) {
    const rung = RUNG_WORD[s?.rung];
    const verdict = typeof s?.verdict === 'string' && JOB_VERDICTS.includes(s.verdict) ? s.verdict : null;
    if (!rung || !verdict) continue;
    out.byRung[rung] += 1; out.byVerdict[verdict] += 1; out.steps += 1;
  }
  for (const t of Array.isArray(ctl?.triggers) ? ctl.triggers : []) if (JOB_TRIGGERS.includes(t)) out.byTrigger[t] += 1;
  // a count never leaves the closed range the server accepts
  out.steps = Math.min(out.steps, 999);
  const word = typeof ctl?.word === 'string' && JOB_STOP_WORDS.includes(ctl.word) ? ctl.word : 'check_failed';
  if (pressRefused > 0) { out.stopWord = 'needs_person'; out.needs = 'press'; return out; }
  out.stopWord = word;
  if (word === 'needs_person') out.needs = NEED_IN_WORDS.exec(String(ctl?.words ?? ''))?.[1] ?? 'press';
  return out;
}

// ---- the three switches and the allow list: the person's own files, read on every tick ----

export const SWITCHES = Object.freeze(['computer-use-jobs', 'team-jobs', 'report-text']);
const switchFile = (home, name) => {
  if (!SWITCHES.includes(name)) throw new Error('unknown switch');
  return join(home, `${name}.json`);
};

export function readJobSwitch(home, name) {
  // — missing, unreadable, malformed, or anything but exactly `on: true` is OFF.
  try {
    const parsed = JSON.parse(readFileSync(switchFile(home, name), 'utf8'));
    return { on: parsed !== null && typeof parsed === 'object' && parsed.on === true };
  } catch { return { on: false }; }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

export function writeJobSwitch(home, name, on) {
  mkdirSync(home, { recursive: true });
  writeAtomic(switchFile(home, name), JSON.stringify({ on: Boolean(on), at: new Date().toISOString() }) + '\n');
  return readJobSwitch(home, name);
}

/**
 * Report text: a panel-started job's report needs the person's switch AND a verified, signed brief that grants it
 * (S5b). `verified` is the verdict of verifyBrief for this job; without it `effective` is false whatever the switch
 * says.
 */
export function reportTextState(home, verified = null) {
  const on = readJobSwitch(home, 'report-text').on;
  const granted = verified?.verified === true && verified.grants?.reportText === true;
  return { switch: on ? 'on' : 'off', gate: granted ? 'signed_brief' : 'needs_signed_brief', effective: on && granted };
}

/** The two gates of §8 risk 6, decided from the switch and the VERIFIED brief only: nothing in an unverified brief opens either. */
export function gatesOf(home, verified) {
  const ok = verified?.verified === true;
  return {
    reportText: reportTextState(home, verified).effective,
    press: ok && verified.grants?.press === true,
  };
}

const ALLOW_FILE = 'computer-use-allow.json';
const NAME_OK = (s) => typeof s === 'string' && s.trim() !== '' && s.length <= 200 && !CONTROL.test(s);
const HOST_OK = (s) => typeof s === 'string' && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(s);

/** The person's list, default empty; a missing, damaged or malformed file is the empty list (fail closed). */
export function readAllowList(home) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, ALLOW_FILE), 'utf8'));
    const apps = Array.isArray(parsed?.apps) ? parsed.apps.filter(NAME_OK).map((s) => s.trim()).slice(0, 50) : [];
    const sites = Array.isArray(parsed?.sites) ? parsed.sites.filter(HOST_OK).slice(0, 50) : [];
    return { apps, sites };
  } catch { return { apps: [], sites: [] }; }
}

export function writeAllowList(home, list) {
  const apps = [...new Set((list.apps ?? []).filter(NAME_OK).map((s) => s.trim()))].slice(0, 50);
  const sites = [...new Set((list.sites ?? []).map((s) => String(s).toLowerCase()).filter(HOST_OK))].slice(0, 50);
  mkdirSync(home, { recursive: true });
  writeAtomic(join(home, ALLOW_FILE), JSON.stringify({ apps, sites }) + '\n');
  return readAllowList(home);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nameKey = (s) => String(s).normalize('NFKC').toLowerCase().trim();

/**
 * The app a job works in: the ONE app on the person's own list that their words name (whole-word, case-insensitive). None, or two
 * different apps, is not a run: `not_allowed` (an unlisted app is never read or touched). The brief has no say in this.
 */
export function appFor(goal, list) {
  const g = nameKey(goal);
  const named = list.apps.filter((a) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(nameKey(a))}($|[^\\p{L}\\p{N}])`, 'u').test(g));
  const distinct = [...new Set(named.map(nameKey))];
  if (distinct.length !== 1) return { ok: false, word: 'not_allowed', words: distinct.length === 0 ? 'no app on your list is named in the request' : 'more than one app on your list is named; name one' };
  return { ok: true, app: named[0] };
}

/** A site (by host name) is allowed only when it is on the list exactly; a subdomain is not its parent. */
export const siteAllowed = (list, host) => typeof host === 'string' && list.sites.includes(host.toLowerCase());
/** A page reached by a redirect counts as the site it ended on: a redirect to an unlisted site ends the run (`not_allowed`). */
export function redirectCheck(list, fromHost, toHost) {
  if (!siteAllowed(list, fromHost)) return { ok: false, word: 'not_allowed' };
  if (!siteAllowed(list, toHost)) return { ok: false, word: 'not_allowed' };
  return { ok: true };
}

/** The lines `scarloop doctor` and `scarloop computer-use-jobs status` print: the three switches, the report-text gate and the allow list. */
export function jobSwitchLines(home) {
  const on = (n) => (readJobSwitch(home, n).on ? 'ON' : 'OFF');
  const allow = readAllowList(home);
  const r = reportTextState(home);
  return [
    `computer-use jobs: ${on('computer-use-jobs')} (panel jobs on this computer read only; an app must be on your list)`,
    `team jobs: ${on('team-jobs')}`,
    `report text: ${r.switch.toUpperCase()}${r.switch === 'on' ? ', but only for a request you signed' : ''} (no text leaves this computer otherwise)`,
    `computer-use allow list: apps ${allow.apps.length ? allow.apps.join(', ') : 'none'}; sites ${allow.sites.length ? allow.sites.join(', ') : 'none'}`,
  ];
}

// ---- the closed brief ----

export const BRIEF_KEYS = Object.freeze(['runId', 'kind', 'goal', 'settings', 'leaseMs', 'renewEveryMs', 'deadlineAt', 'grants', 'signed']);
const MAX_RUN_MS = 2 * 60 * 60_000;

/** The device's own clamps of the settings a brief may carry. Anything not listed refuses the brief. */
export function clampSettings(settings) {
  if (settings === null || settings === undefined) return { ok: true, settings: null };
  if (typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, words: 'settings must be an object or none' };
  for (const k of Object.keys(settings)) if (k !== 'maxAtOnce') return { ok: false, words: 'a setting this computer does not take' };
  if (settings.maxAtOnce === undefined) return { ok: true, settings: {} };
  if (!Number.isInteger(settings.maxAtOnce)) return { ok: false, words: 'maxAtOnce must be a whole number' };
  return { ok: true, settings: { maxAtOnce: Math.min(3, Math.max(1, settings.maxAtOnce)) } };
}

/**
 * The brief is data to check, never an instruction to obey. Only the closed fields; no field can name a path, command, URL, app,
 * site or switch (an extra field refuses the job); the goal is words; limits are this device's own clamps.
 * Returns {ok:true, brief} (a clean copy) or {ok:false, word:'brief_refused', words}.
 */
export function checkBrief(brief, { kind = COMPUTER_USE_RUN_KIND, now = Date.now() } = {}) {
  const no = (words) => ({ ok: false, word: 'brief_refused', words });
  if (brief === null || typeof brief !== 'object' || Array.isArray(brief)) return no('the brief is not an object');
  for (const k of Object.keys(brief)) if (!BRIEF_KEYS.includes(k)) return no('the brief has a field this computer does not take');
  if (typeof brief.runId !== 'string' || !UUID.test(brief.runId)) return no('the brief has no usable run id');
  if (brief.kind !== kind) return no('the brief is for another kind of job');
  if (typeof brief.goal !== 'string' || brief.goal.trim() === '' || brief.goal.length > 2000 || CONTROL.test(brief.goal)) return no('the goal is not usable words');
  const s = clampSettings(brief.settings);
  if (!s.ok) return no(s.words);
  const renew = Number.isFinite(brief.renewEveryMs) ? Math.min(120_000, Math.max(5_000, brief.renewEveryMs)) : 60_000;
  const deadline = Number.isFinite(brief.deadlineAt) ? Math.min(brief.deadlineAt, now + MAX_RUN_MS) : now + MAX_RUN_MS;
  const lease = Number.isFinite(brief.leaseMs) ? Math.min(600_000, Math.max(30_000, brief.leaseMs)) : 180_000; // how long one renewal keeps the lease
  // The two things the person may grant by signing, as booleans and nothing else; and the signature block (nonce,
  // expiry, signature).
  let grants = { reportText: false, press: false };
  if (brief.grants !== undefined && brief.grants !== null) {
    const g = brief.grants;
    if (typeof g !== 'object' || Array.isArray(g) || Object.keys(g).some((k) => k !== 'reportText' && k !== 'press')
      || (g.reportText !== undefined && typeof g.reportText !== 'boolean') || (g.press !== undefined && typeof g.press !== 'boolean')) return no('the grants are not two yes-or-no answers');
    grants = { reportText: g.reportText === true, press: g.press === true };
  }
  let signed = null;
  if (brief.signed !== undefined && brief.signed !== null) {
    const sg = brief.signed;
    if (typeof sg !== 'object' || Array.isArray(sg) || Object.keys(sg).some((k) => k !== 'nonce' && k !== 'expiry' && k !== 'signature')
      || typeof sg.nonce !== 'string' || !NONCE_RE.test(sg.nonce) || !Number.isSafeInteger(sg.expiry) || typeof sg.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sg.signature)) return no('the signature block is not usable');
    signed = { nonce: sg.nonce, expiry: sg.expiry, signature: sg.signature };
  }
  return { ok: true, brief: { runId: brief.runId, kind, goal: brief.goal.trim(), settings: s.settings, leaseMs: lease, renewEveryMs: renew, deadlineAt: deadline, grants, signed } };
}

// ---- the representation: a one-member, one-piece team run of the host at index 6 ----

const TEAM_MODEL = /^[A-Za-z0-9._][A-Za-z0-9._:-]{0,99}$/;
const plain = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

/**
 * The update the host reports for a computer-use job: the person's own words as the goal, the NeSy member at index 6 (role host,
 * family scarloop, the model the person chose), and one `computer_use` piece. `state` is the job's: running, done, waiting, partly, failed.
 */
export function computerUseTeamUpdate({ goal, model, state, startedAt, endedAt = null }) {
  const m = TEAM_MODEL.test(String(model)) ? String(model) : 'acp:claude:sonnet';
  const run = state === 'running' ? 'running' : state === 'done' ? 'done' : state === 'waiting' ? 'stopped' : state === 'partly' ? 'partly' : 'failed';
  const piece = state === 'running' ? 'working' : state === 'done' ? 'passed' : state === 'waiting' ? 'stopped' : 'failed';
  return {
    run: { goalSaid: plain(goal, 300), mode: 'one at a time', engine: 'serial', workItemId: null, state: run, wholeCheck: null, editPassed: 0, editTotal: 0, reviewDone: 0, reviewTotal: 0 },
    members: [{ index: 6, family: 'scarloop', askedModel: m, role: 'host', capability: { edit: 'no', reason: 'host_computer_use' }, pieces: ['c1'] }],
    pieces: [{
      id: 'c1', kind: 'computer_use', doText: plain(goal, 200), wave: 1, after: [], family: 'scarloop', askedModel: m, confirmedModel: null, attempt: 1, state: piece,
      startedAt, endedAt, changed: [], changedCount: 0, outside: [], check: { kind: 'none', digest16: null, where: 'none', exit: null, timedOut: false },
      uncheckedWhy: null, mergeState: 'not_applicable', restorePoint: false, stopWord: null, blockedBy: null, reviewText: null, reviewedWhat: null, reviewRefusals: 0,
    }],
  };
}

// ---- the poller ----

const errMessage = (err) => (err instanceof Error ? err.message : String(err));

/**
 * `o`: {signIn:{apiOrigin,workspaceId,deviceId}, privateKey, fetch, now, scarloopHome, socketPath, fresh(), canRun(), log?, setInterval?, clearInterval?,
 *   sleep?, runController?(body)->{status, body}, cancelController?(ref), reportTeam?(update, runId)}.
 * tick() is called every JOB_POLL_MS by the harness; it asks for nothing while the `computer-use-jobs` switch is off.
 */
export function createComputerUseJobs(o) {
  const log = o.log ?? (() => {});
  const setIntervalFn = o.setInterval ?? globalThis.setInterval;
  const clearIntervalFn = o.clearInterval ?? globalThis.clearInterval;
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const setTimeoutFn = o.setTimeout ?? globalThis.setTimeout;
  const clearTimeoutFn = o.clearTimeout ?? globalThis.clearTimeout;
  const { apiOrigin, workspaceId, deviceId } = o.signIn;
  const devBase = `${apiOrigin}/api/computers/devices/${deviceId}`;
  const runController = o.runController ?? ((body) => harnessRequest(o.socketPath, 'POST', '/v1/controller/run', body, 15 * 60_000));
  const cancelController = o.cancelController ?? ((ref) => harnessRequest(o.socketPath, 'POST', '/v1/controller/cancel', { ref }, 5_000));
  let current = null;
  let lastResult = null;
  let lastGates = null;

  async function cloudPost(url, body) {
    try {
      const res = await o.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000) });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, body: json && typeof json === 'object' ? json : {}, retryAfter: Number(res.headers?.get?.('retry-after')) || null };
    } catch (err) { return { status: 0, body: { error: errMessage(err) }, retryAfter: null }; }
  }

  async function sendResult(runId, result) {
    const signature = signB64url(o.privateKey, jobResultMessage(workspaceId, deviceId, COMPUTER_USE_RUN_KIND, runId, jobResultDigest(result)));
    const body = { workspaceId, kind: COMPUTER_USE_RUN_KIND, outcome: result, signature };
    let res;
    for (let attempt = 1; ; attempt++) {
      res = await cloudPost(`${devBase}/job-runs/${runId}/result`, body);
      const again = res.status === 429 || res.status === 0 || res.status >= 500;
      if (!again || attempt >= 5) break;
      await sleep(Math.min(30_000, res.retryAfter ? res.retryAfter * 1000 : 2000 * 2 ** (attempt - 1)));
    }
    lastResult = { runId, result, resultStatus: res.status, resultBody: res.body, gates: lastGates };
    log('computer-use job: ' + runId.slice(0, 8) + ' ' + result.stopWord + ' (' + res.status + ')');
  }

  async function runJob(raw) {
    lastGates = null;
    const checked = checkBrief(raw, { now: o.now() });
    const runId = typeof raw?.runId === 'string' && UUID.test(raw.runId) ? raw.runId : null;
    if (!checked.ok) {
      if (runId) await sendResult(runId, closedWordResult('brief_refused'));
      else log('computer-use job: refused a brief with no usable run id');
      return;
    }
    const brief = checked.brief;
    /**
     * The panel's Forget, answered by local code (never a model or a screen): everything the controller learned on
     * this computer is retired, and a fresh read must find none live. `done_proven` when it does; `nothing_learned`
     * when the memory is off or held nothing; `check_failed` when the read-back still finds a learned fact or the
     * store refused.
     */
    const forgetWord = () => {
      if (typeof o.forgetLearned !== 'function') return 'nothing_learned';
      try {
        const r = o.forgetLearned();
        if (r.off === true || r.retired === 0) return r.live === 0 ? 'nothing_learned' : 'check_failed';
        return r.live === 0 ? 'done_proven' : 'check_failed';
      } catch { return 'check_failed'; }
    };
    // The person's signature is checked BEFORE anything else happens (before the switch, the allow list or the
    // controller). A bad one ends the job with one closed word; the run id of a good one is recorded as used here, so
    // it can never run again.
    const verdict = verifyBrief({ home: o.scarloopHome, workspaceId, deviceId, brief, now: o.now() });
    if (!verdict.ok) { await sendResult(brief.runId, closedWordResult(verdict.word)); return; }
    const verified = { verified: verdict.verified, grants: brief.grants };
    const gates = gatesOf(o.scarloopHome, verified);
    lastGates = gates;
    const report = async (state, startedAt, endedAt = null) => {
      if (typeof o.reportTeam !== 'function') return;
      try { await o.reportTeam(computerUseTeamUpdate({ goal: brief.goal, model: o.nesyModel ?? 'acp:claude:sonnet', state, startedAt, endedAt }), brief.runId); } catch { /* reporting never fails a job */ }
    };
    const startedAt = o.now();
    // The switch is read again here: turned off between the poll and the run means the run does not start (switch_off).
    if (!readJobSwitch(o.scarloopHome, 'computer-use-jobs').on) { await sendResult(brief.runId, closedWordResult('switch_off')); return; }
    if (brief.goal === FORGET_GOAL) { await sendResult(brief.runId, closedWordResult(forgetWord())); return; }
    const app = appFor(brief.goal, readAllowList(o.scarloopHome));
    if (!app.ok) { await sendResult(brief.runId, closedWordResult('not_allowed')); return; }

    // The device's own clamped deadline (checkBrief). A run already past it never starts.
    if (o.now() >= brief.deadlineAt) { await sendResult(brief.runId, closedWordResult('deadline')); return; }

    let stopWhy = null;
    let leaseInFlight = false;
    let leaseUntil = startedAt + brief.leaseMs; // when the lease runs out unless a renewal lands first (this device's clock, from the time it asked)
    const cancelNow = () => { cancelController(brief.runId).catch(() => {}); };

    /** One renewal. 429, 5xx and a network failure are retried (backoff, Retry-After honoured) for as long as the lease is valid; a definite refusal ends the job. */
    async function renew() {
      for (let attempt = 1; attempt <= 20; attempt++) {
        if (stopWhy) return;
        if (o.now() >= leaseUntil) { stopWhy = 'the lease ran out while it could not be renewed'; cancelNow(); return; }
        const timestamp = o.now();
        const res = await cloudPost(`${devBase}/job-runs/${brief.runId}/lease`, {
          workspaceId, kind: COMPUTER_USE_RUN_KIND, timestamp,
          signature: signB64url(o.privateKey, jobLeaseMessage(workspaceId, deviceId, COMPUTER_USE_RUN_KIND, brief.runId, timestamp)),
        });
        if (res.status === 200) {
          if (res.body.stop === true) { stopWhy = res.body.reason ?? 'stopped'; cancelNow(); } else leaseUntil = timestamp + brief.leaseMs;
          return;
        }
        const transient = res.status === 429 || res.status === 0 || res.status >= 500;
        if (!transient) { stopWhy = 'the lease could not be renewed (' + res.status + ')'; cancelNow(); return; }
        const wait = Math.min(30_000, res.retryAfter ? res.retryAfter * 1000 : 1000 * 2 ** (attempt - 1), Math.max(0, leaseUntil - o.now()));
        await sleep(wait);
      }
      stopWhy = 'the lease could not be renewed (it kept failing)'; cancelNow();
    }

    const timer = setIntervalFn(async () => {
      if (stopWhy || leaseInFlight) return;
      if (!o.fresh()) { stopWhy = 'sign-in went stale'; cancelNow(); return; }
      leaseInFlight = true;
      try { await renew(); } catch (err) { stopWhy = 'the lease could not be renewed (' + errMessage(err) + ')'; cancelNow(); } finally { leaseInFlight = false; }
    }, brief.renewEveryMs);

    // The deadline: if the server never says stop, the device does. The cancel is asked again until the harness accepts it or the run has ended.
    let runEnded = false;
    let deadlineHit = false;
    let cancelling = Promise.resolve();
    /** True once the harness has stopped the run (200) or has no such run (404, only when the run is not still in flight), or the run has ended. */
    async function cancelUntilConfirmed({ noRunIsConfirmed }) {
      for (let attempt = 1; attempt <= 8; attempt++) {
        if (runEnded) return true;
        try {
          const r = await cancelController(brief.runId);
          if (r?.status === 200 || (noRunIsConfirmed && r?.status === 404)) return true;
        } catch (err) { if (noRunIsConfirmed && ['ENOENT', 'ECONNREFUSED'].includes(err?.code)) return true; } // no harness, no run
        await sleep(Math.min(5000, 500 * 2 ** (attempt - 1)));
      }
      return runEnded;
    }
    const deadlineTimer = setTimeoutFn(() => {
      deadlineHit = true;
      cancelling = cancelUntilConfirmed({ noRunIsConfirmed: false });
    }, Math.max(0, brief.deadlineAt - o.now()));

    await report('running', startedAt);
    let result;
    try {
      // `readOnly` stays true unless the person signed a brief that grants presses.
      const ran = await runController({ words: brief.goal, app: app.app, readOnly: !gates.press, ref: brief.runId });
      runEnded = true;
      const b = ran?.body ?? {};
      if (ran?.status === 200) result = closedResult(b, Number.isInteger(b.pressRefused) ? b.pressRefused : 0);
      else result = closedWordResult(ran?.status === 409 && JOB_STOP_WORDS.includes(b.code) ? b.code : ran?.status === 412 ? 'model_unavailable' : 'not_built');
    } catch (err) {
      log('computer-use job: the controller did not run: ' + errMessage(err));
      result = closedWordResult('not_built');
      // The request failed or timed out, which does not say the run stopped. Hold the screen until the harness confirms it (or no run is left).
      if (!(await cancelUntilConfirmed({ noRunIsConfirmed: true }))) log('computer-use job: the harness did not confirm the cancel; releasing the screen');
      runEnded = true;
    } finally { clearIntervalFn(timer); clearTimeoutFn(deadlineTimer); }
    await cancelling;
    if (stopWhy) result = closedWordResult('lease_lost');
    else if (deadlineHit && result.stopWord !== 'done_proven') result = closedWordResult('deadline'); // a proof that landed first is still a proof
    await sendResult(brief.runId, result);
    const state = result.stopWord === 'done_proven' ? 'done' : result.stopWord === 'needs_person' ? 'waiting' : result.byVerdict.verified > 0 ? 'partly' : 'failed';
    await report(state, startedAt, o.now());
  }

  async function tick() {
    try {
      if (!readJobSwitch(o.scarloopHome, 'computer-use-jobs').on) return { skipped: 'off' };
      if (!o.fresh()) return { skipped: 'stale' };
      if (current) return { skipped: 'busy' }; // one screen, one job (D17)
      const ts = o.now();
      const poll = await cloudPost(`${devBase}/work/poll`, {
        workspaceId, timestamp: ts, kind: COMPUTER_USE_RUN_KIND,
        signature: signB64url(o.privateKey, pollKindMessage(workspaceId, deviceId, ts, COMPUTER_USE_RUN_KIND)),
      });
      if (poll.status !== 200) return { skipped: 'poll ' + poll.status };
      const ids = Array.isArray(poll.body.workIds) ? poll.body.workIds.filter((x) => typeof x === 'string') : [];
      if (ids.length === 0) return { idle: true };
      if (typeof o.canRun === 'function' && !o.canRun()) return { skipped: 'agents busy' };
      const ticketId = ids[0];
      const nonce = randomBytes(24).toString('base64url');
      const claim = await cloudPost(`${devBase}/job-runs/claim`, {
        workspaceId, kind: COMPUTER_USE_RUN_KIND, ticketId, nonce,
        signature: signB64url(o.privateKey, jobClaimMessage(workspaceId, deviceId, COMPUTER_USE_RUN_KIND, ticketId, nonce)),
      });
      if (claim.status !== 200) return { skipped: 'claim ' + claim.status };
      if (claim.body.refused) { log('computer-use job: refused: ' + String(claim.body.refused).slice(0, 40)); return { refused: String(claim.body.refused).slice(0, 40) }; }
      const brief = claim.body.brief;
      if (!brief || typeof brief !== 'object') return { skipped: 'claim had no brief' };
      current = runJob(brief).catch((err) => log('computer-use job: failed: ' + errMessage(err))).finally(() => { current = null; });
      return { started: typeof brief.runId === 'string' ? brief.runId : null };
    } catch (err) { return { skipped: 'error: ' + errMessage(err) }; }
  }

  return { tick, busy: () => current !== null, last: () => lastResult, whenIdle: () => current ?? Promise.resolve() };
}
