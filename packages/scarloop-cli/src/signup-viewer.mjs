// §11: live tiles inside Scarloop. The mini screens run headless (no OS window, ever). The person sees each one as a
// live tile on a small page this process serves on http://127.0.0.1:<random port>/, opened in the person's OWN browser
// from the link Scarloop prints (Scarloop never opens it). On a tile the person can Take over the page, click and scroll
// on it, type through the text box under it, and Hand back.
//
// Two capabilities. The launch result carries `adapter` (the agent's) and `viewer` (the person's). `splitLaunch` is
// where they part: the sign-up loop gets exactly `{ adapter, close }` and the frame host names; the person's half is
// kept in a WeakMap private to THIS module, keyed by an empty frozen `tile`. Only the server below looks a tile up, so
// only this file ever calls the person's half (frames, input, thumbnails). A frame goes to the person's browser or
// terminal and nowhere else: never a log, an event, a chat line, a model or a file.
//
// The server: bound to 127.0.0.1 only; every request must carry `Host: 127.0.0.1:<port>` and no foreign Origin; no
// CORS headers; no-store, no-referrer, DENY framing and a strict CSP. The printed link holds a single-use bootstrap
// key in its fragment (never sent to a server, never in a Referer); the page exchanges it by POST for an in-memory
// session token (5-minute life, replaced by each newer one, renewed by the page), sent as `x-live-view-token` on every
// request and compared in constant time. Nothing is written to disk.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

/** Module-private: tile -> the person's half of one screen. Never exported. */
const PERSON_HALVES = new WeakMap();

/**
 * §11.5 M1: split one launch result. Returns `{ browser, pageHosts, tile }`: browser EXACTLY `{ adapter, close }`,
 *   frozen: all the sign-up loop receives pageHosts => frame host names of the last page read (CAPTCHA check); no
 *   pixels tile an opaque, empty, frozen object: only `createLiveTiles().add` can use it
 */
export function splitLaunch(launched) {
  if (!launched || typeof launched.close !== 'function' || !launched.adapter) throw new TypeError('not a launched screen');
  const tile = Object.freeze(Object.create(null));
  const half = launched.viewer;
  if (half && typeof half.frame === 'function' && typeof half.input === 'function') PERSON_HALVES.set(tile, half);
  const close = () => launched.close();
  const frames = typeof launched.frames === 'function' ? launched.frames : () => [];
  return Object.freeze({
    browser: Object.freeze({ adapter: launched.adapter, close }),
    pageHosts: () => frames(),
    tile,
  });
}

// ------------------------------------------------------------------ limits

export const LIVE_TILES_LIMITS = Object.freeze({
  /** §11.3: at most one frame per screen per this long (429 above). */
  frameMinMs: 500,
  /** §11.5 M2: a session token lives this long; a newer one replaces it. */
  sessionTtlMs: 5 * 60_000,
  /** A printed link's bootstrap key works once, within the screens' 60-minute life. */
  bootstrapTtlMs: 60 * 60_000,
  secretBytes: 32,
  maxBodyBytes: 2_048,
  /** HANDOFF_LIMITS.personTextChars */
  personTextChars: 256,
  frameWidth: 1280,
  frameHeight: 800,
  scrollMax: 2_000,
});
const PERSON_KEYS = ['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'];

export const CSP = "default-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const BASE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': CSP,
});
export const TOKEN_HEADER = 'x-live-view-token';
export const BOOTSTRAP_HEADER = 'x-live-view-bootstrap';

const secret = () => randomBytes(LIVE_TILES_LIMITS.secretBytes).toString('base64url');

/** Constant-time comparison of a presented secret with the live one. */
function sameSecret(given, want) {
  if (typeof given !== 'string' || typeof want !== 'string' || want === '') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** One person input from a request body, as PersonInputSchema allows it (the runner checks it again), or null. */
export function personInputOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort().join(',');
  const L = LIVE_TILES_LIMITS;
  const int = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
  switch (body.kind) {
    case 'click':
      return keys === 'kind,x,y' && int(body.x, 0, L.frameWidth - 1) && int(body.y, 0, L.frameHeight - 1)
        ? { kind: 'click', x: body.x, y: body.y } : null;
    case 'type':
      return keys === 'kind,text' && typeof body.text === 'string' && body.text.length >= 1 && body.text.length <= L.personTextChars
        ? { kind: 'type', text: body.text } : null;
    case 'key':
      return keys === 'key,kind' && PERSON_KEYS.includes(body.key) ? { kind: 'key', key: body.key } : null;
    case 'scroll':
      return keys === 'dy,kind' && int(body.dy, -L.scrollMax, L.scrollMax) ? { kind: 'scroll', dy: body.dy } : null;
    default:
      return null;
  }
}

/** §11.2: the person's input is taken only while the page is the person's. */
export const takesPersonInput = (state) => state === 'person' || String(state).startsWith('your_turn:');

// ------------------------------------------------------------------ terminal thumbnails

/** Which inline-image protocol this terminal speaks: 'iterm' (iTerm2, WezTerm), 'kitty' (kitty, Ghostty) or null. */
export function imageProtocol(env = process.env) {
  const program = String(env.TERM_PROGRAM ?? '');
  const term = String(env.TERM ?? '');
  if (program === 'iTerm.app' || program === 'WezTerm') return 'iterm';
  if (program === 'ghostty' || program === 'kitty' || term === 'xterm-kitty' || term === 'xterm-ghostty') return 'kitty';
  return null;
}

/** The escape sequence that draws one PNG in `cols` x `rows` cells, or '' for an unknown protocol. */
export function imageEscape(png, protocol, { cols = 32, rows = 10 } = {}) {
  const bytes = Buffer.from(png);
  const b64 = bytes.toString('base64');
  if (protocol === 'iterm') {
    return `\u001b]1337;File=inline=1;size=${bytes.length};width=${cols};height=${rows};preserveAspectRatio=1:${b64}\u0007`;
  }
  if (protocol === 'kitty') {
    const parts = [];
    for (let i = 0; i < b64.length; i += 4096) parts.push(b64.slice(i, i + 4096));
    return parts.map((part, i) => {
      const more = i < parts.length - 1 ? 1 : 0;
      const head = i === 0 ? `a=T,f=100,c=${cols},r=${rows},m=${more}` : `m=${more}`;
      return `\u001b_G${head};${part}\u001b\\`;
    }).join('');
  }
  return '';
}

// ------------------------------------------------------------------ the page (no third-party anything)

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Scarloop screens</title>
<link rel="stylesheet" href="/viewer.css">
<script src="/viewer.js" defer></script>
</head>
<body>
<header>
<h1>Scarloop screens</h1>
<p id="status">loading…</p>
<p class="note">Only you see this page. The agent never sees these pictures and cannot type here.</p>
</header>
<main id="tiles"></main>
</body>
</html>
`;

// Plain ES2017 for the person's browser. Written without backticks, template holes or backslashes, so this module's
// template literal carries it byte for byte.
const VIEWER_JS = `(function () {
  'use strict';
  var FRAME_MS = 600;
  var LIST_MS = 1000;
  var RENEW_MS = 120000;
  var REASONS = { sign_in: 'password', mfa: 'one-time code', captcha: 'CAPTCHA', api_key: 'API key',
    payment: 'payment', terms: 'terms', oauth_consent: 'access consent' };
  function words(s) {
    if (s.indexOf('your_turn:') === 0) { var r = s.slice(10); return 'your turn: ' + (REASONS[r] || r); }
    if (s === 'person') return 'you have the page (the agent waits)';
    if (s === 'waiting_page') return 'waiting for the page';
    return s.replace(':', ': ').split('_').join(' ');
  }
  var statusEl = document.getElementById('status');
  var main = document.getElementById('tiles');
  var token = '';
  var dead = false;
  var boot = location.hash.length > 1 ? location.hash.slice(1) : '';
  history.replaceState(null, '', location.pathname);
  function say(t) { statusEl.textContent = t; }
  function lost() {
    dead = true;
    say('This link has expired or was already used. In Scarloop, type /screens for a fresh link.');
  }
  function call(path, init) {
    init = init || {};
    var headers = init.headers || {};
    headers['x-live-view-token'] = token;
    return fetch(path, { method: init.method || 'GET', headers: headers, body: init.body, cache: 'no-store',
      credentials: 'omit', referrerPolicy: 'no-referrer' }).then(function (r) {
      if (r.status === 403) lost();
      return r;
    });
  }
  function post(path, body) {
    if (body === undefined) return call(path, { method: 'POST' });
    return call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  function session(headers) {
    return fetch('/session', { method: 'POST', headers: headers, cache: 'no-store', credentials: 'omit' })
      .then(function (r) { if (!r.ok) throw new Error('refused'); return r.json(); })
      .then(function (j) { token = String(j.token || ''); });
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }
  function button(text) { var b = el('button', null, text); b.type = 'button'; return b; }
  var tiles = new Map();
  function makeTile(n) {
    var t = { n: n, busy: false, last: 0, url: null, st: '' };
    t.root = el('section', 'tile');
    t.head = el('h2');
    t.stateEl = el('p', 'state');
    t.img = el('img', 'frame');
    t.img.alt = 'screen ' + n;
    var bar = el('div', 'bar');
    t.take = button('Take over');
    t.back = button('Hand back');
    bar.append(t.take, t.back);
    var hint = el('p', 'hint', 'To type: click the field first (on the picture), then type in the box below and press Send.');
    var row = el('div', 'type');
    t.box = el('input', 'text');
    t.box.type = 'password';
    t.box.setAttribute('autocomplete', 'off');
    t.box.maxLength = 256;
    t.box.spellcheck = false;
    t.box.setAttribute('aria-label', 'text to type into screen ' + n);
    var showLabel = el('label', 'show');
    t.show = el('input');
    t.show.type = 'checkbox';
    showLabel.append(t.show, document.createTextNode(' show'));
    t.send = button('Send');
    t.enter = button('Enter key');
    t.tab = button('Tab key');
    row.append(t.box, showLabel, t.send, t.enter, t.tab);
    t.root.append(t.head, t.stateEl, t.img, bar, hint, row);

    t.img.addEventListener('click', function (ev) {
      if (!t.img.naturalWidth) return;
      var r = t.img.getBoundingClientRect();
      var x = Math.floor((ev.clientX - r.left) * t.img.naturalWidth / r.width);
      var y = Math.floor((ev.clientY - r.top) * t.img.naturalHeight / r.height);
      x = Math.max(0, Math.min(t.img.naturalWidth - 1, x));
      y = Math.max(0, Math.min(t.img.naturalHeight - 1, y));
      post('/input/' + n, { kind: 'click', x: x, y: y });
    });
    var wheel = 0;
    var wheelTimer = null;
    t.img.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      wheel += ev.deltaY;
      if (wheelTimer) return;
      wheelTimer = setTimeout(function () {
        var dy = Math.max(-2000, Math.min(2000, Math.round(wheel)));
        wheel = 0;
        wheelTimer = null;
        if (dy) post('/input/' + n, { kind: 'scroll', dy: dy });
      }, 150);
    }, { passive: false });
    function sendText() {
      var text = t.box.value;
      t.box.value = '';
      if (!text) return;
      post('/input/' + n, { kind: 'type', text: text.slice(0, 256) });
    }
    t.send.addEventListener('click', sendText);
    t.box.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); sendText(); } });
    t.show.addEventListener('change', function () { t.box.type = t.show.checked ? 'text' : 'password'; });
    t.enter.addEventListener('click', function () { post('/input/' + n, { kind: 'key', key: 'Enter' }); });
    t.tab.addEventListener('click', function () { post('/input/' + n, { kind: 'key', key: 'Tab' }); });
    t.take.addEventListener('click', function () { t.take.disabled = true; post('/takeover/' + n).then(refresh, refresh); });
    t.back.addEventListener('click', function () { t.back.disabled = true; post('/handback/' + n).then(refresh, refresh); });
    main.append(t.root);
    tiles.set(n, t);
    return t;
  }
  function render(list) {
    var seen = new Set();
    list.forEach(function (s) {
      seen.add(s.n);
      var t = tiles.get(s.n) || makeTile(s.n);
      t.st = String(s.state);
      t.head.textContent = 'screen ' + s.n + ' · ' + s.service + ' · ' + s.email;
      t.stateEl.textContent = words(t.st);
      var yours = t.st === 'person' || t.st.indexOf('your_turn:') === 0;
      t.take.disabled = !(t.st === 'agent' || t.st === 'waiting_page' || t.st.indexOf('your_turn:') === 0);
      t.back.disabled = t.st !== 'person';
      t.box.disabled = !yours;
      t.send.disabled = !yours;
      t.enter.disabled = !yours;
      t.tab.disabled = !yours;
      t.root.classList.toggle('yours', yours);
    });
    tiles.forEach(function (t, n) {
      if (seen.has(n)) return;
      if (t.url) URL.revokeObjectURL(t.url);
      t.root.remove();
      tiles.delete(n);
    });
    say(list.length ? (list.length === 1 ? 'one screen' : list.length + ' screens') : 'no screens are running');
  }
  function refresh() {
    if (dead) return Promise.resolve();
    return call('/screens').then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && Array.isArray(j.screens)) render(j.screens); })
      .catch(function () {});
  }
  function frame(t) {
    // A poll is skipped while one is in flight, and never sooner than FRAME_MS after the last.
    if (dead || t.busy || Date.now() - t.last < FRAME_MS) return;
    t.busy = true;
    t.last = Date.now();
    call('/frame/' + t.n).then(function (r) { return r.ok ? r.blob() : null; }).then(function (b) {
      if (!b) return;
      var u = URL.createObjectURL(b);
      var old = t.url;
      t.url = u;
      t.img.src = u;
      if (old) URL.revokeObjectURL(old);
    }).catch(function () {}).then(function () { t.busy = false; });
  }
  function startLoops() {
    refresh();
    setInterval(refresh, LIST_MS);
    setInterval(function () { tiles.forEach(frame); }, 100);
    setInterval(function () { if (!dead) session({ 'x-live-view-token': token }).catch(lost); }, RENEW_MS);
  }
  if (!boot) {
    say('Open the link Scarloop printed: it carries a one-time key.');
  } else {
    say('connecting…');
    session({ 'x-live-view-bootstrap': boot }).then(startLoops, lost);
  }
})();
`;

// Black and white only (the brand).
const VIEWER_CSS = `:root { color-scheme: light; }
body { margin: 0; font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif; background: #fff; color: #000; }
header { padding: 12px 16px; border-bottom: 1px solid #000; }
h1 { font-size: 16px; margin: 0 0 4px; }
.note { margin: 4px 0 0; color: #555; font-size: 12px; }
#status { margin: 0; }
#tiles { display: flex; flex-wrap: wrap; gap: 16px; padding: 16px; }
.tile { border: 1px solid #000; padding: 8px; width: 640px; max-width: 100%; box-sizing: border-box; }
.tile.yours { border-width: 3px; padding: 6px; }
.tile h2 { font-size: 14px; margin: 0 0 2px; font-weight: 600; }
.state { margin: 0 0 6px; }
.frame { display: block; width: 100%; height: auto; aspect-ratio: 1280 / 800; background: #eee; border: 1px solid #000; cursor: crosshair; }
.bar, .type { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; align-items: center; }
.hint { margin: 6px 0 0; font-size: 12px; color: #555; }
.text { flex: 1 1 200px; min-width: 120px; padding: 4px 6px; border: 1px solid #000; font: inherit; }
button { font: inherit; padding: 4px 10px; border: 1px solid #000; background: #fff; color: #000; cursor: pointer; }
button:hover:not(:disabled) { background: #000; color: #fff; }
button:disabled { color: #999; border-color: #999; cursor: default; }
.show { font-size: 12px; }
`;

// ------------------------------------------------------------------ the server

/**
 * The live tiles of this process's screens. The HTTP server starts with the first screen and closes with the last.
 *   onLink(link)  called once each time the server starts, with the first link (print it to a TTY only)
 *   now           clock seam (tests)
 * Returns { add(n, {tile, handle, service, email}), remove(n), link(), thumbnails(protocol), address(), port(),
 *   ready(), close() }.
 */
export function createLiveTiles({ onLink = () => {}, now = () => Date.now() } = {}) {
  const entries = new Map();
  let server = null;
  let port = null;
  let opening = null;
  let bootstrap = null;
  let session = null;
  const onExit = () => { try { server?.close(); } catch { /* exiting */ } };

  const origin = () => `http://127.0.0.1:${port}`;
  const mintLink = () => {
    // A newer link replaces any unused older one.
    bootstrap = { value: secret(), expires: now() + LIVE_TILES_LIMITS.bootstrapTtlMs };
    return `${origin()}/#${bootstrap.value}`;
  };
  const sessionOk = (given) => session !== null && now() <= session.expires && sameSecret(given, session.token);

  const send = (res, status, body = '', type = 'text/plain; charset=utf-8') => {
    const bytes = typeof body === 'string' ? Buffer.from(body) : body;
    res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type, 'Content-Length': bytes.length });
    res.end(bytes);
  };
  const json = (res, status, value) => send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');

  const readBody = (req) => new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= LIVE_TILES_LIMITS.maxBodyBytes) chunks.push(c); });
    req.on('end', () => resolve(size > LIVE_TILES_LIMITS.maxBodyBytes ? null : Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
  });

  async function handle(req, res) {
    // §11.3: against DNS rebinding and other pages: this exact Host, and no Origin but our own (M5).
    if (port === null || req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, 'forbidden');
    if (req.headers.origin !== undefined && req.headers.origin !== origin()) return send(res, 403, 'forbidden');
    let path;
    try { path = new URL(req.url ?? '/', origin()).pathname; } catch { return send(res, 400, 'bad request'); }
    const method = req.method ?? 'GET';

    // The page and its two files carry no data and need no token.
    if (path === '/' || path === '/viewer.js' || path === '/viewer.css' || path === '/favicon.ico') {
      if (method !== 'GET') return send(res, 405, 'method not allowed');
      if (path === '/') return send(res, 200, PAGE_HTML, 'text/html; charset=utf-8');
      if (path === '/viewer.js') return send(res, 200, VIEWER_JS, 'text/javascript; charset=utf-8');
      if (path === '/viewer.css') return send(res, 200, VIEWER_CSS, 'text/css; charset=utf-8');
      res.writeHead(204, { ...BASE_HEADERS });
      return res.end();
    }

    // §11.5 M2: the single-use bootstrap (or the live session token) buys a new session token.
    if (path === '/session') {
      if (method !== 'POST') return send(res, 405, 'method not allowed');
      const boot = req.headers[BOOTSTRAP_HEADER];
      const fresh = bootstrap !== null && now() <= bootstrap.expires && sameSecret(boot, bootstrap.value);
      if (fresh) bootstrap = null;
      else if (boot !== undefined || !sessionOk(req.headers[TOKEN_HEADER])) return send(res, 403, 'forbidden');
      session = { token: secret(), expires: now() + LIVE_TILES_LIMITS.sessionTtlMs };
      return json(res, 200, { token: session.token, ttlMs: LIVE_TILES_LIMITS.sessionTtlMs });
    }

    // Everything else is data: the session token, in its header only (never the query, never a cookie).
    if (!sessionOk(req.headers[TOKEN_HEADER])) return send(res, 403, 'forbidden');

    if (path === '/screens') {
      if (method !== 'GET') return send(res, 405, 'method not allowed');
      const screens = [...entries].sort((a, b) => a[0] - b[0]).map(([n, e]) => ({
        n, service: e.service, email: e.email, state: e.handle.state, since: e.handle.since,
      }));
      return json(res, 200, { screens });
    }

    const m = /^\/(frame|input|takeover|handback)\/(\d{1,4})$/.exec(path);
    if (!m) return send(res, 404, 'not found');
    const n = Number(m[2]);
    const e = entries.get(n);
    if (!e) return send(res, 404, 'no such screen');
    const half = PERSON_HALVES.get(e.tile);

    if (m[1] === 'frame') {
      if (method !== 'GET') return send(res, 405, 'method not allowed');
      if (!half) return send(res, 404, 'no picture for this screen');
      // §11.3: at most one frame per screen per 500 ms, and never two at once.
      const t = now();
      if (e.frameBusy || t - e.frameAt < LIVE_TILES_LIMITS.frameMinMs) return send(res, 429, 'too many frames');
      e.frameBusy = true;
      e.frameAt = t;
      try {
        const jpeg = await half.frame();
        return send(res, 200, jpeg, 'image/jpeg');
      } catch {
        return send(res, 502, 'no frame');
      } finally {
        e.frameBusy = false;
      }
    }

    if (method !== 'POST') return send(res, 405, 'method not allowed');

    if (m[1] === 'input') {
      if (!half) return send(res, 404, 'no input for this screen');
      const raw = await readBody(req);
      let body = null;
      try { body = raw === null ? null : JSON.parse(raw.toString('utf8')); } catch { body = null; }
      const input = personInputOf(body);
      if (!input) return send(res, 400, 'not a person input');
      // §11.2: only while the page is the person's (taken over, or a hand-off).
      if (!takesPersonInput(e.handle.state)) return send(res, 409, 'the agent has this page: take over first');
      try {
        await half.input(input);
        return json(res, 200, { ok: true });
      } catch {
        return send(res, 502, 'the input could not be delivered');
      }
    }

    if (m[1] === 'takeover') {
      // §11.5 M4: answers only after the loop acknowledged (no act after this 200).
      const r = await e.handle.takeOver();
      return json(res, r?.ok ? 200 : 409, { state: e.handle.state });
    }

    // handback
    const r = e.handle.handBack();
    return json(res, r?.ok ? 200 : 409, { state: e.handle.state });
  }

  const closeServer = () => {
    const s = server;
    server = null;
    port = null;
    bootstrap = null;
    session = null;
    process.removeListener('exit', onExit);
    if (!s) return Promise.resolve();
    return new Promise((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  };

  const ensure = () => {
    if (server !== null || opening !== null) return;
    opening = (async () => {
      const s = createServer({ requireHostHeader: false }, (req, res) => {
        handle(req, res).catch(() => { try { send(res, 500, 'error'); } catch { /* gone */ } });
      });
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { s.removeListener('error', reject); resolve(); });
      });
      server = s;
      port = s.address().port;
      process.once('exit', onExit);
      if (entries.size === 0) { await closeServer(); return; }
      try { onLink(mintLink()); } catch { /* a printer never breaks the tiles */ }
    })().catch(() => undefined).finally(() => { opening = null; });
  };

  return {
    /** A screen's tile (from splitLaunch) and its handle; the server starts with the first one. */
    add(n, { tile, handle, service, email }) {
      if (!Number.isSafeInteger(n) || n < 1 || !handle) throw new TypeError('a tile needs its screen number and handle');
      entries.set(n, { tile, handle, service: String(service), email: String(email), frameAt: 0, frameBusy: false });
      ensure();
    },
    /** The screen ended: its tile goes; the server closes with the last one. */
    remove(n) {
      entries.delete(n);
      if (entries.size === 0 && server !== null) void closeServer();
    },
    /** A fresh link (a new single-use key), or null when no tile is being served. */
    link: () => (port === null ? null : mintLink()),
    /** Resolves once the server is listening (or failed to). */
    ready: async () => { await opening; return port; },
    port: () => port,
    address: () => server?.address() ?? null,
    /** One terminal thumbnail per screen: [{ n, escape }] for `protocol` ('iterm' | 'kitty'). */
    async thumbnails(protocol) {
      if (protocol !== 'iterm' && protocol !== 'kitty') return [];
      const out = [];
      for (const [n, e] of [...entries].sort((a, b) => a[0] - b[0])) {
        const half = PERSON_HALVES.get(e.tile);
        if (!half || typeof half.thumbnail !== 'function') continue;
        try { out.push({ n, escape: imageEscape(await half.thumbnail(), protocol) }); } catch { /* no picture now */ }
      }
      return out;
    },
    count: () => entries.size,
    close: async () => { entries.clear(); await opening; await closeServer(); },
  };
}
