// The site rule, site_rule@3. The site rule is REASONING: from what the site memory knows (code-built `seen` facts),
// it works out the fastest checked way to do one step: `page_call`, `stored_path` or `screen`; or `look` (read the
// page first), `policy_wait` (the site's policy was not read or keeps the screen out), `writes_wait` (the step writes;
// writes wait for act_rule@4) or `refused` (the site is marked never; the clause head keeps the pinned word). S2b is
// SHADOW: the outcome is computed and recorded; nothing acts on it. Only two entries import this file: site-rule.ts
// (production, dist/site-rule.mjs) and site-rule-testing.ts (test-only, test/dist/site-rule-testing.mjs, never
// shipped). Modelled on act-rule-core.ts: one load path with the pin compare, the shape check, input validation, the
// engine seam (test entry only), checkProof on every engine outcome, deep-frozen decisions stamped with the rule (id,
// version, sha-256 of its text). Pure: typed facts -> Datalog -> one decision. No model, network or files. `decide`
// and `hopOk` never throw.
import { createHash } from 'node:crypto';
import * as datalog from '../../../libs/agent-runtime/src/logic/datalog.js';
import { neutralise, newRunNonce, unwrapToolResult, wrapToolResult } from '../../../libs/agent-runtime/src/guard/result-screen.js';
import type { RunTaint, TrustClass } from '../../../libs/agent-runtime/src/decision/taint.js';
// Plain .mjs module of the CLI (no declaration file); esbuild bundles it.
// @ts-ignore -- plain .mjs module without types
import { safeText } from '../src/safe-text.mjs';

export const SITE_RULE_ID = 'site_rule';
export const SITE_RULE_VERSION = 3;
/** Design §3.2's code block byte for byte, comments included (14 clauses). */
export const SITE_RULE_TEXT = `% site_rule@3. seen: step/1 live_edge/3 page_live/1 allowed/2 fresh/2 failed_now/2 slower/2 above/2 nav_only/1
%   located/1 read_only/1 signed_in/1 reads_table/2 feeds/2 page_made/2 deep_link/2 link_ok/1 link_filled/2
%   call_proven/1 never/1
hop_ok(P1, A, P2)     :- live_edge(P1, A, P2).
open(S)               :- step(S), not never(S).
call_for(S, K)        :- reads_table(S, T), feeds(K, T), deep_link(S, U), link_ok(U), link_filled(S, U), page_made(K, U).
ok(S, R)              :- open(S), allowed(S, R), fresh(S, R), not failed_now(S, R), not slower(S, R).
use(S, "page_call")   :- ok(S, "page_call"), call_for(S, K), call_proven(K), read_only(S), signed_in(S).
use(S, "stored_path") :- ok(S, "stored_path"), located(S), nav_only(S), read_only(S).
use(S, "screen")      :- open(S), allowed(S, "screen"), page_live(S), read_only(S), not failed_now(S, "screen").
beaten(S, R)          :- use(S, Q), use(S, R), above(Q, R).
choose(S, R)          :- use(S, R), not beaten(S, R).
some_use(S)           :- use(S, R).
look(S)               :- open(S), read_only(S), allowed(S, "screen"), not some_use(S).
policy_wait(S)        :- open(S), read_only(S), not allowed(S, "screen"), not some_use(S).
writes_wait(S)        :- open(S), not read_only(S).
refused(S)            :- step(S), never(S).
`;
/** A literal, never computed from the text. */
export const SITE_RULE_SHA256 = '92efd8218d6301fd3adb19b3b4d1c400b5bc5933e5859036e733e33077331f94';

export type Outcome = 'choose' | 'look' | 'policy_wait' | 'writes_wait' | 'refused' | 'rule_error';
export type Rung = 'page_call' | 'stored_path' | 'screen';
export type SourceClass = 'seen' | 'said' | 'quoted' | 'model';
export type ProofNode = datalog.ProofNode;

/**
 * One step's slice of facts. `facts`: predicate -> tuples (strings). `classes`: optional class per predicate; every
 *  rule input is `seen`, so any other class is a rule_error naming the predicate.
 */
export interface SiteInput {
  step: string;
  facts: Record<string, datalog.Tuple[]>;
  classes?: Record<string, SourceClass>;
}
export interface SiteDecision {
  outcome: Outcome;
  rung?: Rung;
  /** 1-based index in SITE_RULE_TEXT of the clause that derived the chosen `use` (5, 6 or 7). */
  clause?: number;
  proof: ProofNode | null;
  /** One plain sentence of reasoning. */
  words: string;
  /**
   * `engine`: the rule on the engine, proof checked. `fallback`: the §3.3 plain lookup after an engine limit or
   *  error. `none`: no outcome (rule_error).
   */
  source: 'engine' | 'fallback' | 'none';
  why?: string;
  /**
   * Absent when nothing was set aside. Never holds a value, only the predicate and a reason.
   */
  dropped?: ReadonlyArray<Dropped>;
  ruleId: typeof SITE_RULE_ID;
  ruleVersion: typeof SITE_RULE_VERSION;
  ruleSha256: string;
}
export interface Dropped { pred: string; why: string }
export type Engine = (c: datalog.CheckedProgram, ctx: datalog.EvalContext) => datalog.Evaluation;

export interface LoadedSiteRule {
  available: boolean;
  reason?: string;
  ruleSha256: string;
  checked: datalog.CheckedProgram | null;
  contextFor(input: SiteInput): datalog.EvalContext | null;
  decide(input: SiteInput): SiteDecision;
  hopOk(edge: datalog.Tuple, liveEdges: datalog.Tuple[]): boolean;
}

/** The observed schema of the rule header (name -> arity). */
export const OBSERVED: Readonly<Record<string, number>> = Object.freeze({
  step: 1, live_edge: 3, page_live: 1, allowed: 2, fresh: 2, failed_now: 2, slower: 2, above: 2, nav_only: 1,
  located: 1, read_only: 1, signed_in: 1, reads_table: 2, feeds: 2, page_made: 2, deep_link: 2, link_ok: 1,
  link_filled: 2, call_proven: 1, never: 1,
});
/** What the program must define: the planner's hop and the five outcomes. */
const REQUIRED = Object.freeze({ hop_ok: 3, choose: 2, look: 1, policy_wait: 1, writes_wait: 1, refused: 1 });
export const RUNGS: readonly Rung[] = Object.freeze(['page_call', 'stored_path', 'screen'] as const);
/** The fixed ladder order. */
const ABOVE: ReadonlyArray<readonly [Rung, Rung]> = Object.freeze([
  ['page_call', 'stored_path'], ['page_call', 'screen'], ['stored_path', 'screen'],
] as const);
/** Predicates whose first argument is the step: a tuple for another step is not part of this step's slice. */
const STEP_FIRST: ReadonlySet<string> = new Set(['step', 'page_live', 'allowed', 'fresh', 'failed_now', 'slower',
  'nav_only', 'located', 'read_only', 'signed_in', 'reads_table', 'deep_link', 'link_filled', 'never']);
/** Predicates whose second argument is a rung. */
const RUNG_SECOND: ReadonlySet<string> = new Set(['allowed', 'fresh', 'failed_now', 'slower']);
/** §3.3: a slice holds at most 500 rows (DESIGN). */
const MAX_ROWS = 500;
const MAX_VALUE = 256;
const OUTCOME_PREDS = Object.freeze(['choose', 'look', 'policy_wait', 'writes_wait', 'refused'] as const);

/** One reasoning sentence per outcome. No gate wording: these say what the rule worked out. */
const WORDS: Readonly<Record<Rung | Exclude<Outcome, 'choose'>, string>> = Object.freeze({
  page_call: 'Fastest checked way: open the remembered link and read the data the page itself loads.',
  stored_path: 'Fastest checked way: follow the remembered navigation links to the page.',
  screen: 'Fastest checked way: read the page on the screen.',
  look: 'No way is ready yet: open and read the page first, then work the step out again.',
  policy_wait: "Waiting for the policy: the site's policy was not read whole, or it keeps the screen out for this step.",
  writes_wait: 'This step writes; writes wait for act_rule@4, so the site memory plans no way for it.',
  refused: 'The site is marked never, so no way is planned for this step.',
  rule_error: 'The site rule could not work this step out, so nothing acts on it.',
});
const FALLBACK_WORDS = Object.freeze({
  refused: 'The rule check did not finish; a plain lookup found the site marked never, so no way is planned for this step.',
  screen: 'The rule check did not finish; a plain lookup found the screen open to this step and the page live, so read the page on the screen.',
});

/** Freezes an object or array and everything plain inside it (functions are left as they are). */
function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    for (const v of Object.values(o as object)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const inList = (list: readonly string[], v: unknown): boolean => typeof v === 'string' && list.includes(v);

/** Every input value that reaches a text: made visible (safeText), cut to 120, JSON-quoted. */
function quote(v: unknown): string {
  let s: string = safeText(String(v ?? ''));
  if (s.length > 120) {
    s = s.slice(0, 120);
    const i = s.lastIndexOf('\\u{');
    if (i >= 0 && s.indexOf('}', i) === -1) s = s.slice(0, i);
    if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  }
  return JSON.stringify(s);
}
/** A text Scarloop or the engine wrote: made visible and cut. */
const ownText = (v: unknown): string => safeText(String(v ?? '')).slice(0, 300);

type Norm = { step: string; observed: Record<string, datalog.Tuple[]>; dropped: Dropped[] };

/** Names the predicate (a key of OBSERVED) and the limit, never the value. */
const droppedWhy = (p: string): string =>
  `a fact of ${p} holds a value over ${MAX_VALUE} characters, so the step was worked out without that fact`;

/**
 * One read of the input into fresh arrays; a defect names the predicate. Never reads the input again after. A
 *  set-aside tuple still counts towards the 500 rows.
 */
function validate(input: unknown): Norm | string {
  if (!isObj(input)) return 'the input is not an object';
  const step = input.step;
  if (typeof step !== 'string' || step === '' || step.length > MAX_VALUE) return 'step is not a short non-empty string';
  const facts = input.facts;
  const classes = input.classes;
  if (!isObj(facts)) return 'facts is not an object';
  if (classes !== undefined) {
    if (!isObj(classes)) return 'classes is not an object';
    for (const p of Object.keys(classes)) {
      if (!own(OBSERVED, p)) return `classes names ${quote(p)}, not a predicate of the rule`;
      const c = classes[p];
      if (c !== 'seen') return `the predicate ${quote(p)} has the class ${quote(c)}; every rule input is seen`;
    }
  }
  const observed: Record<string, datalog.Tuple[]> = {};
  for (const p of Object.keys(OBSERVED)) observed[p] = [];
  const dropped: Dropped[] = [];
  let rows = 0;
  for (const p of Object.keys(facts)) {
    if (!own(OBSERVED, p)) return `unknown predicate ${quote(p)}`;
    const list = facts[p];
    if (!Array.isArray(list)) return `the facts of ${p} are not a list of tuples`;
    const arity = OBSERVED[p]!;
    for (const t of list) {
      if (!Array.isArray(t)) return `a fact of ${p} is not a tuple`;
      if (t.length !== arity) return `a fact of ${p} has ${t.length} values; ${p} takes ${arity}`;
      const tuple: string[] = [];
      let long = false;
      for (const v of t) {
        if (typeof v !== 'string' || v === '') return `a fact of ${p} holds a value that is not a short string`;
        if (v.length > MAX_VALUE) long = true;
        tuple.push(v);
      }
      if (long) {
        if ((rows += 1) > MAX_ROWS) return `the slice has more than ${MAX_ROWS} rows`;
        dropped.push({ pred: p, why: droppedWhy(p) });
        continue;
      }
      if (STEP_FIRST.has(p) && tuple[0] !== step) return `a fact of ${p} is for another step (${quote(tuple[0])})`;
      if (RUNG_SECOND.has(p) && !inList(RUNGS, tuple[1])) return `a fact of ${p} names ${quote(tuple[1])}, not a rung`;
      if (p === 'above' && !ABOVE.some(([q, r]) => q === tuple[0] && r === tuple[1])) {
        return `a fact of above is not in the fixed order (${quote(tuple[0])}, ${quote(tuple[1])})`;
      }
      if ((rows += 1) > MAX_ROWS) return `the slice has more than ${MAX_ROWS} rows`;
      const k = JSON.stringify(tuple);
      if (!observed[p]!.some((o) => JSON.stringify(o) === k)) observed[p]!.push(tuple);
    }
  }
  // The ladder order is fixed: what the input gives must be all of it or nothing; an absent order is the fixed one.
  if (observed.above!.length !== 0 && observed.above!.length !== ABOVE.length) return 'above is not the whole fixed order';
  observed.above = ABOVE.map(([q, r]) => [q, r]);
  return { step, observed, dropped };
}

const ctxOf = (n: Norm): datalog.EvalContext => ({
  observed: Object.fromEntries(Object.entries(n.observed).map(([p, ts]) => [p, ts.map((t) => [...t])])),
  host: {},
});

const has = (n: Norm, pred: string, args: readonly string[]) =>
  n.observed[pred]!.some((t) => t.length === args.length && t.every((v, i) => v === args[i]));

type Shape = { ok: true; checked: datalog.CheckedProgram } | { ok: false; reason: string };

/**
 * parse, checkProgram against the observed schema (the outcomes and hop_ok required), then every `use` clause names
 *  one rung as a constant. Never throws.
 */
export function loadShape(text: unknown): Shape {
  try {
    if (typeof text !== 'string') return { ok: false, reason: 'the rule text is not a string' };
    const c = datalog.checkProgram(datalog.parseProgram(text), OBSERVED, {}, REQUIRED);
    for (const cl of c.program.clauses) {
      if (cl.head.pred !== 'use') continue;
      const r = cl.head.args[1];
      if (cl.head.args.length !== 2 || !r || r.kind !== 'const' || !inList(RUNGS, r.value)) {
        throw new Error(`a use clause (line ${cl.line}) does not name one rung`);
      }
    }
    return { ok: true, checked: c };
  } catch (e) {
    let reason = 'the rule text did not load';
    try { reason = ownText((e as Error)?.message ?? e) || reason; } catch { /* keep the plain reason */ }
    return { ok: false, reason };
  }
}

type Unstamped = Omit<SiteDecision, 'ruleId' | 'ruleVersion' | 'ruleSha256'>;
const ruleError = (why: string): Unstamped => ({ outcome: 'rule_error', proof: null, words: WORDS.rule_error, source: 'none', why });

const isTuple = (v: unknown, arity: number): v is string[] =>
  Array.isArray(v) && v.length === arity && v.every((x) => typeof x === 'string' && x !== '' && x.length <= MAX_VALUE);
/** The right arity, every value a non-empty string, and at least one over MAX_VALUE: set aside alone. */
const isLongTuple = (v: unknown, arity: number): boolean =>
  Array.isArray(v) && v.length === arity && v.every((x) => typeof x === 'string' && x !== '')
  && v.some((x) => (x as string).length > MAX_VALUE);

/**
 * The one load path. `pin`: the sha-256 of the text must equal the SITE_RULE_SHA256 literal (production and the test
 * entry's pinned loads). Every decision is stamped with sha256(text). `engine` replaces evaluate for this instance
 * only (the test seam); production passes none.
 */
export function loadRule(text: unknown, opts: { pin: boolean; engine?: unknown }): LoadedSiteRule {
  const engine: Engine = isObj(opts) && own(opts, 'engine') && typeof opts.engine === 'function'
    ? opts.engine as Engine
    : (c, ctx) => datalog.evaluate(c, ctx);
  let ruleSha256 = '';
  try { if (typeof text === 'string') ruleSha256 = sha256(text); } catch { ruleSha256 = ''; }
  let shape: Shape;
  if (opts?.pin && ruleSha256 !== SITE_RULE_SHA256) {
    // An edited text decides nothing.
    shape = { ok: false, reason: `the rule text does not match its pin (sha256 ${ruleSha256 || 'none'})` };
  } else {
    shape = loadShape(text);
  }
  const ok = shape.ok ? shape.checked : null;
  const reason = shape.ok ? undefined : shape.reason;
  const stamp = { ruleId: SITE_RULE_ID, ruleVersion: SITE_RULE_VERSION, ruleSha256 } as const;

  /**
   * §3.3 [R2-m2]: on an engine limit or error, look up never(S) first, then allowed(S, "screen") with a live page;
   *  else nothing acts and the line names the error. Never a rung the rule could not reach: the screen also needs the
   *  step to be read_only and the screen not failed in this run.
   */
  function fallback(n: Norm, error: string): Unstamped {
    const s = n.step;
    if (has(n, 'never', [s])) {
      return { outcome: 'refused', proof: null, words: FALLBACK_WORDS.refused, source: 'fallback', why: `${error}; plain lookup: never` };
    }
    if (has(n, 'step', [s]) && has(n, 'allowed', [s, 'screen']) && has(n, 'page_live', [s]) && has(n, 'read_only', [s])
      && !has(n, 'failed_now', [s, 'screen'])) {
      return { outcome: 'choose', rung: 'screen', proof: null, words: FALLBACK_WORDS.screen, source: 'fallback',
        why: `${error}; plain lookup: the screen with a live page` };
    }
    return ruleError(`${error}; the plain lookup found no way, so nothing acts`);
  }

  function run(input: SiteInput): Unstamped {
    try {
      if (ok === null) return ruleError(`rule_unavailable: ${reason ?? 'the site rule is unavailable'}`);
      const n = validate(input);
      if (typeof n === 'string') return ruleError(n);
      const u = runOn(n);
      return n.dropped.length === 0 ? u : { ...u, dropped: n.dropped.map((d) => ({ pred: d.pred, why: d.why })) };
    } catch (e) {
      let why = 'the rule check threw';
      try { why = `the rule check threw: ${quote((e as Error)?.message ?? e)}`; } catch { /* keep the plain reason */ }
      return ruleError(why);
    }
  }

  function runOn(n: Norm): Unstamped {
    try {
      if (ok === null) return ruleError(`rule_unavailable: ${reason ?? 'the site rule is unavailable'}`);
      const s = n.step;
      const ctx = ctxOf(n);
      let ev: datalog.Evaluation;
      try {
        ev = engine(ok, ctx);
      } catch (e) {
        let why = 'the engine threw';
        try { why = `the engine threw: ${quote((e as Error)?.message ?? e)}`; } catch { /* keep the plain reason */ }
        return fallback(n, why);
      }
      if (!ev || ev.complete !== true) {
        return fallback(n, ev?.limit ? `the engine stopped at a limit: ${quote(ev.limit)}` : 'the engine did not complete');
      }
      // Exactly one outcome for this step; zero or two is a fault of the rule, never a pick.
      const found: Array<{ pred: string; args: string[] }> = [];
      for (const pred of OUTCOME_PREDS) {
        const all = ev.db.all(pred);
        if (!Array.isArray(all)) return ruleError(`the engine gave no list for ${pred}`);
        for (const t of all) if (Array.isArray(t) && t[0] === s) found.push({ pred, args: t.map(String) });
      }
      if (found.length !== 1) {
        return ruleError(found.length === 0
          ? 'the rule derived no outcome for this step'
          : `the rule derived ${found.length} outcomes for this step (${found.map((f) => f.pred).join(', ')}); exactly one is needed`);
      }
      const { pred, args } = found[0]!;
      let rung: Rung | undefined;
      if (pred === 'choose') {
        if (!inList(RUNGS, args[1])) return ruleError(`the rule chose ${quote(args[1])}, not a rung`);
        rung = args[1] as Rung;
      }
      // D3 carried over: an outcome counts only with a proof that checks against the input. A proof that does not
      // check is an engine fault: the plain lookup reads the input instead.
      const proof = datalog.proofTree(ev, ctx, pred, args);
      if (!proof) return fallback(n, `no proof tree for ${pred}`);
      const pc = datalog.checkProof(ok, ctx, proof);
      if (!pc.ok) return fallback(n, `the proof did not check: ${quote(pc.reason ?? 'no reason given')}`);
      if (pred !== 'choose') {
        return { outcome: pred as Exclude<Outcome, 'choose' | 'rule_error'>, proof, words: WORDS[pred as keyof typeof WORDS],
          source: 'engine' };
      }
      // A checked choose proof has its use clause as the first child.
      const use = proof.kind === 'derived' ? proof.children[0] : undefined;
      if (!use || use.kind !== 'derived' || use.pred !== 'use') return ruleError('the choose proof has no use clause under it');
      return { outcome: 'choose', rung, clause: use.rule + 1, proof, words: WORDS[rung!], source: 'engine' };
    } catch (e) {
      let why = 'the rule check threw';
      try { why = `the rule check threw: ${quote((e as Error)?.message ?? e)}`; } catch { /* keep the plain reason */ }
      return ruleError(why);
    }
  }

  return {
    available: ok !== null,
    ...(reason ? { reason } : {}),
    ruleSha256,
    checked: ok,
    contextFor(input: SiteInput): datalog.EvalContext | null {
      try {
        const n = validate(input);
        return typeof n === 'string' ? null : ctxOf(n);
      } catch { return null; }
    },
    /** Every decision carries the rule's id, version and the sha of its text, and is deep-frozen. */
    decide(input: SiteInput): SiteDecision {
      let u: Unstamped;
      try { u = run(input); } catch { u = ruleError('the rule check threw'); }
      return deepFreeze({ ...u, ...stamp });
    },
    /** D8: one hop of a planner's path holds when the rule derives hop_ok for it from live_edge facts, proof checked. */
    hopOk(edge: datalog.Tuple, liveEdges: datalog.Tuple[]): boolean {
      try {
        if (ok === null || !isTuple(edge, 3) || !Array.isArray(liveEdges) || liveEdges.length > MAX_ROWS) return false;
        const live: datalog.Tuple[] = [];
        for (const t of liveEdges) {
          if (isLongTuple(t, 3)) continue;
          if (!isTuple(t, 3)) return false;
          live.push([...t]);
        }
        const observed: Record<string, datalog.Tuple[]> = {};
        for (const p of Object.keys(OBSERVED)) observed[p] = [];
        observed.live_edge = live;
        const ctx: datalog.EvalContext = { observed, host: {} };
        const ev = engine(ok, ctx);
        if (!ev || ev.complete !== true) return false;
        const args = [...edge];
        if (!ev.db.has('hop_ok', args)) return false;
        const proof = datalog.proofTree(ev, ctx, 'hop_ok', args);
        return proof !== null && datalog.checkProof(ok, ctx, proof).ok === true;
      } catch { return false; }
    },
  };
}

// ── D12: site facts shown to the model are outside text ──────────────────────────────────────────────────────────

/**
 * One fact shown to the model. A fact kept hashed (D3: `text` not a string, or carrying `hash`) shows as role#slot
 *  only; nothing else of it is read.
 */
export interface SliceText { role: string; slot: string | number; text: string | null; hash?: string }
export interface WrapOptions {
  texts: SliceText[];
  /** The run's 128-bit hex nonce (result-screen newRunNonce); a fresh one is drawn when missing or malformed. */
  nonce?: string;
  /** Most characters of the body inside the envelope (default 4,000). */
  maxChars?: number;
  /** Most characters of one clear text (default 80). */
  maxEach?: number;
  /** When given, the run is marked as having read third-party text (markThirdParty). */
  runTaint?: unknown;
}
export interface WrappedSlice {
  text: string;
  shown: number;
  cut: boolean;
  taint: { id: string; trust: 'third_party' };
  /** The repository detector's finding on the body (a fact; it never blocks). */
  suspected: boolean;
}

export const SITE_SOURCE = 'site_memory';
const SITE_TRUST: Extract<TrustClass, 'third_party'> = 'third_party';
const SITE_TOOL = Object.freeze({ name: SITE_SOURCE, trust: SITE_TRUST });
const DEFAULT_MAX_CHARS = 4000;
const DEFAULT_MAX_EACH = 80;
const MAX_TEXTS = 500;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

const sizeOr = (v: unknown, dflt: number, max: number): number =>
  (typeof v === 'number' && Number.isInteger(v) && v > 0 ? Math.min(v, max) : dflt);
const roleOf = (v: unknown): string => {
  const r = typeof v === 'string' ? v.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) : '';
  return r === '' ? 'item' : r;
};
const slotOf = (v: unknown): string => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return String(v);
  const s = typeof v === 'string' ? v.replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 32) : '';
  return s === '' ? '?' : s;
};
/** A clear text: control characters stripped (not escaped), other invisible characters made visible, cut. */
function clearOf(text: string, maxEach: number): { s: string; cut: boolean } {
  let s: string = safeText(text.replace(/[\n\t]/g, ' ').replace(CONTROL, ''));
  if (s.length <= maxEach) return { s, cut: false };
  s = s.slice(0, maxEach);
  const i = s.lastIndexOf('\\u{');
  if (i >= 0 && s.indexOf('}', i) === -1) s = s.slice(0, i);
  if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  return { s, cut: true };
}

/**
 * D12: the slice as ONE envelope of the repository form (guard/result-screen.ts wrapToolResult), source site_memory,
 *  trust third_party. Each line is `role#slot` and, for clear text only, the quoted text. Never throws.
 */
export function wrapSiteSlice(opts: WrapOptions): WrappedSlice {
  const o: Record<string, unknown> = isObj(opts) ? opts : {};
  const nonce = typeof o.nonce === 'string' && /^[0-9a-f]{32}$/.test(o.nonce) ? o.nonce : newRunNonce();
  const maxChars = sizeOr(o.maxChars, DEFAULT_MAX_CHARS, 50_000);
  const maxEach = sizeOr(o.maxEach, DEFAULT_MAX_EACH, 1_000);
  const texts = Array.isArray(o.texts) ? o.texts.slice(0, MAX_TEXTS) : [];
  let cut = Array.isArray(o.texts) && o.texts.length > MAX_TEXTS;
  const lines: string[] = [];
  let length = 0;
  for (const t of texts) {
    if (!isObj(t)) continue;
    const head = `${roleOf(t.role)}#${slotOf(t.slot)}`;
    const hashed = own(t, 'hash') || typeof t.text !== 'string';
    let line = head;
    if (!hashed) {
      const c = clearOf(t.text as string, maxEach);
      if (c.cut) cut = true;
      line = `${head}: ${JSON.stringify(c.s)}`;
    }
    line = neutralise(line);
    const add = (lines.length === 0 ? 0 : 1) + line.length;
    if (length + add > maxChars) { cut = true; break; }
    lines.push(line);
    length += add;
  }
  // The body was neutralised line by line (so its length is known); the choke point neutralises again (a no-op on
  // neutralised text), scans and wraps. A body that still came out longer drops lines from the end.
  let wrapped = wrapToolResult(lines.join('\n'), SITE_TOOL, nonce, 'dry_run');
  while (lines.length > 0 && unwrapToolResult(wrapped.content).length > maxChars) {
    lines.pop();
    cut = true;
    wrapped = wrapToolResult(lines.join('\n'), SITE_TOOL, nonce, 'dry_run');
  }
  if (o.runTaint !== undefined) markThirdParty(o.runTaint);
  return {
    text: wrapped.content,
    shown: lines.length,
    cut,
    taint: { id: SITE_SOURCE, trust: SITE_TRUST },
    suspected: wrapped.screen?.suspected === true,
  };
}

type TaintLike = Pick<RunTaint, 'markUntrusted' | 'tainted'>;
const isTaintLike = (v: unknown): v is TaintLike =>
  typeof v === 'object' && v !== null && typeof (v as { markUntrusted?: unknown }).markUntrusted === 'function';

/**
 * D12: marks a RunTaint (libs/agent-runtime/src/decision/taint.ts) with the site memory as a third-party source, as a
 *  page read does. Returns whether it was marked; never throws.
 */
export function markThirdParty(runTaint: unknown): boolean {
  try {
    if (!isTaintLike(runTaint)) return false;
    runTaint.markUntrusted(SITE_SOURCE, SITE_TRUST);
    return true;
  } catch { return false; }
}

/** Whether the run is still taint-clear (no outside source). Anything that is not a RunTaint is never clear. */
export function taintClearAfterSiteRead(runTaint: unknown): boolean {
  try {
    if (!isTaintLike(runTaint)) return false;
    return runTaint.tainted === false;
  } catch { return false; }
}

export { deepFreeze };
