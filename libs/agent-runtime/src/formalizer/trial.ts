/**
 * The trial tier: a confirmed draft becomes a SIGNED, version-pinned file for this person only. It is never a default
 * and never proposed to anyone else; the file says so.
 *
 *   root/pending/<id>.json  a draft that passed S0-S9 and waits for the person's code; the loader NEVER reads this folder
 *   root/user/<id>.json     the trial file: the record, its source and hashes, `defaultEligible: false`, and a MAC
 *   root/ledger.jsonl       one line per confirm `{op:'confirm', id, version, sha256, mac, at}` and per revoke (signed)
 *   root/.key               32 random bytes, mode 0600, made on first use; never made again while the ledger has lines
 *
 * The loader trusts nothing it reads: it refuses a file with no ledger line (`trial.planted`), a MAC that does not match
 * (`trial.tampered`), an older version than the ledger's highest (`trial.rolled_back`), a later revoke (`trial.revoked`), a
 * record that no longer compiles to its hash (`trial.hash`), a class a shipped procedure serves (`trial.clash`), and then
 * RE-ADMITS the recompiled rows through `admitKnowledge` (solo, then cross-kind against the shipped set and the other trial
 * kinds) before the reasoner may use them (`trial.readmit`). Only node:fs, node:path and node:crypto.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { admitKnowledge } from '../project-reasoner/admit.js';
import { allRows } from '../project-reasoner/knowledge.js';
import type { KindInfo } from '../project-reasoner/registry.js';
import type { KindFile, KnowledgeSet, SourceEntry } from '../project-reasoner/schema.js';
import { candidateInfo, compile, parseF, personSourceEntry, type FRecord } from './candidate.js';
import { resolveUse, type Catalogue } from './catalogue.js';
import { checkCode, sha256hex, type PendingDraft } from './confirm.js';
import { canonicalJson } from './pins.js';
import { splitSpans } from './spans.js';
import { CROSS_RULES } from './verify.js';

export const PENDING_DIR = 'pending';
export const USER_DIR = 'user';
export const LEDGER_FILE = 'ledger.jsonl';
export const KEY_FILE = '.key';
export const KEY_BYTES = 32;

/** A draft id is also a file name: letters, digits, `_` and `-` only. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
function assertId(id: string): void {
  if (!ID.test(id)) throw new Error(`"${id}" is not a usable draft id: use letters, digits, _ and - only (at most 64)`);
}

export class TrialKeyError extends Error {
  constructor(message: string) { super(message); this.name = 'TrialKeyError'; }
}

// ---- pending ------------------------------------------------------------------------------------------------------------

export function writePending(root: string, p: PendingDraft): void {
  assertId(p.id);
  mkdirSync(join(root, PENDING_DIR), { recursive: true });
  writeFileSync(join(root, PENDING_DIR, `${p.id}.json`), `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });
}

export function readPending(root: string, id: string): PendingDraft | null {
  if (!ID.test(id)) return null;
  const file = join(root, PENDING_DIR, `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    const p = JSON.parse(readFileSync(file, 'utf8')) as PendingDraft;
    return p && typeof p === 'object' && p.v === 1 && p.id === id ? p : null;
  } catch { return null; }
}

// ---- key, MAC, ledger ---------------------------------------------------------------------------------------------------

interface ConfirmLine { op: 'confirm'; id: string; version: number; sha256: string; mac: string; at: string }
interface RevokeLine { op: 'revoke'; id: string; version: number; at: string; mac: string }
type LedgerLine = ConfirmLine | RevokeLine;

function readLedger(root: string): LedgerLine[] {
  const file = join(root, LEDGER_FILE);
  if (!existsSync(file)) return [];
  const out: LedgerLine[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as LedgerLine;
      if (o && (o.op === 'confirm' || o.op === 'revoke') && typeof o.id === 'string' && Number.isInteger(o.version) && typeof o.mac === 'string') out.push(o);
    } catch { /* a line that is not JSON is not a ledger entry */ }
  }
  return out;
}

/** The key; `create` makes it (mode 0600) only when there is none AND the ledger is empty. A key of the wrong length is an error. */
function loadKey(root: string, create: boolean): Buffer | null {
  const file = join(root, KEY_FILE);
  if (existsSync(file)) {
    const key = readFileSync(file);
    if (key.length !== KEY_BYTES) throw new TrialKeyError(`the signing key ${file} holds ${key.length} bytes, not ${KEY_BYTES}: it is not used, and it is never made again by itself`);
    return key;
  }
  if (readLedger(root).length > 0) throw new TrialKeyError(`the signing key ${file} is missing while the ledger has entries: it is never made again by itself, so the trial files cannot be trusted`);
  if (!create) return null;
  mkdirSync(root, { recursive: true });
  const key = randomBytes(KEY_BYTES);
  writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return key;
}

const macOf = (key: Buffer, value: unknown): string => createHmac('sha256', key).update(canonicalJson(value), 'utf8').digest('hex');
function sameHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]*$/.test(a) || !/^[0-9a-f]*$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
const revokeBody = (l: { id: string; version: number; at: string }) => ({ op: 'revoke' as const, id: l.id, version: l.version, at: l.at });

/** The ledger as the loader sees it: signed revoke lines only (an unsigned revoke line is ignored), confirm lines as written. */
function ledgerState(lines: readonly LedgerLine[], key: Buffer | null, id: string): { confirms: ConfirmLine[]; maxVersion: number; revokedUpTo: number } {
  const confirms = lines.filter((l): l is ConfirmLine => l.op === 'confirm' && l.id === id);
  const revokes = lines.filter((l): l is RevokeLine => l.op === 'revoke' && l.id === id && key !== null && sameHex(l.mac, macOf(key, revokeBody(l))));
  return {
    confirms,
    maxVersion: confirms.reduce((m, l) => Math.max(m, l.version), 0),
    revokedUpTo: revokes.reduce((m, l) => Math.max(m, l.version), 0),
  };
}

// ---- the trial file -----------------------------------------------------------------------------------------------------

export interface TrialBody {
  v: 1; tier: 'trial'; id: string; version: number; class: string; sourceKind: 'person_words' | 'runbook'; source: string; sourceSha: string;
  f: FRecord; procedureHash: string; verifierHash: string; formalizer: string; reviewer: string | null; singleFamily: boolean;
  defaultEligible: false; createdAt: string;
}
export type TrialFile = TrialBody & { mac: string };

export type ConfirmResult = { ok: true; file: string; version: number } | { ok: false; rule: 'person.declined' | 'trial.code_mismatch' | 'trial.no_pending' | 'trial.exists'; text: string };

/** S10's last step: the typed code against the pending draft; on a match the signed trial file and a ledger line are written. */
export function confirmTrial(root: string, id: string, typedCode: string | null, nowIso: string): ConfirmResult {
  const p = readPending(root, id);
  if (!p) return { ok: false, rule: 'trial.no_pending', text: 'There is no draft waiting for a code under this id; draft it again first.' };
  if (typedCode === null || !typedCode.trim()) return { ok: false, rule: 'person.declined', text: 'No code was typed, so the draft is dropped and nothing is kept.' };
  if (!checkCode(p, typedCode)) return { ok: false, rule: 'trial.code_mismatch', text: 'That is not the code shown under the card, so the draft is not kept; draft it again to see a new card.' };
  const key = loadKey(root, true)!;
  const st = ledgerState(readLedger(root), key, id);
  if (st.maxVersion > st.revokedUpTo) return { ok: false, rule: 'trial.exists', text: 'You already keep a trial procedure under this id; remove it first if you want to replace it.' };
  const version = st.maxVersion + 1;
  const body: TrialBody = {
    v: 1, tier: 'trial', id, version, class: p.class, sourceKind: p.sourceKind, source: p.source, sourceSha: p.sourceSha,
    f: p.f, procedureHash: p.procedureHash, verifierHash: p.verifierHash, formalizer: p.formalizer, reviewer: p.reviewer, singleFamily: p.singleFamily,
    defaultEligible: false,
    createdAt: nowIso,
  };
  const mac = macOf(key, body);
  mkdirSync(join(root, USER_DIR), { recursive: true });
  const file = join(root, USER_DIR, `${id}.json`);
  const out: TrialFile = { ...body, mac };
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
  const line: ConfirmLine = { op: 'confirm', id, version, sha256: sha256hex(canonicalJson(body)), mac, at: nowIso };
  appendFileSync(join(root, LEDGER_FILE), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  unlinkSync(join(root, PENDING_DIR, `${id}.json`));
  return { ok: true, file, version };
}

// ---- the loader ---------------------------------------------------------------------------------------------------------

export interface TrialLoaded { id: string; class: string; version: number }
export interface TrialRefused { id: string; rule: string; text: string }

export const TRIAL_TEXT: Readonly<Record<string, string>> = Object.freeze({
  'trial.planted': 'This trial file was never confirmed by you (the ledger has no line for it), so it is not used.',
  'trial.tampered': 'This trial file was changed after you confirmed it (its signature does not match), so it is not used.',
  'trial.rolled_back': 'This trial file is an older version than the one you last confirmed, so it is not used.',
  'trial.revoked': 'You removed this trial procedure, so it is not used.',
  'trial.hash': 'This trial file no longer builds the procedure you confirmed, so it is not used; draft it again.',
  'trial.clash': 'A procedure that ships with Scarloop, or another trial of yours, already serves this kind of job, so this one is not used.',
  'trial.readmit': 'This trial procedure no longer passes the knowledge checks, so it is not used; draft it again.',
  'trial.key': 'The signing key for your trial procedures is missing or damaged, so none of them is used.',
  'trial.unreadable': 'This trial file cannot be read, so it is not used.',
});

export async function loadTrialKinds(root: string, shipped: KnowledgeSet, catalogue: Catalogue): Promise<{ kinds: KnowledgeSet['kinds']; loaded: TrialLoaded[]; refused: TrialRefused[] }> {
  const kinds: KindFile[] = [];
  const loaded: TrialLoaded[] = [];
  const refused: TrialRefused[] = [];
  const refuse = (id: string, rule: string): void => { refused.push({ id, rule, text: TRIAL_TEXT[rule] ?? `This trial file is not used (${rule}).` }); };
  const userDir = join(root, USER_DIR);
  if (!existsSync(userDir)) return { kinds, loaded, refused };
  const names = readdirSync(userDir).filter((n) => n.endsWith('.json')).sort();
  if (!names.length) return { kinds, loaded, refused };
  const lines = readLedger(root);
  let key: Buffer | null = null;
  let keyBad = false;
  try { key = loadKey(root, false); } catch { keyBad = true; }
  const shippedClasses = new Set(allRows(shipped).filter((r) => r.rel === 'serves').map((r) => String(r.args[1])));
  const accepted: Array<{ file: KindFile; info: KindInfo; entry: SourceEntry; cls: string }> = [];

  for (const name of names) {
    const id = name.slice(0, -'.json'.length);
    let t: TrialFile;
    try { t = JSON.parse(readFileSync(join(userDir, name), 'utf8')) as TrialFile; } catch { refuse(id, 'trial.unreadable'); continue; }
    if (!t || typeof t !== 'object' || t.id !== id || !ID.test(id)) { refuse(id, 'trial.tampered'); continue; }
    const st = ledgerState(lines, key, id);
    if (st.confirms.length === 0) { refuse(id, 'trial.planted'); continue; }
    if (keyBad || key === null) { refuse(id, 'trial.key'); continue; }
    const { mac, ...body } = t;
    if (!sameHex(String(mac), macOf(key, body))) { refuse(id, 'trial.tampered'); continue; }
    if (t.version < st.maxVersion) { refuse(id, 'trial.rolled_back'); continue; }
    const entry = st.confirms.find((l) => l.version === t.version);
    if (!entry || !sameHex(entry.mac, String(mac))) { refuse(id, 'trial.tampered'); continue; }
    if (st.revokedUpTo >= t.version) { refuse(id, 'trial.revoked'); continue; }
    if (t.tier !== 'trial' || t.defaultEligible !== false) { refuse(id, 'trial.tampered'); continue; }
    // recompile from the record and its source, by code
    const parsed = parseF(t.f);
    if (!parsed.ok || sha256hex(t.source) !== t.sourceSha) { refuse(id, 'trial.hash'); continue; }
    const c = compile(parsed.value, splitSpans(t.source), t.source, catalogue, { id });
    if ('refused' in c || sha256hex(canonicalJson(c.ks.kinds[0])) !== t.procedureHash || parsed.value.class !== t.class) { refuse(id, 'trial.hash'); continue; }
    if (shippedClasses.has(parsed.value.class) || accepted.some((a) => a.cls === parsed.value.class)) { refuse(id, 'trial.clash'); continue; }
    // re-admission: the tools must be offered here, then admitKnowledge alone, then once across the shipped and other trial kinds
    const file = c.ks.kinds[0]!;
    const info = candidateInfo(id);
    const usesOk = allRows(c.ks).filter((r) => r.rel === 'uses').every((r) => resolveUse(catalogue, String(r.args[1])) !== null);
    const solo = usesOk ? await admitKnowledge(c.ks, { candidates: [info], lintSubsets: [[c.kind]] }) : null;
    const entrySrc = personSourceEntry(t.source);
    const full: KnowledgeSet = {
      kinds: [...shipped.kinds, ...accepted.map((a) => a.file), file],
      bridge: shipped.bridge,
      sources: { sources: [...shipped.sources.sources, ...accepted.map((a) => a.entry), entrySrc], pending: shipped.sources.pending ?? [] },
    };
    const others = [...shipped.kinds.map((k) => k.kind), ...accepted.map((a) => a.file.kind)];
    const cross = solo && solo.refusals.length === 0
      ? await admitKnowledge(full, { candidates: [...accepted.map((a) => a.info), info], lintSubsets: others.map((o) => [c.kind, o]) })
      : null;
    const crossBad = cross === null || cross.refusals.some((r) => CROSS_RULES.includes(r.rule) || r.rule.startsWith('lint.'));
    if (!solo || solo.refusals.length > 0 || crossBad) { refuse(id, 'trial.readmit'); continue; }
    accepted.push({ file, info, entry: entrySrc, cls: parsed.value.class });
    kinds.push(file);
    loaded.push({ id, class: parsed.value.class, version: t.version });
  }
  return { kinds, loaded, refused };
}

/** The person's trial kinds added to a COPY of the knowledge (the shipped set is never mutated); their sources are listed too. */
export function withTrialKinds<K extends { proc: KnowledgeSet }>(k: K, kinds: KnowledgeSet['kinds']): K {
  const known = new Set(k.proc.sources.sources.map((s) => s.id));
  const extra: SourceEntry[] = [];
  for (const file of kinds) for (const r of file.facts) {
    const sid = r.src.id;
    if (known.has(sid)) continue;
    known.add(sid);
    extra.push({ id: sid, short: 'your words', title: "the person's own words", url: '', fetched_on: 'not fetched', file: '', sha256: '' });
  }
  const proc: KnowledgeSet = {
    kinds: [...k.proc.kinds, ...kinds],
    bridge: k.proc.bridge,
    sources: { sources: [...k.proc.sources.sources, ...extra], pending: [...(k.proc.sources.pending ?? [])] },
  };
  return { ...k, proc };
}

/** Every trial id in the ledger: its latest version, its class (read from the file), whether it is removed, and when it was last confirmed. */
export function listTrial(root: string): { id: string; class: string; version: number; revoked: boolean; at: string }[] {
  const lines = readLedger(root);
  let key: Buffer | null = null;
  try { key = loadKey(root, false); } catch { key = null; }
  const ids = [...new Set(lines.filter((l) => l.op === 'confirm').map((l) => l.id))].sort();
  return ids.map((id) => {
    const st = ledgerState(lines, key, id);
    const last = st.confirms.reduce((a, b) => (b.version > a.version ? b : a));
    let cls = '';
    try { const t = JSON.parse(readFileSync(join(root, USER_DIR, `${id}.json`), 'utf8')) as Partial<TrialFile>; cls = typeof t.class === 'string' ? t.class : ''; } catch { cls = ''; }
    return { id, class: cls, version: st.maxVersion, revoked: st.revokedUpTo >= st.maxVersion, at: last.at };
  });
}

/** Remove a trial procedure: a signed `revoke` line is appended; the file stays where it is, and the loader refuses it from now on. */
export function removeTrial(root: string, id: string, nowIso: string): { ok: boolean; text: string } {
  if (!ID.test(id)) return { ok: false, text: 'That is not a trial id; list them with scarloop procedure list.' };
  const lines = readLedger(root);
  if (!lines.length) return { ok: false, text: 'You keep no trial procedure under this id.' };
  const key = loadKey(root, false);
  if (!key) return { ok: false, text: 'You keep no trial procedure under this id.' };
  const st = ledgerState(lines, key, id);
  if (st.maxVersion === 0 || st.revokedUpTo >= st.maxVersion) return { ok: false, text: 'You keep no trial procedure under this id.' };
  const b = revokeBody({ id, version: st.maxVersion, at: nowIso });
  const line: RevokeLine = { ...b, mac: macOf(key, b) };
  appendFileSync(join(root, LEDGER_FILE), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  return { ok: true, text: `The trial procedure ${id} is removed: it will not be used again, and its file stays on disk.` };
}
