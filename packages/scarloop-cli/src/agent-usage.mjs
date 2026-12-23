// The agent router's limited-until marks and its usage estimates: <router home>/families.json (written atomically,
// mode 0600, under the router lock), `unlimit` (clears a mark and appends an `unlimit` ledger line), the usage report
// of `scarloop agents usage` (every number an estimate, the token column a lower bound), and the zone helpers the
// reset-time parser uses. Node built-ins only. Time and zone are injected; the machine zone is never read. No network,
// no model.
import fs from 'node:fs';
import path from 'node:path';
import { appendLedger, takeLock } from './agent-ledger.mjs';

export const FAMILIES_FILE = 'families.json';
export const DEFAULT_LIMIT_HOURS = 5;
export const TOKEN_CHARS = 4; // the rule of thumb of (h): tokens_est = ceil(chars / 4), not measured
export const WINDOW_HOURS = 5;
export const TOKEN_LABEL = '(estimate, a lower bound)';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const HOUR_MS = 3600000;

// ---------------------------------------------------------------- zone helpers (explicit IANA zone, never the machine's)

/** The wall-clock parts of the instant t (ms) in the IANA zone. */
export function wallParts(t, zone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const out = {};
  for (const p of fmt.formatToParts(new Date(t))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  if (out.hour === 24) out.hour = 0;
  return { year: out.year, month: out.month, day: out.day, hour: out.hour, minute: out.minute, second: out.second };
}

// The zone's offset (ms) at the instant t: wall time read as UTC minus t.
function offsetAt(t, zone) {
  const w = wallParts(t, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(t / 1000) * 1000;
}

/** The instant (ms) of a wall-clock time in the zone. Day overflow (day + 1) is allowed. */
export function instantOfWall({ year, month, day, hour, minute }, zone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let t = guess - offsetAt(guess, zone);
  const again = guess - offsetAt(t, zone);
  if (again !== t) t = again;
  return t;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** HH:MM (24-hour, two digits) of an ISO instant in the zone. */
export function clockIn(iso, zone) {
  const w = wallParts(Date.parse(iso), zone);
  return `${pad2(w.hour)}:${pad2(w.minute)}`;
}

/** YYYY-MM-DD of an instant (ms) in the zone. */
function dayIn(t, zone) {
  const w = wallParts(t, zone);
  return `${w.year}-${pad2(w.month)}-${pad2(w.day)}`;
}

// ---------------------------------------------------------------- marks

function marksFile(home) {
  return path.join(home, FAMILIES_FILE);
}

function readFamiliesFile(home) {
  let text;
  try {
    text = fs.readFileSync(marksFile(home), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { v: 1, limited: {} };
    throw err;
  }
  const parsed = JSON.parse(text);
  const limited = parsed && typeof parsed.limited === 'object' && parsed.limited && !Array.isArray(parsed.limited) ? parsed.limited : {};
  return { v: 1, limited: { ...limited } };
}

function writeFamiliesFile(home, data) {
  const file = marksFile(home);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: FILE_MODE });
  fs.chmodSync(tmp, FILE_MODE);
  fs.renameSync(tmp, file);
}

/** Marks one family limited until an ISO time with a zone; other families are kept. */
export async function markLimited(home, family, until, source) {
  if (typeof until !== 'string' || Number.isNaN(Date.parse(until))) throw new Error('markLimited needs an ISO time');
  fs.mkdirSync(home, { recursive: true, mode: DIR_MODE });
  const release = await takeLock(home);
  try {
    const data = readFamiliesFile(home);
    data.limited[family] = { until: new Date(Date.parse(until)).toISOString(), source };
    writeFamiliesFile(home, data);
  } finally {
    release();
  }
}

/** The marks still in force at now() (now is a function returning a Date). A missing file gives {}. */
export function readMarks(home, now) {
  const nowMs = now().getTime();
  const out = {};
  for (const [family, m] of Object.entries(readFamiliesFile(home).limited)) {
    if (!m || typeof m.until !== 'string') continue;
    if (Date.parse(m.until) > nowMs) out[family] = { until: m.until, source: m.source };
  }
  return out;
}

/** Clears one family's mark and appends {kind: 'unlimit', family} to the ledger. */
export async function unlimit(home, family, now) {
  fs.mkdirSync(home, { recursive: true, mode: DIR_MODE });
  const release = await takeLock(home);
  try {
    const data = readFamiliesFile(home);
    if (Object.hasOwn(data.limited, family)) {
      delete data.limited[family];
      writeFamiliesFile(home, data);
    }
  } finally {
    release();
  }
  // the lock is not re-entrant: the ledger append takes it again by itself
  await appendLedger(home, { kind: 'unlimit', family }, { now });
}

// ---------------------------------------------------------------- the usage report (pure)

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** tokens_est of one ledger line: ceil((sent + received) / 4). */
export function tokensOf(line) {
  return Math.ceil((num(line.sent) + num(line.received)) / TOKEN_CHARS);
}

function emptyCell() {
  return { runs: 0, minutes: 0, chars: 0, tokens: 0 };
}

function addTo(cell, line) {
  cell.runs += 1;
  cell.minutes += num(line.minutes);
  cell.chars += num(line.sent) + num(line.received);
  cell.tokens += tokensOf(line);
}

function cellText(c) {
  return `${c.runs} ${c.runs === 1 ? 'run' : 'runs'}, ${c.minutes} min, ${c.chars} characters, about ${c.tokens} tokens (estimate, a lower bound)`;
}

/** The text of `scarloop agents usage`. lines: ledger lines; marks: {family: {until, source}}; now a Date; zone IANA. */
export function usageReport(ledgerLines, marks, { now, zone }) {
  const nowMs = now.getTime();
  const today = dayIn(nowMs, zone);
  const rows = new Map();
  const families = new Set();
  for (const line of Array.isArray(ledgerLines) ? ledgerLines : []) {
    if (!line || typeof line !== 'object') continue;
    if (typeof line.family === 'string') families.add(line.family);
    if (line.kind !== undefined || line.started !== true) continue;
    if (typeof line.family !== 'string') continue;
    const model = typeof line.model === 'string' ? line.model : '';
    const key = `${line.family}\u0000${model}`;
    if (!rows.has(key)) rows.set(key, { family: line.family, model, recent: emptyCell(), today: emptyCell() });
    const row = rows.get(key);
    const at = typeof line.at === 'string' ? Date.parse(line.at) : NaN;
    if (Number.isNaN(at)) continue;
    if (at <= nowMs && at > nowMs - WINDOW_HOURS * HOUR_MS) addTo(row.recent, line);
    if (dayIn(at, zone) === today) addTo(row.today, line);
  }
  const live = {};
  for (const [family, m] of Object.entries(marks ?? {})) {
    families.add(family);
    if (m && typeof m.until === 'string' && Date.parse(m.until) > nowMs) live[family] = m;
  }
  const sorted = [...rows.values()].sort((a, b) => (a.family === b.family ? (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) : (a.family < b.family ? -1 : 1)));
  const famWidth = Math.max(6, ...sorted.map((r) => r.family.length)) + 2;
  const modelWidth = Math.max(5, ...sorted.map((r) => r.model.length)) + 2;
  const out = [];
  out.push(`${'family'.padEnd(famWidth)}${'model'.padEnd(modelWidth)}last 5 h  |  today (${zone}); every number is an estimate, a lower bound`);
  for (const r of sorted) {
    out.push(`${r.family.padEnd(famWidth)}${r.model.padEnd(modelWidth)}${cellText(r.recent)}  |  ${cellText(r.today)}`);
  }
  if (sorted.length === 0) out.push('no runs in the ledger yet');
  const limitParts = [...families].sort().map((f) => (live[f]
    ? `${f} limited until ${clockIn(live[f].until, zone)} (${live[f].source})`
    : `${f} ok`));
  out.push(`limits: ${limitParts.length ? limitParts.join('; ') : 'none marked'}`);
  return out.join('\n');
}
