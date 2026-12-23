// rows S1, S1b, S2, S12. No model, no network.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountsError, accountsStore, anotherEmailHasAccount, anotherEmailLine, articleFor, checkDoc, pickView } from '../src/signup-accounts.mjs';
import { MAX_VALUE_CHARS, SIGNUP_USAGE, parseSignupArgs } from '../src/signup-command.mjs';
import { accountsCommand } from '../src/accounts-command.mjs';

const root = new URL('..', import.meta.url).pathname;
const chainOf = async () => {
  const m = await import(root + 'dist/runtime.mjs');
  if (!m.createSignupChain) throw new Error('dist/runtime.mjs exports no createSignupChain (A29-min is not built)');
  return m.createSignupChain();
};
const home = () => mkdtempSync(join(tmpdir(), 'qv-accounts-'));
const EXIT = { OK: 0, USAGE: 2, RUN_NOT_VERIFIED: 7 };
const doc = (emails, accounts = []) => ({ v: 1, emails, accounts });
const order = (view) => view.rows.map((r) => `${r.action}:${r.email}`);

test('S1 rank: an existing account first, then shared, then work, then personal for a company service; why names the facts', async () => {
  const chain = await chainOf();
  const d = doc([
    { email: 'me@gmail.com', kind: 'personal' },
    { email: 'priya@acme.com', kind: 'work' },
    { email: 'ops@acme.com', kind: 'shared' },
    { email: 'old@acme.com', kind: 'work' },
  ], [{ email: 'old@acme.com', service: 'aws' }, { email: 'me@gmail.com', service: 'auth0' }]);
  const v = pickView(chain, d, 'aws', 'company');
  assert.equal(v.complete, true);
  assert.deepEqual(order(v), ['sign_in:old@acme.com', 'sign_up:ops@acme.com', 'sign_up:priya@acme.com', 'sign_up:me@gmail.com']);
  assert.deepEqual(v.rows.map((r) => r.fit), ['sign_in', 'shared', 'fits', 'weak']);
  // An email with an account is never offered for a new sign-up: one row, sign in.
  assert.equal(v.rows.filter((r) => r.email === 'old@acme.com').length, 1);
  assert.equal(v.rows.find((r) => r.email === 'old@acme.com').why, 'has an account at aws: sign in');
  assert.match(v.rows.find((r) => r.email === 'priya@acme.com').why, /^work email; acme\.com is a company domain; no aws account yet$/);
  assert.match(v.rows.find((r) => r.email === 'ops@acme.com').why, /^shared email/);
  assert.equal(v.rows.find((r) => r.email === 'me@gmail.com').why, 'personal email for a company account; no aws account yet');
  // An account at another service changes nothing here.
  assert.equal(v.ask, null);
  assert.equal(v.last, anotherEmailLine('aws'));
});

test('S1 rank: --work on gmail fits a company service and beats a personal email listed before it', async () => {
  const chain = await chainOf();
  const d = doc([{ email: 'me@gmail.com', kind: 'personal' }, { email: 'ravi.example.work@gmail.com', kind: 'work' }]);
  const v = pickView(chain, d, 'aws', 'company');
  assert.deepEqual(order(v), ['sign_up:ravi.example.work@gmail.com', 'sign_up:me@gmail.com']);
  assert.deepEqual(v.rows.map((r) => r.fit), ['fits', 'weak']);
  // gmail.com is a public provider, so the fit is the work kind alone, never a company domain.
  assert.equal(v.rows[0].why, 'work email; no aws account yet');
  assert.equal(v.ask, null);
});

test('S1 rank: for a personal account the personal email fits and a work email is weak', async () => {
  const chain = await chainOf();
  const d = doc([{ email: 'priya@acme.com', kind: 'work' }, { email: 'me@gmail.com', kind: 'personal' }]);
  const v = pickView(chain, d, 'aws', 'personal');
  assert.deepEqual(order(v), ['sign_up:me@gmail.com', 'sign_up:priya@acme.com']);
  assert.deepEqual(v.rows.map((r) => r.fit), ['fits', 'weak']);
  assert.equal(v.rows[1].why, 'work email for a personal account; no aws account yet');
});

test('S1b canonical: "Priya@Acme.com " is priya@acme.com, one entry; a duplicate is refused; one kind per email', () => {
  const h = home();
  try {
    const store = accountsStore(h);
    store.addEmail('Priya@Acme.com ', 'work');
    assert.deepEqual(store.listing(), [{ email: 'priya@acme.com', kind: 'work', services: [] }]);
    assert.match(readFileSync(store.path, 'utf8'), /"priya@acme\.com"/);
    assert.doesNotMatch(readFileSync(store.path, 'utf8'), /Priya/);
    assert.throws(() => store.addEmail('priya@acme.com', 'personal'), (e) => e instanceof AccountsError && /already saved/.test(e.message));
    assert.throws(() => store.addEmail('  PRIYA@ACME.COM', 'shared'), AccountsError);
    assert.equal(store.listing().length, 1);
    assert.equal(store.listing()[0].kind, 'work');
    store.setKind('PRIYA@acme.com', 'shared');
    assert.deepEqual(store.listing(), [{ email: 'priya@acme.com', kind: 'shared', services: [] }]);
    assert.throws(() => store.addEmail('not an email', 'work'), AccountsError);
    assert.throws(() => store.addEmail('a@b.com', 'boss'), AccountsError);
    // A hand-edited file with the same email twice, or a non-canonical one, is refused.
    assert.throws(() => checkDoc(doc([{ email: 'a@b.com', kind: 'work' }, { email: 'a@b.com', kind: 'personal' }])), /twice/);
    assert.throws(() => checkDoc(doc([{ email: 'A@b.com', kind: 'work' }])), /canonical/);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('S2 ask: no emails -> the ask line; only weak emails -> the reason first', async () => {
  const chain = await chainOf();
  const none = pickView(chain, doc([]), 'aws', 'company');
  assert.deepEqual(none.rows, []);
  assert.equal(none.ask, 'Which email should Scarloop use for aws?');
  const weak = pickView(chain, doc([{ email: 'me@gmail.com', kind: 'personal' }]), 'aws', 'company');
  assert.deepEqual(weak.rows.map((r) => r.fit), ['weak']);
  assert.equal(weak.ask, 'No work or shared email is saved, and aws is a company account. Which email should Scarloop use for aws?');
  // Not every row weak: no question.
  const mixed = pickView(chain, doc([{ email: 'me@gmail.com', kind: 'personal' }, { email: 'w@acme.com', kind: 'work' }]), 'aws', 'company');
  assert.equal(mixed.ask, null);
});

test('S2 ask: "someone already has an account (another email)" records the fact and re-ranks to sign-in', async () => {
  const chain = await chainOf();
  const h = home();
  try {
    const store = accountsStore(h);
    store.addEmail('me@gmail.com', 'personal');
    store.addEmail('priya@acme.com', 'work');
    const before = pickView(chain, store.load(), 'aws', 'company');
    assert.deepEqual(order(before), ['sign_up:priya@acme.com', 'sign_up:me@gmail.com']);
    // A new email needs its kind from the person.
    assert.throws(() => anotherEmailHasAccount(store, chain, { email: 'cto@acme.com', service: 'aws', owner: 'company' }), /say its kind/);
    const after = anotherEmailHasAccount(store, chain, { email: ' CTO@Acme.com', service: 'aws', owner: 'company', kind: 'work' });
    assert.deepEqual(order(after), ['sign_in:cto@acme.com', 'sign_up:priya@acme.com', 'sign_up:me@gmail.com']);
    assert.deepEqual(store.load().accounts, [{ email: 'cto@acme.com', service: 'aws' }]);
    // A saved email: recorded, and it becomes a sign-in row (once); sign-in rows tie, so file order decides.
    const again = anotherEmailHasAccount(store, chain, { email: 'me@gmail.com', service: 'aws', owner: 'company' });
    assert.deepEqual(order(again), ['sign_in:me@gmail.com', 'sign_in:cto@acme.com', 'sign_up:priya@acme.com']);
    assert.equal(again.rows.filter((r) => r.email === 'me@gmail.com').length, 1);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('grammar: "a" before a consonant, "an" before a, e, i, o, u, by the first letter', () => {
  // Sabotage (always "an"): the netflix line reads "an netflix account" and this fails.
  assert.equal(anotherEmailLine('netflix'), 'someone already has a netflix account (another email)');
  assert.equal(anotherEmailLine('aws'), 'someone already has an aws account (another email)');
  assert.equal(anotherEmailLine('auth0'), 'someone already has an auth0 account (another email)');
  assert.equal(anotherEmailLine('github'), 'someone already has a github account (another email)');
  assert.equal(anotherEmailLine('openai'), 'someone already has an openai account (another email)');
  assert.equal(anotherEmailLine('ubuntu-one'), 'someone already has an ubuntu-one account (another email)');
  assert.equal(anotherEmailLine('fixture'), 'someone already has a fixture account (another email)');
  assert.equal(articleFor('Ebay'), 'an');
  assert.equal(articleFor('1password'), 'a');
});

test('scarloop signup --name and --company: values up to 80 characters, no control characters, chat words joined', () => {
  assert.match(SIGNUP_USAGE, /--name <your name>/);
  assert.match(SIGNUP_USAGE, /--company <company name>/);
  // On a shell one argument; in the chat (split on spaces) several words up to the next option.
  assert.deepEqual(parseSignupArgs(['aws', '--name', 'Priya Rao', '--company', 'Acme Ltd']),
    { slug: 'aws', email: null, owner: 'company', values: { name: 'Priya Rao', company: 'Acme Ltd' } });
  assert.deepEqual(parseSignupArgs(['aws', '--name', 'Priya', 'Rao', '--email', 'p@acme.com']),
    { slug: 'aws', email: 'p@acme.com', owner: null, values: { name: 'Priya Rao' } });
  // --company alone still only says whose account it is.
  assert.deepEqual(parseSignupArgs(['aws', '--company']), { slug: 'aws', email: null, owner: 'company', values: {} });
  assert.deepEqual(parseSignupArgs(['aws', '--company', '--name', 'Priya']), { slug: 'aws', email: null, owner: 'company', values: { name: 'Priya' } });
  assert.match(parseSignupArgs(['aws', '--personal', '--company', 'Acme']).error, /not both/);
  assert.match(parseSignupArgs(['aws', '--name']).error, /--name takes your name/);
  assert.match(parseSignupArgs(['aws', '--name', 'A', '--name', 'B']).error, /given twice/);
  // Sabotage (drop the length check): an 81-character name is accepted and this fails.
  assert.equal(parseSignupArgs(['aws', '--name', 'x'.repeat(MAX_VALUE_CHARS)]).values.name.length, 80);
  assert.match(parseSignupArgs(['aws', '--name', 'x'.repeat(MAX_VALUE_CHARS + 1)]).error, /1 to 80 characters/);
  // Sabotage (drop the control-character check): the escape is kept and this fails.
  assert.match(parseSignupArgs(['aws', '--company', 'Acme\u001b[2J']).error, /control characters/);
  assert.match(parseSignupArgs(['aws', '--name', 'Priya\nRao']).error, /control characters/);
  assert.match(parseSignupArgs(['aws', '--company', 'Acme\u0085']).error, /control characters/);
});

test('S12 schema: accounts.json with an unknown key is refused on read and on write; the file is 0600', () => {
  const h = home();
  try {
    const store = accountsStore(h);
    store.addEmail('priya@acme.com', 'work');
    store.recordAccount('priya@acme.com', 'aws');
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
    const good = readFileSync(store.path, 'utf8');
    // Unknown key at the top, in an email, in an account: each refused on read.
    for (const bad of [
      { v: 1, emails: [{ email: 'priya@acme.com', kind: 'work' }], accounts: [], note: 'x' },
      { v: 1, emails: [{ email: 'priya@acme.com', kind: 'work', password: 'hunter2' }], accounts: [] },
      { v: 1, emails: [{ email: 'priya@acme.com', kind: 'work' }], accounts: [{ email: 'priya@acme.com', service: 'aws', token: 't' }] },
    ]) {
      writeFileSync(store.path, JSON.stringify(bad), { mode: 0o600 });
      assert.throws(() => store.load(), (e) => e instanceof AccountsError && /unknown key/.test(e.message));
      assert.throws(() => store.addEmail('other@acme.com', 'work'), AccountsError);
    }
    writeFileSync(store.path, good, { mode: 0o600 });
    // On write: an unknown key is refused and the file is left as it was.
    assert.throws(() => store.save({ ...store.load(), extra: true }), /unknown key/);
    assert.throws(() => store.save({ v: 1, emails: [{ email: 'priya@acme.com', kind: 'work', password: 'p' }], accounts: [] }), /unknown key/);
    assert.equal(readFileSync(store.path, 'utf8'), good);
    // A bad service slug and an account for an email not saved are refused too.
    assert.throws(() => store.recordAccount('priya@acme.com', 'AWS Console'), AccountsError);
    assert.throws(() => store.recordAccount('nobody@acme.com', 'aws'), /not saved/);
    // A rewrite keeps 0600.
    store.setKind('priya@acme.com', 'shared');
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('scarloop accounts pick is a dry run: ranked rows with why, and the file is not changed', async () => {
  const h = home();
  try {
    const deps = { scarloopHome: h };
    assert.equal((await accountsCommand(['add', 'Priya@Acme.com', '--work'], deps, EXIT)).code, 0);
    assert.equal((await accountsCommand(['add', 'me@gmail.com', '--personal'], deps, EXIT)).code, 0);
    assert.equal((await accountsCommand(['add', 'x@acme.com'], deps, EXIT)).code, 2); // a kind is required
    assert.equal((await accountsCommand(['has', 'me@gmail.com', 'auth0'], deps, EXIT)).code, 0);
    const path = accountsStore(h).path;
    const bytes = readFileSync(path, 'utf8');
    const r = await accountsCommand(['pick', 'aws'], deps, EXIT);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.match(lines[0], /^account owner: company/);
    assert.match(lines[1], /^\s+1\s+sign up\s+priya@acme\.com \(work\)\s+work email/);
    assert.match(lines[2], /^\s+2\s+sign up\s+me@gmail\.com \(personal\)\s+personal email for a company account/);
    assert.match(lines[3], /someone already has an aws account \(another email\)/);
    assert.match(lines.at(-1), /nothing was changed/);
    const p = await accountsCommand(['pick', 'auth0', '--personal'], deps, EXIT);
    assert.match(p.stdout.split('\n')[1], /sign in\s+me@gmail\.com \(personal\)\s+has an account at auth0: sign in/);
    assert.equal(readFileSync(path, 'utf8'), bytes);
    const list = await accountsCommand(['list'], deps, EXIT);
    assert.match(list.stdout, /me@gmail\.com\s+personal\s+accounts: auth0/);
  } finally { rmSync(h, { recursive: true, force: true }); }
});
