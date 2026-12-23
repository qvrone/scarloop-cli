// The small shared vocabulary of the baseline, the tap records and the shadow counter. Pure: no I/O but the JSONL
// reader.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** The closed rung names of controller_rungs@1 (section 3.2). C6 is "ask the model", C7 "stop". */
export const RUNGS = Object.freeze(['C0', 'C1', 'C2', 'C3', 'C4', 'C5']);
/** The closed trigger names of lm_trigger@1 (section 3.3). */
export const TRIGGERS = Object.freeze(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']);

/** The go/no-go of row S0 (DESIGN, set before any run, never tuned): at least 50 acting steps, at least 30 percent. */
export const GO_NO_GO = Object.freeze({ minActingSteps: 50, minShare: 0.30 });

const BIDI = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** A name as the rungs compare it: NFKC, no bidi marks, lower case, one space between words, no trailing dot. */
export function nameKey(value) {
  if (value === null || value === undefined) return '';
  return String(value).normalize('NFKC').replace(BIDI, '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/\.$/, '');
}

/** The closed verbs of a plan or an action; the recorded verbs of the two paths map onto them. */
export function canonicalVerb(verb) {
  const v = String(verb ?? '').toLowerCase();
  if (v === 'click' || v === 'press' || v === 'check' || v === 'uncheck' || v === 'select') return 'press';
  if (v === 'follow' || v === 'navigate') return 'follow';
  if (v === 'type' || v === 'open' || v === 'scroll' || v === 'read' || v === 'menu') return v;
  return v;
}

/** The path part of an address (no origin, no query, no fragment), so a link and a navigation compare equal. */
export function hrefPath(href) {
  if (typeof href !== 'string' || href === '') return null;
  try {
    const u = new URL(href, 'https://placeholder.invalid');
    return u.pathname;
  } catch { return null; }
}

/** Two actions are the same action when verb, role and name agree (and the link path, when both carry one). */
export function sameAction(a, b) {
  if (!a || !b) return false;
  if (canonicalVerb(a.verb) !== canonicalVerb(b.verb)) return false;
  if (nameKey(a.role) !== nameKey(b.role)) return false;
  if (nameKey(a.name) !== nameKey(b.name)) return false;
  const pa = hrefPath(a.href);
  const pb = hrefPath(b.href);
  if (pa !== null && pb !== null && pa !== pb) return false;
  return true;
}

/** What only the person may do: the stand-in of checkPersonOnly for the replay counter. */
const PERSON_ONLY = /(password|passcode|secure|one[- ]?time|otp|verification code|2fa|captcha|api key|secret|payment|card number|cvv|credit card|consent|i agree|terms of service|accept terms|sign in|log in)/i;
export function isPersonOnly(role, name) {
  return PERSON_ONLY.test(`${role ?? ''} ${name ?? ''}`);
}

export const VERDICTS = Object.freeze(['verified', 'outcome_unknown', 'differs', 'refused', 'not_delivered']);

/** Why a record is not usable, or null. A bad record is a harness fault, never a model failure. */
export function problemWithStep(s) {
  if (!s || typeof s !== 'object') return 'not an object';
  if (s.kind !== 'step') return 'kind is not step';
  if (s.surface !== 'desktop' && s.surface !== 'browser') return 'surface';
  for (const k of ['task', 'stateKey']) if (typeof s[k] !== 'string' || s[k] === '') return `${k} missing`;
  for (const k of ['run', 'step']) if (!Number.isInteger(s[k]) || s[k] < 0) return `${k} not a non-negative integer`;
  if (!Array.isArray(s.elements)) return 'elements missing';
  if (!VERDICTS.includes(s.verdict)) return 'verdict not in the closed list';
  if (typeof s.needsPerson !== 'boolean') return 'needsPerson missing';
  if (!s.action || typeof s.action.verb !== 'string' || typeof s.action.role !== 'string') return 'action missing';
  return null;
}

export function problemWithRun(r) {
  if (!r || typeof r !== 'object' || r.kind !== 'run') return 'not a run record';
  if (typeof r.task !== 'string' || !Number.isInteger(r.run)) return 'task or run missing';
  if (!r.claim || !['done', 'not_done'].includes(r.claim.said) || !['done', 'not_done', 'unread'].includes(r.claim.truth)) return 'claim missing';
  if (!Number.isInteger(r.modelCalls) || r.modelCalls < 0) return 'modelCalls missing';
  return null;
}

/** Reads tap records. Blank lines are skipped; an unreadable line is reported, never silently dropped. */
export function readJsonl(file) {
  const steps = [];
  const runs = [];
  const bad = [];
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    let rec;
    try { rec = JSON.parse(line); } catch { bad.push({ line: i + 1, why: 'not JSON' }); return; }
    if (rec.kind === 'step') {
      const why = problemWithStep(rec);
      if (why) bad.push({ line: i + 1, why }); else steps.push(rec);
    } else if (rec.kind === 'run') {
      const why = problemWithRun(rec);
      if (why) bad.push({ line: i + 1, why }); else runs.push(rec);
    } else if (rec.kind !== 'header') bad.push({ line: i + 1, why: 'unknown kind' });
  });
  return { steps, runs, bad };
}

export const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

/** The answer rule: NFKC, trim, lower case, one trailing dot off, a comma between digits off, one space. */
export function normaliseAnswer(s) {
  return String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\.$/, '').replace(/(?<=\d),(?=\d)/g, '').replace(/\s+/g, ' ');
}
