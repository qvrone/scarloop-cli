/**
 * The Observer behind the runner's `observe` op.
 *
 * What it does, and why each part is there:
 * - It reads what the page ITSELF fired, never sends, routes, delays or aborts a request (I3): a `request` listener
 *   stamps each request at its START with the kind of the last action (M3), and a `response` listener turns each
 *   MAIN-frame response into a record of shapes only (iframes and widgets are not observed).
 * - Stamps: `navigate` after the commit of the runner's own navigation; `link` only under the declare binding (M4)
 *   and only after a main-frame COMMIT at the declared href, fragment ignored (R1); otherwise `press`, and after a
 *   second act `after_press` until the next navigation. A request keeps the stamp of its start even when its response
 *   arrives after a later act. Requests fired between a declared click and its commit belong to the OLD page and are
 *   `press`. A pushState-only change is no commit (fail closed): the declared follow then ends with no commit and is
 *   counted as `declare_no_commit`. Any other commit (a diverting click handler, a server redirect) stays `press`.
 * - A declare is bound to ONE element (role, name, path), its href and the caller's page generation, and to the very
 *   next act: that act must be a click on exactly one `<a href>` whose resolved href equals the declared one. It
 *   expires at that act, at a navigation, at a commit, at `collect`, at `start` and at `stop`.
 * - A body is read only for an own-host GET answered 200 whose class is JSON with a declared length that is not too
 *   big (Playwright cannot cap the stream, so the declared length is the only bound; no length means no read, m5).
 *   The read has a timeout (DESIGN 3 s); the DECODED size is checked again (the declared length is the compressed
 *   size, R2); a parse error becomes the fixed reason `not_json` because V8 quotes the body in its message, so that
 *   message is never used. Every response that is not read is counted by reason.
 * - Header facts come ONLY from observe-headers.ts (`hasHeaderAsync`, `responseKindAsync`: the async variants, because
 *   Playwright's synchronous header map never holds set-cookie); this file reads no header itself. When neither header
 *   map can be read (`headersReadable` false) or a helper fails, the record keeps `setCookie` true and counts
 *   `observe_failed` once (a cookie that could not be ruled out is assumed).
 * - Nothing in a record is a raw value: no URL, host, path segment, query value, header value, cookie, request body or
 *   response text. Path segments are `:id` or salted tags, query names follow the parameter-name rule or become `:p`,
 *   the JSON shape and leaf tags come from observe-shape.ts under the per-visit salt (C4: never the device key).
 * - Listener errors are counted (`observe_failed`) and never thrown into the page's event loop.
 *
 * Known limit (R3): a node re-rendered with the same locator and the same href but a new click handler cannot be told
 * apart from the declared one; its commit URL is still checked (R1), so a handler that diverts ends `press`.
 *
 * Tests: packages/scarloop-cli/test/site-observe-observer.test.mjs (fake page), site-observe-runner.test.mjs (real
 * headless Chromium through the runner), site-observe-adapter.test.mjs (the CLI's adapter and host path).
 */
import { hasHeaderAsync, headersReadable, responseKindAsync, type ResponseKind } from './observe-headers.js';
import { shapeOf, tagOf } from './observe-shape.js';

export type ObserveStamp = 'navigate' | 'link' | 'press' | 'after_press';

export interface ObserveTarget { role: string; name: string | null; path: string[] }

export interface ObserveRecord {
  method: string;
  status: number;
  stamp: ObserveStamp;
  media: 'json' | 'html' | 'text' | 'other' | 'none';
  setCookie: boolean;
  own: boolean;
  pathShape: string[];
  params: Array<{ name: string; type: 'empty' | 'number' | 'bool' | 'text' }>;
  shape?: unknown;
  leaves?: string[];
  cut?: boolean;
}

export interface ObserveCollect {
  records: ObserveRecord[];
  counts: Record<string, number>;
  generation: number;
  capped: boolean;
}

export interface ObserverOptions {
  /** A Playwright Page, or a test double with the same events (`request`, `response`). */
  page: unknown;
  now?: () => number;
  /** Test seam: how a response body is read (default the response's own body read). */
  readBody?: (response: unknown) => Promise<unknown>;
  /** Test seam: the body-read timeout (DESIGN 3 s). */
  bodyTimeoutMs?: number;
}

export const OBSERVE_LIMITS = Object.freeze({
  /** Records per visit (DESIGN); more sets `capped`. */
  maxRecords: 200,
  /** Declared and decoded body size (DESIGN 2 MiB). */
  maxBodyBytes: 2 * 1024 * 1024,
  /** Body-read timeout (DESIGN 3 s). */
  bodyTimeoutMs: 3_000,
  /** Query parameter names per record. */
  maxParams: 64,
  /** Path segments per record. */
  maxSegments: 64,
});

/** The skip reasons of §3.4.1 plus the listener and declare counts; every key is present (0) in a reply. */
const COUNT_KEYS = [
  'no_length', 'third_party', 'not_json', 'too_big', 'timeout', 'not_get_200',
  'observe_failed', 'read_failed', 'declare_no_commit', 'responses', 'parsed', 'over_cap', 'read_ms',
] as const;
type CountKey = typeof COUNT_KEYS[number];

const MEDIA = new Set(['json', 'html', 'text', 'other', 'none']);
/** The parameter-name rule (as observe-shape.ts's key rule): ≤ 64 chars of the charset, no '@', no run of 4 digits. */
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.[\]-]*$/;
const TIMED_OUT = Symbol('timed out');

interface PageLike {
  on(event: string, fn: (arg: unknown) => void): unknown;
  off?(event: string, fn: (arg: unknown) => void): unknown;
  removeListener?(event: string, fn: (arg: unknown) => void): unknown;
  mainFrame(): unknown;
}
interface RequestLike { url(): string; method(): string; frame(): unknown }
interface ResponseLike { status(): number; request(): RequestLike }
interface Declared { target: ObserveTarget; href: string; generation: number }

function zeroCounts(): Record<CountKey, number> {
  return Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Record<CountKey, number>;
}

/** The URL without its fragment (R1 compares commits and hrefs this way); null when it is not a URL. */
export function withoutFragment(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

const HOST_NAME_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

/**
 * Null when the site or domain is not a host name, exactOnly is not a boolean, or the site does not lie under the
 * domain.
 */
export function ownHostMatcher(rule: { site: unknown; domain: unknown; exactOnly: unknown }): ((host: string) => boolean) | null {
  if (typeof rule?.site !== 'string' || typeof rule.domain !== 'string' || typeof rule.exactOnly !== 'boolean') return null;
  const site = rule.site.toLowerCase();
  const domain = rule.domain.toLowerCase();
  if (!HOST_NAME_RE.test(site) || !HOST_NAME_RE.test(domain)) return null;
  if (site !== domain && !site.endsWith(`.${domain}`)) return null;
  if (rule.exactOnly) return (host) => typeof host === 'string' && host.toLowerCase() === site;
  return (host) => {
    if (typeof host !== 'string') return false;
    const h = host.toLowerCase();
    return h === domain || h.endsWith(`.${domain}`);
  };
}

function isTarget(t: unknown): t is ObserveTarget {
  const x = t as ObserveTarget | null;
  return !!x && typeof x === 'object' && typeof x.role === 'string' && (x.name === null || typeof x.name === 'string')
    && Array.isArray(x.path) && x.path.every((p) => typeof p === 'string');
}

function sameTarget(a: ObserveTarget, b: unknown): boolean {
  if (!isTarget(b)) return false;
  return a.role === b.role && a.name === b.name && a.path.length === b.path.length && a.path.every((p, i) => p === b.path[i]);
}

function paramName(name: string): string {
  return name.length <= 64 && PARAM_NAME_RE.test(name) && !/\d{4}/.test(name) ? name : ':p';
}

function paramType(value: string): 'empty' | 'number' | 'bool' | 'text' {
  if (value === '') return 'empty';
  if (/^-?\d+(\.\d+)?$/.test(value)) return 'number';
  if (/^(true|false)$/i.test(value)) return 'bool';
  return 'text';
}

/** Names with a value TYPE only: the value itself never leaves this function. */
function paramsOf(search: URLSearchParams): ObserveRecord['params'] {
  const out: ObserveRecord['params'] = [];
  const seen = new Set<string>();
  for (const [raw, value] of search) {
    if (out.length >= OBSERVE_LIMITS.maxParams) break;
    const name = paramName(raw);
    if (name !== ':p' && seen.has(name)) continue;
    seen.add(name);
    out.push({ name, type: paramType(value) });
  }
  return out;
}

function methodToken(m: unknown): string {
  const s = typeof m === 'string' ? m.toUpperCase() : '';
  return /^[A-Z]{1,16}$/.test(s) ? s : 'OTHER';
}

function statusNumber(s: unknown): number {
  return typeof s === 'number' && Number.isInteger(s) && s >= 100 && s <= 599 ? s : 0;
}

function toBuffer(body: unknown): Buffer | null {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return null;
}

export class Observer {
  private readonly page: PageLike;
  private readonly now: () => number;
  private readonly readBody: (response: unknown) => Promise<unknown>;
  private readonly bodyTimeoutMs: number;

  private started = false;
  /** Bumped by start and stop: a body read of an earlier visit never lands in a later one. */
  private visit = 0;
  private salt = '';
  private ownHost: (host: string) => boolean = () => false;
  private records: ObserveRecord[] = [];
  private counts = zeroCounts();
  private capped = false;
  /** Responses of this visit still being built (they hold a place under the cap). */
  private inflight = 0;
  private readonly pending = new Set<Promise<void>>();
  /** The stamp each request got at its start (M3). */
  private readonly stamps = new WeakMap<object, ObserveStamp>();

  // Action state. It follows the page, not the visit: noteAct and noteCommit are called whether or not a visit is open,
  // so a press made before `start` still makes the next requests `press`.
  private stamp: ObserveStamp = 'press';
  private pressed = false;
  private navigatePending = false;
  private declared: Declared | null = null;
  /** A declared click that happened; waiting for the commit at `href` (R1). */
  private armed: { href: string } | null = null;
  /** The caller's page generation (the runner's counter), reported by collect. */
  private generation = 0;

  private readonly onRequest = (request: unknown): void => {
    if (!this.started) return;
    try {
      if (!this.isMain(request as RequestLike)) return;
      this.stamps.set(request as object, this.stamp);
    } catch {
      this.count('observe_failed');
    }
  };

  private readonly onResponse = (response: unknown): void => {
    if (!this.started) return;
    const visit = this.visit;
    let job: Promise<void>;
    try {
      job = this.observeResponse(response as ResponseLike, visit);
    } catch {
      job = Promise.reject(new Error('observe failed'));
    }
    // The error itself is never kept: its message could quote a value.
    const tracked: Promise<void> = job
      .catch(() => { if (visit === this.visit) this.count('observe_failed'); })
      .finally(() => { this.pending.delete(tracked); });
    this.pending.add(tracked);
  };

  constructor(options: ObserverOptions) {
    this.page = options.page as PageLike;
    this.now = options.now ?? (() => Date.now());
    this.readBody = options.readBody ?? ((response) => (response as { body(): Promise<unknown> }).body());
    this.bodyTimeoutMs = Number.isFinite(options.bodyTimeoutMs) && (options.bodyTimeoutMs as number) > 0
      ? options.bodyTimeoutMs as number : OBSERVE_LIMITS.bodyTimeoutMs;
  }

  /** The structural part of read_class@1 only: GET, 200, json, own, no set-cookie, stamp navigate|link, not cut. */
  static candidate(record: unknown): boolean {
    const r = record as Partial<ObserveRecord> | null;
    return !!r && typeof r === 'object' && r.method === 'GET' && r.status === 200 && r.media === 'json' && r.own === true
      && r.setCookie === false && (r.stamp === 'navigate' || r.stamp === 'link') && r.cut !== true;
  }

  candidate(record: unknown): boolean {
    return Observer.candidate(record);
  }

  /**
   * Opens a visit: a fresh salt, empty records and counts. `ownHost` decides what is the site's own (the caller
   * computes it with `ownHostMatcher`); without it, exactly the site key (the narrowest rule).
   */
  start(options: { salt: string; site: string; ownHost?: (host: string) => boolean }): { generation: number } {
    if (typeof options?.salt !== 'string' || !/^[0-9a-f]{64}$/i.test(options.salt)) throw new Error('salt must be 32 bytes of hex');
    if (typeof options.site !== 'string' || options.site.length === 0) throw new Error('site must be a host name');
    const exact = ownHostMatcher({ site: options.site, domain: options.site, exactOnly: true }) ?? (() => false);
    this.salt = options.salt.toLowerCase();
    this.ownHost = typeof options.ownHost === 'function' ? options.ownHost : exact;
    this.resetVisit();
    if (!this.started) {
      this.page.on('request', this.onRequest);
      this.page.on('response', this.onResponse);
      this.started = true;
    }
    return { generation: this.generation };
  }

  /** The very next act is the click of this one link. Kept until that act (or an expiry); never carried further. */
  declare(d: { target: ObserveTarget; href: string; generation: number }): { armed: boolean } {
    const href = withoutFragment(d?.href);
    if (!isTarget(d?.target) || href === null || !href.startsWith('https://') || !Number.isSafeInteger(d.generation)) {
      this.declared = null;
      return { armed: false };
    }
    this.declared = { target: { role: d.target.role, name: d.target.name, path: [...d.target.path] }, href, generation: d.generation };
    return { armed: true };
  }

  /** Drops a declare that was not used (an act or navigation that was not performed still uses it up). */
  voidDeclare(): void {
    this.declared = null;
  }

  /** The caller's page generation, for the collect reply. */
  noteGeneration(generation: number): void {
    if (Number.isSafeInteger(generation)) this.generation = generation;
  }

  /** Called by the runner BEFORE it performs an act or a navigation: arms or voids the pending declare. */
  noteAct(act: { verb: string; target: ObserveTarget | null; element: { tag: string; href: string | null } | null; generation: number }): void {
    const d = this.declared;
    this.declared = null;
    // A declared click that never committed is over once anything else happens.
    this.endArmed();
    this.navigatePending = false;
    if (act?.verb === 'navigate') {
      // The stamp turns `navigate` at the commit, so the old page's late requests keep the stamp they had.
      this.navigatePending = true;
      return;
    }
    const el = act?.element;
    const href = el && el.tag === 'a' ? withoutFragment(el.href) : null;
    if (d && act.verb === 'click' && act.generation === d.generation && sameTarget(d.target, act.target) && href !== null && href === d.href) {
      this.armed = { href: d.href };
    }
    // Every act is a press until a commit proves a declared link (R1).
    this.stamp = this.pressed ? 'after_press' : 'press';
    this.pressed = true;
  }

  /** Called by the runner for a main-frame COMMIT (a new document), never for a same-document change. */
  noteCommit(url: string): void {
    this.declared = null;
    const at = withoutFragment(url);
    if (this.armed) {
      const followed = at !== null && at === this.armed.href;
      this.armed = null;
      if (followed) {
        this.stamp = 'link';
        this.pressed = false;
      }
      return;
    }
    if (this.navigatePending) {
      this.navigatePending = false;
      this.stamp = 'navigate';
      this.pressed = false;
    }
  }

  /** Waits for the body reads in flight (each bounded by the read timeout). */
  async settle(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  /** Returns the visit's records and counts and clears them; ends any declare. */
  collect(): ObserveCollect {
    this.declared = null;
    this.endArmed();
    const out: ObserveCollect = { records: this.records, counts: { ...this.counts }, generation: this.generation, capped: this.capped };
    this.records = [];
    this.counts = zeroCounts();
    this.capped = false;
    return out;
  }

  stop(): void {
    if (this.started) {
      for (const [event, fn] of [['request', this.onRequest], ['response', this.onResponse]] as const) {
        if (typeof this.page.off === 'function') this.page.off(event, fn);
        else this.page.removeListener?.(event, fn);
      }
      this.started = false;
    }
    this.resetVisit();
  }

  private resetVisit(): void {
    this.visit += 1;
    this.records = [];
    this.counts = zeroCounts();
    this.capped = false;
    this.inflight = 0;
    this.declared = null;
    this.armed = null;
  }

  private endArmed(): void {
    if (this.armed) {
      this.counts.declare_no_commit += 1;
      this.armed = null;
    }
  }

  private count(key: CountKey, by = 1): void {
    this.counts[key] += by;
  }

  private isMain(request: RequestLike): boolean {
    let frame: unknown;
    try {
      frame = request.frame();
    } catch {
      return false;
    }
    return frame !== null && frame !== undefined && frame === this.page.mainFrame();
  }

  private ownHostOf(host: string): boolean {
    try {
      return this.ownHost(host.toLowerCase()) === true;
    } catch {
      return false;
    }
  }

  private async observeResponse(response: ResponseLike, visit: number): Promise<void> {
    const request = response.request();
    if (!this.isMain(request)) return;
    this.count('responses');
    if (this.records.length + this.inflight >= OBSERVE_LIMITS.maxRecords) {
      this.capped = true;
      this.count('over_cap');
      return;
    }
    this.inflight += 1;
    try {
      const record = await this.build(response, request, visit);
      if (visit !== this.visit || !this.started) return;
      if (this.records.length >= OBSERVE_LIMITS.maxRecords) {
        this.capped = true;
        this.count('over_cap');
        return;
      }
      this.records.push(record);
    } finally {
      if (visit === this.visit) this.inflight -= 1;
    }
  }

  private async build(response: ResponseLike, request: RequestLike, visit: number): Promise<ObserveRecord> {
    const method = methodToken(request.method());
    const status = statusNumber(response.status());
    const stamp = this.stamps.get(request as object) ?? 'after_press';
    const url = new URL(request.url());
    const own = this.ownHostOf(url.hostname);
    // The async helpers, on purpose: Playwright's synchronous header map never holds set-cookie, so only the raw list
    // tells whether this response sets a cookie. The record is built only after both answers are in.
    let setCookie = true;
    let kind: ResponseKind = { media: 'none', declaredTooBig: false, hasLength: false };
    try {
      if ((await headersReadable(response)) !== true) {
        // Neither header map could be read, so "no set-cookie" is unknown, not known. hasHeaderAsync would answer
        // false here (its neutral answer) and the response could pass as a candidate: instead it is treated as
        // setting a cookie (fail closed), with the neutral kind (no body read), and counted once.
        this.countFor(visit, 'observe_failed');
      } else {
        setCookie = (await hasHeaderAsync(response, 'set-cookie')) === true;
        kind = await responseKindAsync(response);
      }
    } catch {
      // The helpers never reject today; if one ever does, the record keeps setCookie TRUE (the safe direction: a
      // response whose cookie header could not be read is treated as setting one, so it is never a candidate) and
      // the neutral kind (no body read).
      setCookie = true;
      kind = { media: 'none', declaredTooBig: false, hasLength: false };
      this.countFor(visit, 'observe_failed');
    }
    const media = MEDIA.has(kind?.media) ? kind.media : 'none';
    const record: ObserveRecord = {
      method, status, stamp, media, setCookie, own,
      pathShape: this.pathShapeOf(url.pathname), params: paramsOf(url.searchParams), cut: false,
    };
    if (media !== 'json') return record;
    // `json` in a record means "parsed as JSON"; a JSON-labelled body that was not parsed is `other`.
    record.media = 'other';
    const skip: CountKey | null = !own ? 'third_party'
      : method !== 'GET' || status !== 200 ? 'not_get_200'
        : kind.hasLength !== true ? 'no_length'
          : kind.declaredTooBig !== false ? 'too_big'
            : null;
    if (skip !== null) {
      this.countFor(visit, skip);
      return record;
    }
    const t0 = this.now();
    let body: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      body = await Promise.race([
        Promise.resolve().then(() => this.readBody(response)),
        new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), this.bodyTimeoutMs); }),
      ]);
    } catch {
      this.countFor(visit, 'read_failed');
      return record;
    } finally {
      clearTimeout(timer);
    }
    if (body === TIMED_OUT) {
      this.countFor(visit, 'timeout');
      return record;
    }
    const buf = toBuffer(body);
    if (buf === null) {
      this.countFor(visit, 'read_failed');
      return record;
    }
    // The declared length is the compressed size; the decoded body is bounded again here, before any parse.
    if (buf.length > OBSERVE_LIMITS.maxBodyBytes) {
      this.countFor(visit, 'too_big');
      return record;
    }
    let value: unknown;
    try {
      value = JSON.parse(buf.toString('utf8'));
    } catch {
      // Fixed reason only: the parser's message quotes the body.
      this.countFor(visit, 'not_json');
      return record;
    }
    const s = shapeOf(value, { salt: this.salt });
    if (!Array.isArray(s?.shape) || !Array.isArray(s.leaves)) throw new Error('shape failed');
    record.media = 'json';
    record.shape = s.shape;
    record.leaves = s.leaves;
    record.cut = s.cut === true;
    this.countFor(visit, 'parsed');
    this.countFor(visit, 'read_ms', Math.max(0, Math.round(this.now() - t0)));
    return record;
  }

  private countFor(visit: number, key: CountKey, by = 1): void {
    if (visit === this.visit) this.count(key, by);
  }

  /** Each segment is `:id` (it holds a digit) or its salted tag; the raw segment never leaves. */
  private pathShapeOf(pathname: string): string[] {
    const out: string[] = [];
    for (const raw of pathname.split('/')) {
      if (raw === '') continue;
      if (out.length >= OBSERVE_LIMITS.maxSegments) break;
      let seg = raw;
      try { seg = decodeURIComponent(raw); } catch { /* keep the encoded form */ }
      out.push(/\d/.test(seg) ? ':id' : tagOf(this.salt, seg));
    }
    return out;
  }
}
