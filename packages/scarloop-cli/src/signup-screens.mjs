// 3.3 and 3.7: the mini screens on this computer. At most MAX_SCREENS run at once (this 8 GB Mac sustains two); a
// third start waits in the queue and begins when one ends. Each running screen holds a slot (0 or 1). The manager
// gives one live line for the terminal ("screens: 1 aws agent · 2 auth0 ▶ your turn: password") and the rows of
// /screens. It prints nothing itself: events go to `onEvent`.
//
// §11.5 M1: the manager LAUNCHES each screen's browser, not the sign-up loop. `splitLaunch` (signup-viewer.mjs) splits
// the launch result: the loop gets exactly `{ adapter, close }` and the frame host names; the person's half goes, as
// an opaque tile, only to the live tiles server (`liveView`), never to the loop.
import { launchLocalBrowser } from './browser-local.mjs';
import { canonicalEmail } from './signup-accounts.mjs';
import { reasonWords, screenRecipe, startSignupScreen } from './signup-screen.mjs';
import { createMemorySlots } from './screen-slots.mjs';
import { splitLaunch } from './signup-viewer.mjs';

export const MAX_SCREENS = 2;
const MAX_ROWS = 50;

const isFinal = (s) => s === 'done' || s.startsWith('stopped:') || s.startsWith('failed:');

/** How a state reads in the live line and in /screens. */
export function stateWords(state) {
  if (state.startsWith('your_turn:')) return `▶ your turn: ${reasonWords(state.slice('your_turn:'.length))}`;
  if (state === 'person') return '▶ you have the page (taken over)';
  if (state === 'waiting_page') return 'waiting for the page';
  if (state.startsWith('stopped:')) return `stopped (${state.slice(8).replace(/_/g, ' ')})`;
  if (state.startsWith('failed:')) return `failed (${state.slice(7).replace(/_/g, ' ')})`;
  return state;
}

const two = (n) => String(n).padStart(2, '0');
const clockOf = (ms) => { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; };
const ago = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/**
 * opts.start the screen starter (default startSignupScreen; a test may pass its own) opts.launch the browser launcher
 * (default launchLocalBrowser; a test may wrap it) opts.liveView the live tiles server (createLiveTiles in
 * signup-viewer.mjs), or none: no tiles opts.slots the place pool: a cross-process file pool in the REPL and `scarloop
 * signup`; none = this
 *               manager's own 2 places (tests)
 * opts.onEvent  every screen event, with `screen` (its number) and `service`; plus {type:'state', state:'queued'}
 */
export function createScreenManager({ start = startSignupScreen, launch = launchLocalBrowser, liveView = null, slots: pool = null, retryMs = 1000, setTimer = setTimeout, clearTimer = clearTimeout, onEvent = () => {}, now = () => Date.now() } = {}) {
  const places = pool ?? createMemorySlots({ max: MAX_SCREENS });
  const rows = [];
  const queue = [];
  let retry = null;
  let next = 1;

  const emit = (e) => { try { onEvent(e); } catch { /* a listener never breaks the screens */ } };
  const setRow = (row, state) => {
    if (row.state === state) return;
    row.state = state;
    row.since = now();
  };

  const settle = (row, final) => {
    if (row.settled) return;
    row.settled = true;
    setRow(row, final);
    if (row.slot !== null) { row.slot = null; }
    try { row.lease?.release(); } catch { /* a place that cannot be given back goes stale and is cleaned */ }
    row.lease = null;
    row.handle = null;
    try { liveView?.remove(row.n); } catch { /* the tiles never break the screens */ }
    row.resolve({ state: final, email: row.email, service: row.service });
    pump();
  };

  const begin = (row, lease) => {
    const slot = lease.slot;
    row.lease = lease;
    row.slot = slot;
    setRow(row, 'starting');
    void open(row, slot);
  };

  /** Launch the browser, split it, start the loop on its half, give the person's half to the tiles. */
  async function open(row, slot) {
    const fail = (state, message) => {
      emit({ type: 'state', screen: row.n, service: row.service, state, ...(message ? { message: String(message).slice(0, 200) } : {}) });
      settle(row, state);
    };
    let recipe;
    try { recipe = screenRecipe(row.opts); } catch (error) { fail('failed:refused', error?.message ?? error); return; }
    let launched;
    try {
      launched = await launch({ slug: recipe.slug, hosts: [...recipe.hosts], slot, fixtures: row.opts.fixtures, parentDir: row.opts.parentDir });
    } catch (error) {
      fail(error?.code === 'NOT_INSTALLED' ? 'failed:not_installed' : 'failed:launch_failed');
      return;
    }
    const parts = splitLaunch(launched);
    if (row.stopWhy) {
      await Promise.resolve(parts.browser.close()).catch(() => undefined);
      fail(`stopped:${row.stopWhy}`);
      return;
    }
    let handle;
    try {
      handle = start({
        ...row.opts, recipe, id: row.n, browser: parts.browser, pageHosts: parts.pageHosts,
        onEvent: (e) => {
          if (e?.type === 'state' && typeof e.state === 'string') setRow(row, e.state);
          emit({ ...e, screen: row.n, service: row.service });
        },
      });
    } catch (error) {
      await Promise.resolve(parts.browser.close()).catch(() => undefined);
      fail('failed:refused', error?.message ?? error);
      return;
    }
    row.handle = handle;
    if (row.stopWhy) handle.stop(row.stopWhy);
    try { liveView?.add(row.n, { tile: parts.tile, handle, service: row.service, email: row.email }); } catch { /* no tile */ }
    handle.done.then((r) => settle(row, typeof r?.state === 'string' && isFinal(r.state) ? r.state : 'failed:internal'),
      () => settle(row, 'failed:internal'));
  }

  // A place is taken from the pool; with a cross-process pool another process may free one, so a waiting screen is retried.
  function take() {
    try { return places.tryTake({ purpose: 'signup' }); } catch { return null; }
  }
  function pump() {
    if (retry !== null) { clearTimer(retry); retry = null; }
    while (queue.length) {
      const lease = take();
      if (!lease) break;
      begin(queue.shift(), lease);
    }
    if (queue.length && places.shared) {
      retry = setTimer(pump, retryMs);
      retry?.unref?.();
    }
  }

  function stopOne(n, why = 'by_person') {
    const row = rows.find((r) => r.n === n);
    if (!row || isFinal(row.state)) return false;
    const q = queue.indexOf(row);
    if (q >= 0) {
      queue.splice(q, 1);
      emit({ type: 'state', screen: row.n, service: row.service, state: `stopped:${why}` });
      settle(row, `stopped:${why}`);
      return true;
    }
    // Still launching: the screen stops as soon as its browser is up.
    row.stopWhy ??= why;
    row.handle?.stop(why);
    return true;
  }

  const view = (row) => ({ n: row.n, service: row.service, email: row.email, state: row.state, since: row.since, slot: row.slot });
  const live = () => rows.filter((r) => !isFinal(r.state));

  return {
    /**
     * Start (or queue) one screen. `opts` as startSignupScreen's (recipe, email, values, confirm, recordAccount, …).
     * Returns { n, queued, result: Promise<{state, email, service}> }.
     */
    start(opts) {
      const email = canonicalEmail(opts?.email);
      const service = String(opts?.recipe?.slug ?? '?');
      let resolve;
      const result = new Promise((r) => { resolve = r; });
      const row = { n: next++, service, email, state: 'queued', since: now(), slot: null, lease: null, handle: null, opts, resolve, result, settled: false };
      rows.push(row);
      while (rows.length > MAX_ROWS && isFinal(rows[0].state)) rows.shift();
      const lease = queue.length ? null : take();
      const queued = !lease;
      if (queued) {
        queue.push(row);
        emit({ type: 'state', screen: row.n, service, state: 'queued' });
        if (places.shared && retry === null) { retry = setTimer(pump, retryMs); retry?.unref?.(); }
      } else {
        begin(row, lease);
      }
      return { n: row.n, queued, result };
    },
    /** Stop one screen by its number (a queued one simply leaves the queue). */
    stop: stopOne,
    stopAll(why = 'by_person') {
      for (const r of [...queue]) stopOne(r.n, why);
      for (const r of live()) stopOne(r.n, why);
    },
    /** Resolves when every screen started so far has ended. */
    idle: () => Promise.all(rows.map((r) => r.result)),
    running: () => rows.filter((r) => r.slot !== null).length,
    queued: () => queue.length,
    list: () => rows.map(view),
    /** The one live line while screens run, or null when none is running or queued. */
    summary() {
      const now0 = live();
      if (!now0.length) return null;
      return `screens: ${now0.map((r) => `${r.n} ${r.service} ${stateWords(r.state)}`).join(' · ')}`;
    },
    /** /screens: number, service, email, state, and since when. */
    lines() {
      if (!rows.length) return ['no screens yet: /signup <service> opens one'];
      const t = now();
      return rows.map((r) => `  ${String(r.n).padStart(2)}  ${r.service.padEnd(10)} ${r.email}  ${stateWords(r.state)}  since ${clockOf(r.since)} (${ago(t - r.since)})`);
    },
  };
}
