// 2.1 and 2.3: the person's emails and known accounts, <scarloop home>/accounts.json. Written by code only, 0600 in a
// 0700 folder, atomically (a temp file in the same folder, fsync, rename). Strict schema {v:1, emails:[{email, kind}],
// accounts:[{email, service}]}: an unknown key is refused on read and on write. No password is ever a field.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const ACCOUNTS_FILE = 'accounts.json';
export const KINDS = Object.freeze(['work', 'personal', 'shared']);
export const OWNERS = Object.freeze(['company', 'personal']);
export const SERVICE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const MAX_EMAIL = 254;
const MAX_SERVICE = 64;

export class AccountsError extends Error {
  constructor(message) { super(message); this.name = 'AccountsError'; }
}
const fail = (m) => { throw new AccountsError(m); };

/** Doc 2.1: trimmed, lowercased, a plain local@domain shape; anything else is refused. */
export function canonicalEmail(raw) {
  if (typeof raw !== 'string') fail('an email must be text');
  const e = raw.trim().toLowerCase();
  if (e.length > MAX_EMAIL || !EMAIL.test(e) || e.includes('..')) fail(`not a plain email address: ${JSON.stringify(raw.trim().slice(0, 80))}`);
  return e;
}
export function checkKind(k) {
  if (!KINDS.includes(k)) fail(`the kind must be one of ${KINDS.join(', ')}`);
  return k;
}
export function checkService(s) {
  if (typeof s !== 'string' || s.length > MAX_SERVICE || !SERVICE.test(s)) fail(`not a service slug (lowercase words joined by -): ${JSON.stringify(String(s).slice(0, 80))}`);
  return s;
}

const keysExactly = (o, keys, where) => {
  if (!o || typeof o !== 'object' || Array.isArray(o)) fail(`${where} is not an object`);
  const have = Object.keys(o);
  const extra = have.filter((k) => !keys.includes(k));
  if (extra.length) fail(`${where} has an unknown key: ${extra.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  const missing = keys.filter((k) => !have.includes(k));
  if (missing.length) fail(`${where} is missing ${missing.join(', ')}`);
};

/**
 * The whole document checked strictly. Stored emails must already be canonical (a hand-edited "Priya@Acme.com" is
 * refused, never silently changed); one entry per email; each account names a saved email and a service slug, once.
 * Returns a fresh copy.
 */
export function checkDoc(doc) {
  keysExactly(doc, ['v', 'emails', 'accounts'], 'accounts.json');
  if (doc.v !== 1) fail('accounts.json: unknown version ' + JSON.stringify(doc.v));
  if (!Array.isArray(doc.emails) || !Array.isArray(doc.accounts)) fail('accounts.json: emails and accounts must be lists');
  const emails = [];
  const seen = new Set();
  doc.emails.forEach((x, i) => {
    keysExactly(x, ['email', 'kind'], `emails[${i}]`);
    const e = canonicalEmail(x.email);
    if (e !== x.email) fail(`emails[${i}] is not in canonical form (trimmed, lowercase)`);
    if (seen.has(e)) fail(`emails[${i}]: ${e} is listed twice`);
    seen.add(e);
    emails.push({ email: e, kind: checkKind(x.kind) });
  });
  const accounts = [];
  const pairs = new Set();
  doc.accounts.forEach((x, i) => {
    keysExactly(x, ['email', 'service'], `accounts[${i}]`);
    const e = canonicalEmail(x.email);
    if (e !== x.email) fail(`accounts[${i}] is not in canonical form (trimmed, lowercase)`);
    if (!seen.has(e)) fail(`accounts[${i}]: ${e} is not a saved email`);
    const s = checkService(x.service);
    const key = e + '\u0000' + s;
    if (pairs.has(key)) fail(`accounts[${i}]: ${e} at ${s} is listed twice`);
    pairs.add(key);
    accounts.push({ email: e, service: s });
  });
  return { v: 1, emails, accounts };
}

export function accountsStore(scarloopHome) {
  const path = join(scarloopHome, ACCOUNTS_FILE);
  const load = () => {
    let text;
    try { text = readFileSync(path, 'utf8'); } catch (e) {
      if (e?.code === 'ENOENT') return { v: 1, emails: [], accounts: [] };
      throw new AccountsError(`accounts.json could not be read (${e?.code ?? 'error'})`);
    }
    let raw;
    try { raw = JSON.parse(text); } catch { fail('accounts.json is not valid JSON'); }
    return checkDoc(raw);
  };
  const save = (doc) => {
    const clean = checkDoc(doc);
    mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
    const tmp = join(scarloopHome, `${ACCOUNTS_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    let fd = null;
    try {
      fd = openSync(tmp, 'wx', 0o600);
      writeSync(fd, JSON.stringify(clean, null, 1) + '\n');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch (e) {
      if (fd !== null) { try { closeSync(fd); } catch { /* already failing */ } }
      rmSync(tmp, { force: true });
      throw e;
    }
    // The rename is durable only once the folder is synced (best effort: not every platform opens a folder).
    try { const d = openSync(scarloopHome, 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* best effort */ }
    return clean;
  };
  const find = (doc, e) => doc.emails.find((x) => x.email === e);
  return {
    path, load, save,
    /** Adds one email with its kind. The same canonical email twice is refused (change its kind with setKind). */
    addEmail(raw, kind) {
      const e = canonicalEmail(raw);
      checkKind(kind);
      const doc = load();
      if (find(doc, e)) fail(`${e} is already saved (as ${find(doc, e).kind}); change it with: scarloop accounts kind ${e} <kind>`);
      return save({ ...doc, emails: [...doc.emails, { email: e, kind }] });
    },
    setKind(raw, kind) {
      const e = canonicalEmail(raw);
      checkKind(kind);
      const doc = load();
      if (!find(doc, e)) fail(`${e} is not saved`);
      return save({ ...doc, emails: doc.emails.map((x) => (x.email === e ? { email: e, kind } : x)) });
    },
    /** Removes the email and every account recorded under it. */
    removeEmail(raw) {
      const e = canonicalEmail(raw);
      const doc = load();
      if (!find(doc, e)) fail(`${e} is not saved`);
      return save({ v: 1, emails: doc.emails.filter((x) => x.email !== e), accounts: doc.accounts.filter((a) => a.email !== e) });
    },
    /** has_account(E, S): the email must be saved; recording a known pair again changes nothing. */
    recordAccount(raw, service) {
      const e = canonicalEmail(raw);
      const s = checkService(service);
      const doc = load();
      if (!find(doc, e)) fail(`${e} is not saved; add it first: scarloop accounts add ${e} --work|--personal|--shared`);
      if (doc.accounts.some((a) => a.email === e && a.service === s)) return doc;
      return save({ ...doc, accounts: [...doc.accounts, { email: e, service: s }] });
    },
    /** Emails in file order, each with its known services. */
    listing() {
      const doc = load();
      return doc.emails.map((x) => ({ ...x, services: doc.accounts.filter((a) => a.email === x.email).map((a) => a.service) }));
    },
  };
}

/**
 * "a" or "an" before a service slug, by its first letter: a, e, i, o, u take "an" ("an aws account", "a netflix
 * account"). The first letter is the whole rule (a slug starting with a digit takes "a").
 */
export const articleFor = (word) => (/^[aeiou]/i.test(String(word ?? '')) ? 'an' : 'a');
export const withArticle = (word) => `${articleFor(word)} ${word}`;

/** Doc 2.3: the last row of every list. */
export const anotherEmailLine = (service) => `someone already has ${withArticle(service)} account (another email)`;
export const whichEmailLine = (service) => `Which email should Scarloop use for ${service}?`;

/**
 * Doc 2.2-2.3: the picker's view for one service. `chain` is createSignupChain() from the runtime bundle.
 * Returns { complete, rows, ask, last }: `ask` is null or the question to put first (no emails: which email; only weak
 * emails: the reason first, then the question); `last` is the "another email" row. Changes nothing.
 */
export function pickView(chain, doc, service, owner) {
  checkService(service);
  if (!OWNERS.includes(owner)) fail(`the account owner must be ${OWNERS.join(' or ')}`);
  const last = anotherEmailLine(service);
  if (!doc.emails.length) return { complete: true, rows: [], ask: whichEmailLine(service), last };
  const r = chain.pick({ emails: doc.emails, accounts: doc.accounts, service, owner });
  if (!r.complete) return { complete: false, rows: [], ask: whichEmailLine(service) + ' (the email rule could not decide)', last };
  let ask = null;
  if (r.rows.length && r.rows.every((x) => x.fit === 'weak')) {
    const reason = owner === 'company'
      ? `no work or shared email is saved, and ${service} is a company account`
      : `no personal email is saved, and ${service} is a personal account`;
    ask = `${reason[0].toUpperCase()}${reason.slice(1)}. ${whichEmailLine(service)}`;
  }
  return { complete: true, rows: r.rows, ask, last };
}

/**
 * Doc 2.3: "someone already has an account (another email)": the person names that email; has_account is recorded
 * (a new email needs its kind, said by the person) and the list is ranked again, so it is the sign-in row.
 */
export function anotherEmailHasAccount(store, chain, { email, service, owner, kind = null }) {
  const e = canonicalEmail(email);
  const doc = store.load();
  if (!doc.emails.some((x) => x.email === e)) {
    if (!kind) fail(`${e} is not saved: say its kind (--work, --personal or --shared)`);
    store.addEmail(e, kind);
  }
  store.recordAccount(e, service);
  return pickView(chain, store.load(), service, owner);
}

/** The rows as terminal lines, plain text (the caller styles them). */
export function pickLines(view, service) {
  const out = [];
  if (view.ask) out.push(view.ask);
  view.rows.forEach((r, i) => {
    out.push(`  ${String(i + 1).padStart(2)}  ${r.action === 'sign_in' ? 'sign in' : 'sign up'}  ${r.email} (${r.kind})  ${r.why}`);
  });
  out.push(`  ${String(view.rows.length + 1).padStart(2)}  ${view.last}`);
  out.push(`dry run for ${service}: nothing was changed`);
  return out;
}

/** /accounts and `scarloop accounts list`: emails, kinds and known accounts. */
export function listingLines(list) {
  if (!list.length) return ['no emails saved yet: scarloop accounts add <email> --work|--personal|--shared'];
  return list.map((x) => `  ${x.email}  ${x.kind}${x.services.length ? '  accounts: ' + x.services.join(', ') : ''}`);
}
