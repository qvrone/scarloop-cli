/**
 * CU-1 — the host side of the browser runner: a `TreeAdapter` over a headless
 * Chromium that lives in its own container (`infrastructure/browser-runner/`).
 *
 * The container speaks one JSON object per line on stdio (`BrowserChannel`).
 * It has no receipt registry --- receipts are in-process objects minted by
 * `evaluateGate` here --- so the gate is enforced on THIS side of the pipe,
 * exactly as `adapters/native-macos.ts` enforces it before its helper's pipe:
 * `perform` spends the receipt before it sends anything, and nothing else in
 * this file can send an `act` or `navigate`. The channel is held privately;
 * whoever holds a `BrowserDomAdapter` can only reach the page through
 * `performGovernedAction`'s guarded perform.
 *
 * Redaction happens twice, as the `TreeAdapter` contract requires: the
 * container runs `redactRawTree` before its stdout, and `capture` runs it
 * again here, so a marker can only add redaction.
 */
import { createHash } from 'node:crypto';
import { consumeGateReceipt, type ActionVerb } from '../gate.js';
import { buildSnapshot, type SnapshotOptions } from '../snapshot.js';
import { redactRawTree } from '../redact.js';
import type { RawElement, Snapshot, TreeAdapter } from '../types.js';
import type { CommittedAction } from '../verify-act.js';
import { personOnlyReasonOf } from './contract.js';
import { HANDOFF_LIMITS, parseRevealed, type PersonInput, type RevealedSecret } from './handoff.js';
import { PROFILE_LIMITS, ProfileError, parseStorageState, stateCounts, type StorageState } from './profile.js';

export type BrowserRequest =
  | { op: 'tree' }
  | { op: 'snapshot' }
  | {
      op: 'act';
      verb: Exclude<ActionVerb, 'navigate'>;
      target: { role: string; name: string | null; path: string[] };
      value?: string;
      /** The container acts only if the page is still this exact document (origin, URL, load id). */
      expectOrigin: string;
      expectUrl: string;
      expectDocument: string;
    }
  | { op: 'navigate'; url: string; expectOrigin: string; expectUrl: string; expectDocument: string }
  | { op: 'fixture'; path: string; html: string }
  /** The page as the person sees it (screenshot only). */
  | { op: 'frame' }
  /** The PERSON's input while they hold the page. Never the agent's: no tool reaches it. */
  | { op: 'person'; input: PersonInput }
  /** Keys the person revealed, read for the credential store. */
  | { op: 'reveal' }
  /** The browser's cookies + localStorage, for the sealed profile. Never the agent's: no tool reaches it. */
  | { op: 'state_export' }
  /** A saved profile, loaded before the agent's first action. */
  | { op: 'state_import'; state: StorageState };

export interface TreeReply { url: string; title: string | null; root: RawElement; documentId: string }

/**
 * (e): what a local browse screen's runner adds to a read. `null` where the runner did not say (a sign-up screen, a
 * container): never a guess.
 */
export interface ReadState { truncated: boolean | null; inFlight: number | null; quietMs: number | null }

/**
 * The reply to a navigation, as the guarded perform returns it. `status` is the HTTP status of the last response of
 * the redirect chain, `null` for a same-document navigation or a load with no response; absent where the runner does
 * not report it (a sign-up screen, a container).
 */
export interface NavigateReply { url: string; status?: number | null }

/** The guarded perform of this adapter: a navigation resolves with the runner's reply, any other verb with nothing. */
export type BrowserPerformAction = (action: CommittedAction) => Promise<NavigateReply | void>;

/**
 * CU-2 attempt 3: what an action and an approval are bound to. Not the origin
 * alone (VERDICT-2 F2: an approval for /records/A was spent on /records/B):
 * the exact URL and the main frame's load id, which changes on every
 * navigation or reload and which the page cannot set.
 */
export interface PageIdentity { origin: string; url: string; documentId: string }

export function samePageIdentity(a: PageIdentity, b: PageIdentity): boolean {
  return a.origin === b.origin && a.url === b.url && a.documentId === b.documentId;
}

export interface AccessibilityNode { role: string; name: string | null; depth: number }

export interface SnapshotReply extends TreeReply {
  accessibility: { nodes: AccessibilityNode[]; total: number; truncated: boolean };
  screenshot: { mime: 'image/jpeg'; width: number; height: number; base64: string; bytes: number };
}

/** Transport to one container's runner. Rejects with a `BrowserActionError` for a runner-reported error. */
export interface BrowserChannel {
  request(request: BrowserRequest, timeoutMs: number): Promise<Record<string, unknown>>;
}

export class BrowserActionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'BrowserActionError';
  }
}

/** What `snapshot()` returns: the gate's view, plus what only perception may use. */
export interface BrowserSnapshot {
  snapshot: Snapshot;
  url: string;
  /** CU-2 attempt 3: the main frame's load id. */
  documentId: string;
  accessibility: SnapshotReply['accessibility'];
  screenshot: SnapshotReply['screenshot'] & { sha256: string };
  /**
   * CU-4 attempt 2: the page's REDACTED raw tree (what `snapshot` was built
   * from, before pruning). Server-side only: the hand-off detector reads the
   * prose the snapshot prunes; no tool returns it to the model.
   */
  root: RawElement;
}

export const BROWSER_APP = 'browser';
const TREE_TIMEOUT_MS = 20_000;
const ACT_TIMEOUT_MS = 20_000;
const NAVIGATE_TIMEOUT_MS = 35_000;
const SNAPSHOT_TIMEOUT_MS = 30_000;
/** frame, person input and reveal. */
const HANDOFF_OP_TIMEOUT_MS = 10_000;
const ACT_VERBS = new Set(['click', 'type', 'select', 'check', 'uncheck']);

/**
 * `https:` only, port 443, and the host EXACTLY one of `allowlist` (lower-case
 * DNS names). No wildcard, no suffix match: "*.razorpay.com" would also admit
 * a subdomain an attacker controls through a dangling DNS record.
 */
export function isAllowedNavigation(url: string, allowlist: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  return allowlist.includes(parsed.hostname);
}

function str(x: unknown): string | null {
  return typeof x === 'string' ? x : null;
}

const countOrNull = (x: unknown): number | null => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null);

function readStateOf(reply: Record<string, unknown>): ReadState {
  return {
    truncated: typeof reply.truncated === 'boolean' ? reply.truncated : null,
    inFlight: countOrNull(reply.inFlight),
    quietMs: countOrNull(reply.quietMs),
  };
}

function asTree(reply: Record<string, unknown>): TreeReply {
  const root = reply.root as RawElement | undefined;
  if (!root || typeof root !== 'object' || typeof root.role !== 'string') {
    throw new BrowserActionError('BAD_REPLY', 'runner reply has no tree');
  }
  return { url: str(reply.url) ?? '', title: str(reply.title), root, documentId: str(reply.documentId) ?? '' };
}

/**
 * Chromium's own pages that have no web origin but must be navigable away
 * from: a new browser's blank page, and the error page a failed load leaves.
 * Each is its own named origin; `runner.ts` keeps the same table.
 */
const NAMED_OPAQUE_PAGES: Readonly<Record<string, string>> = Object.freeze({
  'about:blank': 'about:blank',
  'chrome-error://chromewebdata/': 'chrome-error://chromewebdata',
});

/**
 * `URL.origin` of a page URL, or a `NAMED_OPAQUE_PAGES` name. Any other
 * opaque origin is `''`, on which nothing acts.
 */
export function originOf(url: string | undefined | null): string {
  if (!url) return '';
  const named = NAMED_OPAQUE_PAGES[url];
  if (named) return named;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

export class BrowserDomAdapter implements TreeAdapter {
  readonly platform = 'chromium-dom';
  /** The page as last read (the guarded perform reads it immediately before acting). */
  private lastPage: PageIdentity = { origin: '', url: '', documentId: '' };
  /** The cut and in-flight facts of the last read (all null until a browse screen's runner says them). */
  private lastRead: ReadState = { truncated: null, inFlight: null, quietMs: null };

  private remember(tree: TreeReply, state: ReadState = { truncated: null, inFlight: null, quietMs: null }): void {
    this.lastPage = { origin: originOf(tree.url), url: tree.url, documentId: tree.documentId };
    this.lastRead = state;
  }

  /** The page identity of the last read. */
  get page(): PageIdentity {
    return { ...this.lastPage };
  }

  /** (e): whether the last read was cut, and the main frame's requests in flight and quiet time then. */
  get readState(): ReadState {
    return { ...this.lastRead };
  }

  constructor(
    private readonly channel: BrowserChannel,
    private readonly allowlist: readonly string[],
    private readonly snapshotOptions?: SnapshotOptions,
  ) {}

  async capture(app: string): Promise<{ app: string; window: string | null; root: RawElement; windowRedacted?: import('../types.js').RedactionReason } | null> {
    const reply = await this.channel.request({ op: 'tree' }, TREE_TIMEOUT_MS);
    const tree = asTree(reply);
    this.remember(tree, readStateOf(reply));
    const redacted = redactRawTree(tree.root, tree.title);
    return { app, window: redacted.window, root: redacted.root, windowRedacted: redacted.windowRedacted };
  }

  /** DOM elements (as the gate sees them) + Chromium's accessibility tree + a screenshot. */
  async snapshot(): Promise<BrowserSnapshot> {
    const reply = await this.channel.request({ op: 'snapshot' }, SNAPSHOT_TIMEOUT_MS);
    const tree = asTree(reply);
    this.remember(tree);
    const accessibility = reply.accessibility as SnapshotReply['accessibility'] | undefined;
    const screenshot = reply.screenshot as SnapshotReply['screenshot'] | undefined;
    if (!accessibility || !Array.isArray(accessibility.nodes)) throw new BrowserActionError('BAD_REPLY', 'runner reply has no accessibility tree');
    if (!screenshot || typeof screenshot.base64 !== 'string') throw new BrowserActionError('BAD_REPLY', 'runner reply has no screenshot');
    const bytes = Buffer.from(screenshot.base64, 'base64');
    if (bytes.length !== screenshot.bytes || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new BrowserActionError('BAD_REPLY', 'screenshot is not the JPEG the runner declared');
    }
    const redacted = redactRawTree(tree.root, tree.title);
    return {
      snapshot: buildSnapshot({ app: BROWSER_APP, window: redacted.window, root: redacted.root, windowRedacted: redacted.windowRedacted }, this.snapshotOptions),
      url: tree.url,
      documentId: tree.documentId,
      accessibility: {
        nodes: accessibility.nodes.map((n) => ({ role: String(n.role), name: str(n.name), depth: Number(n.depth) })),
        total: Number(accessibility.total),
        truncated: accessibility.truncated === true,
      },
      screenshot: { ...screenshot, sha256: createHash('sha256').update(bytes).digest('hex') },
      root: redacted.root,
    };
  }

  /**
   * The page as the PERSON sees it during a hand-off: a JPEG and the address. Never given to the model (the snapshot
   * tool has its own path).
   */
  async frame(): Promise<{ url: string; jpeg: Buffer }> {
    const reply = await this.channel.request({ op: 'frame' }, HANDOFF_OP_TIMEOUT_MS);
    const screenshot = reply.screenshot as SnapshotReply['screenshot'] | undefined;
    if (!screenshot || typeof screenshot.base64 !== 'string') throw new BrowserActionError('BAD_REPLY', 'runner reply has no frame');
    const jpeg = Buffer.from(screenshot.base64, 'base64');
    if (jpeg.length !== screenshot.bytes || jpeg.length > HANDOFF_LIMITS.frameMaxBytes || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
      throw new BrowserActionError('BAD_REPLY', 'frame is not the JPEG the runner declared');
    }
    return { url: str(reply.url) ?? '', jpeg };
  }

  /**
   * One input of the PERSON's. Only `BrowserRunner.personInput` calls it, after the hand-off, its owner and its
   * live-view token are checked; no agent tool holds this adapter. The error never carries the input.
   */
  async personInput(input: PersonInput): Promise<void> {
    try {
      await this.channel.request({ op: 'person', input }, HANDOFF_OP_TIMEOUT_MS);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw new BrowserActionError(typeof code === 'string' ? code : 'PERSON_INPUT_FAILED', 'the person\'s input could not be delivered');
    }
  }

  /**
   * Keys revealed on the page, read for the encrypted credential store. The ONLY call that brings a secret value to
   * this side; its caller hands them to the sink and nowhere else. Errors carry no value.
   */
  async reveal(): Promise<RevealedSecret[]> {
    let reply: Record<string, unknown>;
    try {
      reply = await this.channel.request({ op: 'reveal' }, HANDOFF_OP_TIMEOUT_MS);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw new BrowserActionError(typeof code === 'string' ? code : 'REVEAL_FAILED', 'revealed keys could not be read');
    }
    return parseRevealed(reply);
  }

  /**
   * The browser's storage state, for the sealed profile. Only `BrowserRunner` calls it, and hands the result to the
   * profile store and nowhere else. Errors carry no value.
   */
  async exportState(): Promise<StorageState> {
    let reply: Record<string, unknown>;
    try {
      reply = await this.channel.request({ op: 'state_export' }, PROFILE_LIMITS.stateOpTimeoutMs);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw new BrowserActionError(typeof code === 'string' ? code : 'PROFILE_EXPORT_FAILED', 'the browser profile could not be read');
    }
    try {
      return parseStorageState(reply.state);
    } catch (error) {
      throw new BrowserActionError(error instanceof ProfileError ? error.code : 'PROFILE_INVALID', 'the browser profile is not a storage state within limits');
    }
  }

  /** Loads a saved profile into the browser. Errors carry no value. */
  async importState(state: StorageState): Promise<{ cookies: number; origins: number }> {
    const checked = parseStorageState(state);
    try {
      await this.channel.request({ op: 'state_import', state: checked }, PROFILE_LIMITS.stateOpTimeoutMs);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw new BrowserActionError(typeof code === 'string' ? code : 'PROFILE_IMPORT_FAILED', 'the browser profile could not be loaded');
    }
    return stateCounts(checked);
  }

  /**
   * The only path to the page. Receipt FIRST, before any check that could
   * return early, so a perform that was never approved cannot even learn why
   * it would have failed.
   */
  readonly perform: BrowserPerformAction = (committed: CommittedAction) => this.send(committed, null);

  /**
   * The perform for an action decided on `page`. After the receipt is spent, the page the guarded perform just read
   * must still be that exact document (origin, URL, load id), and the container checks it again on arrival and after
   * the pointer is on the element.
   */
  performAt(page: PageIdentity): BrowserPerformAction {
    if (!page?.origin || !page.documentId) throw new BrowserActionError('PAGE_CHANGED', 'no decided page to act on');
    const decided = { ...page };
    return (committed: CommittedAction) => this.send(committed, decided);
  }

  private async send(committed: CommittedAction, decided: PageIdentity | null): Promise<NavigateReply | void> {
    consumeGateReceipt(committed.receipt, committed);
    // The container is told the DECIDED page (not what was read last), so it
    // stays an independent line if this host-side comparison is ever wrong.
    const expect = decided ?? this.lastPage;
    if (!expect.origin || this.lastPage.origin !== expect.origin) {
      throw new BrowserActionError('ORIGIN_CHANGED', 'the page is no longer on the origin this action was decided on');
    }
    if (!samePageIdentity(this.lastPage, expect)) {
      throw new BrowserActionError('PAGE_CHANGED', 'the page is no longer the document this action was decided on');
    }
    const pin = { expectOrigin: expect.origin, expectUrl: expect.url, expectDocument: expect.documentId };
    const target = { role: committed.target.role, name: committed.target.name ?? null, path: [...(committed.target.path ?? [])] };
    // CU-3 line 2 (of 3): the agent never acts on a person-only element, whatever
    // the caller decided. After the receipt, before the pipe: nothing is sent.
    if (committed.verb !== 'navigate') {
      const reason = personOnlyReasonOf({ ref: '', role: target.role, name: target.name, state: [], path: target.path });
      if (reason !== null) {
        throw new BrowserActionError('PERSON_ONLY', `"${committed.verb}" on ${target.role} is the person's step (${reason}); nothing was sent`);
      }
    }
    if (committed.verb === 'navigate') {
      const url = committed.payload ?? '';
      if (!isAllowedNavigation(url, this.allowlist)) {
        throw new BrowserActionError('NAVIGATION_NOT_ALLOWED', 'navigation target is not an https URL on this session\'s allowlist');
      }
      // The runner's reply is returned (it was dropped before); callers that ignore it are unchanged.
      const reply = await this.channel.request({ op: 'navigate', url, ...pin }, NAVIGATE_TIMEOUT_MS);
      return {
        url: str(reply.url) ?? '',
        ...('status' in reply ? { status: countOrNull(reply.status) } : {}),
      };
    }
    if (!ACT_VERBS.has(committed.verb)) throw new BrowserActionError('BAD_REQUEST', `unknown verb ${committed.verb}`);
    await this.channel.request(
      {
        op: 'act',
        verb: committed.verb as Exclude<ActionVerb, 'navigate'>,
        target,
        ...(committed.payload !== undefined ? { value: committed.payload } : {}),
        ...pin,
      },
      ACT_TIMEOUT_MS,
    );
  }
}
