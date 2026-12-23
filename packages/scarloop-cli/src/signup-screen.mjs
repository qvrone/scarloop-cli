// 3.4-3.6: one mini screen's sign-up loop. The recipe (data, src/signup-recipes.json) says where to start, which hosts
// the browser may reach, which plain fields the agent fills and which buttons it presses, and how "signed in" looks.
// The loop reads the page, FIRST fills the allowed fields, THEN checks for the person's screens (sign-in, code, key,
// payment, terms, consent, CAPTCHA). On a person's screen it hands the page over and waits; it goes on only after two
// clean checks on ONE document. Done needs the signed-in marker read back from the page.
//
// No printing here: every state change and step goes to the `onEvent` callback. This loop does NOT launch the browser:
// the manager launches it and hands this loop exactly `{ adapter, close }` (every act spends a gate receipt) plus a
// read-only `pageHosts()` (the frame host names of the last read, for the CAPTCHA check; no pixels). Three lines stand
// between the agent and a person's field: the CLI allow-list below (S3a), the contract's checkPersonOnly (S3b), and
// the runner itself (S3c).
//
// Take over: the person may take the page from the agent. `takeOver()` sets a flag that is checked just before every
// act; the loop acknowledges it at the top of its next turn (never in the middle of an act), and only then does
// `takeOver()` resolve. A take over refuses a pending confirm. In state `person` the agent never acts; the state has
// the same 15-minute limit as a hand-off. `handBack()` resets the idle clock and goes through the same
// two-clean-checks rule as a hand-off; a page that is still the person's goes to `your_turn:<reason>`.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FIXTURE_HOST, browserRules } from './browser-local.mjs';
import { SERVICE, canonicalEmail } from './signup-accounts.mjs';

export class RecipeError extends Error {
  constructor(message) { super(message); this.name = 'RecipeError'; }
}
const fail = (m) => { throw new RecipeError(m); };

// ------------------------------------------------------------------ recipes (3.4)

/** The only values the agent ever types: the picked email and the person's own name, company and country. */
export const FILL_KEYS = Object.freeze(['email', 'name', 'company', 'country']);
/** A field named like this is the person's, whatever the recipe says (S3a). */
export const PERSON_FIELD = /pass(?:word|code|phrase)?\b|\bpin\b|\bcode\b|\botp\b|one[\s-]*time|verif|card|\bcvv\b|\bcvc\b|expir|secret|token|api[\s_-]*key|security/i;
const FILL_ROLES = new Set(['textfield', 'textarea', 'combobox']);
const PRESS_ROLES = new Set(['button', 'link']);
const RECIPE_KEYS = ['slug', 'label', 'signupUrl', 'hosts', 'fill', 'press', 'confirmPress', 'signedIn', 'testOnly', 'todo'];
const RECIPE_REQUIRED = ['slug', 'label', 'signupUrl', 'hosts', 'fill', 'signedIn'];
const HOST = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
/** Design 10 M3: a `*.suffix` on these would admit every tenant of the platform (the runner refuses them too). */
const SHARED_HOSTING = ['amazonaws.com', 'cloudfront.net', 'azurewebsites.net', 'herokuapp.com', 'github.io', 'vercel.app', 'netlify.app'];
const MAX_HOSTS = 16;
const MAX_PRESS = 8;
const TODO = 'todo';

function keysOnly(o, allowed, required, where) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) fail(`${where} is not an object`);
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) fail(`${where} has an unknown key: ${extra.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  const missing = required.filter((k) => !Object.hasOwn(o, k));
  if (missing.length) fail(`${where} is missing ${missing.join(', ')}`);
}
const shortText = (x, max = 80) => typeof x === 'string' && x.length >= 1 && x.length <= max && x.trim() === x;

function httpsUrl(raw, where) {
  let u;
  try { u = new URL(raw); } catch { fail(`${where} is not a URL`); }
  if (typeof raw !== 'string' || raw.length > 500 || u.protocol !== 'https:' || u.username || u.password || u.port !== '') {
    fail(`${where} must be a plain https URL`);
  }
  return u;
}

const hostAllowed = (hosts, h) => hosts.some((x) => (x.startsWith('*.') ? h.endsWith(x.slice(1)) : h === x));

/**
 * The strict recipe schema (unknown keys refused). A recipe still being written carries `todo` (why it is not ready)
 * and the literal "todo" for its hosts, fill names or signed-in rule; it loads, but never runs (`recipeFor`).
 * Returns a frozen copy.
 */
export function checkRecipe(raw) {
  keysOnly(raw, RECIPE_KEYS, RECIPE_REQUIRED, 'a recipe');
  if (typeof raw.slug !== 'string' || raw.slug.length > 40 || !SERVICE.test(raw.slug)) fail('recipe slug must be a service slug');
  const at = `recipe ${raw.slug}`;
  if (!shortText(raw.label, 60)) fail(`${at}: label must be 1..60 characters`);
  if (raw.todo !== undefined && !shortText(raw.todo, 200)) fail(`${at}: todo must say what is missing`);
  const isTodo = (v) => v === TODO;
  if (raw.todo === undefined && [raw.hosts, raw.fill, raw.signedIn].some(isTodo)) fail(`${at}: a "todo" value needs the recipe's todo note`);
  if (raw.testOnly !== undefined && raw.testOnly !== true) fail(`${at}: testOnly can only be true`);
  const start = httpsUrl(raw.signupUrl, `${at}: signupUrl`);

  let hosts = TODO;
  if (!isTodo(raw.hosts)) {
    if (!Array.isArray(raw.hosts) || raw.hosts.length === 0 || raw.hosts.length > MAX_HOSTS) fail(`${at}: hosts must list 1..${MAX_HOSTS} hosts`);
    for (const h of raw.hosts) {
      if (typeof h !== 'string' || h.length > 253 || !HOST.test(h)) fail(`${at}: "${String(h).slice(0, 80)}" is not a lower-case host name`);
      if (h.startsWith('*.') && SHARED_HOSTING.some((d) => h.slice(2) === d || h.slice(2).endsWith(`.${d}`))) {
        fail(`${at}: "${h}" is on a shared-hosting domain: list the exact host`);
      }
    }
    if (new Set(raw.hosts).size !== raw.hosts.length) fail(`${at}: a host is listed twice`);
    hosts = Object.freeze([...raw.hosts]);
    if (!hosts.includes(start.hostname)) fail(`${at}: the signupUrl host must be listed exactly in hosts`);
  }

  let fill = TODO;
  if (!isTodo(raw.fill)) {
    keysOnly(raw.fill, FILL_KEYS, ['email'], `${at}: fill`);
    for (const [key, name] of Object.entries(raw.fill)) {
      if (!shortText(name)) fail(`${at}: fill.${key} must be the field's accessible name (1..80 characters)`);
      // The loader's half: a field named like a secret is never the agent's to fill.
      if (PERSON_FIELD.test(name)) fail(`${at}: fill.${key} names "${name}", which is the person's to type`);
    }
    fill = Object.freeze({ ...raw.fill });
  }

  let press;
  if (raw.press !== undefined) {
    if (!Array.isArray(raw.press) || raw.press.length === 0 || raw.press.length > MAX_PRESS || !raw.press.every((p) => shortText(p))) {
      fail(`${at}: press must list 1..${MAX_PRESS} button names`);
    }
    press = Object.freeze([...raw.press]);
  }

  // Buttons the site's own words do not mark as committing ("Verify email address" sends a code), but which are:
  // each is pressed only after the person's Enter, like a name the contract classes irreversible.
  let confirmPress;
  if (raw.confirmPress !== undefined) {
    if (!Array.isArray(raw.confirmPress) || raw.confirmPress.length === 0 || raw.confirmPress.length > MAX_PRESS || !raw.confirmPress.every((p) => shortText(p))) {
      fail(`${at}: confirmPress must list 1..${MAX_PRESS} button names`);
    }
    if (!raw.confirmPress.every((p) => press?.includes(p))) fail(`${at}: every confirmPress name must be in press`);
    confirmPress = Object.freeze([...raw.confirmPress]);
  }

  let signedIn = TODO;
  if (!isTodo(raw.signedIn)) {
    keysOnly(raw.signedIn, ['urlPrefix', 'marker'], ['urlPrefix'], `${at}: signedIn`);
    const p = httpsUrl(raw.signedIn.urlPrefix, `${at}: signedIn.urlPrefix`);
    if (hosts !== TODO && !hostAllowed(hosts, p.hostname)) fail(`${at}: signedIn.urlPrefix must be on a listed host`);
    if (raw.signedIn.marker !== undefined && !shortText(raw.signedIn.marker)) fail(`${at}: signedIn.marker must be 1..80 characters`);
    signedIn = Object.freeze({ urlPrefix: raw.signedIn.urlPrefix, ...(raw.signedIn.marker !== undefined ? { marker: raw.signedIn.marker } : {}) });
  }

  return Object.freeze({
    slug: raw.slug, label: raw.label, signupUrl: raw.signupUrl, hosts, fill, signedIn,
    ...(press ? { press } : {}), ...(confirmPress ? { confirmPress } : {}), ...(raw.testOnly ? { testOnly: true } : {}), ...(raw.todo !== undefined ? { todo: raw.todo } : {}),
  });
}

/** The whole file {v:1, recipes:[…]}, checked strictly on load. One recipe per slug. */
export function checkRecipeFile(doc) {
  keysOnly(doc, ['v', 'recipes'], ['v', 'recipes'], 'signup-recipes.json');
  if (doc.v !== 1) fail('signup-recipes.json: unknown version');
  if (!Array.isArray(doc.recipes)) fail('signup-recipes.json: recipes must be a list');
  const out = doc.recipes.map(checkRecipe);
  const slugs = out.map((r) => r.slug);
  if (new Set(slugs).size !== slugs.length) fail('signup-recipes.json: a slug is listed twice');
  return Object.freeze(out);
}

export const RECIPES_URL = new URL('./signup-recipes.json', import.meta.url);
export function loadRecipes(url = RECIPES_URL) {
  let doc;
  try { doc = JSON.parse(readFileSync(url, 'utf8')); } catch (e) { fail(`signup-recipes.json could not be read (${e?.code ?? 'not JSON'})`); }
  return checkRecipeFile(doc);
}

/**
 * The recipe a screen may RUN: checked, and refused when it is still `todo` (that note is the message) or, outside
 * the tests, when it is the test site's.
 */
export function runnableRecipe(recipe, { env = process.env } = {}) {
  const r = checkRecipe(recipe);
  if (r.todo !== undefined) fail(`the ${r.slug} recipe is not ready: ${r.todo}`);
  if (r.testOnly && env.NODE_ENV !== 'test') fail(`the ${r.slug} recipe is for the tests only`);
  return r;
}

export function recipeFor(slug, { env = process.env, recipes = loadRecipes() } = {}) {
  const r = recipes.find((x) => x.slug === slug);
  if (!r) fail(`no sign-up recipe for ${JSON.stringify(String(slug).slice(0, 40))} (known: ${recipes.filter((x) => !x.testOnly).map((x) => x.slug).join(', ')})`);
  return runnableRecipe(r, { env });
}

// ------------------------------------------------------------------ CAPTCHA (3.6)

/** Frame hosts that serve a challenge (a suffix match). */
const CAPTCHA_FRAME_SUFFIXES = ['recaptcha.net', 'hcaptcha.com', 'arkoselabs.com', 'funcaptcha.com', 'challenges.cloudflare.com'];
/** reCAPTCHA's frames come from these exact Google hosts (`/recaptcha/…`); the frame list carries hosts, not paths. */
const CAPTCHA_FRAME_EXACT = ['www.google.com', 'google.com', 'www.recaptcha.net'];
const CAPTCHA_NAME = /\brecaptcha\b|\bhcaptcha\b|\bcaptcha\b|i['’]?m not a robot|\bsecurity check\b|\bverify (?:that )?you(?:['’]re| are) (?:a )?human\b/i;

function* rawNames(el, depth = 0) {
  if (!el || typeof el !== 'object' || depth > 200) return;
  if (typeof el.name === 'string') yield el.name;
  for (const c of Array.isArray(el.children) ? el.children : []) yield* rawNames(c, depth + 1);
}

/** A CAPTCHA on the page: a challenge frame's host, or an iframe title / element name that says so. Always the person's. */
export function captchaCheck({ frames = [], raw = null, title = null } = {}) {
  for (const f of frames) {
    const h = String(f).toLowerCase();
    if (CAPTCHA_FRAME_EXACT.includes(h) || CAPTCHA_FRAME_SUFFIXES.some((d) => h === d || h.endsWith(`.${d}`))) return { reason: 'captcha', via: 'frame' };
  }
  if (typeof title === 'string' && CAPTCHA_NAME.test(title)) return { reason: 'captcha', via: 'title' };
  for (const n of rawNames(raw)) if (CAPTCHA_NAME.test(n)) return { reason: 'captcha', via: 'name' };
  return null;
}

/** Doc 2.3: the page itself says the email already has an account (fixed phrases only; never "Already have one? Sign in"). */
const ACCOUNT_EXISTS = /\baccount (?:with this (?:email|address) )?already exists\b|\b(?:email|address) (?:is )?already (?:registered|in use|taken)\b/i;

// ------------------------------------------------------------------ one screen (3.5)

/** Plain words for the hand-off reasons, for the terminal line ("screen 2: your turn — password"). */
const REASON_WORDS = Object.freeze({
  sign_in: 'password', mfa: 'one-time code', captcha: 'CAPTCHA', api_key: 'API key', payment: 'payment',
  terms: 'terms', oauth_consent: 'access consent',
});
export const reasonWords = (r) => REASON_WORDS[r] ?? String(r);

/** Most acts (fills, presses, navigations) one screen takes before it stops and asks (contract stepsPerTask). */
export const MAX_SCREEN_ACTS = 60;
/** After an act, the page gets this long before the next read. */
const AFTER_ACT_MS = 300;
/** Consecutive failed page reads (not an off-list page, not a gone browser) before the screen gives up. */
const READ_FAILURES = 3;

/**
 * The recipe a screen runs, checked (`runnableRecipe`), or as given with the test switch `skipRecipeCheck`. The
 * manager calls it before it launches the browser; `startSignupScreen` calls it again.
 */
export function screenRecipe(opts = {}) {
  if (opts.test !== undefined && process.env.NODE_ENV !== 'test') throw new RecipeError('the screen\'s test switches are test-only');
  return opts.test?.skipRecipeCheck === true ? opts.recipe : runnableRecipe(opts.recipe);
}

const isFinalState = (s) => s === 'done' || s.startsWith('stopped:') || s.startsWith('failed:');
/** Test-only timings (`test.timing`): how often the page is read and the 15-minute limit, shortened. */
const timingOverride = (v, min, max) => (Number.isSafeInteger(v) && v >= min && v <= max ? v : undefined);

/**
 * Start one screen on a browser the caller launched. Returns at once with a handle; the loop runs until a final
 *   state. browser EXACTLY `{ adapter, close }`: the agent's adapter and the browser's close pageHosts() read-only:
 *   the frame host names of the last page read (CAPTCHA check, 3.6); no pixels recipe a recipe (checked here:
 *   `runnableRecipe`) email the picked email (canonical) values { name?, company?, country? }: the person's own,
 *   typed only into the recipe's fill fields onEvent(e) every state change and step:
 *   {type:'state'|'handoff'|'act'|'refused'|'gate'|'check'|'confirm'|
 *                  'takeover'|'handback'|'recorded', screen, …}; never a value from the page, never a typed value,
 *                  never a picture
 *   confirm(text, {signal})  awaited before a press the contract classes irreversible; true presses it. `signal`
 *                  aborts when a take over refuses it (the terminal can drop its question)
 *   recordAccount(email, service)  called once on `done` (has_account)
 *   fixtures       tests only: the screen runs on the fixture site
 *   test           tests only: { allowList: false, skipRecipeCheck: true, timing: { intervalMs, limitMs },
 *                  beforePerform({verb, role, name}) — awaited after an allowed gate verdict, before the take-over check }
 *   rules          seam (tests); default the host bundle's rules
 * Handle: { id, state, since, done: Promise<{state, email, service, acts}>, stop(why), takeOver(), handBack(),
 *   elements() }.
 * States: starting, agent, your_turn:<reason>, person, waiting_page, done, stopped:<why>, failed:<code>.
 */
export function startSignupScreen(opts = {}) {
  const testing = process.env.NODE_ENV === 'test';
  const t = opts.test ?? {};
  const recipe = screenRecipe(opts);
  const browser = opts.browser;
  if (!browser || typeof browser.adapter !== 'object' || typeof browser.close !== 'function') {
    throw new RecipeError('a screen needs its browser: { adapter, close }');
  }
  const pageHosts = typeof opts.pageHosts === 'function' ? opts.pageHosts : () => [];
  const email = canonicalEmail(opts.email);
  const values = { ...(opts.values ?? {}), email };
  const id = opts.id ?? 1;

  let state = 'starting';
  let since = Date.now();
  let stopWhy = null;
  let wake = null;
  let stopNow;
  const stopped = new Promise((resolve) => { stopNow = resolve; });
  let lastElements = [];

  const emit = (e) => { try { opts.onEvent?.({ ...e, screen: id, service: recipe.slug }); } catch { /* a listener never breaks the screen */ } };
  const setState = (next, extra = {}) => {
    if (next === state) return;
    state = next;
    since = Date.now();
    emit({ type: 'state', state, ...extra });
  };
  // ---- take over. `takeoverWanted` is the flag checked just before every act; the loop acknowledges it at the top of
  // its next turn and resolves every waiter of takeOver() then, not before.
  let takeoverWanted = false;
  let handbackWanted = false;
  let takeoverWaiters = [];
  /** Set while a confirm is pending: a take over refuses it. */
  let refuseConfirm = null;
  const ackTakeover = (ok) => {
    const waiters = takeoverWaiters;
    takeoverWaiters = [];
    for (const w of waiters) w({ ok, state });
  };

  const sleep = (ms) => new Promise((resolve) => {
    if (stopWhy !== null || takeoverWanted || handbackWanted) { resolve(); return; }
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });

  let actsTaken = 0;
  let recorded = false;
  const done = run().then((final) => {
    ackTakeover(false);
    return { state: final, email, service: recipe.slug, acts: actsTaken };
  });

  async function run() {
    await Promise.resolve();
    emit({ type: 'state', state: 'starting' });
    try {
      let rules = opts.rules;
      if (!rules) {
        try { rules = await browserRules(); } catch (e) { return finish(e?.code === 'NOT_INSTALLED' ? 'failed:not_installed' : 'failed:internal'); }
      }
      const H = rules.HANDOFF_LIMITS;
      const over = testing && t.timing ? t.timing : {};
      const timing = {
        interval: timingOverride(over.intervalMs, 50, 60_000) ?? H.watchIntervalMs,
        settle: H.watchSettleChecks,
        limit: timingOverride(over.limitMs, 500, H.timeoutMs) ?? H.timeoutMs,
      };
      if (stopWhy !== null) return finish(`stopped:${stopWhy}`);
      return finish(await loop(browser, rules, timing));
    } catch (e) {
      emit({ type: 'error', message: String(e?.message ?? e).slice(0, 200) });
      return finish('failed:internal');
    } finally {
      await Promise.resolve(browser.close()).catch(() => undefined);
    }
  }
  function finish(final) {
    setState(final);
    return final;
  }

  const allowedUrl = (url) => {
    let u;
    try { u = new URL(url); } catch { return false; }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443')) return false;
    if (opts.fixtures !== undefined && u.hostname === FIXTURE_HOST) return true;
    return hostAllowed(recipe.hosts, u.hostname);
  };

  async function loop(screenBrowser, rules, timing) {
    const { adapter } = screenBrowser;
    let failures = 0;
    /** One read: the redacted tree, the gate's snapshot, the frame hosts and the page identity. */
    const read = async ({ blankOk = false } = {}) => {
      for (;;) {
        try {
          const cap = await adapter.capture('browser');
          const page = adapter.page;
          if (!(blankOk && page.url === 'about:blank') && !allowedUrl(page.url)) return { stop: 'stopped:off_allowlist' };
          const snapshot = rules.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
          failures = 0;
          lastElements = snapshot.elements.map((e) => ({ role: e.role, name: e.name ?? null, ...(typeof e.value === 'string' ? { value: e.value } : {}) }));
          return { snapshot, raw: cap.root, title: cap.window ?? null, frames: pageHosts(), page, url: page.url };
        } catch (e) {
          if (e?.code === 'OFF_ALLOWLIST') return { stop: 'stopped:off_allowlist' };
          if (e?.code === 'BROWSER_GONE') return { stop: 'failed:browser_gone' };
          failures += 1;
          if (failures >= READ_FAILURES) return { stop: 'failed:read_failed' };
          await sleep(AFTER_ACT_MS);
          if (stopWhy !== null) return { stop: `stopped:${stopWhy}` };
        }
      }
    };

    /** One action through the gate: a receipt for exactly this element, spent by the adapter on the decided page. */
    const act = async (p, el, verb, value, { terminal = false, approved = false } = {}) => {
      if (actsTaken >= MAX_SCREEN_ACTS) return { stop: 'failed:too_many_steps' };
      const verdict = rules.evaluateGate({
        snapshot: p.snapshot,
        action: {
          verb, ref: el.ref, perceivedRole: el.role, perceivedName: el.name ?? null,
          ...(value !== undefined ? { payload: { value } } : {}), reversibility: terminal ? 'terminal' : 'reversible',
        },
        policy: undefined,
        autonomy: {
          level: 3, caps: { maxActionsPerHour: MAX_SCREEN_ACTS }, usage: { actionsThisHour: actsTaken },
          // The person's Enter on the terminal line is the approval of THIS press, and only of it.
          ...(approved ? { approvalToken: `person-enter:${randomBytes(12).toString('hex')}` } : {}),
        },
      });
      emit({ type: 'gate', verb, role: el.role, name: el.name ?? null, allowed: verdict.allowed === true, ...(verdict.allowed ? {} : { code: verdict.code }) });
      if (!verdict.allowed) return { refused: verdict.code };
      const target = { role: verdict.element.role, name: verdict.element.name ?? null, path: [...(verdict.element.path ?? [])] };
      // Tests only (row V7b): awaited between the gate's verdict and the take-over check below, so a test can land a
      // take over in exactly that window. Honoured only when NODE_ENV is 'test' (screenRecipe refuses `test` elsewhere).
      if (testing && typeof t.beforePerform === 'function') await t.beforePerform({ verb, role: el.role, name: el.name ?? null });
      // §11.5 M4: the take-over flag, checked just before EVERY act. The person asked for the page: nothing is sent.
      if (takeoverWanted || state === 'person') return { takeover: true };
      try {
        await adapter.performAt(p.page)({ verb, target, ...(value !== undefined ? { payload: value } : {}), receipt: verdict.receipt });
      } catch (e) {
        const code = String(e?.code ?? 'ACT_FAILED');
        if (code === 'PERSON_ONLY') emit({ type: 'refused', layer: 'adapter', role: el.role, name: el.name ?? null, reason: 'person_only' });
        else emit({ type: 'act_failed', verb, role: el.role, name: el.name ?? null, code });
        if (code === 'OFF_ALLOWLIST') return { stop: 'stopped:off_allowlist' };
        if (code === 'BROWSER_GONE') return { stop: 'failed:browser_gone' };
        return { failed: code };
      }
      actsTaken += 1;
      emit({ type: 'act', verb, role: el.role, name: el.name ?? null, ...(verb === 'navigate' ? { url: value } : {}) });
      return { ok: true };
    };

    /** Doc 3.5 step 3 and 3.6: the person's screens, in order. Null when the page is the agent's. */
    const personScreen = (p) => {
      const d = rules.detectHandoff(p.snapshot) ?? rules.detectHandoffScreen(p.snapshot, p.raw);
      if (d) return d.reason;
      return captchaCheck({ frames: p.frames, raw: p.raw, title: p.title }) ? 'captcha' : null;
    };

    // ---- 2. launch done: the first page is the browser's blank one; go to the sign-up page through the gate.
    let p = await read({ blankOk: true });
    if (p.stop) return p.stop;
    const bar = p.snapshot.elements.find((e) => e.role === 'addressbar');
    if (!bar) return 'failed:no_address_bar';
    const nav = await act(p, bar, 'navigate', recipe.signupUrl);
    if (nav.stop) return nav.stop;
    if (!nav.ok) return nav.refused ? 'failed:gate_refused' : 'failed:navigation_failed';
    setState('agent');

    // ---- 3. the loop
    let handoffAt = 0;
    let settled = 0;
    let cleanPage = null;
    let idleSince = Date.now();
    let doneChecks = 0;
    let donePage = null;
    const refusedHere = new Set();
    const typed = new Map();
    const pressed = new Set();
    const elKey = (page, el) => `${page.documentId}\u0000${el.role}\u0000${el.name ?? ''}\u0000${(el.path ?? []).join('\u0001')}`;

    /** After a hand back: the same two-clean-checks rule as a hand-off, timed from the hand back (idleSince). */
    let resuming = false;
    let personSince = 0;

    const handOff = (reason) => {
      setState(`your_turn:${reason}`, { reason, words: reasonWords(reason) });
      emit({ type: 'handoff', reason, words: reasonWords(reason) });
      handoffAt = Date.now();
      settled = 0;
      cleanPage = null;
      resuming = false;
      // No window is raised. The terminal line and the bell tell the person; the page is on its tile.
    };

    for (;;) {
      if (stopWhy !== null) return `stopped:${stopWhy}`;

      // ---- §11.5 M4: the take over is acknowledged HERE, at the top of a turn, never in the middle of an act.
      if (takeoverWanted) {
        takeoverWanted = false;
        handbackWanted = false;
        resuming = false;
        personSince = Date.now();
        setState('person');
        emit({ type: 'takeover' });
        ackTakeover(true);
      }

      // ---- the person took the page: the agent only watches it (host check, elements) until it is handed back.
      if (state === 'person') {
        if (handbackWanted) {
          handbackWanted = false;
          // §11.5 M4: a long hold never times out the moment it ends.
          idleSince = Date.now();
          settled = 0;
          cleanPage = null;
          resuming = true;
          setState('waiting_page');
          emit({ type: 'handback' });
        } else {
          if (Date.now() - personSince > timing.limit) return 'stopped:timeout';
          p = await read();
          if (p.stop) return p.stop;
          await sleep(timing.interval);
          continue;
        }
      }

      p = await read();
      if (p.stop) return p.stop;
      if (takeoverWanted) continue;

      // ---- the person has (or just gave back) the page: wait for it to be clean on one document (design 9 M3).
      if (state.startsWith('your_turn:') || resuming) {
        const reason = personScreen(p);
        if (reason === null) {
          if (cleanPage !== null && rules.samePageIdentity(cleanPage, p.page)) settled += 1;
          else { settled = 1; cleanPage = { ...p.page }; }
        } else {
          settled = 0;
          cleanPage = null;
          // A hand back on a page that is still the person's is a hand-off (your_turn:<reason>).
          if (state !== `your_turn:${reason}`) handOff(reason);
        }
        emit({ type: 'check', clean: reason === null, settled, documentId: p.page.documentId });
        if (settled >= timing.settle) {
          settled = 0;
          cleanPage = null;
          resuming = false;
          idleSince = Date.now();
          setState('agent');
          continue;
        }
        if (Date.now() - (resuming ? idleSince : handoffAt) > timing.limit) return 'stopped:timeout';
        await sleep(timing.interval);
        continue;
      }

      // ---- the agent's page. FIRST fill every allowed field present (S4c), one act per read.
      let acted = null;
      for (const key of FILL_KEYS) {
        if (acted) break;
        const name = recipe.fill[key];
        const value = values[key];
        if (typeof name !== 'string' || typeof value !== 'string' || value === '') continue;
        for (const el of p.snapshot.elements.filter((e) => e.name === name)) {
          const k = elKey(p.page, el);
          if (refusedHere.has(k) || el.value === value || (typed.get(k) ?? 0) >= 2) continue;
          // The CLI's own allow-list, before the contract and the gate.
          if (t.allowList !== false) {
            const why = allowListProblem(key, el);
            if (why) { refusedHere.add(k); emit({ type: 'refused', layer: 'allow_list', role: el.role, name, reason: why }); continue; }
          }
          const verb = el.role === 'combobox' ? 'select' : 'type';
          // The contract's rule for person-only fields, whatever the allow-list said.
          const person = rules.checkPersonOnly(verb, el);
          if (person) { refusedHere.add(k); emit({ type: 'refused', layer: 'contract', role: el.role, name, reason: person.reason }); continue; }
          typed.set(k, (typed.get(k) ?? 0) + 1);
          acted = await act(p, el, verb, value);
          // Not sent (the person took the page first): this try does not count.
          if (acted.takeover) typed.set(k, typed.get(k) - 1);
          break;
        }
      }
      if (acted) {
        if (acted.takeover) continue;
        if (acted.stop) return acted.stop;
        if (acted.ok) { idleSince = Date.now(); if (state !== 'agent') setState('agent'); }
        await sleep(AFTER_ACT_MS);
        continue;
      }

      // ---- THEN the person's screens (S4, S14).
      const reason = personScreen(p);
      if (reason !== null) { handOff(reason); await sleep(timing.interval); continue; }

      // ---- doc 2.3: the site says this email already has an account.
      if ([...rawNames(p.raw)].some((n) => ACCOUNT_EXISTS.test(n))) {
        recordOnce(email);
        return 'failed:account_exists';
      }

      // ---- 4. done only with the signed-in marker read back, on the signed-in page.
      if (p.url.startsWith(recipe.signedIn.urlPrefix)) {
        const marker = recipe.signedIn.marker;
        const holds = marker !== undefined
          ? p.snapshot.elements.some((e) => e.name === marker) || [...rawNames(p.raw)].includes(marker)
          : rules.hasSignedInMarker(p.snapshot);
        if (holds) {
          recordOnce(email);
          return 'done';
        }
        if (donePage !== null && rules.samePageIdentity(donePage, p.page)) doneChecks += 1;
        else { doneChecks = 1; donePage = { ...p.page }; }
        if (doneChecks >= timing.settle) return 'failed:not_confirmed';
        await sleep(timing.interval);
        continue;
      }
      doneChecks = 0;
      donePage = null;

      // ---- the recipe's buttons, each once per document. A person-only button opens the hand-off.
      for (const name of recipe.press ?? []) {
        if (acted) break;
        const hits = p.snapshot.elements.filter((e) => PRESS_ROLES.has(e.role) && e.name === name && !(e.state ?? []).includes('disabled'));
        if (hits.length !== 1) continue;
        const el = hits[0];
        const k = elKey(p.page, el);
        if (pressed.has(k)) continue;
        const person = rules.checkPersonOnly('click', el);
        if (person) { acted = { handoff: person.reason }; break; }
        pressed.add(k);
        const terminal = rules.nameReversibility('click', el) === 'terminal' || (recipe.confirmPress ?? []).includes(name);
        if (terminal) {
          const text = `press Enter to submit the ${recipe.label} sign-up form ("${name}")`;
          emit({ type: 'confirm', text });
          // §11.5 M4: a take over while this waits refuses it (the press is not made; the person has the page).
          const abort = new AbortController();
          const refused = new Promise((resolve) => { refuseConfirm = () => resolve('take_over'); });
          if (takeoverWanted) refuseConfirm();
          let answer = false;
          try {
            answer = await Promise.race([
              Promise.resolve(opts.confirm?.(text, { signal: abort.signal })).then((v) => v === true),
              stopped.then(() => false),
              refused,
            ]);
          } catch { answer = false; }
          refuseConfirm = null;
          if (answer === 'take_over') {
            abort.abort();
            emit({ type: 'confirmed', text, yes: false, why: 'take_over' });
            // Not pressed: after the hand back it may be asked again.
            pressed.delete(k);
            acted = { takeover: true };
            break;
          }
          const yes = answer === true;
          emit({ type: 'confirmed', text, yes });
          if (stopWhy !== null) return `stopped:${stopWhy}`;
          if (!yes) return 'stopped:declined';
          // The page may have changed while the person read the line: act only on a fresh read of the same document.
          const again = await read();
          if (again.stop) return again.stop;
          const same = again.snapshot.elements.filter((e) => PRESS_ROLES.has(e.role) && e.name === name);
          if (!rules.samePageIdentity(again.page, p.page) || same.length !== 1) { acted = { failed: 'PAGE_CHANGED' }; break; }
          acted = await act(again, same[0], 'click', undefined, { terminal: true, approved: true });
        } else {
          acted = await act(p, el, 'click');
        }
        if (acted?.takeover) pressed.delete(k);
      }
      if (acted?.handoff) { handOff(acted.handoff); await sleep(timing.interval); continue; }
      if (acted) {
        if (acted.takeover) continue;
        if (acted.stop) return acted.stop;
        if (acted.ok) { idleSince = Date.now(); if (state !== 'agent') setState('agent'); }
        await sleep(AFTER_ACT_MS);
        continue;
      }

      // ---- nothing left to do on this page: keep watching it (design 10 M5), never a false failure.
      if (state !== 'waiting_page') setState('waiting_page');
      if (Date.now() - idleSince > timing.limit) return 'stopped:timeout';
      await sleep(timing.interval);
    }
  }

  function recordOnce(e) {
    if (recorded) return;
    recorded = true;
    try {
      opts.recordAccount?.(e, recipe.slug);
      emit({ type: 'recorded', email: e });
    } catch (err) {
      emit({ type: 'record_failed', message: String(err?.message ?? err).slice(0, 160) });
    }
  }

  return {
    id,
    get state() { return state; },
    get since() { return since; },
    done,
    /** Ends the screen (its browser closes); the final state is stopped:<why>. */
    stop(why = 'by_person') {
      if (stopWhy === null) stopWhy = /^[a-z_]{1,30}$/.test(why) ? why : 'by_person';
      stopNow();
      wake?.();
    },
    /**
     * §11.1 / §11.5 M4: the person takes the page. Resolves `{ ok: true, state: 'person' }` only once the loop has
     * acknowledged it (no act is in flight then, and none follows until the hand back); `{ ok: false, state }` when
     * the screen is starting or has ended. A pending confirm is refused.
     */
    takeOver() {
      if (state === 'starting' || isFinalState(state) || stopWhy !== null) return Promise.resolve({ ok: false, state });
      if (state === 'person' && !handbackWanted) return Promise.resolve({ ok: true, state });
      takeoverWanted = true;
      handbackWanted = false;
      const acked = new Promise((resolve) => { takeoverWaiters.push(resolve); });
      refuseConfirm?.();
      wake?.();
      return acked;
    },
    /** The person gives the page back: `{ ok }` at once; the agent resumes only after two clean checks. */
    handBack() {
      if (state !== 'person' || takeoverWanted) return { ok: false, state };
      handbackWanted = true;
      wake?.();
      return { ok: true, state };
    },
    /** The page's elements as the agent last read them (redacted: role, name, value). For tests and /screens only. */
    elements: () => lastElements.map((e) => ({ ...e })),
  };
}

/** The CLI's allow-list for one fill: a known key, a plain field, a name that is not a secret's, nothing hidden. */
export function allowListProblem(key, el) {
  if (!FILL_KEYS.includes(key)) return 'not a field Scarloop fills';
  if (!FILL_ROLES.has(el.role)) return `a ${el.role} is not a plain field`;
  if (PERSON_FIELD.test(el.name ?? '')) return 'a field named like a secret is the person\'s';
  if (el.redacted !== undefined) return 'a field whose value is hidden is the person\'s';
  return null;
}
