// rows S3a, S3b, S3c, S4, S4b, S4c, S4d, S5, S10 and S14: one sign-up screen's loop and the screens manager, on real
// headless Chromium, fixture pages only (https://fixture.scarloop.test, served by the runner). No model, no network, no
// window on the screen. The person's part (a password typed, a form sent) is the fixture changing the page, never the
// agent typing.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COUNTER_NAME, FIXTURE, SIGNUP_FIXTURE_PAGES } from '../../../infrastructure/browser-runner/fixtures/signup-pages.mjs';
import { browsersUnder, withRawRunner } from './raw-runner.mjs';

process.env.NODE_ENV = 'test';
// No test may show a window or take focus (the owner works on this Mac while they run). Since §11 the local runner is
// always headless; there is no switch to set.
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
// Pinned: without it a screen would pick Google Chrome when it is installed.
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const EMAIL = 'priya@acme.com';

const SKIP = !existsSync(CHROMIUM)
  ? `A29 sign-up screen tests skipped: no Chromium at ${CHROMIUM}`
  : !existsSync(join(root, 'node_modules/playwright-core/package.json'))
    ? 'A29 sign-up screen tests skipped: playwright-core is not installed (packages/scarloop-cli/node_modules/playwright-core; `npm run build` links it in a repo checkout)'
    : !existsSync(join(root, 'dist/browser-runner.mjs')) || !existsSync(join(root, 'dist/browser-host.mjs'))
      ? 'A29 sign-up screen tests skipped: the CLI is not built (npm run build)'
      : false;
if (SKIP) process.stdout.write(`# ${SKIP}\n`);

const screenMod = () => import('../src/signup-screen.mjs');
const screensMod = () => import('../src/signup-screens.mjs');
const localMod = () => import('../src/browser-local.mjs');
const accountsMod = () => import('../src/signup-accounts.mjs');

async function fixtureRecipe(over = {}) {
  const { loadRecipes } = await screenMod();
  const base = loadRecipes().find((r) => r.slug === 'fixture');
  assert.ok(base, 'the fixture recipe is missing');
  return { ...base, ...over };
}

/** Events with a waiter: `until(pred, what, { from })` resolves with the first matching event at index >= from. */
function eventLog() {
  const events = [];
  const waiters = [];
  const onEvent = (e) => {
    events.push(e);
    for (const w of [...waiters]) {
      if (events.length - 1 >= w.from && w.pred(e)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(e); }
    }
  };
  const brief = () => events.filter((e) => e.type !== 'check' && e.type !== 'gate').slice(-12)
    .map((e) => `${e.screen}:${e.type}:${e.state ?? e.name ?? e.reason ?? ''}`).join(' | ');
  const until = (pred, what, { from = 0, ms = 30_000 } = {}) => {
    const hit = events.slice(from).find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, from, resolve, timer: setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`timed out waiting for ${what}; last events: ${brief()}`));
      }, ms) };
      waiters.push(w);
    });
  };
  return { events, onEvent, until };
}
const isState = (s) => (e) => e.type === 'state' && e.state === s;

/**
 * One screen for one test, on the fixture recipe started at `start`; always stopped and cleaned in `finally`. Since
 * §11.5 M1 the loop does not launch: the test launches (as the manager does) and hands it `{ adapter, close }`.
 */
async function withSignup({ start, recipe = {}, test: sw, values, confirm, recordAccount }, body) {
  const { startSignupScreen } = await screenMod();
  const { launchLocalBrowser } = await localMod();
  const parent = mkdtempSync(join(tmpdir(), 'qv-signup-'));
  const log = eventLog();
  let launched = null;
  let handle = null;
  try {
    const r = await fixtureRecipe({ signupUrl: FIXTURE + start, ...recipe });
    launched = await launchLocalBrowser({ slug: 'fixture', hosts: [...r.hosts], fixtures: SIGNUP_FIXTURE_PAGES, parentDir: parent });
    handle = startSignupScreen({
      recipe: r, email: EMAIL, values, confirm, recordAccount,
      fixtures: SIGNUP_FIXTURE_PAGES, onEvent: log.onEvent,
      browser: { adapter: launched.adapter, close: launched.close }, pageHosts: launched.frames,
      ...(sw ? { test: sw } : {}),
    });
    await body({ handle, ...log, screen: () => { assert.ok(launched, 'the screen has not launched'); return launched; } });
  } finally {
    handle?.stop('test_end');
    await handle?.done.catch(() => undefined);
    await launched?.close().catch(() => undefined);
    rmSync(parent, { recursive: true, force: true });
  }
}
const agentActs = (events, from = 0) => events.slice(from).filter((e) => e.type === 'act' && e.verb !== 'navigate');
const counter = (handle) => handle.elements().find((e) => e.name === COUNTER_NAME)?.value;

test('recipes: the file loads strictly; an unknown key is refused; aws runs as read from the live page; a todo recipe never runs; fixture is tests-only', async () => {
  const { checkRecipe, checkRecipeFile, loadRecipes, recipeFor, runnableRecipe } = await screenMod();
  const all = loadRecipes();
  assert.deepEqual(all.map((r) => r.slug).sort(), ['aws', 'fixture']);
  const aws = recipeFor('aws', { env: {} });
  assert.equal(aws.signupUrl, 'https://signin.aws.amazon.com/signup?request_type=register');
  assert.equal(aws.todo, undefined);
  assert.deepEqual([...aws.hosts], ['signin.aws.amazon.com', 'console.aws.amazon.com']);
  assert.deepEqual({ ...aws.fill }, { email: 'Root user email address', company: 'AWS account name' });
  assert.deepEqual([...aws.press], ['Verify email address']);
  // "Verify email address" sends a code to the email: the person's Enter comes first.
  assert.deepEqual([...aws.confirmPress], ['Verify email address']);
  assert.deepEqual({ ...aws.signedIn }, { urlPrefix: 'https://console.aws.amazon.com/' });
  assert.throws(() => checkRecipe({ ...aws, confirmPress: ['Next'] }), /must be in press/);
  // A recipe still being written loads, but never runs; its note is the message.
  const draft = { slug: 'draft', label: 'Draft', todo: 'read from the live page before shipping', signupUrl: 'https://example.com/signup', hosts: 'todo', fill: 'todo', signedIn: 'todo' };
  assert.equal(checkRecipe(draft).todo, 'read from the live page before shipping');
  assert.throws(() => runnableRecipe(draft, { env: {} }), /draft recipe is not ready: read from the live page before shipping/);
  const fx = await fixtureRecipe();
  assert.equal(checkRecipe(fx).slug, 'fixture');
  assert.throws(() => checkRecipe({ ...fx, extra: 1 }), /unknown key: "extra"/);
  assert.throws(() => checkRecipeFile({ v: 1, recipes: [], more: true }), /unknown key/);
  assert.throws(() => checkRecipe({ ...fx, fill: { email: 'Email', phone: 'Phone' } }), /unknown key: "phone"/);
  assert.throws(() => checkRecipe({ ...fx, signedIn: { urlPrefix: `${FIXTURE}/welcome`, extra: 'x' } }), /unknown key: "extra"/);
  assert.throws(() => runnableRecipe(fx, { env: {} }), /for the tests only/);
  assert.throws(() => checkRecipe({ ...fx, hosts: ['*.amazonaws.com', 'fixture.scarloop.test'] }), /shared-hosting/);
});

test('browser choice: SCARLOOP_CHROMIUM wins, then Google Chrome, then Homebrew Chromium', async () => {
  const { CHROME_PATHS, DEFAULT_CHROMIUM, chooseChromium } = await localMod();
  assert.equal(chooseChromium({ env: { SCARLOOP_CHROMIUM: '/x/chromium' }, exists: () => true }), '/x/chromium');
  assert.equal(chooseChromium({ env: {}, exists: (p) => p === CHROME_PATHS[1] }), CHROME_PATHS[1]);
  assert.equal(chooseChromium({ env: {}, exists: (p) => p === CHROME_PATHS[0] || p === CHROME_PATHS[1] }), CHROME_PATHS[0]);
  assert.equal(chooseChromium({ env: {}, exists: () => false }), DEFAULT_CHROMIUM);
});

test('S3a allow-list: a fill named "Password" is refused by the recipe check, and at run time by the CLI layer before the gate', { skip: SKIP }, async () => {
  const { checkRecipe } = await screenMod();
  const base = await fixtureRecipe();
  assert.throws(() => checkRecipe({ ...base, fill: { email: 'Password' } }), /person's to type/);
  await withSignup({ start: '/signup/both', recipe: { fill: { email: 'Password' } }, test: { skipRecipeCheck: true } }, async ({ handle, events, until }) => {
    const refused = await until((e) => e.type === 'refused' && e.name === 'Password', 'the Password fill to be refused');
    // Sabotage (remove the CLI allow-list): the contract refuses it instead, and this is "contract".
    assert.equal(refused.layer, 'allow_list');
    await until(isState('your_turn:sign_in'), 'the hand-off');
    assert.equal(events.some((e) => e.type === 'gate' && e.name === 'Password'), false, 'the Password field reached the gate');
    assert.equal(agentActs(events).length, 0);
    assert.equal(counter(handle), '0', 'the password field got keystrokes');
  });
});

test('S3b contract: with the allow-list bypassed, checkPersonOnly refuses the secure field and the page gets zero keystrokes', { skip: SKIP }, async () => {
  await withSignup({ start: '/signup/both', recipe: { fill: { email: 'Password' } }, test: { skipRecipeCheck: true, allowList: false } }, async ({ handle, events, until }) => {
    const refused = await until((e) => e.type === 'refused' && e.name === 'Password', 'the Password fill to be refused');
    // Sabotage (checkPersonOnly stubbed to null): the adapter's own line refuses it, and this is "adapter".
    assert.equal(refused.layer, 'contract');
    assert.equal(refused.reason, 'sign_in');
    await until(isState('your_turn:sign_in'), 'the hand-off');
    assert.equal(events.some((e) => e.type === 'gate' && e.name === 'Password'), false);
    assert.equal(counter(handle), '0', 'the password field got keystrokes');
  });
});

// The runner alone, over its sealed stdio (no CLI allow-list, no contract, no adapter): test/raw-runner.mjs.

test('S3c runner: with every host-side line bypassed, the local runner itself refuses to type into the password field', { skip: SKIP }, async () => {
  await withRawRunner(async ({ req, host }) => {
    assert.equal((await req({ op: 'fixture', path: '/signup/both', html: SIGNUP_FIXTURE_PAGES['/signup/both'] })).ok, true);
    const blank = await req({ op: 'tree' });
    assert.equal(blank.ok, true, blank.message);
    const nav = await req({ op: 'navigate', url: `${FIXTURE}/signup/both`, expectOrigin: 'about:blank' });
    assert.equal(nav.ok, true, nav.message);
    const read = await req({ op: 'tree' });
    assert.equal(read.ok, true, read.message);
    const snap = host.buildSnapshot({ app: 'browser', window: read.title, root: read.root });
    const pw = snap.elements.find((e) => e.role === 'securetextfield');
    assert.ok(pw, 'no password field on the page');
    const typed = await req({
      op: 'act', verb: 'type', target: { role: pw.role, name: pw.name, path: pw.path }, value: 'not-the-agents',
      expectOrigin: FIXTURE, expectUrl: read.url, expectDocument: read.documentId,
    });
    // Sabotage (drop the runner's isSecureNode check): the fill lands, this is ok:true and the counter moves.
    assert.equal(typed.ok, false, 'the runner typed into a password field');
    assert.equal(typed.code, 'PERSON_ONLY');
    const after = await req({ op: 'tree' });
    const counted = host.buildSnapshot({ app: 'browser', window: after.title, root: after.root }).elements.find((e) => e.name === COUNTER_NAME);
    assert.equal(counted?.value, '0', 'the password field got keystrokes');
  });
});

test('S4 hand-off: a password page is the person\'s; one clean check is not enough; two on ONE document resume; a clean check on another document starts the count again', { skip: SKIP }, async () => {
  await withSignup({ start: '/signup/password' }, async ({ handle, events, until, screen }) => {
    await until(isState('your_turn:sign_in'), 'your_turn:sign_in');
    // The person finished typing: the form is gone (same document).
    let from = events.length;
    await screen().fixture({ swap: '<p>Thanks, one moment.</p>' });
    const first = await until((e) => e.type === 'check' && e.clean, 'a first clean check', { from });
    assert.equal(first.settled, 1);
    // Sabotage (count one clean check as settled): the state is already "agent" here.
    assert.equal(handle.state, 'your_turn:sign_in', 'one clean check gave the page back');
    // Before the second check: the site moves to another document.
    from = events.length;
    await screen().fixture({ goto: '/signup/clean' });
    const second = await until((e) => e.type === 'check' && e.clean, 'a clean check on the new document', { from });
    assert.notEqual(second.documentId, first.documentId);
    assert.equal(second.settled, 1, 'a clean check on another document did not start the count again');
    assert.equal(handle.state, 'your_turn:sign_in');
    from = events.length;
    await until(isState('agent'), 'the agent to get the page back', { from });
    const lastCheck = events.slice(0, events.findIndex((e, i) => i >= from && isState('agent')(e))).filter((e) => e.type === 'check').at(-1);
    assert.equal(lastCheck.settled, 2);
    assert.equal(lastCheck.documentId, second.documentId);
    assert.equal(agentActs(events).length, 0, 'the agent acted on the person\'s page');
  });
});

test('S4b sign-up path: after the password, /signup/step2 (nothing of the person\'s left) resumes after two clean checks, then the agent finishes', { skip: SKIP }, async () => {
  const recorded = [];
  const asked = [];
  await withSignup({
    start: '/signup/password', values: { company: 'Acme' },
    confirm: async (text) => { asked.push(text); return true; },
    recordAccount: (email, service) => recorded.push([email, service]),
  }, async ({ events, until, screen }) => {
    await until(isState('your_turn:sign_in'), 'your_turn:sign_in');
    const from = events.length;
    await screen().fixture({ goto: '/signup/step2' });
    const t0 = Date.now();
    // Sabotage (resume through assessHandoff): its auth-path rule never completes on a /signup path; this times out.
    await until(isState('agent'), 'the agent to get the page back on /signup/step2', { from, ms: 12_000 });
    assert.ok(Date.now() - t0 < 12_000);
    await until((e) => e.type === 'act' && e.name === 'Company', 'the Company field to be filled', { from });
    await until(isState('done'), 'done', { from });
    assert.equal(asked.length, 1, 'the irreversible "Submit" was not confirmed first');
    assert.match(asked[0], /press Enter to submit the Scarloop test site sign-up form/);
    assert.deepEqual(recorded, [[EMAIL, 'fixture']]);
  });
});

test('confirmPress: a button the recipe lists (aws "Verify email address") asks first; declined, it is never pressed', { skip: SKIP }, async () => {
  const asked = [];
  await withSignup({
    start: '/signup', recipe: { confirmPress: ['Next'] }, values: { name: 'Priya Rao' },
    confirm: async (text) => { asked.push(text); return false; },
  }, async ({ events, until }) => {
    await until(isState('stopped:declined'), 'stopped:declined');
    // Sabotage (drop the confirmPress half of `terminal`): "Next" is pressed unasked and the password page hands off.
    assert.equal(asked.length, 1, '"Next" was not confirmed first');
    assert.match(asked[0], /press Enter to submit the Scarloop test site sign-up form \("Next"\)/);
    assert.equal(events.some((e) => e.type === 'act' && e.verb === 'click'), false, 'a declined press was pressed');
    assert.ok(events.some((e) => e.type === 'act' && e.name === 'Full name'), 'the name value was not typed into its fill field');
  });
});

test('S4c order: on a page with the email AND a password, the email is filled first, then the hand-off starts', { skip: SKIP }, async () => {
  await withSignup({ start: '/signup/both' }, async ({ handle, events, until }) => {
    await until(isState('your_turn:sign_in'), 'your_turn:sign_in');
    const fill = events.findIndex((e) => e.type === 'act' && e.verb === 'type' && e.name === 'Email');
    const handoff = events.findIndex(isState('your_turn:sign_in'));
    // Sabotage (check the hand-off before filling): the hand-off comes first and the email is never filled.
    assert.ok(fill >= 0, 'the email was not filled');
    assert.ok(fill < handoff, 'the hand-off started before the email was filled');
    assert.equal(agentActs(events).filter((e) => e.name === 'Password').length, 0);
    assert.equal(counter(handle), '0');
  });
});

test('S4d flapping page: a 5-second blank interlude, then a code field, goes back to your_turn:mfa with zero acts and no failure', { skip: SKIP }, async () => {
  await withSignup({ start: '/signup/password' }, async ({ events, until, screen }) => {
    await until(isState('your_turn:sign_in'), 'your_turn:sign_in');
    const from = events.length;
    await screen().fixture({ goto: '/signup/interlude' });
    // Sabotage (fail when nothing is left to do and no marker): failed:not_confirmed comes first; this times out.
    await until(isState('your_turn:mfa'), 'your_turn:mfa', { from, ms: 25_000 });
    assert.equal(events.some((e) => e.type === 'state' && /^(failed|stopped):/.test(e.state)), false, 'the screen ended on a flapping page');
    assert.equal(agentActs(events, from).length, 0, 'the agent acted on the interlude or the code field');
  });
});

test('S5 limit: a third screen is queued; exactly two browsers run; it starts when one ends', { skip: SKIP }, async () => {
  const { createScreenManager, MAX_SCREENS } = await screensMod();
  assert.equal(MAX_SCREENS, 2);
  const parent = mkdtempSync(join(tmpdir(), 'qv-screens-limit-'));
  const log = eventLog();
  const manager = createScreenManager({ onEvent: log.onEvent });
  try {
    const recipe = await fixtureRecipe({ signupUrl: `${FIXTURE}/signup/password` });
    const opts = { recipe, email: EMAIL, fixtures: SIGNUP_FIXTURE_PAGES, parentDir: parent };
    const a = manager.start(opts);
    const b = manager.start(opts);
    const c = manager.start(opts);
    assert.deepEqual([a.queued, b.queued, c.queued], [false, false, true]);
    await log.until((e) => e.screen === a.n && e.state === 'your_turn:sign_in', 'screen 1 hand-off');
    await log.until((e) => e.screen === b.n && e.state === 'your_turn:sign_in', 'screen 2 hand-off');
    // Sabotage (MAX_SCREENS 3): the third is not queued (it starts, or fails on a third slot), and this is not "queued".
    assert.equal(manager.list().find((r) => r.n === c.n).state, 'queued');
    assert.deepEqual(manager.list().filter((r) => r.slot !== null).map((r) => r.slot).sort(), [0, 1]);
    assert.equal(browsersUnder(parent).length, 2, 'not exactly two browsers');
    assert.match(manager.summary(), /^screens: 1 fixture ▶ your turn: password · 2 fixture ▶ your turn: password · 3 fixture queued$/);
    manager.stop(a.n);
    assert.equal((await a.result).state, 'stopped:by_person');
    await log.until((e) => e.screen === c.n && e.state === 'your_turn:sign_in', 'screen 3 to start in the freed slot');
    assert.equal(browsersUnder(parent).length, 2, 'not exactly two browsers after the queue moved');
    assert.equal(manager.lines().length, 3);
  } finally {
    manager.stopAll('test_end');
    await manager.idle();
    rmSync(parent, { recursive: true, force: true });
  }
});

test('S10 done: needs the signed-in marker; without it failed:not_confirmed and no has_account', { skip: SKIP }, async () => {
  const { accountsStore } = await accountsMod();
  const home = mkdtempSync(join(tmpdir(), 'qv-signup-home-'));
  try {
    const store = accountsStore(home);
    store.addEmail(EMAIL, 'work');
    const recordAccount = (e, s) => store.recordAccount(e, s);
    await withSignup({ start: '/welcome-pending', recordAccount }, async ({ until }) => {
      // Sabotage (accept done without the marker): this is "done" and the account is recorded.
      await until(isState('failed:not_confirmed'), 'failed:not_confirmed');
    });
    assert.deepEqual(store.load().accounts, [], 'has_account was recorded without the marker');
    await withSignup({ start: '/welcome', recordAccount }, async ({ until }) => {
      await until(isState('done'), 'done');
    });
    assert.deepEqual(store.load().accounts, [{ email: EMAIL, service: 'fixture' }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('S14 CAPTCHA: a page with a reCAPTCHA iframe is your_turn:captcha, and the agent does not act on the page', { skip: SKIP }, async () => {
  await withSignup({ start: '/signup/captcha' }, async ({ events, until }) => {
    // Sabotage (remove the CAPTCHA check): the agent presses "Next" and waits; this times out.
    await until(isState('your_turn:captcha'), 'your_turn:captcha');
    assert.equal(agentActs(events).length, 0, 'the agent acted on the CAPTCHA page');
  });
});
