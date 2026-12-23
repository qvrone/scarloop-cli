// 3.1 — the host side of one local mini screen: `launchLocalBrowser` starts the runner in local mode
// (dist/browser-runner.mjs, bundled from infrastructure/browser-runner/runner.ts) and hands back the existing
// BrowserDomAdapter over it.
//
// What this file guarantees:
// - The channel to the runner lives only inside `launchLocalBrowser`'s closure (a class with private fields that is
//   not exported). The only way to send `act` or `navigate` is the adapter's guarded perform, which spends a gate
//   receipt first (dom-adapter.ts). This file itself sends only `fixture` (tests), `info`, and, for the person's
//   viewer, `frame` and `person`.
// - Two capabilities: `adapter` is the agent's path and reaches ONLY tree, act and navigate (its channel
//   refuses every other op here, before the runner: the runner serves frame and person and cannot tell who asks);
//   `viewer` is the person's path (frames, the person's input, a terminal thumbnail). The sign-up loop never gets
//   `viewer`: the manager splits the launch result (signup-viewer.mjs `splitLaunch`) and only the viewer server
//   holds it.
// - `info()` is for tests and the live proof only. It never goes to chat or to a model.
// -: the runner's `observe` op is the site-memory host's path, `screen.observe` (start,
//   collect, stop), never the adapter's. `declare` is sent by THIS file's adapter channel only, right before it
//   forwards a click whose target is one of the launch's `linkOkTargets`; the model's own request is forwarded as it
//   is and never carries a declare. Both stay refused when they arrive through the adapter as requests.
// - Each screen gets its own temp directory, passed as the runner's TMPDIR and HOME (Playwright puts Chromium's
//   throwaway profile there). The runner leads its own process group. `close()`, or the runner dying for any reason,
//   kills the group and every process whose command line names that directory, then removes the directory.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownHostRule } from './site-memory/psl.mjs';

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
export const RUNNER_PATH = join(DIST, 'browser-runner.mjs');
const HOST_PATH = join(DIST, 'browser-host.mjs');
export const DEFAULT_CHROMIUM = '/opt/homebrew/bin/chromium';
/** Google Chrome, where macOS installs it (a second copy is "Google Chrome 2"). */
export const CHROME_PATHS = Object.freeze([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome 2.app/Contents/MacOS/Google Chrome',
]);

/**
 * r3: which browser a mini screen runs. `SCARLOOP_CHROMIUM` wins when set (the tests pin Chromium with it); otherwise
 * Google Chrome if it is installed, else Homebrew's Chromium. Whichever it is, Playwright starts it with a fresh
 * temporary profile inside the screen's own directory: never the person's own Chrome profile (no --user-data-dir is
 * ever passed from here, and the runner passes none either).
 */
export function chooseChromium({ env = process.env, exists = existsSync } = {}) {
  const pinned = env.SCARLOOP_CHROMIUM;
  if (typeof pinned === 'string' && pinned !== '') return pinned;
  for (const p of CHROME_PATHS) if (exists(p)) return p;
  return DEFAULT_CHROMIUM;
}
export const FIXTURE_HOST = 'fixture.scarloop.test';
const MIB = 1024 * 1024;
export const LOCAL_BROWSER_LIMITS = Object.freeze({
  readyTimeoutMs: 30_000,
  lifetimeMs: 60 * 60_000,
  maxHosts: 16,
  closeGraceMs: 5_000,
  infoTimeoutMs: 10_000,
  fixtureTimeoutMs: 5_000,
  maxLineBytes: 8 * MIB,
  maxSealedLineBytes: 12 * MIB,
  maxLogLineChars: 500,
  /** §11: one frame, thumbnail or person input. */
  viewerTimeoutMs: 10_000,
  /** As the runner's MAX_SCREENSHOT_BYTES. */
  maxImageBytes: 307_200,
});
/** §11.2: the only ops the agent's adapter may send. Everything else is refused before the runner. */
const AGENT_OPS = new Set(['tree', 'act', 'navigate']);
/**
 * /D2/D7: what a screen is for. `signup` is unchanged. A `browse` screen reads and navigates only: its adapter
 * channel refuses `act` here, before the runner, and asks for the cut read on every `tree`.
 */
const PURPOSES = new Set(['signup', 'browse']);
const JPEG_MAGIC = [0xff, 0xd8];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// What the CLI says when the browser part is missing (design 3.2).
export const NOT_INSTALLED = 'browser support is not installed';

export class LocalBrowserError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'LocalBrowserError';
  }
}

/** Whether a mini screen can start here: the runner bundle, playwright-core beside it, and Chromium. */
export function localBrowserSupport({ chromium = chooseChromium() } = {}) {
  if (!existsSync(RUNNER_PATH) || !existsSync(HOST_PATH)) return { ok: false, reason: `${NOT_INSTALLED} (the CLI is not built)` };
  try {
    createRequire(RUNNER_PATH).resolve('playwright-core');
  } catch {
    return { ok: false, reason: `${NOT_INSTALLED} (playwright-core is missing)` };
  }
  if (!isAbsolute(chromium) || !existsSync(chromium)) return { ok: false, reason: `${NOT_INSTALLED} (no Chromium at ${chromium})` };
  return { ok: true, reason: null, chromium };
}

/**
 * The runner's stdio, as `StdioBrowserChannel` (apps/backend-api docker-browser.ts) speaks it: the reply key is the
 * first stdin line; every stdout line must open under it with the next sequence number, or the runner is killed.
 * Not exported: one instance exists per screen, inside `launchLocalBrowser`.
 */
class SealedChannel {
  #child;
  #key;
  #seal;
  #seq = 0;
  #nextId = 1;
  #pending = new Map();
  #buffer = '';
  #errBuffer = '';
  #gone = null;
  #readyWaiter = null;
  ready;

  constructor(child, key, seal, onLog) {
    this.#child = child;
    this.#key = key;
    this.#seal = seal;
    this.ready = new Promise((resolve, reject) => { this.#readyWaiter = { resolve, reject }; });
    this.ready.catch(() => undefined);
    child.stdin.on('error', () => undefined);
    child.stdin.write(`${seal.keyLine(key)}\n`);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.#errBuffer += chunk;
      let nl;
      while ((nl = this.#errBuffer.indexOf('\n')) >= 0) {
        const line = this.#errBuffer.slice(0, nl).slice(0, LOCAL_BROWSER_LIMITS.maxLogLineChars);
        this.#errBuffer = this.#errBuffer.slice(nl + 1);
        try { onLog?.(line); } catch { /* a log reader never breaks the screen */ }
      }
      if (this.#errBuffer.length > 64 * 1024) this.#errBuffer = '';
    });
    child.on('exit', () => this.#fail(new seal.BrowserActionError('BROWSER_GONE', 'browser runner exited')));
    child.on('error', () => this.#fail(new seal.BrowserActionError('BROWSER_GONE', 'browser runner could not be spawned')));
  }

  #kill(error) {
    this.#fail(error);
    try { this.#child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  #onData(chunk) {
    this.#buffer += chunk;
    if (Buffer.byteLength(this.#buffer) > LOCAL_BROWSER_LIMITS.maxSealedLineBytes && !this.#buffer.includes('\n')) {
      this.#kill(new this.#seal.BrowserActionError('BROWSER_GONE', 'runner line exceeded the size limit'));
      return;
    }
    let nl;
    while ((nl = this.#buffer.indexOf('\n')) >= 0) {
      const sealed = this.#buffer.slice(0, nl);
      this.#buffer = this.#buffer.slice(nl + 1);
      let line;
      try {
        line = this.#seal.openLine(this.#key, this.#seq++, sealed);
      } catch {
        this.#kill(new this.#seal.BrowserActionError('BROWSER_GONE', 'runner wrote a line that is not sealed under this launch\'s key'));
        return;
      }
      if (Buffer.byteLength(line) > LOCAL_BROWSER_LIMITS.maxLineBytes) {
        this.#kill(new this.#seal.BrowserActionError('BROWSER_GONE', 'runner line exceeded the size limit'));
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.#kill(new this.#seal.BrowserActionError('BROWSER_GONE', 'runner wrote a non-JSON line'));
        return;
      }
      if (msg?.ready === true) {
        this.#readyWaiter?.resolve();
        this.#readyWaiter = null;
        continue;
      }
      const p = typeof msg?.id === 'number' ? this.#pending.get(msg.id) : undefined;
      if (!p) continue;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok === true) {
        const { id: _id, ok: _ok, ...reply } = msg;
        p.resolve(reply);
      } else {
        p.reject(new this.#seal.BrowserActionError(String(msg.code ?? 'RUNNER_ERROR'), String(msg.message ?? 'runner error')));
      }
    }
  }

  #fail(error) {
    if (this.#gone) return;
    this.#gone = error;
    this.#readyWaiter?.reject(error);
    this.#readyWaiter = null;
    for (const [, p] of this.#pending) { clearTimeout(p.timer); p.reject(error); }
    this.#pending.clear();
  }

  request(request, timeoutMs) {
    if (this.#gone) return Promise.reject(this.#gone);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new this.#seal.BrowserActionError('TIMEOUT', `runner did not answer ${request.op} in ${timeoutMs} ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  }

  end() {
    try { this.#child.stdin.end(); } catch { /* already closed */ }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Kill every process (but this one) whose command line names one of `dirs`: Chromium runs in its own group. */
function killProcessesNaming(dirs) {
  let out = '';
  try {
    out = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * MIB, timeout: 5_000 });
  } catch {
    return;
  }
  for (const row of out.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(row);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || !dirs.some((d) => m[2].includes(d))) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function killGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, signal); } catch { /* the group is gone */ }
}

/** One `observe` reply (a collect waits for the body reads in flight, each at most 3 s). */
const OBSERVE_TIMEOUT_MS = 10_000;
const HOST_OBSERVE_ACTIONS = new Set(['start', 'collect', 'stop']);
const LINK_OK_TARGETS_MAX = 64;

/**
 * The stored plan's link_ok links, `[{ role, name, path, href }]` with an https href. Checked at launch so a bad list
 * never reaches a click. Returns frozen copies.
 */
function checkLinkOkTargets(list) {
  if (list === undefined) return [];
  const bad = () => new LocalBrowserError('LAUNCH_FAILED', `linkOkTargets must list at most ${LINK_OK_TARGETS_MAX} { role, name, path, href } with an https href`);
  if (!Array.isArray(list) || list.length > LINK_OK_TARGETS_MAX) throw bad();
  return list.map((t) => {
    if (!t || typeof t !== 'object' || typeof t.role !== 'string' || t.role.length === 0 || t.role.length > 64) throw bad();
    if (!(t.name === null || (typeof t.name === 'string' && t.name.length <= 200))) throw bad();
    if (!Array.isArray(t.path) || t.path.length > 32 || !t.path.every((p) => typeof p === 'string' && p.length <= 200)) throw bad();
    let href;
    try { href = new URL(t.href); } catch { throw bad(); }
    if (typeof t.href !== 'string' || href.protocol !== 'https:' || href.username || href.password) throw bad();
    return Object.freeze({ role: t.role, name: t.name, path: Object.freeze([...t.path]), href: href.href });
  });
}

const sameTarget = (a, b) => !!a && !!b && a.role === b.role && a.name === b.name && Array.isArray(b.path)
  && a.path.length === b.path.length && a.path.every((p, i) => p === b.path[i]);

function checkHosts(hosts) {
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > LOCAL_BROWSER_LIMITS.maxHosts || !hosts.every((h) => typeof h === 'string' && h.length > 0 && h.length <= 255)) {
    throw new LocalBrowserError('LAUNCH_FAILED', `hosts must list 1..${LOCAL_BROWSER_LIMITS.maxHosts} host names`);
  }
  return [...hosts];
}

/**
 * Start one mini screen. slug the integration's slug (used in the directory name only) hosts the integration's hosts:
 *   exact names or `*.suffix` (the runner checks them; shared hosting is refused) slot 0 or 1: which of the
 *   MAX_SCREENS places the screen holds fixtures tests only (NODE_ENV=test): `{ '/path': html | { redirect:
 *   'https://…' } }` served on
 *             https://fixture.scarloop.test test tests only, with fixtures: `{ resolve: { host: ip }, routeLayer: false
 *   }` parentDir where the per-screen directory is made (default: the temp directory) onLog receives the runner's
 *   stderr lines (proxy and route decisions) linkOkTargets: `[{ role, name, path, href }]`, the stored plan's link_ok
 *   links; a click on one of them
 *             is declared to the runner by the adapter channel's own code (M4) purpose: 'signup' (the default) or
 *   'browse'. A browse screen's adapter reaches tree and navigate only
 *             (act is refused here, before the runner), its reads carry link addresses and are cut, never refused
 *             (D7); fixtures may also be `{ response }` (tests only)
 * Returns `{ adapter, viewer, info, close, pid, exited, frames, fixture, observe }`:
 *   adapter  the agent's path (tree, act, navigate only)
 *   viewer   the person's path: `frame()` a JPEG Buffer, `thumbnail()` a small PNG Buffer, `input(personInput)`;
 *            only the viewer server may hold it (signup-viewer.mjs), never the loop, a log, an event or a model
 *   frames   the HOST NAMES of the page's frames at the last read (the CAPTCHA check; no pixels)
 * `pid` and `exited` exist for the cleanup tests only, `fixture` works only on a screen launched with fixture pages.
 */
export async function launchLocalBrowser({ slug, hosts, slot = 0, fixtures, test, parentDir, onLog, linkOkTargets, purpose = 'signup' } = {}) {
  if (typeof slug !== 'string' || slug.length > 40 || !SLUG_RE.test(slug)) throw new LocalBrowserError('LAUNCH_FAILED', 'slug must be an integration slug');
  if (!PURPOSES.has(purpose)) throw new LocalBrowserError('LAUNCH_FAILED', 'purpose must be "signup" or "browse"');
  const hostList = checkHosts(hosts);
  const linkTargets = checkLinkOkTargets(linkOkTargets);
  if (slot !== 0 && slot !== 1) throw new LocalBrowserError('LAUNCH_FAILED', 'slot must be 0 or 1');
  if ((fixtures !== undefined || test !== undefined) && process.env.NODE_ENV !== 'test') {
    throw new LocalBrowserError('LAUNCH_FAILED', 'fixture pages and test switches are test-only');
  }
  if (test !== undefined && fixtures === undefined) throw new LocalBrowserError('LAUNCH_FAILED', 'test switches need fixture pages');
  const support = localBrowserSupport();
  if (!support.ok) throw new LocalBrowserError('NOT_INSTALLED', support.reason);
  const host = await import(HOST_PATH);

  const dir = mkdtempSync(join(parentDir ?? tmpdir(), `scarloop-screen-${slug}-`));
  let real = dir;
  try { real = realpathSync(dir); } catch { /* keep the given path */ }
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    TMPDIR: dir,
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    SCARLOOP_RUNNER_MODE: 'local',
    SCARLOOP_ALLOWED_HOSTS: JSON.stringify(hostList),
    SCARLOOP_LIFETIME_MS: String(LOCAL_BROWSER_LIMITS.lifetimeMs),
    SCARLOOP_CHROMIUM: support.chromium,
    // Design 10 M2: loopback goes through the proxy because the runner asks for it (`bypass: '<-loopback>'`),
    // not because of Playwright's default; with the default off, dropping that line drops the flag.
    PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK: '1',
    // §11.1: no headless switch any more; the local runner is always headless.
    ...(test?.resolve !== undefined ? { SCARLOOP_TEST_RESOLVE: JSON.stringify(test.resolve) } : {}),
    ...(test?.routeLayer === false ? { SCARLOOP_TEST_ROUTE_LAYER: 'off' } : {}),
    // The runner reads link addresses, cuts reads and reports status and in-flight requests on this screen.
    ...(purpose === 'browse' ? { SCARLOOP_SCREEN_PURPOSE: 'browse' } : {}),
  };

  let child;
  try {
    child = spawn(process.execPath, [RUNNER_PATH, ...(fixtures !== undefined ? ['--fixtures'] : [])], {
      cwd: dir, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw new LocalBrowserError('LAUNCH_FAILED', `the browser runner could not start: ${String(error?.message ?? error).slice(0, 200)}`);
  }
  const pid = child.pid;
  const exited = new Promise((resolve) => { child.once('exit', () => resolve()); child.once('error', () => resolve()); });

  // Idempotent. Runs on close() and whenever the runner ends, however it ends (design 10 M6, S9a).
  let cleaned = null;
  const cleanup = () => {
    cleaned ??= (async () => {
      killGroup(pid, 'SIGKILL');
      killProcessesNaming([dir, real]);
      await sleep(200);
      killProcessesNaming([dir, real]);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    })();
    return cleaned;
  };
  void exited.then(() => cleanup()).catch(() => undefined);

  const channel = new SealedChannel(child, host.newReplyKey(), host, onLog);
  let closing = null;
  const close = () => {
    closing ??= (async () => {
      // Graceful first: stdin's end makes the runner close Chromium (stop() -> browser.close()) and exit.
      channel.end();
      killGroup(pid, 'SIGTERM');
      await Promise.race([exited, sleep(LOCAL_BROWSER_LIMITS.closeGraceMs)]);
      await cleanup();
    })();
    return closing;
  };

  try {
    let timer;
    await Promise.race([
      channel.ready,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new LocalBrowserError('LAUNCH_FAILED', 'the browser runner did not become ready')), LOCAL_BROWSER_LIMITS.readyTimeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    for (const [path, page] of Object.entries(fixtures ?? {})) {
      const request = typeof page === 'string' ? { op: 'fixture', path, html: page }
        : page?.response !== undefined ? { op: 'fixture', path, response: page.response }
          : { op: 'fixture', path, redirect: page?.redirect };
      await channel.request(request, LOCAL_BROWSER_LIMITS.fixtureTimeoutMs);
    }
  } catch (error) {
    await close().catch(() => undefined);
    if (error instanceof LocalBrowserError) throw error;
    throw new LocalBrowserError('LAUNCH_FAILED', String(error?.message ?? error).slice(0, 300));
  }

  // The adapter's own navigation check is exact-host only (isAllowedNavigation): a `*.suffix` entry admits
  // subresources and redirects through the proxy, but the agent navigates only to exact hosts.
  const navigable = [...new Set([...hostList.filter((h) => !h.startsWith('*.')), ...(fixtures !== undefined ? [FIXTURE_HOST] : [])])];
  // r3 (3.6): the adapter reads the page with the runner's `tree`, whose local reply also carries the hosts of every
  // frame. The adapter keeps only the tree, so this pass-through keeps the frames of the LAST read, for the CAPTCHA
  // check. It changes nothing in a request and hands the adapter the same reply.
  let lastFrames = [];
  /**
   * The declare for a link_ok click, sent on the runner channel by this code, never by the model or a page. It is
   * bound to the page generation the runner holds right now (a pushState or a new document since makes it stale) and
   * to the act's own document pins. If either request fails, the click is simply not declared: its page's requests
   * are then stamped `press`, never `link` (fail closed).
   */
  const declareLink = async (link) => {
    try {
      const { generation } = await channel.request({ op: 'observe', action: 'generation' }, OBSERVE_TIMEOUT_MS);
      await channel.request({
        op: 'observe', action: 'declare',
        target: { role: link.role, name: link.name, path: [...link.path] }, href: link.href, generation,
      }, OBSERVE_TIMEOUT_MS);
    } catch { /* not declared: press */ }
  };
  const adapterChannel = {
    request: async (request, timeoutMs) => {
      // §11.2: the agent's path. `frame` and `person` (the viewer's) and every other op are refused HERE: the runner
      // now serves frame and person, and cannot tell this channel from the viewer's.
      if (!AGENT_OPS.has(request?.op)) {
        throw new host.BrowserActionError('BAD_REQUEST', `op ${JSON.stringify(String(request?.op).slice(0, 20))} is not the agent's`);
      }
      // A browse screen never presses, types or selects. Refused HERE, before the runner, whatever the gate decided;
      // act_rule@4 changes this line on purpose.
      if (purpose === 'browse' && request.op === 'act') {
        throw new host.BrowserActionError('BAD_REQUEST', 'a browse screen reads and navigates only; act is refused before the runner');
      }
      // The cut read is asked for by this code alone, on a browse screen alone; a `truncate` that came with the
      // request is dropped, so the adapter's caller can neither ask for it nor turn it off.
      if (request.op === 'tree') {
        const { truncate: _ignored, ...tree } = request;
        request = purpose === 'browse' ? { ...tree, truncate: true } : tree;
      }
      if (request.op === 'act' && request.verb === 'click' && linkTargets.length > 0) {
        const link = linkTargets.find((t) => sameTarget(t, request.target));
        if (link) await declareLink(link);
      }
      const reply = await channel.request(request, timeoutMs);
      if (request?.op === 'tree') {
        lastFrames = Array.isArray(reply.frames) ? reply.frames.filter((h) => typeof h === 'string').slice(0, 50) : [];
      }
      return reply;
    },
  };
  const adapter = new host.BrowserDomAdapter(adapterChannel, navigable);

  /** An image the runner sent: base64 of the declared size, within the cap, with the format's magic bytes. */
  const image = (shot, magic) => {
    if (!shot || typeof shot.base64 !== 'string') throw new LocalBrowserError('BAD_REPLY', 'the runner sent no image');
    const bytes = Buffer.from(shot.base64, 'base64');
    if (bytes.length !== shot.bytes || bytes.length > LOCAL_BROWSER_LIMITS.maxImageBytes || !magic.every((b, i) => bytes[i] === b)) {
      throw new LocalBrowserError('BAD_REPLY', 'the image is not the one the runner declared');
    }
    return bytes;
  };
  /**
   * §11.2: the PERSON's path. Held only by the viewer server (signup-viewer.mjs), which also decides when input is
   * allowed (the screen's state is `person` or `your_turn:*`). Nothing here logs, emits or stores a frame.
   */
  const viewer = Object.freeze({
    /** The page as the person sees it: a JPEG Buffer, 1280x800. */
    frame: async () => image((await channel.request({ op: 'frame' }, LOCAL_BROWSER_LIMITS.viewerTimeoutMs)).screenshot, JPEG_MAGIC),
    /** A 320x200 PNG Buffer, for a terminal that can show images. */
    thumbnail: async () => image((await channel.request({ op: 'frame', thumb: true }, LOCAL_BROWSER_LIMITS.viewerTimeoutMs)).screenshot, PNG_MAGIC),
    /** One input of the person's (PersonInputSchema; the runner checks it again). Errors never carry the input. */
    input: async (input) => {
      try {
        await channel.request({ op: 'person', input }, LOCAL_BROWSER_LIMITS.viewerTimeoutMs);
      } catch (error) {
        throw new LocalBrowserError(typeof error?.code === 'string' ? error.code : 'PERSON_INPUT_FAILED', 'the input could not be delivered');
      }
    },
  });
  /** The frame hosts of the last page read (adapter.capture). */
  const frames = () => [...lastFrames];
  /**
   * Tests only (a screen launched with fixture pages): the fixture changes the page as a person's input would,
   * `{ swap: '<body html>' }` on the same document or `{ goto: '/path' }` to a new one. Never the agent's typing.
   */
  const fixture = async (change) => {
    if (fixtures === undefined) throw new LocalBrowserError('BAD_REQUEST', 'this screen has no fixture pages');
    const swap = typeof change?.swap === 'string' ? { swap: change.swap } : {};
    const to = typeof change?.goto === 'string' ? { goto: change.goto } : {};
    await channel.request({ ...swap, ...to, op: 'fixture' }, LOCAL_BROWSER_LIMITS.readyTimeoutMs);
  };

  /** Tests and the live proof only: never shown in chat, never given to a model. */
  const info = async () => {
    const r = await channel.request({ op: 'info' }, LOCAL_BROWSER_LIMITS.infoTimeoutMs);
    return {
      commandLine: Array.isArray(r.commandLine) ? r.commandLine.map(String) : [],
      userDataDir: typeof r.userDataDir === 'string' ? r.userDataDir : null,
      chromiumVersion: typeof r.chromiumVersion === 'string' ? r.chromiumVersion : null,
    };
  };

  /**
   * The site-memory host's path to the runner's `observe` op (start, collect, stop), returning the runner's reply
   * (shapes only). Not on the adapter: the agent never reaches it.
   */
  const observe = async (args) => {
    const action = args?.action;
    if (!HOST_OBSERVE_ACTIONS.has(action)) throw new LocalBrowserError('BAD_REQUEST', 'observe takes the action start, collect or stop');
    const request = action === 'start' ? observeStartRequest({ salt: args.salt, site: args.site }) : { op: 'observe', action };
    return channel.request(request, OBSERVE_TIMEOUT_MS);
  };

  return Object.freeze({ adapter, viewer, info, close, pid, exited, frames, fixture, observe });
}

export function observeStartRequest({ salt, site } = {}) {
  const { domain, exactOnly } = ownHostRule(site);
  return { op: 'observe', action: 'start', salt, site, domain, exactOnly };
}

/**
 * r3: the pure hand-off and gate rules of the host bundle, for the sign-up loop (src/signup-screen.mjs). The SAME
 * module instance the adapters use, so a receipt minted by this `evaluateGate` is the one they spend.
 */
export async function browserRules() {
  if (!existsSync(HOST_PATH)) throw new LocalBrowserError('NOT_INSTALLED', `${NOT_INSTALLED} (the CLI is not built)`);
  const h = await import(HOST_PATH);
  return Object.freeze({
    buildSnapshot: h.buildSnapshot, evaluateGate: h.evaluateGate, GateReceiptError: h.GateReceiptError,
    checkPersonOnly: h.checkPersonOnly, detectHandoff: h.detectHandoff, detectHandoffScreen: h.detectHandoffScreen,
    hasSignedInMarker: h.hasSignedInMarker, nameReversibility: h.nameReversibility, HANDOFF_LIMITS: h.HANDOFF_LIMITS,
    samePageIdentity: h.samePageIdentity, BrowserActionError: h.BrowserActionError, nameRedactionReason: h.nameRedactionReason,
  });
}
