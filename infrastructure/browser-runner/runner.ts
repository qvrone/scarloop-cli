/**
 * CU-1 — the process inside one workspace's browser container.
 *
 * Bundled by `build.sh` to `dist/runner.mjs` (playwright-core external) and
 * mounted read-only at `/srv/runner.mjs`. It owns one headless Chromium with
 * its own profile on the container's tmpfs, and speaks one JSON object per
 * line: requests on stdin, replies on stdout, nothing else on stdout.
 *
 * It holds NO authority. The gate and its receipts live in the host process
 * (`libs/agent-runtime/src/computer-use/browser/dom-adapter.ts`), which spends
 * a receipt before it writes an `act` or `navigate` line; this process is a
 * driver, exactly as `adapters/ax-helper.py` is for the macOS adapter. What it
 * does guarantee is that what leaves on stdout is already redacted: the same
 * `redactRawTree` the host runs, bundled from the library rather than ported,
 * and a password field's value is never read out of the page at all.
 *
 * The network is not its job either: the container sits on an internal
 * network whose only exit is the egress proxy sidecar.
 *
 * 3.1 adds a LOCAL mode (`SCARLOOP_RUNNER_MODE=local`, a mini screen on the person's own computer, `mainLocal` below).
 * There the security the container gave is replaced: a loopback CONNECT proxy in this process is the browser's only
 * exit (`local-proxy.ts`), Chromium's sandbox is on, the context is off the record, and only `tree`, `act`,
 * `navigate`, `fixture` and `fixture_hits` (with `--fixtures`), `info`, `frame`, `person`, `observe` and `front` are
 * served. Any other value of the variable, or none, is container mode exactly as before. §11: the local browser is
 * ALWAYS headless (no OS window, ever); the person sees the page as a live tile in Scarloop's own viewer, which alone
 * reads `frame` and sends `person`. This process cannot tell the viewer's requests from the agent's: the CLI keeps
 * the two apart.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page, type Request, type Response } from 'playwright-core';
import { parseHostList, parseTestResolver, startLocalProxy, systemResolver, logValue } from './local-proxy.js';
import { Observer, ownHostMatcher, withoutFragment } from './observe.js';
import { redactRawTree, nameRedactionReason, redactionPlaceholder, isLabelledSecret } from '../../libs/agent-runtime/src/computer-use/redact.js';
import { buildSnapshotWithSources } from '../../libs/agent-runtime/src/computer-use/snapshot.js';
import type { RawElement } from '../../libs/agent-runtime/src/computer-use/types.js';
import { PersonInputSchema, findRevealedSecrets } from '../../libs/agent-runtime/src/computer-use/browser/handoff.js';
import { ProfileError, parseStorageState, type StorageState } from '../../libs/agent-runtime/src/computer-use/browser/profile.js';
import { parseKeyLine, sealLine } from '../../libs/agent-runtime/src/computer-use/browser/reply-seal.js';

const MAX_ELEMENTS = 400;
/**
 * (b) (DESIGN): a browse screen's read is cut, never refused, at this many elements or this many bytes of serialized
 * tree, in document order. 4 MiB stays under the CLI's 8 MiB line limit (browser-local.mjs maxLineBytes).
 */
const MAX_BROWSE_ELEMENTS = 2_000;
const MAX_BROWSE_TREE_BYTES = 4 * 1024 * 1024;
/**
 * An attribute value longer than this is not sent. The one cap for link addresses: the page reader judges no
 * attribute longer than its MAX_ATTR_CHARS (512); linkSafe and groundNavigation accept up to 2,048, so every address
 * the runner sends is one they can judge.
 */
const MAX_ATTR_CHARS = 512;
/**
 * M1 (DESIGN): what one browse read may hand this process before the cut. A field's value crosses as at most this
 * many characters, and the walk stops with DOM_TOO_LARGE once its running size passes this many bytes, so a page can
 * never push more than about 8 MiB per read through `evaluate` (the reviewer measured 443 MB without it).
 */
const BROWSE_VALUE_CHARS = 2_000;
const BROWSE_WALK_BYTES = 8 * 1024 * 1024;
const MAX_AX_NODES = 2_000;
const MAX_SCREENSHOT_BYTES = 307_200;
// 3.1: the mode is decided FIRST, before the container-only VIEWPORT (which throws for local values) is read.
const LOCAL_MODE = process.env.SCARLOOP_RUNNER_MODE === 'local';
// CU-4b proof: one of two sizes, from SCARLOOP_VIEWPORT (set only by launchDockerBrowser's `viewport`). Anything else exits.
const VIEWPORTS: Record<string, { width: number; height: number }> = { '1280x800': { width: 1280, height: 800 }, '1440x900': { width: 1440, height: 900 } };
// §11.5 M3: a local screen has one fixed size, 1280x800 at device scale 1, so a frame pixel is a page pixel (the
// viewer scales a tile click to frame pixels). SCARLOOP_VIEWPORT is not read in local mode.
const LOCAL_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const VIEWPORT = LOCAL_MODE ? LOCAL_VIEWPORT
  : VIEWPORTS[process.env.SCARLOOP_VIEWPORT ?? '1280x800'] ?? (() => { throw new Error('SCARLOOP_VIEWPORT invalid'); })();
/** §11: the terminal thumbnail is the page at this scale (320x200), as PNG (kitty's protocol takes PNG only). */
const THUMB_SCALE = 0.25;
const ACTION_TIMEOUT_MS = 15_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const FIXTURE_ORIGIN = 'https://fixture.scarloop.test';
const NODE_ATTR = 'data-qv-node';
const EDITABLE_AX_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'TextField', 'spinbutton', 'textarea']);

/** As a string, like WALK, so no bundler helper leaks into the page. */
const RESTORE_STORAGE = `(origins) => {
  try {
    const mine = origins.find((o) => o.origin === location.origin);
    if (!mine || sessionStorage.getItem('__scarloop_profile_restored') === '1') return;
    for (const item of mine.localStorage) localStorage.setItem(item.name, item.value);
    sessionStorage.setItem('__scarloop_profile_restored', '1');
  } catch {}
}`;

class RunnerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type TokenNode = RawElement & { __tok?: string; children?: TokenNode[] };

/**
 * The DOM walk, as a string so no bundler helper (`__name`) leaks into a page
 * that does not define it. Port of tools/hms-lab/src/browser-driver.ts with
 * the CU-0 fixes: a password-like input is `securetextfield` and its value is
 * NEVER read; structural containers are named only by explicit labels (their
 * text content would be the whole form).
 */
const HELPERS = `
  const ATTR = ${JSON.stringify(NODE_ATTR)};
  const STRUCTURAL = new Set(['form','dialog','alertdialog','group','toolbar','menu','menubar','list','table','tablist','navigation','region','alert']);
  const SECURE_AUTOCOMPLETE = new Set(['current-password','new-password','one-time-code']);
  const norm = (r) => r.toLowerCase().replace(/[\\s_-]/g, '');
  const isSecure = (el) => el.tagName === 'INPUT' && (
    (el.getAttribute('type') || '').toLowerCase() === 'password' ||
    SECURE_AUTOCOMPLETE.has((el.getAttribute('autocomplete') || '').toLowerCase()));
  const roleOf = (el) => {
    if (isSecure(el)) return 'securetextfield';
    const explicit = el.getAttribute('role');
    if (explicit) return norm(explicit);
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchfield';
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      return 'textfield';
    }
    if (tag === 'textarea') return 'textarea';
    if (tag === 'select') return 'combobox';
    if (tag === 'option') return 'option';
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'a';
    if (tag === 'button') return 'button';
    if (tag === 'nav') return 'navigation';
    return tag;
  };
  const clip = (t) => { const s = (t || '').trim().replace(/\\s+/g, ' '); return s ? s.slice(0, 200) : null; };
  const nameOf = (el, role) => {
    const aria = clip(el.getAttribute('aria-label'));
    if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = clip(by.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' '));
      if (t) return t;
    }
    const tag = el.tagName.toLowerCase();
    const field = tag === 'input' || tag === 'select' || tag === 'textarea';
    if (field) {
      if (el.id) {
        const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        const t = l && clip(l.textContent);
        if (t) return t;
      }
      const wrap = el.closest('label');
      const t = wrap && clip(wrap.textContent);
      if (t) return t;
      if (tag === 'input' && ['submit','button','reset'].includes((el.getAttribute('type') || '').toLowerCase())) {
        const v = clip(el.getAttribute('value'));
        if (v) return v;
      }
      return clip(el.getAttribute('title'));
    }
    if (STRUCTURAL.has(role)) return clip(el.getAttribute('title'));
    return clip(el.textContent) || clip(el.getAttribute('title'));
  };
`;

/**
 * A browse screen only: the walk also reads, for an HTML `<a href>`, the RESOLVED href and its data-method and
 * data-turbo-method, and for any element its id, name, for and data-testid. A value longer than MAX_ATTR_CHARS is not
 * read at all. The host side of this process filters and redacts them (`browseAttrs`). It also keeps the walk's
 * running size and stops at BROWSE_WALK_BYTES (review M1); a field's value is cut to BROWSE_VALUE_CHARS.
 */
const ATTRS_READ = `
    const attrs = {};
    const put = (k, v) => { if (typeof v === 'string' && v !== '' && v.length <= ${MAX_ATTR_CHARS}) attrs[k] = v; };
    if (el instanceof HTMLAnchorElement && el.hasAttribute('href')) {
      put('href', el.href);
      put('data-method', el.getAttribute('data-method'));
      put('data-turbo-method', el.getAttribute('data-turbo-method'));
    }
    for (const k of ['id', 'name', 'for', 'data-testid']) put(k, el.getAttribute(k));
    if (Object.keys(attrs).length) out.attrs = attrs;
    size += 48 + role.length + (out.name ? out.name.length : 0) + (out.value ? out.value.length : 0)
      + (out.placeholder ? out.placeholder.length : 0);
    for (const k in attrs) size += k.length + attrs[k].length + 6;
    if (size > ${BROWSE_WALK_BYTES}) throw new Error('DOM_TOO_LARGE');`;

const walkSource = (withAttrs: boolean) => `(() => {
  ${HELPERS}
  const visible = (el) => {
    if (el.tagName === 'OPTION') return true;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };
  const token = () => {
    const a = new Uint8Array(12); crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  };
  let count = 0;${withAttrs ? '\n  let size = 0;' : ''}
  const read = (el) => {
    count += 1;
    if (count > 20000) throw new Error('DOM_TOO_LARGE');
    const role = roleOf(el);
    const out = { role, name: nameOf(el, role) };
    let tok = el.getAttribute(ATTR);
    if (!tok) { tok = token(); el.setAttribute(ATTR, tok); }
    out.__tok = tok;
    const placeholder = clip(el.getAttribute('placeholder'));
    if (placeholder) out.placeholder = placeholder;
    if (role === 'securetextfield') {
      out.redacted = { value: 'secure_field' };
    } else if (el.tagName === 'SELECT') {
      const o = el.selectedOptions && el.selectedOptions[0];
      if (o) out.value = clip(o.textContent) || '';
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (t !== 'checkbox' && t !== 'radio' && el.value) out.value = el.value${withAttrs ? `.slice(0, ${BROWSE_VALUE_CHARS})` : ''};
    }
    if ('disabled' in el) out.enabled = !el.disabled;
    if (el.checked === true || (el.tagName === 'OPTION' && el.selected)) out.selected = true;${withAttrs ? ATTRS_READ : ''}
    const kids = Array.from(el.children).filter(visible).map(read);
    if (kids.length) out.children = kids;
    return out;
  };
  const body = document.body ? Array.from(document.body.children).filter(visible).map(read) : [];
  const rawTitle = document.title || null;
  return { title: rawTitle !== null && rawTitle.length > 200 ? rawTitle.slice(0, 197) + '...' : rawTitle, body };
})()`;
const WALK = walkSource(false);
const BROWSE_WALK = walkSource(true);

/**
 * CU-2 attempt 3 (VERDICT-2 F1): records the target's identity at every event
 * of the press, classified with the SAME helpers as the walk. If the page
 * changed the target (a "Next" that becomes "Publish" on pointerdown), the
 * click is cancelled at window capture, before the target's own handlers, and
 * the change is reported. Held through a JS handle, never a page global.
 */
const PRESS_RECORDER = `(([token, want]) => {
  ${HELPERS}
  const el = document.querySelector('[' + ATTR + '="' + token + '"]');
  const rec = { changed: null };
  const check = (ev) => {
    const role = el && el.isConnected ? roleOf(el) : null;
    const name = role === null ? null : nameOf(el, role);
    if (role === want.role && name === want.name) return;
    if (!rec.changed) rec.changed = { event: ev.type, role, name };
    if (ev.type === 'click') { ev.preventDefault(); ev.stopImmediatePropagation(); }
  };
  const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
  for (const t of types) window.addEventListener(t, check, true);
  return { stop: () => { for (const t of types) window.removeEventListener(t, check, true); return rec.changed; } };
})`;

// Playwright evaluates a STRING as an expression (it would not call it); a
// Function built from source is serialised and called with its argument.
// Built from strings so no bundler helper leaks into the page.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const installRecorder = new Function('args', `return (${PRESS_RECORDER})(args);`) as (args: unknown) => { stop(): unknown };
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const stopRecorder = new Function('r', 'return r.stop();') as (r: { stop(): unknown }) => unknown;

const POINTER_VERBS = new Set(['click', 'check', 'uncheck']);

/**
 * CU-3 line 3 (of 3): is THIS DOM node a password-like input? Judged on the
 * live node with the walk's own `isSecure`, not on anything the host sent.
 */
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const isSecureNode = new Function('el', `${HELPERS}\n  return isSecure(el);`) as (el: unknown) => boolean;
/**
 * The tag and the RESOLVED href of the one element an act resolved to (href only for an HTML `<a href>`; an SVG `<a>`
 * or any other element has none, so it can never arm a declare). Built from a string like the walk.
 */
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const anchorOf = new Function('el', `return {
    tag: String(el.tagName || '').toLowerCase(),
    href: (el instanceof HTMLAnchorElement && el.hasAttribute('href')) ? el.href : null,
  };`) as (el: unknown) => { tag: string; href: string | null };
/** The test-only fixture response form `{ status, contentType, body, headers }` (local mode, --fixtures). */
interface FixtureResponse { status: number; contentType: string; body: string; headers?: Record<string, string>; delayMs?: number }
/** The longest a test-only fixture response may wait before it is answered. */
const FIXTURE_DELAY_MAX_MS = 5_000;
const FIXTURE_BODY_MAX_CHARS = 4 * 1024 * 1024;
const FIXTURE_HEADERS_MAX = 16;
const FIXTURE_HIT_PATHS_MAX = 1_000;
/** main-frame navigation requests kept to tell a commit from a same-document change. */
const NAV_REQUESTS_MAX = 16;
/** A site key is a host name (subkey.mjs:35). */
const SITE_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

function fixtureResponse(value: unknown): FixtureResponse {
  const r = value as Partial<FixtureResponse> | null;
  const bad = () => new RunnerError('BAD_REQUEST', 'a fixture response needs status, contentType, body and string headers within limits');
  if (!r || typeof r !== 'object') throw bad();
  if (typeof r.status !== 'number' || !Number.isInteger(r.status) || r.status < 100 || r.status > 599) throw bad();
  if (typeof r.contentType !== 'string' || r.contentType.length > 200) throw bad();
  if (typeof r.body !== 'string' || r.body.length > FIXTURE_BODY_MAX_CHARS) throw bad();
  let headers: Record<string, string> | undefined;
  if (r.headers !== undefined) {
    if (!r.headers || typeof r.headers !== 'object' || Array.isArray(r.headers)) throw bad();
    const entries = Object.entries(r.headers);
    if (entries.length > FIXTURE_HEADERS_MAX) throw bad();
    headers = {};
    for (const [k, v] of entries) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || typeof v !== 'string' || v.length > 1_000) throw bad();
      headers[k] = v;
    }
  }
  if (r.delayMs !== undefined && (!Number.isSafeInteger(r.delayMs) || r.delayMs < 0 || r.delayMs > FIXTURE_DELAY_MAX_MS)) throw bad();
  return {
    status: r.status, contentType: r.contentType, body: r.body, ...(headers ? { headers } : {}),
    ...(r.delayMs !== undefined ? { delayMs: r.delayMs } : {}),
  };
}

/**
 * r3 (tests, local mode with --fixtures): the fixture swaps the page's body on the SAME document, as a person's
 * typing and a site's script would change it. Scripts in the new body run (innerHTML alone does not run them). Built
 * from a string, like the walk, so no bundler helper leaks into the page.
 */
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const swapBody = new Function('html', `document.body.innerHTML = html;
  for (const old of Array.from(document.body.querySelectorAll('script'))) {
    const s = document.createElement('script'); s.textContent = old.textContent; old.replaceWith(s);
  }`) as (html: unknown) => void;
const FIXTURE_SWAP_MAX_CHARS = 64 * 1024;
const HANDOFF_OP_TIMEOUT_MS = 10_000;

function strip(node: TokenNode): RawElement {
  const { __tok: _tok, children, ...rest } = node;
  const out: RawElement = { ...rest };
  if (children) out.children = children.map(strip);
  return out;
}

/** The attributes a browse read may carry, as the walk names them. */
type BrowseAttrs = Partial<Record<'href' | 'data-method' | 'data-turbo-method' | 'id' | 'name' | 'for' | 'data-testid', string>>
  & { hrefRedacted?: 'credential_pattern' };
type BrowseNode = TokenNode & { attrs?: BrowseAttrs; truncated?: true; children?: BrowseNode[] };

/** The decoded parts of an address a person or a model could read: path segments, query names and values, fragment. */
function addressParts(u: URL): string[] {
  const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
  const parts = u.pathname.split('/').filter((s) => s !== '').map(dec);
  // Review M2: a query parameter is judged as `name=value`, the way a label and its secret read (?token=abc123).
  for (const [k, v] of u.searchParams) parts.push(`${k}=${v}`);
  if (u.hash.length > 1) parts.push(dec(u.hash.slice(1)));
  return parts;
}

/**
 * What of the walk's attributes leaves this process, judged here, before stdout, as names and values are. An href
 * leaves only as an https URL with no user:password part (any other scheme, or credentials in the URL, and the link
 * has no address). A credential-shaped path segment, query name or value, or fragment (the redactor's credential
 * check) marks the href `hrefRedacted`: the exact href stays for the host, which follows it and never shows it. Every
 * other attribute with a credential-shaped value is not sent. In place, on the raw walk.
 */
function browseAttrs(node: BrowseNode): void {
  const a = node.attrs;
  if (a) {
    if (a.href !== undefined) {
      let u: URL | null = null;
      try { u = new URL(a.href); } catch { u = null; }
      if (u === null || u.protocol !== 'https:' || u.username !== '' || u.password !== '') delete a.href;
      else if (addressParts(u).some((p) => nameRedactionReason(p) !== null)) a.hrefRedacted = 'credential_pattern';
    }
    for (const k of ['data-method', 'data-turbo-method', 'id', 'name', 'for', 'data-testid'] as const) {
      if (a[k] !== undefined && nameRedactionReason(a[k]!) !== null) delete a[k];
    }
    if (Object.keys(a).length === 0) delete node.attrs;
  }
  for (const k of node.children ?? []) browseAttrs(k);
}

/** The nodes of a tree in document (pre-)order: an ancestor always comes before its descendants. */
function preorder(root: BrowseNode): BrowseNode[] {
  const out: BrowseNode[] = [];
  const stack: BrowseNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    out.push(n);
    const kids = n.children ?? [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!);
  }
  return out;
}

/** A copy of the tree with only the nodes whose document-order index is below `limit`. */
function keepBefore(root: BrowseNode, limit: number): BrowseNode {
  const index = new Map(preorder(root).map((n, i) => [n, i] as const));
  const copy = (n: BrowseNode): BrowseNode => {
    const { children, ...rest } = n;
    const out: BrowseNode = { ...rest };
    const kept = (children ?? []).filter((c) => index.get(c)! < limit).map(copy);
    if (kept.length > 0) out.children = kept;
    return out;
  };
  return copy(root);
}

/** One node's share of the serialized tree, rounded up (its own JSON without children, plus the joints). */
const ownBytes = (n: BrowseNode): number => {
  const { __tok: _t, children: _c, ...rest } = n;
  return Buffer.byteLength(JSON.stringify(rest)) + 16;
};

/**
 * The cut read of a browse screen. At most MAX_BROWSE_ELEMENTS snapshot elements (the gate's view, as the 400 limit
 * counts them) and at most MAX_BROWSE_TREE_BYTES of serialized tree, keeping a prefix in document order. A cut tree
 * says so on its root (`truncated: true`), so it cannot travel without its cut: the page reader refuses to learn it.
 */
function cutRead(root: BrowseNode, title: string | null): { root: BrowseNode; truncated: boolean } {
  let current = root;
  let truncated = false;
  const { snapshot, sources } = buildSnapshotWithSources({ app: 'browser', window: title, root: current });
  if (snapshot.elements.length > MAX_BROWSE_ELEMENTS) {
    // Elements are built in document order, so the first one past the cap marks where the kept prefix ends.
    const at = preorder(current).indexOf(sources[MAX_BROWSE_ELEMENTS] as BrowseNode);
    if (at < 0) throw new RunnerError('RUNNER_ERROR', 'the cut could not find its element');
    current = keepBefore(current, at);
    truncated = true;
  }
  let budget = MAX_BROWSE_TREE_BYTES;
  for (let round = 0; Buffer.byteLength(JSON.stringify(strip(current))) > MAX_BROWSE_TREE_BYTES; round += 1) {
    if (round === 4) throw new RunnerError('DOM_TOO_LARGE', 'the page is too large to read');
    const nodes = preorder(current);
    let sum = 0;
    let limit = nodes.length;
    for (let i = 0; i < nodes.length; i += 1) {
      sum += ownBytes(nodes[i]!);
      if (sum > budget) { limit = i; break; }
    }
    current = keepBefore(current, limit);
    truncated = true;
    budget = Math.floor(budget * 0.9);
  }
  if (truncated) current.truncated = true;
  return { root: current, truncated };
}

/** 3.1: what a local screen may show. Absent (null) in container mode. */
interface LocalPagePolicy {
  /** `https:` (port 443, no credentials) and the host on the screen's list, or the fixture origin with `--fixtures`. */
  allowsUrl(url: string): boolean;
}
const MAX_FRAME_HOSTS = 50;
/** Playwright's message when a navigation lands during `page.evaluate`. */
const CONTEXT_DESTROYED = 'Execution context was destroyed';
const TREE_NAV_RETRIES = 2;
/** r2d: how long the route waits to see its abort land as ERR_BLOCKED_BY_CLIENT before logging "unconfirmed". */
const ROUTE_CONFIRM_TIMEOUT_MS = 5_000;

class Runner {
  private readonly fixtures = new Map<string, string>();
  /** Fixture paths answered with a 302 (local mode only; always empty in container mode). */
  private readonly redirects = new Map<string, string>();
  /** Fixture paths answered with the test-only response form (local mode, --fixtures). */
  private readonly responses = new Map<string, FixtureResponse>();
  /** Requests the fixture route answered, per path (the proof that the page fired them, not Scarloop). */
  private readonly hits = new Map<string, number>();
  private cdp: CDPSession | null = null;
  /** The site-memory observer (local mode only; null in container mode). */
  private observer: Observer | null = null;
  /**
   * The page generation. Bumped on every main-frame navigation, a new document AND a pushState, so a declare made on
   * one generation never arms a click on another.
   */
  private generation = 0;
  /** main-frame navigation requests since the last commit (a pushState has none). */
  private readonly navRequests = new Set<Request>();

  /** main-frame requests in flight (browse screens only), and since when none has been. */
  private readonly inFlight = new Set<Request>();
  private quietSince = performance.now();

  constructor(
    private readonly context: BrowserContext,
    private readonly page: Page,
    private readonly fixturesOn: boolean,
    private readonly local: LocalPagePolicy | null = null,
    /** A LOCAL screen launched with purpose browse (never in container mode). */
    private readonly browse = false,
  ) {}

  /**
   * Browse screens: counts the main frame's requests (documents, scripts, data, images) from `request` to
   * `requestfinished` or `requestfailed`, so a read can say whether the page is still loading what it shows.
   */
  installInFlight(): void {
    const main = (r: Request): boolean => {
      try {
        return r.frame() === this.page.mainFrame();
      } catch {
        return false;
      }
    };
    this.page.on('request', (r) => { if (main(r)) this.inFlight.add(r); });
    const settled = (r: Request) => {
      if (this.inFlight.delete(r) && this.inFlight.size === 0) this.quietSince = performance.now();
    };
    this.page.on('requestfinished', settled);
    this.page.on('requestfailed', settled);
  }

  /** `quietMs` is the time since the last main-frame request settled with none left in flight; 0 while any is. */
  private flight(): { inFlight: number; quietMs: number } {
    const inFlight = this.inFlight.size;
    return { inFlight, quietMs: inFlight === 0 ? Math.round(performance.now() - this.quietSince) : 0 };
  }

  /**
   * 3.1: before every local `tree` reply, the page must be on the list. A new browser's blank page is the one
   * exception (it holds nothing, and the first navigation is decided on it); Chromium's error page is not.
   */
  private assertLocalPage(url: string): void {
    if (url === 'about:blank') return;
    if (!this.local!.allowsUrl(url)) throw new RunnerError('OFF_ALLOWLIST', 'the page is not on this screen\'s host list');
  }

  /** 3.6: the hosts of every frame (the CAPTCHA check reads them; an iframe's src is not in the tree). */
  private frameHosts(): string[] {
    const hosts = new Set<string>();
    for (const frame of this.page.frames()) {
      try {
        const u = new URL(frame.url());
        if (u.protocol === 'https:' || u.protocol === 'http:') hosts.add(u.hostname);
      } catch { /* about:blank, srcdoc, data: */ }
      if (hosts.size >= MAX_FRAME_HOSTS) break;
    }
    return [...hosts];
  }

  /**
   * CU-2 attempt 3: the main frame's loaderId. Chromium mints a new one for
   * every navigation or reload; the page cannot set it. With the URL, it is
   * what an action and an approval are bound to (VERDICT-2 F2).
   */
  private async documentId(): Promise<string> {
    this.cdp ??= await this.context.newCDPSession(this.page);
    const { frameTree } = await this.cdp.send('Page.getFrameTree') as { frameTree: { frame: { loaderId: string } } };
    return frameTree.frame.loaderId;
  }

  /**
   * The redacted tree WITH node tokens (stripped before it leaves). `cut`: cut at MAX_BROWSE_ELEMENTS or
   * MAX_BROWSE_TREE_BYTES instead of refusing a page over MAX_ELEMENTS.
   */
  private async walk(cut = false): Promise<{ url: string; title: string | null; root: TokenNode; truncated: boolean }> {
    let captured: { title: string | null; body: TokenNode[] };
    try {
      captured = await this.page.evaluate(this.browse ? BROWSE_WALK : WALK) as typeof captured;
    } catch (error) {
      if (String(error).includes('DOM_TOO_LARGE')) {
        // A browse screen cuts the 400-element case, so there this is the node limit alone, with its own code and
        // words. A sign-up screen keeps one code for both limits.
        if (this.browse) throw new RunnerError('DOM_TOO_LARGE', 'the page is too large to read');
        throw new RunnerError('SNAPSHOT_TOO_LARGE', 'page has more than 20000 visible nodes');
      }
      throw error;
    }
    if (this.browse) for (const node of captured.body) browseAttrs(node as BrowseNode);
    const url = this.page.url();
    const raw: TokenNode = {
      role: 'window', name: captured.title, children: [
        { role: 'toolbar', name: 'Browser', children: [{ role: 'addressbar', name: 'Address', value: url }] },
        ...captured.body,
      ],
    };
    // Redact BEFORE anything leaves this process. `redactRawTree` copies with a
    // spread, so the private `__tok` survives for target lookup and is stripped
    // from the copy that is sent.
    const redacted = redactRawTree(raw, captured.title);
    if (cut) {
      const r = cutRead(redacted.root as BrowseNode, redacted.window);
      return { url, title: redacted.window, root: r.root, truncated: r.truncated };
    }
    const { snapshot } = buildSnapshotWithSources({ app: 'browser', window: redacted.window, root: redacted.root, windowRedacted: redacted.windowRedacted });
    if (snapshot.elements.length > MAX_ELEMENTS) {
      throw new RunnerError('SNAPSHOT_TOO_LARGE', `${snapshot.elements.length} elements (limit ${MAX_ELEMENTS})`);
    }
    return { url, title: redacted.window, root: redacted.root as TokenNode, truncated: false };
  }

  async tree(req: { truncate?: unknown } = {}) {
    if (this.local === null) {
      const { url, title, root } = await this.walk();
      return { url, title, root: strip(root), documentId: await this.documentId() };
    }
    // Only a screen launched for browse is served a cut read (the CLI asks for it on such a screen).
    if (req.truncate !== undefined && (!this.browse || typeof req.truncate !== 'boolean')) {
      throw new RunnerError('BAD_REQUEST', 'a cut read is served to a browse screen only');
    }
    const cut = req.truncate === true;
    // r2c (local only): a read that starts on an allowed page while a navigation lands loses its execution context.
    // Wait for the new document, then run the WHOLE op again, URL and host check first, so an off-list page is refused
    // as OFF_ALLOWLIST (3.1). At most TREE_NAV_RETRIES re-runs; then RUNNER_ERROR, first message.
    let firstMessage: string | null = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.treeLocalOnce(cut);
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error);
        if (error instanceof RunnerError || !message.includes(CONTEXT_DESTROYED)) throw error;
        firstMessage ??= message;
        if (attempt >= TREE_NAV_RETRIES) throw new RunnerError('RUNNER_ERROR', firstMessage.split('\n')[0]!.slice(0, 300));
        await this.page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => undefined);
      }
    }
  }

  private async treeLocalOnce(cut: boolean) {
    this.assertLocalPage(this.page.url());
    const { url, title, root, truncated } = await this.walk(cut);
    // The URL the reply carries is the one checked.
    this.assertLocalPage(url);
    const reply = { url, title, root: strip(root), documentId: await this.documentId(), frames: this.frameHosts() };
    // (e): a browse read says whether it was cut and how long the main frame has been quiet.
    return this.browse ? { ...reply, truncated, ...this.flight() } : reply;
  }

  async snapshot() {
    const tree = await this.tree();
    const cdp = await this.context.newCDPSession(this.page);
    let nodes: Array<{ nodeId: string; parentId?: string; ignored?: boolean; role?: { value?: unknown }; name?: { value?: unknown } }>;
    try {
      ({ nodes } = await cdp.send('Accessibility.getFullAXTree') as { nodes: typeof nodes });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
    const parent = new Map(nodes.map((n) => [n.nodeId, n.parentId]));
    const depthOf = (id: string): number => {
      let d = 0;
      for (let p = parent.get(id); p !== undefined && d < 512; p = parent.get(p)) d += 1;
      return d;
    };
    // Roles and names only. Values are never copied --- and Chromium exposes a
    // text field's value again as StaticText/InlineTextBox names BELOW the
    // field, so everything under an editable node is dropped. A name that looks
    // like a credential is replaced, as on the DOM side.
    const role = new Map(nodes.map((n) => [n.nodeId, String(n.role?.value ?? '')]));
    const underEditable = (id: string): boolean => {
      let d = 0;
      for (let p = parent.get(id); p !== undefined && d < 512; p = parent.get(p), d += 1) {
        if (EDITABLE_AX_ROLES.has(role.get(p) ?? '')) return true;
      }
      return false;
    };
    // The list is flat, so redact.ts's sibling rule is applied over the last few NAMED nodes: secret-shaped text
    // shortly after a key label ("Key Secret" | "9vJr…") is a revealed key.
    const recentLabels: Array<string | null> = [];
    const kept = nodes.filter((n) => n.ignored !== true && !underEditable(n.nodeId)).map((n) => {
      const name = typeof n.name?.value === 'string' && n.name.value.trim() ? n.name.value.trim().slice(0, 200) : null;
      const reason = nameRedactionReason(name)
        ?? (recentLabels.some((label) => isLabelledSecret(label, { name })) ? 'credential_pattern' : null);
      if (name !== null) {
        recentLabels.push(name);
        if (recentLabels.length > 3) recentLabels.shift();
      }
      return { role: String(n.role?.value ?? 'unknown'), name: reason === null ? name : redactionPlaceholder(reason), depth: depthOf(n.nodeId) };
    });
    let shot = await this.page.screenshot({ type: 'jpeg', quality: 70 });
    if (shot.length > MAX_SCREENSHOT_BYTES) shot = await this.page.screenshot({ type: 'jpeg', quality: 40 });
    if (shot.length > MAX_SCREENSHOT_BYTES) throw new RunnerError('SCREENSHOT_TOO_LARGE', `${shot.length} bytes at quality 40`);
    return {
      ...tree,
      accessibility: { nodes: kept.slice(0, MAX_AX_NODES), total: kept.length, truncated: kept.length > MAX_AX_NODES },
      screenshot: { mime: 'image/jpeg', width: VIEWPORT.width, height: VIEWPORT.height, base64: shot.toString('base64'), bytes: shot.length },
    };
  }

  /**
   * The host decided on one document; act only while the page is still it: origin, exact URL and load id. Checked on
   * arrival and again once the pointer is on (or focus is in) the target.
   */
  private async assertPage(req: { expectOrigin?: unknown; expectUrl?: unknown; expectDocument?: unknown }): Promise<void> {
    this.assertOrigin(req.expectOrigin);
    if (typeof req.expectUrl !== 'string' || typeof req.expectDocument !== 'string' || !req.expectDocument) {
      throw new RunnerError('BAD_REQUEST', 'act and navigate need expectUrl and expectDocument');
    }
    if (this.page.url() !== req.expectUrl || await this.documentId() !== req.expectDocument) {
      throw new RunnerError('PAGE_CHANGED', 'the page is no longer the document the action was decided on');
    }
  }

  private assertOrigin(expectOrigin: unknown): void {
    if (typeof expectOrigin !== 'string' || expectOrigin.length === 0) {
      throw new RunnerError('BAD_REQUEST', 'act and navigate need expectOrigin');
    }
    // As `originOf` in dom-adapter.ts: Chromium's blank and error pages are
    // their own named origins; any other opaque origin is ''.
    const url = this.page.url();
    const named: Record<string, string> = { 'about:blank': 'about:blank', 'chrome-error://chromewebdata/': 'chrome-error://chromewebdata' };
    let origin = named[url] ?? '';
    if (!origin) {
      try {
        origin = new URL(url).origin;
      } catch {
        origin = '';
      }
      if (origin === 'null') origin = '';
    }
    if (origin !== expectOrigin) throw new RunnerError('ORIGIN_CHANGED', 'the page is no longer on the expected origin');
  }

  /** The token of the element matching `target` in a fresh walk (0 → not found, >1 → ambiguous). */
  private async locate(t: { role: string; name: string | null; path: string[] }): Promise<string[]> {
    const { title, root } = await this.walk();
    const { snapshot, sources } = buildSnapshotWithSources({ app: 'browser', window: title, root });
    const want = t.path.join('\u0000');
    return snapshot.elements
      .map((e, i) => ({ e, tok: (sources[i] as TokenNode).__tok }))
      .filter(({ e }) => e.role === t.role && e.name === t.name && e.path.join('\u0000') === want)
      .map(({ tok }) => tok ?? '');
  }

  async act(req: {
    verb?: unknown; target?: { role?: unknown; name?: unknown; path?: unknown }; value?: unknown;
    expectOrigin?: unknown; expectUrl?: unknown; expectDocument?: unknown;
  }) {
    // A declare is used up by the very next act, performed or not. One that stops before the observer was told (a bad
    // request, a changed page) still drops it.
    let noted = false;
    try {
      return await this.performAct(req, () => { noted = true; });
    } finally {
      if (!noted) this.observer?.voidDeclare();
    }
  }

  private async performAct(req: {
    verb?: unknown; target?: { role?: unknown; name?: unknown; path?: unknown }; value?: unknown;
    expectOrigin?: unknown; expectUrl?: unknown; expectDocument?: unknown;
  }, noted: () => void) {
    await this.assertPage(req);
    const t = req.target;
    if (!t || typeof t.role !== 'string' || !(t.name === null || typeof t.name === 'string') || !Array.isArray(t.path)) {
      throw new RunnerError('BAD_REQUEST', 'act needs target {role, name, path}');
    }
    if (!['type', 'click', 'select', 'check', 'uncheck'].includes(String(req.verb))) throw new RunnerError('BAD_REQUEST', `unknown verb ${String(req.verb)}`);
    const target = { role: t.role, name: t.name as string | null, path: t.path as string[] };
    const hits = await this.locate(target);
    // /M4: the observer learns of the act BEFORE anything is pressed, so every request the act causes is stamped by
    // it. `element` is the ONE element the target resolved to (null for none or several).
    if (this.observer) {
      const element = hits.length === 1 && hits[0]
        ? await this.page.locator(`[${NODE_ATTR}="${hits[0]}"]`).evaluate(anchorOf).catch(() => null)
        : null;
      this.observer.noteAct({ verb: String(req.verb), target, element, generation: this.generation });
    }
    noted();
    if (hits.length === 0) throw new RunnerError('TARGET_NOT_FOUND', 'no element matches the approved target');
    if (hits.length > 1 || !hits[0]) throw new RunnerError('TARGET_AMBIGUOUS', `${hits.length} elements match the approved target`);
    const token = hits[0];
    const locator = this.page.locator(`[${NODE_ATTR}="${token}"]`);
    if (await locator.count() !== 1) throw new RunnerError('TARGET_AMBIGUOUS', 'node token is not unique on the page');
    // CU-3 line 3: the agent never touches a password field --- before the
    // pointer or focus reaches it, whatever the host decided.
    if (await locator.evaluate(isSecureNode)) {
      throw new RunnerError('PERSON_ONLY', 'the agent never acts on a password field; nothing was done');
    }
    const value = typeof req.value === 'string' ? req.value : '';
    const options = { timeout: ACTION_TIMEOUT_MS };
    const pointer = POINTER_VERBS.has(String(req.verb));

    // CU-2 attempt 3 (VERDICT-2 F1): the page runs code when the pointer
    // reaches the target (pointerover/mouseover/mouseenter) or focus enters it.
    // Do that FIRST, let the page settle, then re-check the document and that
    // the SAME node is still exactly the target. Only then press.
    if (pointer) await locator.hover(options);
    else await locator.focus(options);
    await this.page.evaluate('new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)))');
    await this.assertPage(req);
    const again = await this.locate(target);
    if (again.length !== 1 || again[0] !== token) {
      throw new RunnerError('TARGET_CHANGED', 'the target changed when the pointer reached it; nothing was pressed');
    }

    const recorder = pointer
      ? await this.page.evaluateHandle(installRecorder, [token, { role: target.role, name: target.name }])
      : null;
    try {
      switch (req.verb) {
        case 'type': await locator.fill(value, options); break;
        case 'click': await locator.click(options); break;
        case 'select': await locator.selectOption({ label: value }, options); break;
        case 'check': await locator.check(options); break;
        case 'uncheck': await locator.uncheck(options); break;
      }
    } finally {
      const changed = recorder
        ? await recorder.evaluate(stopRecorder).catch(() => ({ event: 'recorder', role: null, name: null }))
        : null;
      await recorder?.dispose().catch(() => undefined);
      if (changed) {
        const c = changed as { event: string; role: string | null; name: string | null };
        // The page's press handlers ran: the outcome is unknown (never "not done").
        throw new RunnerError('TARGET_CHANGED_DURING_INPUT', `at ${c.event} the target was ${String(c.role)} "${String(c.name ?? '')}"`.slice(0, 300));
      }
    }
    return { done: true };
  }

  async navigate(req: { url?: unknown; expectOrigin?: unknown; expectUrl?: unknown; expectDocument?: unknown }) {
    // A navigation ends any declare, also one that stops before it starts.
    let noted = false;
    try {
      return await this.performNavigate(req, () => { noted = true; });
    } finally {
      if (!noted) this.observer?.voidDeclare();
    }
  }

  private async performNavigate(req: { url?: unknown; expectOrigin?: unknown; expectUrl?: unknown; expectDocument?: unknown }, noted: () => void) {
    // A new browser's blank page holds nothing to bind: leaving it needs only its
    // origin. Every other navigation (and every act) needs the full document pin.
    if (req.expectOrigin === 'about:blank' && this.page.url() === 'about:blank' && req.expectUrl === undefined && req.expectDocument === undefined) {
      this.assertOrigin(req.expectOrigin);
    } else {
      await this.assertPage(req);
    }
    if (typeof req.url !== 'string') throw new RunnerError('BAD_REQUEST', 'navigate needs url');
    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      throw new RunnerError('NAVIGATION_REFUSED', 'not a URL');
    }
    if (parsed.protocol !== 'https:') throw new RunnerError('NAVIGATION_REFUSED', 'only https navigation');
    if (this.local !== null && !this.local.allowsUrl(parsed.href)) throw new RunnerError('OFF_ALLOWLIST', 'the target is not on this screen\'s host list');
    // The runner's own navigation; requests after its commit are stamped `navigate`.
    this.observer?.noteAct({ verb: 'navigate', target: null, element: null, generation: this.generation });
    noted();
    let response: Response | null;
    try {
      response = await this.page.goto(parsed.href, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
    } catch (error) {
      // §3.4.1: a navigation error ends the visit (the host starts a new one).
      this.observer?.stop();
      const first = String(error instanceof Error ? error.message : error).split('\n')[0]!.slice(0, 300);
      throw new RunnerError('NAVIGATION_FAILED', first);
    }
    // A browse screen is told the status of goto's response, which is the LAST response of a redirect chain; null for
    // a same-document navigation or a load with no response.
    if (this.browse) return { url: this.page.url(), status: response === null ? null : response.status() };
    return { url: this.page.url() };
  }

  /** The page as the person sees it during a hand-off. */
  async frame() {
    let shot = await this.page.screenshot({ type: 'jpeg', quality: 70, timeout: HANDOFF_OP_TIMEOUT_MS });
    if (shot.length > MAX_SCREENSHOT_BYTES) shot = await this.page.screenshot({ type: 'jpeg', quality: 40, timeout: HANDOFF_OP_TIMEOUT_MS });
    if (shot.length > MAX_SCREENSHOT_BYTES) throw new RunnerError('SCREENSHOT_TOO_LARGE', `${shot.length} bytes at quality 40`);
    return {
      url: this.page.url(), documentId: await this.documentId(),
      screenshot: { mime: 'image/jpeg', width: VIEWPORT.width, height: VIEWPORT.height, base64: shot.toString('base64'), bytes: shot.length },
    };
  }

  /**
   * §11 (local mode only, as `frame` with `thumb: true`): a small PNG of the page for the person's terminal
   * (`/screens` in iTerm2, WezTerm, kitty, Ghostty). Same reader as `frame`: only the CLI's viewer asks.
   */
  async thumbnail() {
    this.cdp ??= await this.context.newCDPSession(this.page);
    const clip = { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, scale: THUMB_SCALE };
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png', clip }) as { data: string };
    const bytes = Buffer.from(data, 'base64').length;
    if (bytes > MAX_SCREENSHOT_BYTES) throw new RunnerError('SCREENSHOT_TOO_LARGE', `${bytes} bytes for a thumbnail`);
    const width = Math.round(VIEWPORT.width * THUMB_SCALE);
    const height = Math.round(VIEWPORT.height * THUMB_SCALE);
    return { screenshot: { mime: 'image/png', width, height, base64: data, bytes } };
  }

  /**
   * The PERSON's input. Raw mouse and keyboard, as a person's would be; the host only sends it for an open hand-off's
   * owner with a live-view token. Errors never carry the input.
   */
  async person(req: { input?: unknown }) {
    const parsed = PersonInputSchema.safeParse(req.input);
    if (!parsed.success) throw new RunnerError('BAD_REQUEST', 'person input is not valid');
    const input = parsed.data;
    try {
      switch (input.kind) {
        case 'click': await this.page.mouse.click(input.x, input.y); break;
        case 'type': await this.page.keyboard.type(input.text); break;
        case 'key': await this.page.keyboard.press(input.key); break;
        case 'scroll': await this.page.mouse.wheel(0, input.dy); break;
      }
    } catch {
      throw new RunnerError('PERSON_INPUT_FAILED', 'the input could not be delivered');
    }
    return { done: true };
  }

  /**
   * Keys the person revealed, read from the RAW walk (a password field's value is never read by the walk at all).
   * Only the host's `BrowserDomAdapter.reveal` asks, and hands them to the credential store.
   */
  async reveal() {
    let captured: { title: string | null; body: TokenNode[] };
    try {
      captured = await this.page.evaluate(WALK) as typeof captured;
    } catch {
      throw new RunnerError('REVEAL_FAILED', 'the page could not be read');
    }
    return { secrets: findRevealedSecrets({ role: 'window', name: captured.title, children: captured.body }) };
  }

  /**
   * This browser's cookies + localStorage, for the host to seal. Checked against the profile limits here too, so an
   * oversized state is refused (`PROFILE_TOO_LARGE`) rather than becoming a line the host must drop.
   */
  async stateExport() {
    let state: StorageState;
    try {
      state = parseStorageState(await this.context.storageState());
    } catch (error) {
      throw new RunnerError(error instanceof ProfileError ? error.code : 'PROFILE_EXPORT_FAILED', 'the browser profile could not be read within limits');
    }
    return { state };
  }

  private profileLoaded = false;

  /**
   * A saved profile, loaded once before the first action. Cookies go in with `addCookies`; localStorage is written by
   * one init script, once per tab per origin (a marker in sessionStorage), so a value the site changes later is never
   * put back on the next navigation.
   */
  async stateImport(req: { state?: unknown }) {
    if (this.profileLoaded) throw new RunnerError('BAD_REQUEST', 'a profile is loaded once per browser');
    let state: StorageState;
    try {
      state = parseStorageState(req.state);
    } catch (error) {
      throw new RunnerError(error instanceof ProfileError ? error.code : 'PROFILE_INVALID', 'the profile is not a storage state within limits');
    }
    this.profileLoaded = true;
    if (state.cookies.length > 0) await this.context.addCookies(state.cookies);
    const origins = state.origins.filter((o) => o.localStorage.length > 0);
    if (origins.length > 0) await this.context.addInitScript({ content: `(${RESTORE_STORAGE})(${JSON.stringify(origins)});` });
    return { done: true };
  }

  fixture(req: { path?: unknown; html?: unknown; redirect?: unknown; response?: unknown }) {
    if (!this.fixturesOn) throw new RunnerError('FIXTURES_DISABLED', 'runner was not started with --fixtures');
    // The test-only response form `{ status, contentType, body, headers }` (T5, T11, T12 data endpoints), served by
    // the fixture route below. A bad form is BAD_REQUEST with a fixed message.
    if (this.local !== null && req.html === undefined && req.response !== undefined) {
      if (typeof req.path !== 'string' || !req.path.startsWith('/')) throw new RunnerError('BAD_REQUEST', 'a fixture response needs a path');
      this.responses.set(req.path, fixtureResponse(req.response));
      return { done: true };
    }
    // A path that answers 302 to an https URL, to prove a redirect off the list reaches the proxy (Playwright's route
    // never sees a redirect).
    if (this.local !== null && req.html === undefined && typeof req.redirect === 'string') {
      if (typeof req.path !== 'string' || !req.path.startsWith('/') || !req.redirect.startsWith('https://')) {
        throw new RunnerError('BAD_REQUEST', 'a redirect fixture needs a path and an https target');
      }
      this.redirects.set(req.path, req.redirect);
      return { done: true };
    }
    if (typeof req.path !== 'string' || !req.path.startsWith('/') || typeof req.html !== 'string') {
      throw new RunnerError('BAD_REQUEST', 'fixture needs path and html');
    }
    this.fixtures.set(req.path, req.html);
    return { done: true };
  }

  /**
   * r3 (local mode, --fixtures only): the fixture changes the page as the PERSON would, so the sign-up loop's
   * hand-off tests never need the agent to type: `swap` replaces the body of the current fixture page (same
   * document), `goto` loads a fixture path (a new document, as a submitted form does).
   */
  async fixturePage(req: { swap?: unknown; goto?: unknown }) {
    if (!this.fixturesOn || this.local === null) throw new RunnerError('FIXTURES_DISABLED', 'runner was not started with --fixtures in local mode');
    let origin = '';
    try { origin = new URL(this.page.url()).origin; } catch { origin = ''; }
    if (typeof req.swap === 'string' && req.goto === undefined) {
      if (origin !== FIXTURE_ORIGIN) throw new RunnerError('BAD_REQUEST', 'swap works on a fixture page only');
      if (req.swap.length > FIXTURE_SWAP_MAX_CHARS) throw new RunnerError('BAD_REQUEST', 'swap html is too long');
      await this.page.evaluate(swapBody, req.swap);
      return { done: true };
    }
    if (typeof req.goto === 'string' && req.swap === undefined && req.goto.startsWith('/') && !req.goto.startsWith('//')) {
      await this.page.goto(`${FIXTURE_ORIGIN}${req.goto}`, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
      return { done: true };
    }
    throw new RunnerError('BAD_REQUEST', 'a page fixture needs swap (html) or goto (a /path)');
  }

  /**
   * The fixture server's counters, hits per path, so a test can show the page fired its data call itself and Scarloop's
   * code sent nothing. Paths only, never a query.
   */
  fixtureHits() {
    if (!this.fixturesOn || this.local === null) throw new RunnerError('FIXTURES_DISABLED', 'runner was not started with --fixtures in local mode');
    return { hits: Object.fromEntries(this.hits) as Record<string, number> };
  }

  async installFixtureRoute() {
    if (!this.fixturesOn) return;
    await this.context.route(`${FIXTURE_ORIGIN}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (this.hits.has(path) || this.hits.size < FIXTURE_HIT_PATHS_MAX) this.hits.set(path, (this.hits.get(path) ?? 0) + 1);
      const response = this.local !== null ? this.responses.get(path) : undefined;
      if (response !== undefined) {
        if (response.delayMs) await new Promise((r) => setTimeout(r, response.delayMs));
        await route.fulfill({
          status: response.status, contentType: response.contentType, body: response.body,
          ...(response.headers ? { headers: response.headers } : {}),
        });
        return;
      }
      const to = this.redirects.get(path);
      if (to !== undefined) {
        await route.fulfill({ status: 302, headers: { location: to }, body: '' });
        return;
      }
      const html = this.fixtures.get(path);
      await route.fulfill(html === undefined
        ? { status: 404, contentType: 'text/plain', body: 'no fixture' }
        : { status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });
  }

  /**
   * The observer and the page facts it needs from the runner. The generation counts every main-frame navigation; a
   * COMMIT (a new document) is a main-frame navigation whose URL is the URL of a navigation request seen since the
   * last commit (fragment ignored). A pushState fires no navigation request, so it is never a commit (R1, fail
   * closed); a navigation that ended with no document (failed, 204/205) is forgotten.
   */
  installObserve(): void {
    const observer = new Observer({ page: this.page });
    this.observer = observer;
    const isMain = (request: Request): boolean => {
      try {
        return request.isNavigationRequest() && request.frame() === this.page.mainFrame();
      } catch {
        return false;
      }
    };
    this.page.on('request', (request) => {
      if (!isMain(request)) return;
      this.navRequests.add(request);
      if (this.navRequests.size > NAV_REQUESTS_MAX) this.navRequests.delete(this.navRequests.values().next().value as Request);
    });
    this.page.on('requestfailed', (request) => { this.navRequests.delete(request); });
    this.page.on('response', (response) => {
      try {
        const status = response.status();
        if (status === 204 || status === 205) this.navRequests.delete(response.request());
      } catch { /* a response that cannot be read changes nothing */ }
    });
    this.page.on('framenavigated', (frame) => {
      if (frame !== this.page.mainFrame()) return;
      this.generation += 1;
      observer.noteGeneration(this.generation);
      const at = withoutFragment(frame.url());
      let committed = false;
      for (const request of this.navRequests) {
        if (at !== null && withoutFragment(request.url()) === at) committed = true;
      }
      if (!committed) return;
      this.navRequests.clear();
      observer.noteCommit(frame.url());
    });
    this.page.on('close', () => observer.stop());
  }

  /**
   * §3.4.1 (local mode only): the site-memory host's reads of what the page itself fired. start { salt: 32 bytes hex,
   *   site: a host on this screen, domain, exactOnly } -> { generation } declare { target, href, generation } -> {
   *   armed } (false on a stale generation) generation -> { generation } (the adapter's declare) collect -> {
   *   records, counts, generation, capped } stop -> {} Messages are fixed: no request value is echoed.
   */
  async observe(req: {
    action?: unknown; salt?: unknown; site?: unknown; domain?: unknown; exactOnly?: unknown;
    target?: unknown; href?: unknown; generation?: unknown;
  }) {
    const observer = this.observer;
    if (this.local === null || observer === null) throw new RunnerError('BAD_REQUEST', 'observe is served in local mode only');
    switch (req.action) {
      case 'start': {
        if (typeof req.salt !== 'string' || !/^[0-9a-f]{64}$/i.test(req.salt)) throw new RunnerError('BAD_REQUEST', 'observe start needs a salt of 32 bytes in hex');
        const site = typeof req.site === 'string' ? req.site.toLowerCase() : '';
        if (!SITE_RE.test(site) || !this.local.allowsUrl(`https://${site}/`)) throw new RunnerError('BAD_REQUEST', 'observe start needs a site on this screen\'s host list');
        if (typeof req.domain !== 'string' || typeof req.exactOnly !== 'boolean') {
          throw new RunnerError('BAD_REQUEST', 'observe start needs a domain and a boolean exactOnly');
        }
        const ownHost = ownHostMatcher({ site, domain: req.domain, exactOnly: req.exactOnly });
        if (ownHost === null) throw new RunnerError('BAD_REQUEST', 'observe start needs a domain that is a host name the site lies under');
        observer.start({ salt: req.salt, site, ownHost });
        return { generation: this.generation };
      }
      case 'declare': {
        // A declare made on another generation never arms anything: the page it was decided on is gone.
        const href = typeof req.href === 'string' ? req.href : '';
        if (req.generation !== this.generation || !this.local.allowsUrl(href)) {
          observer.voidDeclare();
          return { armed: false };
        }
        return observer.declare({ target: req.target as never, href, generation: this.generation });
      }
      case 'generation':
        return { generation: this.generation };
      case 'collect': {
        await observer.settle();
        return { ...observer.collect(), generation: this.generation };
      }
      case 'stop':
        observer.stop();
        return {};
      default:
        throw new RunnerError('BAD_REQUEST', 'observe takes the action start, declare, generation, collect or stop');
    }
  }
}

/**
 * CU-4 attempt 4: the ONLY writer of stdout. Every line, `ready` included, is
 * sealed with the per-launch key the host sent first on stdin; Docker and
 * anything that copies this stream see ciphertext only.
 */
let replyKey: Buffer | null = null;
let replySeq = 0;
function send(message: unknown): void {
  if (!replyKey) throw new Error('no reply key');
  process.stdout.write(`${sealLine(replyKey, replySeq++, JSON.stringify(message))}\n`);
}

/** 3.1: decisions of the local runner (proxy, route), on stderr. Never stdout, which is sealed replies only. */
function localLog(line: string): void {
  process.stderr.write(`scarloop-runner ${line}\n`);
}

const DEFAULT_CHROMIUM = '/opt/homebrew/bin/chromium';
const PROXY_USER = 'scarloop';
const INFO_ARGS_MAX = 200;
const execFileAsync = promisify(execFile);

/**
 * r2b: the local browser's main-process command line, from `/bin/ps` (execFile, no shell). Playwright makes the
 * profile under this process's TMPDIR, the screen's own directory, so the main process is the single line with
 * `--user-data-dir=<screen dir>/` and no ` --type=` (renderer, GPU and utility children all carry one). Split on
 * whitespace, as the tests read it. None or more than one is RUNNER_ERROR.
 */
async function browserCommandLine(): Promise<string[]> {
  const screenDir = tmpdir();
  const dirs = new Set([screenDir]);
  try { dirs.add(realpathSync(screenDir)); } catch { /* keep the given path */ }
  const marks = [...dirs].map((d) => `--user-data-dir=${d.replace(/\/+$/, '')}/`);
  let out: string;
  try {
    ({ stdout: out } = await execFileAsync('/bin/ps', ['-ww', '-axo', 'pid=,command='], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 5_000,
    }));
  } catch (error) {
    const why = String(error instanceof Error ? error.message : error).split('\n')[0]!.slice(0, 200);
    throw new RunnerError('RUNNER_ERROR', `could not read the process list: ${why}`);
  }
  const mains = out.split('\n')
    .map((row) => /^\s*\d+\s+(.*)$/.exec(row)?.[1] ?? '')
    .filter((cmd) => marks.some((m) => cmd.includes(m)) && !cmd.includes(' --type='));
  if (mains.length !== 1) {
    throw new RunnerError('RUNNER_ERROR', `expected one browser main process for this screen, found ${mains.length}`);
  }
  return mains[0]!.trim().split(/\s+/);
}

/**
 * 3.1 — one mini screen on the person's computer. Started only by the CLI's `launchLocalBrowser`
 * (`packages/scarloop-cli/src/browser-local.mjs`), which gives it a per-screen TMPDIR, its own process group, and the
 * reply key first on stdin, exactly as `launchDockerBrowser` does for a container.
 */
async function mainLocal(): Promise<void> {
  const fixturesOn = process.argv.includes('--fixtures');
  const lifetimeMs = Number(process.env.SCARLOOP_LIFETIME_MS);
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > 3_630_000) throw new Error('SCARLOOP_LIFETIME_MS invalid');
  const hosts = parseHostList(process.env.SCARLOOP_ALLOWED_HOSTS);
  const executablePath = process.env.SCARLOOP_CHROMIUM ?? DEFAULT_CHROMIUM;
  if (!isAbsolute(executablePath)) throw new Error('SCARLOOP_CHROMIUM must be an absolute path');
  // Test switches: honoured ONLY together with --fixtures; set without it, the runner does not start.
  const testResolve = process.env.SCARLOOP_TEST_RESOLVE;
  const testRouteLayer = process.env.SCARLOOP_TEST_ROUTE_LAYER;
  if ((testResolve !== undefined || testRouteLayer !== undefined) && !fixturesOn) throw new Error('test switches need --fixtures');
  if (testRouteLayer !== undefined && testRouteLayer !== 'off') throw new Error('SCARLOOP_TEST_ROUTE_LAYER may only be "off"');
  const resolve = testResolve !== undefined ? parseTestResolver(testResolve) : systemResolver;
  const routeLayer = testRouteLayer !== 'off';
  // /D7: the screen's purpose, set by the CLI at launch (browser-local.mjs). Only `browse` exists; unset is the
  // sign-up screen as before. Any other value does not start.
  const purpose = process.env.SCARLOOP_SCREEN_PURPOSE;
  if (purpose !== undefined && purpose !== 'browse') throw new Error('SCARLOOP_SCREEN_PURPOSE may only be "browse"');
  const browse = purpose === 'browse';

  // As in container mode: the first stdin line is the reply key; nothing is written to stdout before it.
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) throw new Error('stdin closed before the reply key');
  replyKey = parseKeyLine(first.value);

  const allowsUrl = (url: string): boolean => {
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443')) return false;
      if (fixturesOn && u.origin === FIXTURE_ORIGIN) return true;
      return hosts.allows(u.hostname);
    } catch {
      return false;
    }
  };

  // The egress floor: a per-launch token, the browser's only proxy, loopback included (`<-loopback>`).
  const token = randomBytes(24).toString('hex');
  const proxy = await startLocalProxy({ hosts, username: PROXY_USER, token, resolve, log: localLog });
  // ALWAYS headless. No OS window ever opens on the person's screen (no switch turns it back on); the person sees the
  // page as a tile in Scarloop's viewer. The sandbox, the proxy, the route layer and the op allow-list are as before.
  let browser: Browser;
  try {
    browser = await chromium.launch({
      chromiumSandbox: true,
      headless: true,
      executablePath,
      proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: '<-loopback>', username: PROXY_USER, password: token },
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    });
  } catch (error) {
    await proxy.close().catch(() => undefined);
    throw error;
  }
  localLog('headless');
  // Off the record: no profile is written by Scarloop, no password saved, no download, no service worker.
  // §11.5 M3: a fixed 1280x800 page at device scale 1 (a frame pixel is a page pixel).
  const context = await browser.newContext({
    viewport: { ...LOCAL_VIEWPORT }, deviceScaleFactor: 1, acceptDownloads: false, serviceWorkers: 'block',
  });
  const page = await context.newPage();
  context.on('page', (p) => { if (p !== page) void p.close().catch(() => undefined); });
  const runner = new Runner(context, page, fixturesOn, { allowsUrl }, browse);
  await runner.installFixtureRoute();
  runner.installObserve();
  if (browse) runner.installInFlight();
  // The second line, registered AFTER the fixture route so it runs first: off-list hosts are aborted, allowed ones
  // fall back (to the fixture route, or the network through the proxy). It never sees redirects or WebSockets;
  // the proxy does.
  if (routeLayer) {
    await context.route('**', async (route) => {
      const request = route.request();
      const url = request.url();
      if (allowsUrl(url)) {
        await route.fallback();
        return;
      }
      let host = '-';
      try { host = new URL(url).hostname; } catch { /* not a URL */ }
      // r2d: the log line is evidence of the EFFECT, not of the intent. `route abort host=<h>` is written only here,
      // and only once Chromium has failed this very request with ERR_BLOCKED_BY_CLIENT, the error only a route abort
      // gives (a refusal at the proxy fails it with a tunnel error instead). So if this request is let through to the
      // proxy (the abort replaced by a fallback), the line never appears and S6 fails.
      const failed = context.waitForEvent('requestfailed', { predicate: (r) => r === request, timeout: ROUTE_CONFIRM_TIMEOUT_MS })
        .catch(() => null);
      await route.abort('blockedbyclient');
      const errorText = (await failed)?.failure()?.errorText ?? 'none';
      if (errorText.includes('ERR_BLOCKED_BY_CLIENT')) localLog(`route abort host=${logValue(host)}`);
      else localLog(`route unconfirmed host=${logValue(host)} error=${logValue(errorText)}`);
    });
  } else {
    localLog('route layer off (test switch)');
  }

  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    await browser.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    process.exit(code);
  };
  setTimeout(() => { void stop(0); }, lifetimeMs).unref();
  process.once('SIGTERM', () => { void stop(0); });

  /**
   * Local only, for tests and the live proof: never sent to chat or a model (the CLI keeps it out). The command line
   * is read from the OS (`Browser.getBrowserCommandLine` needs --enable-automation, which a local screen does not
   * set): the one process whose profile is inside this screen's directory and that is not a child (` --type=`).
   */
  const info = async () => {
    const commandLine = await browserCommandLine();
    const dataDir = commandLine.find((a) => a.startsWith('--user-data-dir='));
    return {
      commandLine: commandLine.slice(0, INFO_ARGS_MAX).map((a) => a.slice(0, 1_000)),
      userDataDir: dataDir ? dataDir.slice('--user-data-dir='.length) : null,
      chromiumVersion: browser.version(),
    };
  };

  // The local op allow-list: everything else (snapshot, reveal, state_export, state_import, ...) is BAD_REQUEST.
  // `frame` and `person` are served for the person's viewer. The CLI's agent channel refuses both before they reach
  // this process (browser-local.mjs), so the model never gets pixels, cookies or a revealed secret. `observe` is
  // served here only, never by the container's switch; the CLI's agent channel keeps it (and its declare) off the
  // agent's path, and its replies hold shapes only.
  const ops = new Set(['tree', 'act', 'navigate', 'info', 'front', 'frame', 'person', 'observe', ...(fixturesOn ? ['fixture', 'fixture_hits'] : [])]);
  let queue = Promise.resolve();
  const handle = (line: string) => {
    queue = queue.then(async () => {
      let id: unknown = null;
      try {
        const req = JSON.parse(line) as Record<string, unknown>;
        id = req.id;
        if (!Number.isSafeInteger(id)) throw new RunnerError('BAD_REQUEST', 'id must be an integer');
        if (typeof req.op !== 'string' || !ops.has(req.op)) {
          throw new RunnerError('BAD_REQUEST', `op ${logValue(req.op)} is not served in local mode`);
        }
        // A browse screen presses nothing and takes no person's input, whoever asks.
        if (browse && (req.op === 'act' || req.op === 'person')) throw new RunnerError('BAD_REQUEST', 'the runner refuses act and person on a browse screen');
        let reply: unknown;
        switch (req.op) {
          case 'tree': reply = await runner.tree(req as never); break;
          case 'act': reply = await runner.act(req as never); break;
          case 'navigate': reply = await runner.navigate(req as never); break;
          case 'fixture':
            reply = req.swap !== undefined || req.goto !== undefined ? await runner.fixturePage(req as never) : runner.fixture(req as never);
            break;
          case 'fixture_hits': reply = runner.fixtureHits(); break;
          case 'info': reply = await info(); break;
          // §11.1: there is no window to raise any more; kept as a no-op for an older CLI.
          case 'front': reply = {}; break;
          case 'frame': reply = req.thumb === true ? await runner.thumbnail() : await runner.frame(); break;
          case 'person': reply = await runner.person(req as never); break;
          case 'observe': reply = await runner.observe(req as never); break;
          default: throw new RunnerError('BAD_REQUEST', 'op is not served in local mode');
        }
        send({ id, ok: true, ...(reply as object) });
      } catch (error) {
        const code = error instanceof RunnerError ? error.code
          : /Timeout/i.test(String(error)) ? 'TIMEOUT' : 'RUNNER_ERROR';
        const message = String(error instanceof Error ? error.message : error).split('\n')[0]!.slice(0, 300);
        send({ id, ok: false, code, message });
      }
    });
  };
  send({ ready: true });
  for (let next = await lines.next(); !next.done; next = await lines.next()) handle(next.value);
  await queue.then(() => stop(0));
}

async function main(): Promise<void> {
  // 3.1: before anything container-only (the SCARLOOP_PROXY check below throws for local values).
  if (LOCAL_MODE) return mainLocal();
  const fixturesOn = process.argv.includes('--fixtures');
  const proxy = process.env.SCARLOOP_PROXY;
  const lifetimeMs = Number(process.env.SCARLOOP_LIFETIME_MS);
  if (!proxy || !/^http:\/\/proxy:3128$/.test(proxy)) throw new Error('SCARLOOP_PROXY must be http://proxy:3128');
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > 3_630_000) throw new Error('SCARLOOP_LIFETIME_MS invalid');

  // The first stdin line is the reply key (never env or args: both are in
  // `docker inspect`). Nothing is written to stdout before it has arrived.
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) throw new Error('stdin closed before the reply key');
  replyKey = parseKeyLine(first.value);

  const context = await chromium.launchPersistentContext('/profile', {
    headless: true,
    viewport: VIEWPORT,
    proxy: { server: proxy, bypass: '<-loopback>' },
    acceptDownloads: false,
    serviceWorkers: 'block',
    args: ['--disable-dev-shm-usage'],
  });
  const page = context.pages()[0] ?? await context.newPage();
  // One page is driven. Anything a site opens is closed, so a popup can never
  // become an undriven, unsnapshotted second surface.
  context.on('page', (p) => { if (p !== page) void p.close().catch(() => undefined); });
  const runner = new Runner(context, page, fixturesOn);
  await runner.installFixtureRoute();

  const stop = async (code: number) => {
    await context.close().catch(() => undefined);
    process.exit(code);
  };
  setTimeout(() => { void stop(0); }, lifetimeMs).unref();

  let queue = Promise.resolve();
  const handle = (line: string) => {
    queue = queue.then(async () => {
      let id: unknown = null;
      try {
        const req = JSON.parse(line) as Record<string, unknown>;
        id = req.id;
        if (!Number.isSafeInteger(id)) throw new RunnerError('BAD_REQUEST', 'id must be an integer');
        let reply: unknown;
        switch (req.op) {
          case 'tree': reply = await runner.tree(); break;
          case 'snapshot': reply = await runner.snapshot(); break;
          case 'act': reply = await runner.act(req as never); break;
          case 'navigate': reply = await runner.navigate(req as never); break;
          case 'fixture': reply = runner.fixture(req as never); break;
          case 'frame': reply = await runner.frame(); break;
          case 'person': reply = await runner.person(req as never); break;
          case 'reveal': reply = await runner.reveal(); break;
          case 'state_export': reply = await runner.stateExport(); break;
          case 'state_import': reply = await runner.stateImport(req as never); break;
          default: throw new RunnerError('BAD_REQUEST', `unknown op ${String(req.op)}`);
        }
        send({ id, ok: true, ...(reply as object) });
      } catch (error) {
        const code = error instanceof RunnerError ? error.code
          : /Timeout/i.test(String(error)) ? 'TIMEOUT' : 'RUNNER_ERROR';
        const message = String(error instanceof Error ? error.message : error).split('\n')[0]!.slice(0, 300);
        send({ id, ok: false, code, message });
      }
    });
  };
  send({ ready: true });
  for (let next = await lines.next(); !next.done; next = await lines.next()) handle(next.value);
  await queue.then(() => stop(0));
}

main().catch((error) => {
  process.stderr.write(`runner failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
