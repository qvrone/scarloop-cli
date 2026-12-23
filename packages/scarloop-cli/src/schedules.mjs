// `/heartbeat <interval>` and `scarloop schedule <when> <task>`. No Prime Agent code is copied; only the idea (the
// harness re-enters a session on its own, periodically or at a time).
//
// The harness owns the schedules (<home>/data/schedules.json, 0600, written whole through a rename) and is the only
// process that writes them. Every change to a schedule (create, cancel, the advance before a fire) is a change like any
// other: a signed PENDING intent naming the rule local.schedule@1, the file written, the entry read back from disk, and a
// signed outcome that is VERIFIED only when what was read back is exactly what was meant. A fire that is refused (a stale
// sign-in, a busy session, a missed time, a missing folder) is one signed DENIED line with its reason. The run a fire
// starts is an ordinary session run: the model proposes, a rule decides every step, every change is read back and
// signed; its run id is kept in the schedule's history.
//
// Times always carry an explicit zone: a wall time without one is refused, never read in this computer's zone by
// accident; a wall time a clock change skips or repeats is refused rather than guessed. A fire is at most once: the
// schedule is advanced (and read back) before its run starts, so a crash never runs the same slot twice. A fire missed
// by more than MISS_GRACE_MS (the harness was stopped, the computer slept) is recorded as missed and not run late.
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from './audit.mjs';
import { replaceSync } from './job-files.mjs';

export const SCHEDULE_RULE = Object.freeze({ ruleId: 'local.schedule', ruleVersion: 1 });
/** How often the harness looks for a due schedule. */
export const SCHEDULE_TICK_MS = 15_000;
/** A fire later than this after its time is recorded as missed and not run (nobody asked for a run at that hour). */
export const MISS_GRACE_MS = 10 * 60_000;
export const MIN_EVERY_MS = 5 * 60_000;
export const MAX_EVERY_MS = 7 * 24 * 60 * 60_000;
/** A one-time schedule is at least a minute ahead and at most a year and a day. */
export const MIN_AHEAD_MS = 60_000;
export const MAX_AHEAD_MS = 366 * 24 * 60 * 60_000;
export const MAX_ACTIVE = 20;
export const MAX_TASK_CHARS = 2000;
/** Fires (runs and refusals) kept per schedule, newest last. */
export const MAX_HISTORY = 20;
/** Finished schedules (done, cancelled, missed) kept in the file, newest last. */
export const MAX_FINISHED = 50;
export const SCHEDULE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');
export const entryDigest = (entry) => sha256Hex(canonical(entry));

/** An IANA zone name, UTC, or a fixed offset (+05:30) that Intl knows; returns it (Z and utc as UTC) or null. */
export function zoneOf(text) {
  if (typeof text !== 'string' || !text || text.length > 64) return null;
  const z = text === 'Z' || /^utc$/i.test(text) ? 'UTC' : text;
  if (!/^(UTC|[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}|[+-]\d{2}:\d{2})$/.test(z)) return null;
  // The spelling the person used is kept (Intl would show Asia/Kolkata as Asia/Calcutta); Intl only checks it.
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch { return null; }
}

const PARTS = (zone) => new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
/** The wall clock of instant `ms` in `zone`: {y, mo, d, h, mi, s}. */
export function wallOf(ms, zone) {
  const p = Object.fromEntries(PARTS(zone).formatToParts(new Date(ms)).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return { y: p.year, mo: p.month, d: p.day, h: p.hour === 24 ? 0 : p.hour, mi: p.minute, s: p.second };
}
const pad = (n, w = 2) => String(n).padStart(w, '0');
/** "2026-11-14 09:00 Asia/Kolkata": the instant's wall time in its zone, the zone always named. */
export function formatIn(ms, zone) {
  const w = wallOf(ms, zone);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)} ${pad(w.h)}:${pad(w.mi)} ${zone}`;
}
/** "03:30 UTC" or "2026-11-15 03:30 UTC" (the date only when it differs from the zone's). */
export function utcOf(ms, zone) {
  const u = new Date(ms).toISOString();
  const sameDay = formatIn(ms, zone).slice(0, 10) === u.slice(0, 10);
  return (sameDay ? '' : u.slice(0, 10) + ' ') + u.slice(11, 16) + ' UTC';
}

/**
 * The instants at which `zone`'s clock shows this wall time: none (a clock change skips it), one, or two (a clock
 * change repeats it). Every offset the zone uses within a day either side is tried.
 */
export function instantsOf(f, zone) {
  const guess = Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s ?? 0);
  const offsets = new Set();
  for (const k of [-1, -0.5, 0, 0.5, 1]) {
    const at = guess + k * 86_400_000;
    const w = wallOf(at, zone);
    offsets.add(Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(at / 1000) * 1000);
  }
  const out = [];
  for (const o of offsets) {
    const t = guess - o;
    const w = wallOf(t, zone);
    if (w.y === f.y && w.mo === f.mo && w.d === f.d && w.h === f.h && w.mi === f.mi && w.s === (f.s ?? 0) && !out.includes(t)) out.push(t);
  }
  return out.sort((a, b) => a - b);
}

const UNIT = { m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, d: 86_400_000, day: 86_400_000, days: 86_400_000 };
/** "30m", "2h", "1d", "90 minutes" -> ms, or null. */
export function parseInterval(text) {
  const m = /^(\d{1,5})\s*([a-z]+)$/i.exec(String(text ?? '').trim());
  if (!m || !UNIT[m[2].toLowerCase()]) return null;
  return Number(m[1]) * UNIT[m[2].toLowerCase()];
}
/** "every 30 min", "every 2 h", "every 1 day". */
export function intervalText(ms) {
  if (ms % 86_400_000 === 0) return 'every ' + (ms / 86_400_000) + (ms === 86_400_000 ? ' day' : ' days');
  if (ms % 3_600_000 === 0) return 'every ' + (ms / 3_600_000) + ' h';
  return 'every ' + Math.round(ms / 60_000) + ' min';
}

const ZONE_HINT = 'name the time zone, e.g. "2026-11-14 09:00 Asia/Kolkata", "2026-11-14T03:30Z" or "in 2h"';
/**
 * When a one-time schedule fires. Accepted: "in 90m" / "in 2 hours" (from now; shown in `localZone`, named);
 * "YYYY-MM-DD HH:MM[:SS] <zone>" (an IANA zone, UTC or +05:30); ISO with Z or an offset ("2026-11-14T09:00+05:30").
 * A wall time without a zone is refused. Returns {ok, atMs, zone} or {ok: false, error}.
 */
export function parseWhen(text, { localZone = 'UTC' } = {}) {
  const t = String(text ?? '').trim();
  const rel = /^in\s+(.+)$/i.exec(t);
  if (rel) {
    const ms = parseInterval(rel[1]);
    if (ms === null) return { ok: false, error: '"in" takes a number and a unit: in 30m, in 2h, in 1d' };
    return { ok: true, relativeMs: ms, zone: zoneOf(localZone) ?? 'UTC' };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:(Z|[+-]\d{2}:?\d{2})|\s+(\S+))?$/.exec(t);
  if (!m) return { ok: false, error: 'not a time: ' + ZONE_HINT };
  const f = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4]), mi: Number(m[5]), s: Number(m[6] ?? 0) };
  const rawZone = m[7] ?? m[8];
  if (!rawZone) return { ok: false, error: 'a time without a zone is never guessed: ' + ZONE_HINT };
  const zone = zoneOf(/^[+-]\d{4}$/.test(rawZone) ? rawZone.slice(0, 3) + ':' + rawZone.slice(3) : rawZone);
  if (!zone) return { ok: false, error: 'unknown time zone ' + JSON.stringify(rawZone.slice(0, 40)) + ': use an IANA name (Asia/Kolkata, Europe/London), UTC or an offset (+05:30)' };
  // A date that does not exist (2026-02-30) round-trips to another day and is refused.
  const probe = new Date(Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s));
  if (f.mo < 1 || f.mo > 12 || f.h > 23 || f.mi > 59 || f.s > 59 || probe.getUTCDate() !== f.d || probe.getUTCMonth() !== f.mo - 1) return { ok: false, error: 'not a real date and time: ' + t.slice(0, 40) };
  const at = instantsOf(f, zone);
  if (at.length === 0) return { ok: false, error: 'that time does not happen in ' + zone + ' (the clocks skip it); pick another' };
  if (at.length > 1) {
    const offs = at.map((x) => { const m = Math.round((Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s) - x) / 60_000); return (m < 0 ? '-' : '+') + pad(Math.floor(Math.abs(m) / 60)) + ':' + pad(Math.abs(m) % 60); });
    return { ok: false, error: 'that time happens twice in ' + zone + ' (the clocks go back); give its offset: ' + offs.map((o) => t.slice(0, 16).replace(' ', 'T') + o).join(' or ') };
  }
  return { ok: true, atMs: at[0], zone };
}

/**
 * `scarloop schedule <when...> <task...>` with the time unquoted: the longest leading words that read as a time are the
 * time, the rest the task. Returns {when, task} or null.
 */
export function splitWhen(words, opts) {
  for (let k = Math.min(4, words.length - 1); k >= 1; k--) {
    const when = words.slice(0, k).join(' ');
    if (parseWhen(when, opts).ok) return { when, task: words.slice(k).join(' ') };
  }
  return null;
}

/** The next slot of a repeating schedule strictly after `now` (slots are anchor + k * every), and how many were skipped. */
export function nextSlot(anchorMs, everyMs, now) {
  if (now < anchorMs) return { at: anchorMs, skipped: 0 };
  const k = Math.floor((now - anchorMs) / everyMs) + 1;
  return { at: anchorMs + k * everyMs, skipped: k };
}

/**
 * The schedules file. load() throws ScheduleFileDamaged when the file is not a schedules file: a damaged file is never
 * read as "no schedules" (they would silently never fire) and never overwritten.
 */
export class ScheduleFileDamaged extends Error {}
/** A compare-and-set write found the stored entry is no longer the one the tick read (cancelled, advanced, gone). */
export class StaleEntry extends Error {}
export function scheduleStore(scarloopHome) {
  const dir = join(scarloopHome, 'data');
  const file = join(dir, 'schedules.json');
  const load = () => {
    if (!existsSync(file)) return [];
    let o;
    try { o = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new ScheduleFileDamaged('the schedules file is damaged (' + file + '); nothing fires until it is fixed or moved away'); }
    if (!o || o.v !== 1 || !Array.isArray(o.schedules)) throw new ScheduleFileDamaged('the schedules file is not one this version reads (' + file + ')');
    return o.schedules;
  };
  return {
    file,
    load,
    save(list) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const finished = list.filter((x) => x.state !== 'active');
      const keep = new Set([...list.filter((x) => x.state === 'active'), ...finished.slice(-MAX_FINISHED)]);
      // E4: temp file, fsync it, rename it, fsync the folder (job-files.mjs L2). A crash never leaves a torn file.
      replaceSync(file, JSON.stringify({ v: 1, schedules: list.filter((x) => keep.has(x)) }) + '\n', 0o600, file + '.' + process.pid + '.tmp');
    },
    /** The entry as it is on disk now (a fresh read), or null. */
    readBack(id) {
      try { return load().find((x) => x.id === id) ?? null; } catch { return null; }
    },
  };
}

/** What a client sees of one schedule: times as instants (UTC) and as wall times in the schedule's own zone, named. */
export function scheduleView(x) {
  const nextAt = x.state === 'active' ? x.nextAt : null;
  return {
    id: x.id, kind: x.kind, state: x.state, task: x.task, followsGoal: x.followsGoal === true, sessionId: x.sessionId, project: x.project ?? null, zone: x.zone,
    ...(x.job ? { job: x.job } : {}),
    everyMs: x.everyMs ?? null, every: x.everyMs ? intervalText(x.everyMs) : null,
    nextAt: nextAt === null ? null : new Date(nextAt).toISOString(), nextLocal: nextAt === null ? null : formatIn(nextAt, x.zone), nextUtc: nextAt === null ? null : utcOf(nextAt, x.zone),
    createdAt: new Date(x.createdAt).toISOString(), endedReason: x.endedReason ?? null,
    runs: (x.runs ?? []).slice(-5).map((r) => ({ ...r, slotAt: new Date(r.slotAt).toISOString(), slotLocal: formatIn(r.slotAt, x.zone) })),
  };
}

const clean = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
/** The proof line of a schedule change: the rule that allowed it and whether its read-back confirmed it. */
export function proofLine(p) {
  if (!p) return '';
  return 'allowed by ' + clean(p.ruleId) + '@' + clean(p.ruleVersion) + ' · ' + (p.state === 'VERIFIED' ? 'read back confirmed' : 'read back NOT confirmed (' + clean(p.state) + (p.reason ? ': ' + clean(p.reason) : '') + ')');
}
/** One schedule in a list: state, id, when (its own zone, named, and UTC), the session, the task, the last fire. */
export function scheduleLines(v) {
  const when = v.kind === 'every' ? v.every + (v.nextLocal ? ', next ' + v.nextLocal + ' (' + v.nextUtc + ')' : '') : v.nextLocal ? 'at ' + v.nextLocal + ' (' + v.nextUtc + ')' : 'once';
  const head = clean(v.state).padEnd(9) + ' ' + clean(v.id).slice(0, 8) + '  ' + (v.job ? 'job       ' : v.kind === 'every' ? 'heartbeat ' : 'schedule  ') + clean(when);
  const task = v.job ? '          job ' + clean(v.job.specHash).slice(0, 8) + '  ' + clean(v.task).slice(0, 80)
    : '          session ' + clean(v.sessionId).slice(0, 8) + '  ' + (v.followsGoal ? '(follows the session goal)' : clean(v.task).slice(0, 80));
  const last = (v.runs ?? []).at(-1);
  const lastLine = last ? '          last: ' + clean(last.slotLocal) + ' ' + clean(last.state) + (last.runId ? ' run ' + clean(last.runId).slice(0, 8) : '') + (last.reason ? ' (' + clean(last.reason).slice(0, 100) + ')' : '') : null;
  const ended = v.state !== 'active' && v.endedReason ? '          ' + clean(v.endedReason).slice(0, 120) : null;
  return [head, task, ...(lastLine ? [lastLine] : []), ...(ended ? [ended] : [])];
}

/** The prompt a fire sends: why the run started (in the harness's words), then the person's task or the session goal. */
export function firePrompt(x, slotAt, objective) {
  const why = x.kind === 'every'
    ? `Heartbeat (${intervalText(x.everyMs)}; this one is for ${formatIn(slotAt, x.zone)}): nobody is watching this run; a rule still decides every step.`
    : `Scheduled task (set for ${formatIn(slotAt, x.zone)}): nobody is watching this run; a rule still decides every step.`;
  const goal = objective ? 'The objective of this session (I set it with /goal; it stays open until it is done):\n' + objective + '\n\n' : '';
  const task = x.followsGoal ? 'Check on the objective above and continue it. If nothing needs doing now, say so and change nothing.' : x.task;
  return goal + why + '\n\nNow: ' + task;
}

/**
 * The schedule logic, with the harness's parts injected so it can be tested on a fake clock:
 *   store: scheduleStore; now(): ms
 *   change(tool, args, apply): writes a signed intent, runs apply() (which saves the file and returns the id it
 *     changed), reads that entry back, and writes the signed outcome; returns {state, ruleId, ruleVersion,
 *   readbackDigest, reason} refuse(tool, args, reason): one signed DENIED line precheck(x, slotAt): null when it may
 *   fire now, else the reason it may not (sign-in, busy session, folder, goal) start(x, slotAt): starts the run (not
 *   awaited), resolves {runId, state} when it ends claim(x, slotAt): F3, for an entry with `job`: inside the fire's
 *   apply, before the entry advances; makes the run folder (the
 *     exclusive claim of (job, slot)) or throws; resolves {claimed: false} when the folder already exists (advance only, do not start)
 *   auditOk(): false once the audit failed (nothing is written or fired then)
 *   uuid(): ids
 */
export function createScheduler({ store, now, change, refuse, precheck, start, claim = null, auditOk = () => true, uuid = randomUUID }) {
  const firing = new Set();
  // E3: a job's refusal is transient and is signed once per (slot, reason), not once per tick.
  const refused = new Map();
  let damaged = null;
  const list = () => {
    try { const l = store.load(); damaged = null; return l; } catch (error) { damaged = error.message; throw error; }
  };
  const mutate = (fn) => { const l = list(); const id = fn(l); store.save(l); return id; };
  const append = (id, rec) => {
    try { mutate((l) => { const x = l.find((y) => y.id === id); if (x) x.runs = [...(x.runs ?? []), rec].slice(-MAX_HISTORY); return id; }); } catch { /* history is bookkeeping; the audit line is the record */ }
  };

  return {
    damaged: () => damaged,
    list() {
      return list().map(scheduleView);
    },
    /**
     * input: {kind: 'once', when, task, sessionId, project, zone} | {kind: 'every', every, task|null, sessionId, project, zone}
     * (already shaped by the route). Returns {status, body}.
     */
    async create(input) {
      const t = now();
      let entry;
      const zone = zoneOf(input.zone ?? 'UTC') ?? 'UTC';
      const task = typeof input.task === 'string' ? input.task.trim() : '';
      if (task.length > MAX_TASK_CHARS) return { status: 400, body: { error: 'a task is at most ' + MAX_TASK_CHARS + ' characters' } };
      if (input.kind === 'once') {
        if (!task) return { status: 400, body: { error: 'a schedule needs a task: scarloop schedule <when> <task>' } };
        const w = parseWhen(input.when, { localZone: zone });
        if (!w.ok) return { status: 400, body: { error: w.error } };
        const at = w.relativeMs !== undefined ? t + w.relativeMs : w.atMs;
        // A job's time may be inside the grace behind now (it fires at once); only an older time is "passed".
        if (input.job ? at < t - MISS_GRACE_MS : at - t < MIN_AHEAD_MS) return { status: 400, body: { error: at <= t ? 'that time has passed (' + formatIn(at, w.zone) + ')' : 'at least a minute from now' } };
        if (at - t > MAX_AHEAD_MS) return { status: 400, body: { error: 'at most a year ahead' } };
        entry = { id: input.id ?? uuid(), kind: 'once', state: 'active', task, followsGoal: false, sessionId: input.sessionId ?? null, project: input.project ?? null, zone: w.zone, nextAt: at, createdAt: t, runs: [], ...(input.job ? { job: input.job } : {}) };
      } else if (input.kind === 'every') {
        const every = parseInterval(input.every);
        if (every === null) return { status: 400, body: { error: 'an interval is a number and a unit: 30m, 2h, 1d' } };
        if (every < MIN_EVERY_MS || every > MAX_EVERY_MS) return { status: 400, body: { error: 'a heartbeat is from every 5 min to every 7 days' } };
        if (input.job && !task) return { status: 400, body: { error: 'a job needs a task' } };
        entry = { id: input.id ?? uuid(), kind: 'every', state: 'active', task: task || null, followsGoal: !task, sessionId: input.sessionId ?? null, project: input.project ?? null, zone, everyMs: every, anchorAt: t, nextAt: t + every, createdAt: t, runs: [], ...(input.job ? { job: input.job } : {}) };
      } else return { status: 400, body: { error: 'kind must be once or every' } };
      let current;
      try { current = list(); } catch (error) { return { status: 503, body: { error: error.message } }; }
      if (current.filter((x) => x.state === 'active').length >= MAX_ACTIVE) return { status: 409, body: { error: 'at most ' + MAX_ACTIVE + ' active schedules: scarloop schedule cancel <id> ends one' } };
      if (entry.kind === 'every' && !input.job && current.some((x) => x.state === 'active' && x.kind === 'every' && x.sessionId === entry.sessionId)) return { status: 409, body: { error: 'this session already has a heartbeat: /heartbeat off first' } };
      const proof = await change('schedule.create', { id: entry.id, kind: entry.kind, task: entry.task, sessionId: entry.sessionId, project: entry.project, zone: entry.zone, nextAt: entry.nextAt, everyMs: entry.everyMs ?? null, ...(entry.job ? { job: entry.job } : {}) },
        () => mutate((l) => { l.push(entry); return entry.id; }), entry);
      return { status: proof.state === 'VERIFIED' ? 200 : 500, body: { schedule: scheduleView(store.readBack(entry.id) ?? entry), proof } };
    },
    /** Cancels future fires (a run already going keeps going: Esc or attach stops it). `match` is an id or its first 4+ characters. */
    async cancel(match, { sessionId = null, kind = null } = {}) {
      let current;
      try { current = list(); } catch (error) { return { status: 503, body: { error: error.message } }; }
      const hits = current.filter((x) => (match ? x.id.startsWith(match) : true) && (sessionId ? x.sessionId === sessionId : true) && (kind ? x.kind === kind : true) && (match || x.state === 'active'));
      if (hits.length === 0) return { status: 404, body: { error: 'no schedule ' + (match ?? 'here') + ' (scarloop schedule list shows them)' } };
      if (hits.length > 1) return { status: 400, body: { error: (match ?? 'that') + ' matches ' + hits.length + ' schedules; give more characters' } };
      const x = hits[0];
      if (x.state !== 'active') return { status: 409, body: { error: 'schedule ' + x.id.slice(0, 8) + ' is already ' + x.state } };
      // E2: the entry is re-read INSIDE apply, so a run appended to its history since this snapshot is not dropped; `after` is
      // changed in place so the read-back compares with what was really written.
      const after = { ...x, state: 'cancelled', endedReason: 'cancelled by you', endedAt: now() };
      const proof = await change('schedule.cancel', { id: x.id }, () => mutate((l) => {
        const i = l.findIndex((y) => y.id === x.id);
        if (i < 0 || l[i].state !== 'active') throw new StaleEntry('the schedule changed while it was being cancelled');
        for (const k of Object.keys(after)) delete after[k];
        Object.assign(after, { ...l[i], state: 'cancelled', endedReason: 'cancelled by you', endedAt: now() });
        l[i] = { ...after };
        return x.id;
      }), after);
      return { status: proof.state === 'VERIFIED' ? 200 : 500, body: { schedule: scheduleView(store.readBack(x.id) ?? after), proof, running: firing.has(x.id) } };
    },
    /** One look at the clock: every due schedule fires once, is refused with its reason, or is recorded as missed. */
    async tick() {
      if (!auditOk()) return [];
      let current;
      try { current = list(); } catch { return []; }
      const t = now();
      const out = [];
      // A job may be due while its previous run is still going: its precheck refuses that (transient), so it is not skipped here.
      for (const x of current.filter((y) => y.state === 'active' && y.nextAt <= t && (y.job || !firing.has(y.id)))) {
        const slotAt = x.nextAt;
        const args = { id: x.id, slotAt, task: x.task, sessionId: x.sessionId, project: x.project };
        // What the file becomes after this slot: a one-time schedule ends; a heartbeat moves to its next slot after now.
        const advanced = (state, extra = {}) => (x.kind === 'once' ? { ...x, state, ...extra, endedAt: t } : { ...x, nextAt: nextSlot(x.anchorAt, x.everyMs, t).at });
        // E2: every write of the advanced entry is compare-and-set. It re-reads the file and refuses unless the stored
        // entry is still active with nextAt === slotAt, so a cancel (or another tick's advance) that landed while this
        // tick waited in the queue is never overwritten from this tick's stale snapshot.
        const write = (next) => mutate((l) => {
          const i = l.findIndex((y) => y.id === x.id);
          if (i < 0 || l[i].state !== 'active' || l[i].nextAt !== slotAt) throw new StaleEntry('the schedule is no longer due for this slot (cancelled, advanced or gone)');
          l[i] = next;
          return x.id;
        });
        if (t - slotAt > MISS_GRACE_MS) {
          const missed = x.kind === 'once' ? 1 : Math.floor((t - slotAt) / x.everyMs) + 1;
          const reason = 'missed: Scarloop was not running at ' + formatIn(slotAt, x.zone) + (missed > 1 ? ' (and ' + (missed - 1) + ' later beats)' : '') + '; not run late';
          await refuse('schedule.fire', args, reason);
          refused.delete(x.id);
          let stale = false;
          try { write(advanced('missed', { endedReason: reason })); } catch (e) { stale = e instanceof StaleEntry; /* otherwise the DENIED line is the record */ }
          if (stale) continue;
          append(x.id, { slotAt, state: 'MISSED', reason });
          out.push({ id: x.id, state: 'MISSED', reason });
          continue;
        }
        const why = precheck(x, slotAt);
        if (why !== null) {
          if (x.job) {
            // E3: a refusal of a job is transient. Nothing advances and a `once` is not ended: it fires when the refusal clears inside
            // the grace, or becomes MISSED when the grace ends. One DENIED line per (slot, reason).
            const seen = refused.get(x.id);
            const mine = seen && seen.slotAt === slotAt ? seen : { slotAt, reasons: new Set() };
            refused.set(x.id, mine);
            if (!mine.reasons.has(why.reason)) {
              mine.reasons.add(why.reason);
              await refuse('schedule.fire', args, why.reason);
              out.push({ id: x.id, state: 'REFUSED', reason: why.reason });
            }
            continue;
          }
          await refuse('schedule.fire', args, why.reason);
          // A heartbeat whose goal is done (or gone) ends; any other refusal waits for the next slot.
          const ends = x.kind === 'once' || why.ends === true;
          let stale = false;
          try { write(ends ? (x.kind === 'once' ? advanced('skipped', { endedReason: why.reason }) : { ...x, state: 'ended', endedReason: why.reason, endedAt: t }) : advanced('active')); } catch (e) { stale = e instanceof StaleEntry; /* otherwise the DENIED line is the record */ }
          if (stale) continue;
          append(x.id, { slotAt, state: 'SKIPPED', reason: why.reason });
          out.push({ id: x.id, state: 'SKIPPED', reason: why.reason });
          continue;
        }
        // At most once: the schedule moves on (signed, read back) before its run starts. A job's apply first makes the run folder (F3).
        const next = advanced('done');
        let claimed = true;
        const apply = x.job && claim
          ? async () => {
            // F3: the exclusive claim of (job, slot) first, then the compare-and-set advance of the entry, so a failed mkdir leaves the entry
            // unadvanced and a failed advance cannot leave an advanced entry with no folder.
            const c = await claim(x, slotAt, 'mkdir');
            claimed = c?.claimed !== false;
            await claim(x, slotAt, 'cas:before');
            const id = write(next);
            await claim(x, slotAt, 'cas:after');
            return id;
          }
          : () => write(next);
        const proof = await change('schedule.fire', args, apply, next, x.job && claim ? { claim: true } : undefined);
        if (proof.state !== 'VERIFIED') { out.push({ id: x.id, state: proof.state, reason: proof.reason }); continue; }
        refused.delete(x.id);
        if (x.job && !claimed) { out.push({ id: x.id, state: 'CLAIMED' }); continue; }
        firing.add(x.id);
        const run = Promise.resolve().then(() => start(x, slotAt)).then(
          (r) => { append(x.id, { slotAt, state: r?.state ?? 'UNKNOWN', runId: r?.runId ?? null, firedAt: t }); return r; },
          (e) => { append(x.id, { slotAt, state: 'FAILED', reason: String(e?.message ?? e).slice(0, 160), firedAt: t }); return { state: 'FAILED' }; },
        ).finally(() => firing.delete(x.id));
        out.push({ id: x.id, state: 'FIRED', run });
      }
      return out;
    },
  };
}
