// The browse host core. One host per harness; one screen per run per host; reads and navigations only.
//
//   browseHalf(launched)  the host's own split of a launch result: exactly { adapter, close, frames, observe }, frozen.
//                         Nothing else of the launch result is kept (I4): the host holds no person's half of a screen.
//   hostsFor(host)        the exact host plus `*.<registrable domain>`, or the exact host alone for an exact-only site (D5)
//   createBrowseHost(...) per run: a screen taken through the cross-process pool (D6), a gated load (the address bar and
//                         the gate, as the sign-up loop acts), settled reads (D8 (2)), a read-back (D8), and the bounds (D16)
//
// W1b-2b adds (3.2-3.4, D2, D5, D16): `follow` (a navigation to the exact address of a link the page showed, never a
// click), the reopen of a screen when the site moves the browser to another host of the same site, the hand-off and
// CAPTCHA screens (the read ends with a closed word; nothing is typed or pressed), and the declared result budget,
// derived from a token allowance by the library's own function; every text field of a reply counts against it.
//
// Not here (named slices): grounding of a target, the tools and their offer (W1c). A caller that reaches `navigate` today
// has already decided the address is allowed to be loaded; this file decides only what loads, how it is read back and how much.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { launchLocalBrowser, browserRules } from './browser-local.mjs';
import { ownHostRule } from './site-memory/psl.mjs';
import { groundNavigation } from './site-memory/link-ground.mjs';
import { linkMethodOf } from './site-memory/page-reader.mjs';
import { captchaCheck } from './signup-screen.mjs';

/** D16: the allowance the declared result budget is derived from (8,000 tokens: about one long documentation page). DESIGN. */
export const BROWSE_TOKEN_ALLOWANCE = 8_000;

/** D16 and D8, one place. Every number is DESIGN (the design says so) except where a code line is named there. */
export const BROWSE_LIMITS = Object.freeze({
  /** per run */
  maxCalls: 40,
  maxLoads: 20,
  maxHosts: 4,
  maxBrowseMs: 10 * 60_000,
  maxReturnedChars: 400_000,
  /** one reply: contextResultBudgetChars(BROWSE_TOKEN_ALLOWANCE), derived by the library's function (host.resultBudgetChars()) */
  textChars: 16_000,
  maxLinks: 150,
  /** a link's name as the model sees it (and the title, TITLE_CHARS): clipped at the source so it counts against the budget */
  linkNameChars: 200,
  /** an address as the model sees it (the page controls it): clipped at the source, with a marker, so it counts against the budget */
  addressChars: 300,
  /** a redirect to another host of the site reopens the screen at most this many times in one call (DESIGN) */
  maxReopens: 2,
  /** D6: a browse call waits at most this long for a place */
  slotWaitMs: 60_000,
  settleMaxReads: 8,
  settleGapMs: 300,
  settleQuietMs: 500,
  /** D6: a screen with no call for this long is closed */
  idleCloseMs: 5 * 60_000,
});

/** The closed list of read-back words (section 3.4) that this slice speaks. */
export const WORDS = Object.freeze({
  arrived: 'arrived',
  answered: (n) => `the site answered ${n}`,
  noNewPage: 'the site sent no new page',
  redirected: (path) => `redirected within the site to ${path}`,
  notSettled: 'the page did not settle',
  notLoaded: 'did not load a new page',
  notHttps: 'the site moved you to a page that is not https; its text is not read',
  tooLarge: 'the page is too large to read',
  movedTo: (host) => `the site moved you to ${host}; the browser now works there`,
  signIn: 'needs you to sign in (signed-in browsing comes with the sealed login)',
  humanCheck: 'the site asked for a human check; not worked around',
});

/** The person's screens a browse read stops at, with the closed word each is spoken in (3.2, 3.4). Any other hand-off reason is a page. */
const PERSON_WORDS = Object.freeze({ sign_in: WORDS.signIn, mfa: WORDS.signIn, captcha: WORDS.humanCheck });

export const HIDDEN_ADDRESS = '(address hidden: looks like a credential)';
const BAD_URL = 'browse.navigate takes an https address on one site, with no user name or password';

/** D5: the hosts a screen admits. */
export function hostsFor(host) {
  const h = String(host).toLowerCase();
  const { domain, exactOnly } = ownHostRule(h);
  return exactOnly || typeof domain !== 'string' || domain === '' ? [h] : [h, `*.${domain}`];
}

/**
 * D1: the one place a launch result is split for the browse host. Returns exactly `{ adapter, close, frames, observe }`.
 * Whatever else the launch result carries is dropped here and nowhere else is it read.
 */
export function browseHalf(launched) {
  if (!launched || typeof launched.close !== 'function' || !launched.adapter) throw new TypeError('not a launched screen');
  const frames = typeof launched.frames === 'function' ? () => launched.frames() : () => [];
  const observe = typeof launched.observe === 'function' ? (args) => launched.observe(args) : undefined;
  return Object.freeze({ adapter: launched.adapter, close: () => launched.close(), frames, observe });
}

const sha = (text) => createHash('sha256').update(text).digest('hex');
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const refuse = (bound, guide) => ({ ok: false, refused: guide, bound });

/** The page title as the model gets it: at most 200 characters, a marker when cut (the runner clips the same way at its source). */
const TITLE_CHARS = 200;
const clipTitle = (t) => (typeof t === 'string' && t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS - 3)}...` : t);
/** An address cut at `max` characters, with a marker that says it was cut. */
const clipAddress = (t, max) => (typeof t === 'string' && t.length > max ? `${t.slice(0, max)}...[address cut]` : t);
const clipName = (t, max) => (typeof t === 'string' && t.length > max ? `${t.slice(0, max - 3)}...` : t);

/** Whether a host is on a screen's list: an exact entry, or a subdomain of a listed `*.suffix` (never the bare suffix). */
const admits = (list, host) => list.some((e) => (e.startsWith('*.') ? host.endsWith(e.slice(1)) : e === host));

/** Early refusal of an address that names this machine or a private network; the proxy stays the floor. */
function isLocalHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === 'localhost.localdomain' || isIP(h) !== 0 || /^[0-9.]+$/.test(h);
}
const LOCAL_WORDS = 'local or private addresses are not browsed';
/** The run was cancelled, so its browse call ended without waiting for the page. */
export const CANCELLED_WORDS = 'the run was cancelled; nothing more is loaded';

/** The pieces of an address a credential check reads: path segments, `name=value` pairs, the fragment (as the runner's). */
function addressParts(u) {
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  const parts = u.pathname.split('/').filter((s) => s !== '').map(dec);
  for (const [k, v] of u.searchParams) parts.push(`${k}=${v}`);
  if (u.hash.length > 1) parts.push(dec(u.hash.slice(1)));
  return parts;
}

/**
 * createBrowseHost({ slots, launch, rules, now, sleep, limits, setTimer, clearTimer, contextResultBudgetChars })
 *   slots    the screen pool (screen-slots.mjs): required; a screen is never started without a place from it (D6)
 *   launch   defaults to launchLocalBrowser; tests wrap it to serve fixture pages
 *   rules    defaults to browserRules() (the gate, the snapshot builder, the hand-off rules and the credential check, one bundle)
 *   contextResultBudgetChars  the library's RESULT-BUDGET-1 function (dist/runtime.mjs exports it); default: loaded from there.
 *            The declared budget is `contextResultBudgetChars(BROWSE_TOKEN_ALLOWANCE)`, never a number typed here.
 */
export function createBrowseHost({
  slots, launch = launchLocalBrowser, rules = null, now = () => performance.now(), sleep = defaultSleep,
  limits = {}, setTimer = setTimeout, clearTimer = clearTimeout, contextResultBudgetChars = null,
} = {}) {
  if (!slots || typeof slots.take !== 'function') throw new TypeError('createBrowseHost needs the screen pool (slots)');
  const L = Object.freeze({ ...BROWSE_LIMITS, ...limits });
  let rulesPromise = null;
  const getRules = () => { if (rules) return rules; rulesPromise ??= browserRules(); return rulesPromise; };
  /** D16: the characters of one reply the model is shown whole; a test may lower it with `limits.replyBudgetChars`. */
  let budgetPromise = null;
  const replyBudget = () => {
    if (typeof limits.replyBudgetChars === 'number') return Promise.resolve(limits.replyBudgetChars);
    budgetPromise ??= (async () => {
      const fn = contextResultBudgetChars ?? (await import('../dist/runtime.mjs')).contextResultBudgetChars;
      if (typeof fn !== 'function') throw new TypeError('the result budget function (contextResultBudgetChars) is missing: npm run build');
      return fn(BROWSE_TOKEN_ALLOWANCE);
    })();
    return budgetPromise;
  };
  /** @type {Map<string, any>} */
  const runs = new Map();

  function runOf(key) {
    let run = runs.get(key);
    if (!run) {
      run = {
        key, host: null, screen: null, lease: null, queue: Promise.resolve(), idle: null, generation: 0, lastDoc: '',
        links: new Map(), hostsSeen: new Set(),
        counters: { calls: 0, loads: 0, ms: 0, chars: 0 },
      };
      runs.set(key, run);
    }
    return run;
  }

  // ------------------------------------------------------------------ screens (D5, D6)

  async function closeScreen(run) {
    if (run.idle !== null) { clearTimer(run.idle); run.idle = null; }
    const { screen, lease } = run;
    run.screen = null; run.lease = null; run.host = null; run.links = new Map(); run.lastDoc = '';
    try { await screen?.close(); } finally { lease?.release(); }
  }

  function armIdle(run) {
    if (run.idle !== null) clearTimer(run.idle);
    run.idle = setTimer(() => {
      run.idle = null;
      // Run through the run's own queue: a call in progress finishes first.
      run.queue = run.queue.then(() => closeScreen(run)).catch(() => undefined);
    }, L.idleCloseMs);
    run.idle?.unref?.();
  }

  /** D5, D6: one screen per run per host. Returns null when ready, or a refusal. */
  async function openFor(run, host) {
    if (run.cancelled === true) return refuse('cancelled', CANCELLED_WORDS); // A cancelled run opens no screen
    if (run.screen !== null && run.host === host) return null;
    if (!run.hostsSeen.has(host) && run.hostsSeen.size >= L.maxHosts) {
      return refuse('hosts', `this run has already used ${L.maxHosts} sites; browse at most ${L.maxHosts} different sites in one run`);
    }
    if (run.screen !== null) await closeScreen(run);
    const lease = await slots.take({ purpose: 'browse', timeoutMs: L.slotWaitMs });
    if (!lease) return refuse('screens', 'the browser is busy: both browser places are in use; try again in a minute');
    // Review of #282 (major 1, C10): the run may have been cancelled while it waited for a place: give the place back.
    if (run.cancelled === true) { lease.release(); return refuse('cancelled', CANCELLED_WORDS); }
    let launched;
    try {
      launched = await launch({ slug: 'browse', hosts: hostsFor(host), slot: lease.slot, purpose: 'browse' });
    } catch (error) {
      lease.release();
      return { ok: false, refused: `the browser could not start (${String(error?.code ?? 'LAUNCH_FAILED')})`, bound: 'launch' };
    }
    let half;
    try {
      half = browseHalf(launched);
    } catch {
      // The place and the screen go back together: nothing is left holding either.
      try { await launched?.close?.(); } finally { lease.release(); }
      return { ok: false, refused: 'the browser could not start (BAD_SCREEN)', bound: 'launch' };
    }
    // Review of #282 (major 1, C10): cancelled while the browser started: the new screen closes and its place goes back,
    // so no page loads on it and nothing stays held until the run ends.
    if (run.cancelled === true) { try { await launched?.close?.(); } finally { lease.release(); } return refuse('cancelled', CANCELLED_WORDS); }
    run.screen = half;
    run.lease = lease;
    run.host = host;
    run.hostsSeen.add(host);
    run.links = new Map();
    run.lastDoc = '';
    return null;
  }

  // ------------------------------------------------------------------ reads (D8 (2), D16)

  /** Reads until two consecutive reads agree and the page has been quiet (D8 (2)). */
  async function settledRead(run) {
    const adapter = run.screen.adapter;
    let prev = null;
    let last = null;
    for (let i = 0; i < L.settleMaxReads; i += 1) {
      if (i > 0) await sleep(L.settleGapMs);
      const cap = await adapter.capture('browser');
      const page = adapter.page;
      const state = adapter.readState;
      const cur = {
        documentId: page.documentId, url: page.url, title: clipTitle(cap.window), root: cap.root,
        window: cap.window, windowRedacted: cap.windowRedacted,
        digest: sha(JSON.stringify([cap.window, cap.root])),
        inFlight: state.inFlight, quietMs: state.quietMs, truncated: state.truncated === true,
      };
      if (prev !== null && prev.documentId === cur.documentId && prev.digest === cur.digest
        && cur.inFlight === 0 && typeof cur.quietMs === 'number' && cur.quietMs >= L.settleQuietMs) {
        return { ...cur, settled: true, reads: i + 1 };
      }
      prev = cur;
      last = cur;
    }
    return { ...last, settled: false, reads: L.settleMaxReads };
  }

  /** C9: the address as the model sees it: origin and path (or a hidden mark), parameter NAMES only, no fragment. */
  async function shownAddress(href) {
    return clipAddress(await shownAddressFull(href), L.addressChars);
  }
  async function shownAddressFull(href) {
    let u;
    try { u = new URL(href); } catch { return HIDDEN_ADDRESS; }
    const { nameRedactionReason } = await getRules();
    if (addressParts(u).some((p) => nameRedactionReason(p) !== null)) return `${clipAddress(u.origin, L.addressChars)} ${HIDDEN_ADDRESS}`;
    const names = [...new Set([...u.searchParams.keys()])];
    return `${u.origin}${u.pathname}${names.length > 0 ? `?${names.join('&')}` : ''}`;
  }

  /** Walks the redacted tree: the text outline and the page's links (D16 caps are applied by the caller). */
  function outline(root) {
    const lines = [];
    const links = [];
    const walk = (n, depth) => {
      if (!n || typeof n !== 'object' || depth > 200) return;
      const name = typeof n.name === 'string' ? n.name.trim() : '';
      const kids = Array.isArray(n.children) ? n.children : [];
      if (n.role === 'link') {
        links.push({
          name, href: typeof n.attrs?.href === 'string' ? n.attrs.href : null, hidden: n.attrs?.hrefRedacted === 'credential_pattern',
          method: linkMethodOf(n.attrs),
        });
        if (name !== '') lines.push(name);
        return;
      }
      if (name !== '' && (kids.length === 0 || n.role === 'heading')) lines.push(n.role === 'heading' ? `# ${name}` : name);
      for (const k of kids) walk(k, depth + 1);
    };
    walk(root, 0);
    return { lines, links };
  }

  /**
   * One page as the model gets it, cut to the declared budget (D16). Never an address value, never the fragment.
   * `base` is everything else the reply carries (words, read-back, a followed link, ...): the budget is measured on the
   * WHOLE reply, so no field escapes it (W1b-2a review: a title did). `withhold`: the page is not the model's to read (a
   * person's screen, a page of a host the run could not open): no text, no links, no refs to follow.
   */
  async function render(run, read, base = {}, { withhold = false } = {}) {
    const budget = await budgetOf(run);
    const { lines, links: found } = withhold ? { lines: [], links: [] } : outline(read.root);
    const origin = (() => { try { return new URL(read.url).origin; } catch { return ''; } })();
    const page = { generation: run.generation, host: run.host };
    run.links = new Map();
    const links = [];
    let linksCut = false;
    let n = 0;
    for (const l of found) {
      if (l.href === null) continue;
      let u; try { u = new URL(l.href); } catch { continue; }
      n += 1;
      if (links.length >= L.maxLinks) { linksCut = true; continue; }
      const ref = `l${n}`;
      const name = clipName(l.name, L.linkNameChars);
      if (u.origin !== origin) { links.push({ name, otherSite: clipAddress(u.origin, L.addressChars) }); continue; }
      const address = l.hidden ? HIDDEN_ADDRESS : await shownAddress(l.href);
      run.links.set(ref, { ref, href: l.href, name, address, generation: run.generation, doc: read.documentId });
      links.push({ ref, name, address });
    }
    let text = lines.join('\n');
    let textCut = false;
    if (text.length > L.textChars) { text = text.slice(0, L.textChars); textCut = true; }
    const blocked = (() => {
      const own = new Set(hostsFor(run.host));
      const dom = ownHostRule(run.host).domain;
      return run.screen.frames().filter((h) => !own.has(h) && !(typeof dom === 'string' && h.endsWith(`.${dom}`))).length;
    })();
    const out = {
      ...base, ...page, url: await shownAddress(read.url), title: read.title, status: base.status ?? null, settled: read.settled,
      truncated: read.truncated, text, links, blocked,
    };
    const notes = [];
    if (textCut) notes.push(`page text cut to ${L.textChars} characters`);
    if (linksCut) notes.push(`links cut to ${L.maxLinks}`);
    // The reply must fit the declared budget, its note included: trim the text, then the links, until it does. A link that
    // is cut from the list was not shown, so it is not followable either.
    const size = () => JSON.stringify(out).length;
    const trim = () => {
      let did = false;
      while (size() > budget && (out.text.length > 0 || out.links.length > 0)) {
        did = true;
        if (out.text.length > 0) out.text = out.text.slice(0, Math.max(0, out.text.length - Math.max(64, size() - budget)));
        else { const gone = out.links.pop(); if (gone.ref) run.links.delete(gone.ref); }
      }
      return did;
    };
    // Every string the page can influence is clipped at its source; this is the guard for the rest: if text and links are gone
    // and the reply is still over, every remaining string is clipped, shorter and shorter, until it fits.
    const clipAll = (v, max) => {
      if (typeof v === 'string') return v.length > max ? `${v.slice(0, Math.max(0, max - 3))}...` : v;
      if (Array.isArray(v)) return v.map((x) => clipAll(x, max));
      if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipAll(x, max)]));
      return v;
    };
    const squeeze = () => {
      let did = false;
      for (const max of [200, 80, 32, 8]) {
        if (size() <= budget) break;
        did = true;
        const clipped = clipAll(out, max);
        for (const k of Object.keys(out)) out[k] = clipped[k];
      }
      return did;
    };
    const trimmed = trim();
    const squeezed = squeeze();
    if (trimmed || squeezed) notes.push(`reply cut to fit ${budget} characters`);
    if (notes.length > 0) { out.cut = notes.join('; '); trim(); squeeze(); }
    return out;
  }

  /** The budget one reply may use: the declared one, and never more than the run has left of its total (D16). */
  const budgetOf = async (run) => Math.max(0, Math.min(await replyBudget(), L.maxReturnedChars - run.counters.chars));

  /** 3.2: is this the person's screen (a sign-in, a one-time code, a CAPTCHA)? The reason, or null. Never interacts. */
  async function personOf(run, read) {
    const r = await getRules();
    const snapshot = r.buildSnapshot({ app: 'browser', window: read.window, root: read.root, windowRedacted: read.windowRedacted });
    const found = r.detectHandoff(snapshot) ?? r.detectHandoffScreen(snapshot, read.root);
    if (found && Object.hasOwn(PERSON_WORDS, found.reason)) return found.reason;
    return captchaCheck({ frames: run.screen.frames(), raw: read.root, title: read.window }) ? 'captcha' : null;
  }

  function wordsOfReadError(error) {
    const code = String(error?.code ?? '');
    if (code === 'DOM_TOO_LARGE') return WORDS.tooLarge;
    return `could not read the page (${code || 'READ_FAILED'})`;
  }

  // ------------------------------------------------------------------ the gated load (3.3, D8)

  /** C7: a navigation Chromium aborts (a 204, a download) never produces a page. */
  const aborted = (error) => String(error?.code ?? '') === 'NAVIGATION_FAILED' && /ERR_ABORTED/.test(String(error?.message ?? ''));

  async function loadOnce(run, target) {
    const r = await getRules();
    const adapter = run.screen.adapter;
    const cap = await adapter.capture('browser');
    const decidedOn = adapter.page;
    const snapshot = r.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
    const bar = snapshot.elements.find((e) => e.role === 'addressbar');
    if (!bar) return { stop: 'no address bar on the screen' };
    const verdict = r.evaluateGate({
      snapshot, policy: undefined,
      autonomy: { level: 3, caps: { maxActionsPerHour: 1_000 }, usage: { actionsThisHour: run.counters.loads } },
      action: { verb: 'navigate', ref: bar.ref, perceivedRole: bar.role, perceivedName: bar.name, payload: { value: target.href }, reversibility: 'reversible' },
    });
    if (verdict.allowed !== true) return { stop: `the load was not allowed (${String(verdict.code ?? 'gate')})` };
    let reply = null;
    let failure = null;
    try {
      reply = await adapter.performAt(decidedOn)({
        verb: 'navigate', target: { role: bar.role, name: bar.name, path: bar.path }, payload: target.href, receipt: verdict.receipt,
      });
    } catch (error) {
      failure = error;
    }
    return { beforeDoc: decidedOn.documentId, reply, failure };
  }

  const loadsGuide = () => `this run has loaded ${L.maxLoads} pages; start a new run to browse more`;

  /**
   * Everything a load says: one list of words from the reads, never from `navigate`'s own url (D8, RUN:644).
   * `extra` is carried into the reply before it is measured against the budget (a follow's `followed`). `hop` counts the
   * screen reopens of this one call (D5).
   */
  async function load(run, target, { extra = {}, hop = 0, admit = null } = {}) {
    // Review of #282 (major 1, C10): a cancelled run loads nothing more, whatever opened before the cancel.
    if (run.cancelled === true) { await closeScreen(run); return refuse('cancelled', CANCELLED_WORDS); }
    run.counters.loads += 1;
    const step = await loadOnce(run, target);
    if (step.stop !== undefined) return { ok: false, refused: step.stop, bound: 'load' };
    const words = [];
    let status = null;
    let loadFailed = false;
    if (step.failure) {
      loadFailed = true;
      words.push(aborted(step.failure) ? WORDS.noNewPage : WORDS.notLoaded);
    } else {
      status = typeof step.reply?.status === 'number' ? step.reply.status : null;
    }
    let read;
    try {
      read = await settledRead(run);
    } catch (error) {
      return { ok: false, failed: wordsOfReadError(error), words: [...words, wordsOfReadError(error)], arrived: false };
    }
    if (read.documentId !== run.lastDoc) { run.generation += 1; run.lastDoc = read.documentId; }
    const newDocument = read.documentId !== step.beforeDoc;
    let landed = null;
    try { landed = new URL(read.url); } catch { landed = null; }

    // D5: where the site sent the browser. Another host of this site is reopened (the screen admits subresources of
    // the whole site, but navigates only to the hosts it was launched for); a host the screen does not list is not the
    // model's to read. Either way the page THIS screen read is not returned: the model gets the page the right screen
    // reads after a gated load of the exact landed address, or nothing and the reason.
    const listed = hostsFor(run.host);
    const movedHost = !loadFailed && landed !== null && landed.protocol === 'https:' && admits(listed, landed.hostname)
      && landed.hostname !== run.host ? landed.hostname : null;
    // A landing that is not https (plain http, about:, data:) is never the model's to read, whatever its host.
    const notHttps = !loadFailed && landed !== null && landed.protocol !== 'https:';
    const offSite = !loadFailed && landed !== null && (notHttps || !admits(listed, landed.hostname));
    if (movedHost !== null) {
      // A run without the person checks the landed address before the screen is reopened for it.
      const deniedMove = admit ? await admit(landed) : null;
      if (deniedMove) { await closeScreen(run); return deniedMove; }
      const refusal = hop >= L.maxReopens
        ? refuse('redirects', `the site moved you across hosts ${L.maxReopens + 1} times in one load; read the page it is on now with browse.read or choose another address`)
        : run.counters.loads >= L.maxLoads ? refuse('loads', loadsGuide()) : await openFor(run, movedHost);
      if (refusal !== null) {
        // Nothing is left open on a page the run could not carry on: a later read must not return what was withheld.
        await closeScreen(run);
        return refusal;
      }
      const inner = await load(run, new URL(landed.href), { extra, hop: hop + 1, admit });
      if (inner.ok !== true) return inner;
      return {
        ...inner, arrived: false,
        words: [WORDS.movedTo(movedHost), ...inner.words.filter((w) => w !== WORDS.arrived)],
        readBack: { ...inner.readBack, redirected: true },
        moved: { host: movedHost, arrived: inner.arrived },
      };
    }

    const sameOrigin = landed !== null && landed.origin === target.origin;
    const redirected = landed !== null && landed.href !== target.href;
    // A run without the person checks the landed path again after a redirect on this host. The page was fetched by the
    // redirect, but its text is not returned and not learned: the screen closes, so no later read can return it
    // either.
    if (admit && redirected && !loadFailed && !offSite) {
      const deniedLanding = await admit(landed);
      if (deniedLanding) { await closeScreen(run); return deniedLanding; }
    }
    const okStatus = typeof status === 'number' && status >= 200 && status < 300 && status !== 204;
    if (!loadFailed) {
      if (typeof status === 'number' && !(status >= 200 && status < 300)) words.push(WORDS.answered(status));
      else if (status === null || status === 204) words.push(WORDS.noNewPage);
    }
    if (!read.settled) words.push(WORDS.notSettled);
    if (!newDocument && !loadFailed && okStatus) words.push(WORDS.notLoaded);
    if (offSite) words.push(WORDS.notLoaded);
    if (notHttps) words.push(WORDS.notHttps);
    if (redirected && sameOrigin && !loadFailed) words.push(WORDS.redirected(await shownPath(landed)));
    // 3.2: a page that needs the person (sign in, a one-time code, a CAPTCHA) ends the read with its closed word.
    const person = offSite ? null : await personOf(run, read);
    if (person !== null) words.push(PERSON_WORDS[person]);
    const arrived = !loadFailed && !offSite && person === null && okStatus && read.settled && newDocument && sameOrigin && !redirected;
    if (arrived) words.push(WORDS.arrived);
    const withheld = offSite || person !== null;
    const shown = offSite ? { ...read, url: target.href, title: '' } : read;
    const meta = {
      ok: true, arrived, status, settled: read.settled, words, ...(person !== null ? { person } : {}),
      readBack: { url: await shownAddress(shown.url), title: shown.title, sameOrigin, newDocument, redirected: redirected && !loadFailed },
      readsToSettle: read.reads, ...extra,
    };
    // The whole reply, not just the page, is measured against the declared budget.
    return render(run, shown, meta, { withhold: withheld });
  }

  async function shownPath(u) {
    const full = await shownAddress(u.href);
    return full.startsWith(u.origin) ? full.slice(u.origin.length).trim() : full;
  }

  // ------------------------------------------------------------------ the calls (D16 bounds, one at a time per run)

  /**
   * A call whose run is cancelled returns at once. The run is marked cancelled (it opens no new screen) and its
   * screen is closed now, which also ends the page load still in flight; that load's own answer is dropped.
   */
  function untilAborted(run, work, signal) {
    work.catch(() => undefined);
    let onAbort = null;
    const stop = new Promise((resolve) => {
      onAbort = () => {
        run.cancelled = true;
        resolve(refuse('cancelled', CANCELLED_WORDS));
        closeScreen(run).catch(() => undefined); // fields are cleared at once; the browser's own close finishes in the background
      };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([work, stop]).then((out) => (run.cancelled === true ? refuse('cancelled', CANCELLED_WORDS) : out))
      .finally(() => signal.removeEventListener('abort', onAbort));
  }

  /** Counts a call, enforces the bounds, runs `body` on the run's own queue, and counts time and characters. */
  function call(key, body, signal = null) {
    const run = runOf(key);
    const result = run.queue.then(async () => {
      const c = run.counters;
      if (signal?.aborted || run.cancelled === true) return refuse('cancelled', CANCELLED_WORDS);
      if (c.calls >= L.maxCalls) return refuse('calls', `this run has used its ${L.maxCalls} browse calls; start a new run to browse more`);
      if (c.ms >= L.maxBrowseMs) return refuse('time', `this run has used its ${Math.round(L.maxBrowseMs / 60_000)} minutes of browsing; start a new run to browse more`);
      if (c.chars >= L.maxReturnedChars) return refuse('chars', `this run has been sent ${L.maxReturnedChars} characters of pages; start a new run to browse more`);
      c.calls += 1;
      const t0 = now();
      let out;
      try {
        out = signal ? await untilAborted(run, body(run), signal) : await body(run);
      } finally {
        c.ms += Math.max(0, now() - t0);
        if (run.screen !== null) armIdle(run);
      }
      if (out?.ok === true) c.chars += JSON.stringify(out).length;
      return out;
    });
    run.queue = result.catch(() => undefined);
    return result;
  }

  return Object.freeze({
    /** The page the run's screen is on, read until settled. */
    read: (key, { signal = null } = {}) => call(key, async (run) => {
      if (run.screen === null) return refuse('nothing_open', 'nothing is open: browse.navigate to an address first');
      let read;
      try { read = await settledRead(run); } catch (error) {
        return { ok: false, failed: wordsOfReadError(error) };
      }
      if (read.documentId !== run.lastDoc) { run.generation += 1; run.lastDoc = read.documentId; }
      // 3.2: a page that needs the person ends the read with its closed word, whatever call brought the run to it.
      const person = await personOf(run, read);
      const base = person === null ? { ok: true } : { ok: true, arrived: false, person, words: [PERSON_WORDS[person]] };
      return render(run, read, base, { withhold: person !== null });
    }, signal),
    /**
     * A gated load of `url` on a screen for its host, read back. Grounding is the caller's (W1c). `admit(url)` (a run
     * without the person, D14) is asked before the screen opens and on a redirect's landing; `signal` (C10) ends the
     * call at once when the run is cancelled, and closes the run's screen.
     */
    navigate: (key, url, { admit = null, signal = null } = {}) => call(key, async (run) => {
      let target;
      try { target = new URL(String(url)); } catch { return refuse('address', BAD_URL); }
      if (target.protocol !== 'https:' || target.username !== '' || target.password !== '' || target.hostname === '') return refuse('address', BAD_URL);
      if (isLocalHost(target.hostname)) return refuse('address', LOCAL_WORDS);
      if (run.counters.loads >= L.maxLoads) return refuse('loads', loadsGuide());
      const denied = admit ? await admit(target) : null;
      if (denied) return denied;
      const refusal = await openFor(run, target.hostname);
      if (refusal !== null) return refusal;
      return load(run, target, { admit });
    }, signal),
    /**
     * 3.3, D2, I3: a navigation to the EXACT address of a link the last read showed, never a click. `link` is the ref the
     * read listed (`l3`) or that link's exact address. Refused, with nothing loaded: a link the page did not show, one
     * the page no longer shows (it changed since that read), a link that changes something or leaves the site.
     */
    follow: (key, link, { admit = null, signal = null } = {}) => call(key, async (run) => {
      if (run.screen === null) return refuse('nothing_open', 'nothing is open: browse.navigate to an address first');
      const entry = typeof link === 'string' && link !== ''
        ? (/^l\d+$/.test(link) ? run.links.get(link) : [...run.links.values()].find((e) => e.href === link))
        : undefined;
      if (entry === undefined) return refuse('link', 'the page did not show that link: read the page and follow a link it lists, by its ref');
      if (run.counters.loads >= L.maxLoads) return refuse('loads', loadsGuide());
      // The live page must still be the one the link was shown on, and must still show it.
      const adapter = run.screen.adapter;
      const cap = await adapter.capture('browser');
      const live = adapter.page;
      const stale = () => refuse('stale', 'the page changed since that read: read it again');
      if (live.documentId !== entry.doc || entry.generation !== run.generation) return stale();
      const pageLinks = outline(cap.root).links.filter((l) => l.href !== null);
      if (!pageLinks.some((l) => l.href === entry.href)) return stale();
      // The same grounding every load has: same origin, the exact href, and every link with that href safe.
      const ground = groundNavigation({ target: entry.href, pageLinks, pageUrl: live.url });
      if (!ground.grounded || ground.how !== 'page_link') {
        return refuse('link_unsafe', 'that link is not followed: its address or name says it changes something (sign out, delete, archive, export), or it leaves this site');
      }
      let target;
      try { target = new URL(entry.href); } catch { return refuse('address', BAD_URL); }
      if (target.protocol !== 'https:' || target.username !== '' || target.password !== '' || target.hostname === '') return refuse('address', BAD_URL);
      if (isLocalHost(target.hostname)) return refuse('address', LOCAL_WORDS);
      const denied = admit ? await admit(target) : null;
      if (denied) return denied;
      const refusal = await openFor(run, target.hostname);
      if (refusal !== null) return refusal;
      return load(run, target, { extra: { followed: { ref: entry.ref, name: entry.name, address: entry.address } }, admit });
    }, signal),
    /**
     * What the run's screen is showing the model right now, for the CALLER's grounding: the address of the page and
     * the links its last reply listed (exact addresses and names; a link the budget cut is not listed). Reads nothing
     * from a page and loads nothing. Null when the run has no open screen.
     */
    shown: (key) => {
      const run = runs.get(key);
      if (!run || run.screen === null) return null;
      return { pageUrl: run.screen.adapter?.page?.url ?? null, links: [...run.links.values()].map((e) => ({ href: e.href, name: e.name })) };
    },
    /** D16: the characters of one reply the model is shown whole: what the tools declare as `resultBudgetChars`. */
    resultBudgetChars: () => replyBudget(),
    /** Ends a run: the screen closes and the place is given back. */
    endRun: (key) => {
      const run = runs.get(key);
      if (!run) return Promise.resolve();
      const done = run.queue.then(() => closeScreen(run)).catch(() => undefined);
      run.queue = done;
      return done.then(() => { runs.delete(key); });
    },
    /** Every run (process exit, harness stop). */
    closeAll: () => Promise.all([...runs.keys()].map((k) => runs.get(k) && runs.get(k).queue.then(() => closeScreen(runs.get(k))).catch(() => undefined))).then(() => { runs.clear(); }),
    /** What a run has used so far (the run's result carries it, section 3.7). */
    counters: (key) => {
      const run = runs.get(key);
      return run ? { ...run.counters, hosts: run.hostsSeen.size, screenOpen: run.screen !== null, host: run.host } : null;
    },
  });
}
