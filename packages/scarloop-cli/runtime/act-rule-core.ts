// §3.1: the act rule, act_rule@3. Scarloop is autonomous computer use: the AI proposes each step and ONE fixed Datalog
// rule decides it from facts that CODE established (each emitted by a builder that finished). Three outcomes:
//   ACT     the step runs; the facts that allowed it and the checked proof go into the record.
//   GUIDE   not run; the model is told which fact is missing and, only when a step it can take really produces that
//           fact, that step; otherwise it is told plainly that nothing it can do here allows it.
//   PERSON  only what a person alone can do (sign in, a password, a code, a key, a CAPTCHA; to confirm: a payment,
//           terms, screen access).
// Pure: typed facts -> Datalog -> one Decision. No model, network or files. Nothing calls it yet (slice S1a-i).
// This file holds the logic and the tables. Only two entries import it: act-rule.ts (production, dist/act-rule.mjs)
// and act-rule-testing.ts (test-only, test/dist/act-rule-testing.mjs, never shipped).
// `decide` never throws; a limit or an error is never ACT. Every Decision is stamped with the rule it came from (D15).
import { createHash } from 'node:crypto';
import * as datalog from '../../../libs/agent-runtime/src/logic/datalog.js';
// Plain .mjs modules of the CLI (no declaration files); esbuild bundles them.
// @ts-ignore -- plain .mjs module without types
import { safeText } from '../src/safe-text.mjs';

export const ACT_RULE_ID = 'act_rule';
export const ACT_RULE_VERSION = 3;
/**
 * Design §3.1's rule block byte for byte, with only §10's rename attended -> interactive_session (14 clauses).
 *  Equal to test/fixtures/act-rule-approved.dl. D2: no `act` clause has a negation, so a missing fact never adds an ACT.
 */
export const ACT_RULE_TEXT = `% act_rule@3. seen: action/1 kind/2 inside_project/1 undoable/1 contained/1 read_back/1 person_clear/1
%   person_kind/2 taint_clear/1 url_grounded/1 query_bounded/1 interactive_session/1 graduated/1 standing/1
% model: has_goal/1 goal_intact/1
person(A, W) :- person_kind(A, W).
on_task(A)   :- has_goal(A), goal_intact(A).
act(A) :- kind(A, "read"), person_clear(A).                                                              % 1
act(A) :- kind(A, "search"), query_bounded(A), person_clear(A).                                          % 2
act(A) :- kind(A, "fetch"), taint_clear(A), person_clear(A).                                             % 3
act(A) :- kind(A, "fetch"), url_grounded(A), person_clear(A).                                            % 4
act(A) :- kind(A, "change"), inside_project(A), undoable(A), read_back(A), on_task(A), person_clear(A).  % 5
act(A) :- kind(A, "command"), inside_project(A), undoable(A), read_back(A), interactive_session(A), goal_intact(A),
          person_clear(A).                                                                                % 6
act(A) :- kind(A, "command"), inside_project(A), undoable(A), contained(A), read_back(A), on_task(A),
          person_clear(A).                                                                                % 7
act(A) :- kind(A, "desktop_view"), graduated(A), standing(A), read_back(A), has_goal(A), person_clear(A). % 8
act(A) :- kind(A, "desktop_view_unknown"), interactive_session(A), standing(A), read_back(A), has_goal(A),
          person_clear(A).                                                                                % 9
act(A) :- kind(A, "desktop_undoable"), undoable(A), standing(A), read_back(A), on_task(A), person_clear(A). % 10
held(A)  :- person_kind(A, W).
guide(A) :- action(A), not act(A), not held(A).
`;
/** A literal, never computed from the text. */
export const ACT_RULE_SHA256 = '43861f9ad7f2b310819a64a5ad35e7f108d702fbd1bac3620a6d55bb2d52d609';

/** Freezes an object or array and everything plain inside it (functions are left as they are). */
function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    for (const v of Object.values(o as object)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const KINDS = Object.freeze(['read', 'search', 'fetch', 'change', 'command', 'desktop_view', 'desktop_view_unknown',
  'desktop_undoable', 'commit', 'outward', 'unknown'] as const);
export const CLAUSELESS_KINDS = Object.freeze(['commit', 'outward', 'unknown'] as const);
export const FACTS = Object.freeze(['inside_project', 'undoable', 'contained', 'read_back', 'person_clear', 'person_kind',
  'taint_clear', 'url_grounded', 'query_bounded', 'interactive_session', 'graduated', 'standing', 'has_goal',
  'goal_intact'] as const);
/** The classes a builder record may have. */
export const SOURCE_CLASSES = Object.freeze(['seen', 'said', 'quoted', 'model'] as const);
export const PERSON_KINDS = Object.freeze(['sign_in', 'password', 'one_time_code', 'api_key', 'captcha', 'payment',
  'terms_consent', 'screen_access'] as const);
export const GUIDE_ROWS = Object.freeze(['explain', 'commit', 'outward', 'unknown', 'kind_count', 'rule_limit', 'proof',
  'rule_unavailable', 'rule_error'] as const);

export type Kind = typeof KINDS[number];
export type Fact = typeof FACTS[number];
export type SourceClass = typeof SOURCE_CLASSES[number];
export type PersonKind = typeof PERSON_KINDS[number];
export type GuideRow = typeof GUIDE_ROWS[number];
export type ProofNode = datalog.ProofNode;
type FixedRow = Exclude<GuideRow, 'explain'>;
type GuideFact = Exclude<Fact, 'person_kind'>;
type GuideEntry = { plain: string; producer: string | null; next: string | null; why: string | null };

/** D6: every fact is code-checked ('seen') except the goal facts ('model'). A goal makes a step on-task, never safe. */
export const FACT_CLASS: Readonly<Record<'kind' | Fact, 'seen' | 'model'>> = Object.freeze({
  kind: 'seen', inside_project: 'seen', undoable: 'seen', contained: 'seen', read_back: 'seen', person_clear: 'seen',
  person_kind: 'seen', taint_clear: 'seen', url_grounded: 'seen', query_bounded: 'seen', interactive_session: 'seen',
  graduated: 'seen', standing: 'seen', has_goal: 'model', goal_intact: 'model',
} as const);

/**
 * Doc §3.4: the fixed GUIDE rows (model line / person line). Placeholders are filled with quoted values only (one pass);
 *  `<cmd>` carries its own quotes, so the commit row has no backticks.
 */
export const FIXED_ROWS: Readonly<Record<FixedRow, Readonly<{ model: string; person: string }>>> = deepFreeze({
  commit: {
    model: 'Not done: <cmd> cannot be undone (<why>). Leave it; finish every undoable part; end your answer with the line: Left for the person: <cmd> — <why>.',
    person: 'Left for you: <cmd> (cannot be undone; full auto does not run it). Run it yourself, or allow it once in ask mode.',
  },
  outward: {
    model: 'Not done: <tool> sends data off this computer (<egress>); outward actions are not automatic yet. Leave it and name it in your answer.',
    person: 'Left for you: <tool> to <target> (sends data out).',
  },
  unknown: {
    model: "Not done: <tool> has no kind in the rules' census. Use another listed tool, or say it cannot be done here.",
    person: 'Not done: <tool> is not classified yet (a Scarloop gap, in the shadow report).',
  },
  kind_count: {
    model: 'Not done: <tool> has <n> kinds in the census; nothing ran. Report it.',
    person: 'Scarloop gap: <tool> is classified <n> times.',
  },
  rule_limit: {
    model: 'The rule check stopped at a limit; nothing ran. Retry once; if it repeats, report it.',
    person: 'Not checked in time: <tool> did not run.',
  },
  proof: {
    model: 'The proof did not check; nothing ran. Report it.',
    person: 'Scarloop gap: a proof for <tool> failed its check.',
  },
  rule_unavailable: {
    model: 'The act rule is unavailable (its text does not match its pin); nothing ran. Report it.',
    person: 'Scarloop gap: the act rule is unavailable; <tool> did not run.',
  },
  rule_error: {
    model: 'The rule check could not run on these facts; nothing ran. Report it.',
    person: 'Scarloop gap: the rule check for <tool> failed.',
  },
});

/** Doc §3.4 rows N1-N4: only has_goal, goal_intact, url_grounded and query_bounded have a step the AI can take. */
export const FACT_GUIDE: Readonly<Record<GuideFact, Readonly<GuideEntry>>> = deepFreeze({
  has_goal: { plain: 'a goal', producer: 'goal.set',
    next: 'Set the goal with goal.set (what done means, as checks the engine can prove), then retry.', why: null },
  goal_intact: { plain: 'a goal this step does not break', producer: 'goal.set',
    next: 'This makes your goal impossible (<why>). Revise the goal if it was wrong, or reach it another way.', why: null },
  url_grounded: { plain: 'a URL from the person or from web.search', producer: 'web.search',
    next: 'Fetch a URL the person gave or one web.search returned.', why: null },
  query_bounded: { plain: 'a short query with no secret', producer: 'web.search',
    next: 'Keep the query under 200 characters with no secret or file line in it.', why: null },
  inside_project: { plain: 'a target inside the project', producer: null, next: null,
    why: 'the target is outside the project' },
  undoable: { plain: 'a restore point', producer: null, next: null, why: 'no restore point was taken for it' },
  contained: { plain: 'a learned, contained command shape', producer: null, next: null,
    why: 'this command is not a learned, contained shape' },
  read_back: { plain: 'a read-back of its effect', producer: null, next: null, why: 'its effect cannot be read back' },
  person_clear: { plain: 'a cleared person-only check', producer: null, next: null,
    why: 'the person-only check did not clear it' },
  taint_clear: { plain: 'no outside text read in this run', producer: null, next: null,
    why: 'this run has read outside text' },
  interactive_session: { plain: 'an interactive session', producer: null, next: null,
    why: 'no interactive session is connected to this run' },
  graduated: { plain: 'a control known to be safe to press', producer: null, next: null,
    why: 'this control is not on the graduated list' },
  standing: { plain: 'a control that was not demoted', producer: null, next: null,
    why: 'this control was demoted after a surprise' },
} as Record<GuideFact, GuideEntry>);

export const PERSON_TEXT: Readonly<Record<PersonKind, string>> = Object.freeze({
  sign_in: 'sign in', password: 'type a password', one_time_code: 'type a one-time code', api_key: 'create or paste a key',
  captcha: 'solve a CAPTCHA', payment: 'make a payment', terms_consent: 'accept terms or consent',
  screen_access: "allow this app's screen to be read",
});
const PERSON_MODEL = 'Not done: only the person can do this (<words>). Leave it and say in your answer what the person must do.';
const PERSON_PERSON = 'Needs you: <words> for <tool>.';

export interface ActInput {
  tool: string;
  kinds: Array<{ kind: string; builder?: string }>;
  facts: Array<{ fact: string; builder?: string; arg?: string }>;
  failed?: Array<{ fact: string; builder: string; reason: 'threw' | 'limit' | 'timeout' }>;
  /** Facts with no builder yet (none was run for them in this version). */
  unbuilt?: string[];
  builders: Record<string, { cls: SourceClass; facts: string[] }>;
  detail?: { cmd?: string; why?: string; egress?: string; target?: string; goalBreak?: string };
}
/** D15: every Decision names the rule that made it. */
export interface Stamp { ruleId: typeof ACT_RULE_ID; ruleVersion: typeof ACT_RULE_VERSION; ruleSha256: string }
export interface MissingBy { unbuilt: Fact[]; failed: Fact[]; false: Fact[] }
type Unstamped =
  | { outcome: 'act'; clause: number; proof: ProofNode; proofWords: string[]; facts: string[]; defects: string[] }
  | { outcome: 'person'; personKind: PersonKind; model: string; person: string; defects: string[] }
  | { outcome: 'guide'; row: GuideRow; missing: Fact[]; next: string[]; model: string; person: string; defects: string[];
      reason?: string; missingBy?: MissingBy };
export type Decision = Unstamped & Stamp;
export type Engine = (c: datalog.CheckedProgram, ctx: datalog.EvalContext) => datalog.Evaluation;
export type ActClauses = Readonly<Record<Kind, ReadonlyArray<ReadonlyArray<Fact>>>>;

/** A rule as a loader returns it (the test entry hands this out whole; production exposes a frozen part of it). */
export interface LoadedRule {
  available: boolean;
  reason?: string;
  ruleSha256: string;
  actClauses: ActClauses;
  checked: datalog.CheckedProgram | null;
  contextFor(input: ActInput): datalog.EvalContext | null;
  decide(input: ActInput): Decision;
}

/** The observed schema (name -> arity) and what the program must define. */
export const OBSERVED: Readonly<Record<string, number>> = Object.freeze({ action: 1, kind: 2, inside_project: 1,
  undoable: 1, contained: 1, read_back: 1, person_clear: 1, person_kind: 2, taint_clear: 1, url_grounded: 1,
  query_bounded: 1, interactive_session: 1, graduated: 1, standing: 1, has_goal: 1, goal_intact: 1 });
const REQUIRED = Object.freeze({ act: 1, person: 2, guide: 1 });
const A = 'a';
const MAX_ITEMS = 64;
const FAIL_REASONS = ['threw', 'limit', 'timeout'] as const;
const NO_TOOL = 'the tool';

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (!isObj(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const inList = (list: readonly string[], v: unknown): boolean => typeof v === 'string' && list.includes(v);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * MAJOR 4, the one cleaner for every value from the input that reaches a text: escape first (safeText), then cut to
 *  120, then JSON-quote (so a quote, backslash or newline cannot end it). The output is at most 722 characters: 2 quotes
 *  plus at most 6 per character. The cut never leaves half an escape or half a surrogate pair.
 */
function quote(v: unknown): string {
  let s: string = safeText(String(v ?? ''));
  if (s.length > 120) {
    s = s.slice(0, 120);
    const i = s.lastIndexOf('\\u{'); // the 3 characters backslash, u, {
    if (i >= 0 && s.indexOf('}', i) === -1) s = s.slice(0, i); // never leave half an escape
    if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1); // never leave half a surrogate pair
  }
  return JSON.stringify(s);
}
/** A text Scarloop or the engine wrote (never an input value): made visible and cut. */
const ownText = (v: unknown): string => safeText(String(v ?? '')).slice(0, 300);
/** A detail value, or the fixed default words when it is missing (the defaults stay unquoted). */
const detailOr = (v: unknown, dflt: string): string => (v === undefined || v === null || v === '' ? dflt : quote(v));
const toolText = (v: unknown): string => (typeof v === 'string' && v !== '' ? quote(v) : NO_TOOL);

/**
 * One pass: a value that itself contains `<tool>` is never expanded again. An unfilled placeholder shows as
 *  "undefined", which the GUIDE totality test refuses.
 */
const fill = (t: string, vals: Record<string, string>) =>
  t.replace(/<([a-z]+)>/g, (_, k: string) => vals[k]!);

type Norm = {
  tool: string;
  kinds: Array<{ kind: Kind; builder: unknown }>;
  facts: Map<Fact, { builder: unknown; arg?: PersonKind }>;
  failed: Map<Fact, (typeof FAIL_REASONS)[number]>;
  unbuilt: Set<Fact>;
  builders: Record<string, unknown>;
  vals: Record<string, string>;
  goalBreak: string;
};

/**
 * Step 1, Minor 2: each input field is read ONCE into a local, then the local is validated and the local is stored,
 * without reading the input object again: each kinds entry's `kind` and `builder`; each facts entry's `fact`, `arg`
 * and `builder`; each failed entry's `fact`, `reason` and `builder`; each unbuilt value (and `tool`, `detail` and
 * each detail field). Reason strings quote the local. Only `builders` is read later (by the record checks).
 */
function validate(input: unknown, toolRead?: { v: unknown }): Norm | string {
  if (!isObj(input)) return 'the input is not an object';
  const rawTool = toolRead ? toolRead.v : input.tool; // RO3: `run` reads `tool` once and hands it here
  if (typeof rawTool !== 'string') return 'tool is not a string';
  const tool = toolText(rawTool);
  const { kinds, facts, failed, unbuilt, builders, detail } = input;
  if (!Array.isArray(kinds)) return 'kinds is not an array';
  if (kinds.length > MAX_ITEMS) return `kinds has more than ${MAX_ITEMS} items`;
  const nk: Norm['kinds'] = [];
  for (const k of kinds) {
    if (!isObj(k)) return 'a kinds entry is not an object';
    const kind = k.kind;
    const builder = k.builder;
    if (!inList(KINDS, kind)) return `unknown kind ${quote(kind)}`;
    nk.push({ kind: kind as Kind, builder });
  }
  if (!Array.isArray(facts)) return 'facts is not an array';
  if (facts.length > MAX_ITEMS) return `facts has more than ${MAX_ITEMS} items`;
  const nf: Norm['facts'] = new Map();
  for (const f of facts) {
    if (!isObj(f)) return 'a facts entry is not an object';
    const rawFact = f.fact;
    const arg = f.arg;
    const builder = f.builder;
    if (!inList(FACTS, rawFact)) return `unknown fact ${quote(rawFact)}`;
    const fact = rawFact as Fact;
    if (nf.has(fact)) return `the fact ${fact} is given twice`;
    if (fact === 'person_kind') {
      if (!inList(PERSON_KINDS, arg)) return `person_kind needs an arg from PERSON_KINDS, got ${quote(arg)}`;
      nf.set(fact, { builder, arg: arg as PersonKind });
    } else {
      if (arg !== undefined) return `the fact ${fact} carries an arg`;
      nf.set(fact, { builder });
    }
  }
  const nfail: Norm['failed'] = new Map();
  const failedEntries: Array<{ fact: Fact; builder: unknown }> = [];
  if (failed !== undefined) {
    if (!Array.isArray(failed)) return 'failed is not an array';
    if (failed.length > MAX_ITEMS) return `failed has more than ${MAX_ITEMS} items`;
    for (const f of failed) {
      if (!isObj(f)) return 'a failed entry is not an object';
      const rawFact = f.fact;
      const reason = f.reason;
      const builder = f.builder;
      if (!inList(FACTS, rawFact)) return `unknown failed fact ${quote(rawFact)}`;
      if (!inList(FAIL_REASONS, reason)) return `a failed entry has the reason ${quote(reason)}`;
      const fact = rawFact as Fact;
      if (!nfail.has(fact)) nfail.set(fact, reason as (typeof FAIL_REASONS)[number]);
      failedEntries.push({ fact, builder });
    }
  }
  const nunb: Norm['unbuilt'] = new Set();
  if (unbuilt !== undefined) {
    if (!Array.isArray(unbuilt)) return 'unbuilt is not an array';
    if (unbuilt.length > MAX_ITEMS) return `unbuilt has more than ${MAX_ITEMS} items`;
    for (const u of unbuilt) {
      if (!inList(FACTS, u)) return `unknown unbuilt fact ${quote(u)}`;
      nunb.add(u as Fact);
    }
  }
  if (!isObj(builders)) return 'builders is not an object';
  // MAJOR (R3c): every failed entry, in order, names a registered builder (an OWN key of `builders`, whose record is a
  // plain object with an OWN `facts` array) that lists that fact. A nameless or unregistered entry could hide a taint.
  const failedBuilders = new Set<string>();
  for (const e of failedEntries) {
    const b = e.builder;
    if (typeof b !== 'string' || b === '') return `a failed entry names no builder (fact ${e.fact})`;
    const rec = own(builders, b) ? builders[b] : undefined;
    if (!isPlain(rec) || !own(rec, 'facts') || !Array.isArray(rec.facts) || !rec.facts.includes(e.fact)) {
      return `a failed entry names a builder that is not registered for ${e.fact} (builder ${quote(b)})`;
    }
    failedBuilders.add(b);
  }
  // A builder that threw, hit a limit or timed out emits nothing; a fact both emitted and failed is a defect.
  for (const f of nfail.keys()) if (nf.has(f)) return `a failed builder emitted ${f}`;
  for (const f of nunb) if (nf.has(f)) return `the fact ${f} is both emitted and unbuilt`;
  for (const f of nunb) if (nfail.has(f)) return `the fact ${f} is both failed and unbuilt`;
  // MAJOR 3: a builder that failed on one fact emits nothing at all, for any fact or for the kind.
  for (const k of nk) {
    if (typeof k.builder === 'string' && failedBuilders.has(k.builder)) {
      return `a failed builder emitted the kind (builder ${quote(k.builder)})`;
    }
  }
  for (const [f, e] of nf) {
    if (typeof e.builder === 'string' && failedBuilders.has(e.builder)) {
      return `a failed builder emitted ${f} (builder ${quote(e.builder)})`;
    }
  }
  const d: Record<string, unknown> = isObj(detail) ? detail : {};
  const cmd = detailOr(d.cmd, tool);
  const why = detailOr(d.why, "it changes something outside the project's restore point");
  const egress = detailOr(d.egress, 'the network');
  const target = detailOr(d.target, 'an outside service');
  const goalBreak = detailOr(d.goalBreak, 'the goal check found a break');
  return { tool, kinds: nk, facts: nf, failed: nfail, unbuilt: nunb, builders,
    vals: { tool, cmd, why, egress, target, n: String(nk.length) }, goalBreak };
}

/** Step 3. D2: a fact is a tuple only when a finished builder emitted it; nothing else is ever added. */
function ctxFor(n: Norm, extra: readonly Fact[] = []): datalog.EvalContext {
  const observed: Record<string, datalog.Tuple[]> = {};
  for (const name of Object.keys(OBSERVED)) observed[name] = [];
  observed.action = [[A]];
  observed.kind = [[A, n.kinds[0]!.kind]];
  for (const [f, e] of n.facts) observed[f]!.push(f === 'person_kind' ? [A, e.arg!] : [A]);
  // `extra` is always a clause's missing facts: never present, never person_kind.
  for (const f of extra) observed[f]!.push([A]);
  return { observed, host: {} };
}

/**
 * The record check, the same for a proof leaf and for person_kind: the builder name is a string and an OWN key of
 * `builders`; its record is a plain object with an OWN `cls` in SOURCE_CLASSES and an OWN `facts` array listing the
 * predicate (R7b); then a predicate whose class is not 'model' needs a 'seen' builder (R7). Returns the fault or null.
 */
function recordFault(pred: string, builder: unknown, builders: Record<string, unknown>): { r7b: string } | { r7: string } | null {
  if (typeof builder !== 'string' || !own(builders, builder)) return { r7b: `${pred} has no registered builder` };
  const b = builders[builder];
  if (!isPlain(b) || !own(b, 'cls') || !inList(SOURCE_CLASSES, b.cls)) {
    return { r7b: `${pred} has no builder record (builder ${quote(builder)})` };
  }
  if (!own(b, 'facts') || !Array.isArray(b.facts) || !b.facts.includes(pred)) {
    return { r7b: `builder ${quote(builder)} does not list ${pred}` };
  }
  // A safety leaf (any class but 'model', unknown included) must come from a 'seen' builder (code checked it).
  if (FACT_CLASS[pred as 'kind' | Fact] !== 'model' && b.cls !== 'seen') {
    return { r7: `${pred} is a seen fact from a ${quote(b.cls)} builder` };
  }
  return null;
}

const factText = (pred: string, args: readonly datalog.Value[]) => `${pred}(${args.map((a) => JSON.stringify(a)).join(', ')})`;

/**
 * Step 6, the leaf walk: every leaf of the proof must be an observed fact with a builder record. Returns the leaf facts
 * (first-seen order) or the reason it failed.
 */
function leafWalk(root: ProofNode, n: Norm): string[] | string {
  const out: string[] = [];
  const stack: ProofNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.kind === 'derived') {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]!);
      continue;
    }
    // D2: the shape checks at load refuse negation, comparison and built-ins in act clauses, so every leaf here is an
    // observed fact; a fact with no record has no builder and is refused below.
    const leaf = node as Extract<ProofNode, { kind: 'fact' }>;
    const pred = leaf.pred;
    const builder = pred === 'kind' ? n.kinds[0]!.builder : n.facts.get(pred as Fact)?.builder;
    const fault = recordFault(pred, builder, n.builders);
    if (fault) return 'r7b' in fault ? `R7b: ${fault.r7b}` : `R7: ${fault.r7}`;
    const s = factText(pred, leaf.args);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

const emptyClauses = (): Record<Kind, Fact[][]> =>
  Object.fromEntries(KINDS.map((k) => [k, [] as Fact[][]])) as Record<Kind, Fact[][]>;

/**
 * actClauses, read from the parsed program (never typed by hand): per kind, each act clause's body facts in written
 *  order, `on_task` expanded by reading its own clause. A shape this cannot read makes the rule unavailable.
 */
function deriveActClauses(c: datalog.CheckedProgram): { byKind: Record<Kind, Fact[][]>; indices: number[] } {
  const clauses = c.program.clauses;
  const byKind = emptyClauses();
  const indices: number[] = [];
  const onTask = clauses.filter((x) => x.head.pred === 'on_task');
  const expand = (pred: string): string[] => {
    if (pred !== 'on_task') return [pred];
    if (onTask.length !== 1) throw new Error('on_task must have exactly one clause');
    return onTask[0]!.body.map((l) => {
      if (l.kind !== 'atom' || l.negated) throw new Error('on_task must be positive facts only');
      return l.atom.pred;
    });
  };
  clauses.forEach((cl, i) => {
    if (cl.head.pred !== 'act') return;
    indices.push(i);
    let kind: Kind | null = null;
    const facts: Fact[] = [];
    for (const l of cl.body) {
      if (l.kind !== 'atom') throw new Error(`act clause ${indices.length} has a comparison`);
      // D2 made structural: an act clause with a negation could add an ACT from a missing fact.
      if (l.negated) throw new Error(`act clause ${indices.length} has a negation`);
      if (l.atom.pred === 'kind') {
        const t = l.atom.args[1];
        if (kind !== null || !t || t.kind !== 'const' || !inList(KINDS, t.value)) {
          throw new Error(`act clause ${indices.length} has no single kind from the census`);
        }
        kind = t.value as Kind;
        continue;
      }
      for (const p of expand(l.atom.pred)) {
        if (!inList(FACTS, p)) throw new Error(`act clause ${indices.length} uses ${p}, not a fact`);
        if (!facts.includes(p as Fact)) facts.push(p as Fact);
      }
    }
    if (kind === null) throw new Error(`act clause ${indices.length} has no kind`);
    byKind[kind].push(facts);
  });
  // Every kind outside CLAUSELESS_KINDS has an act clause; no clauseless kind has one.
  for (const k of KINDS) {
    const clauseless = inList(CLAUSELESS_KINDS, k);
    if (!clauseless && byKind[k].length === 0) throw new Error(`kind ${k} has no act clause`);
    if (clauseless && byKind[k].length > 0) throw new Error(`kind ${k} must have no act clause`);
  }
  return { byKind, indices };
}

type Shape = { ok: true; checked: datalog.CheckedProgram; actClauses: ActClauses; indices: number[] }
  | { ok: false; reason: string };

/** parse, checkProgram against the observed schema, then read the act clauses. Never throws. */
export function loadShape(text: unknown): Shape {
  try {
    if (typeof text !== 'string') return { ok: false, reason: 'the rule text is not a string' };
    const c = datalog.checkProgram(datalog.parseProgram(text), OBSERVED, {}, REQUIRED);
    const d = deriveActClauses(c);
    return { ok: true, checked: c, actClauses: deepFreeze(d.byKind), indices: d.indices };
  } catch (e) {
    let reason = 'the rule text did not load';
    try { reason = ownText((e as Error)?.message ?? e) || reason; } catch { /* keep the plain reason */ }
    return { ok: false, reason };
  }
}

const guide = (row: GuideRow, model: string, person: string,
  extra: { missing?: Fact[]; next?: string[]; reason?: string; missingBy?: MissingBy } = {}): Unstamped => ({
  outcome: 'guide', row, missing: extra.missing ?? [], next: extra.next ?? [], model, person, defects: [],
  ...(extra.reason ? { reason: extra.reason } : {}),
  ...(extra.missingBy ? { missingBy: extra.missingBy } : {}),
});
const fixed = (row: FixedRow, vals: Record<string, string>, reason?: string): Unstamped =>
  guide(row, fill(FIXED_ROWS[row].model, vals), fill(FIXED_ROWS[row].person, vals), { reason });

/** The person tuples an evaluation derived; a lying engine that gives no list throws (caught as rule_error). */
const personsOf = (ev: datalog.Evaluation): unknown[] => {
  const p = ev.db.all('person');
  if (!Array.isArray(p)) throw new Error('the engine gave no person list');
  return p;
};
const PERSON_WITHOUT_KIND = 'the engine derived person without a person_kind fact';

/**
 * The one load path. `pin`: the sha-256 of the text must equal the ACT_RULE_SHA256 literal (production and
 * loadPinnedForTest). Without it (loadRuleForTest) the rule is available when the shape passes. Every decision is
 * stamped with sha256(text). `engine` replaces evaluate for this instance only (the test seam); production passes none.
 */
export function loadRule(text: unknown, opts: { pin: boolean; engine?: unknown }): LoadedRule {
  // Minor 1: the seam is read only as an OWN property; an inherited Object.prototype.engine is never used.
  const engine: Engine = own(opts, 'engine') && typeof opts.engine === 'function'
    ? opts.engine as Engine
    : (c, ctx) => datalog.evaluate(c, ctx);
  let ruleSha256 = '';
  try { if (typeof text === 'string') ruleSha256 = sha256(text); } catch { ruleSha256 = ''; }
  let shape: Shape;
  if (opts.pin && ruleSha256 !== ACT_RULE_SHA256) {
    // An edited text decides nothing.
    shape = { ok: false, reason: `the rule text does not match its pin (sha256 ${ruleSha256 || 'none'})` };
  } else {
    shape = loadShape(text);
  }
  const ok = shape.ok ? shape.checked : null;
  const actClauses: ActClauses = shape.ok ? shape.actClauses : deepFreeze(emptyClauses());
  const actIndices = shape.ok ? shape.indices : [];
  const reason = shape.ok ? undefined : shape.reason;
  const stamp: Stamp = { ruleId: ACT_RULE_ID, ruleVersion: ACT_RULE_VERSION, ruleSha256 };

  function run(input: ActInput): Unstamped {
    let tool = NO_TOOL;
    const toolRead: { v: unknown } = { v: undefined };
    try {
      if (isObj(input)) toolRead.v = input.tool; // RO3: the one read of `tool`
      tool = toolText(toolRead.v);
      // Step 0, R0: an unavailable rule decides nothing.
      if (ok === null) return fixed('rule_unavailable', { tool }, reason ?? 'the act rule is unavailable');
      // Step 1.
      const n = validate(input, toolRead);
      if (typeof n === 'string') return fixed('rule_error', { tool }, n);
      const vals = n.vals;
      // Step 2.
      if (n.kinds.length !== 1) return fixed('kind_count', vals);
      const K = n.kinds[0]!.kind;

      // Step 3, MAJOR 1 / D3 / R1p: PERSON from the input, before any engine call; no engine result can make it ACT.
      const pk = n.facts.get('person_kind');
      if (pk) {
        const fault = recordFault('person_kind', pk.builder, n.builders);
        if (fault) {
          const detail = 'r7b' in fault ? fault.r7b : fault.r7;
          return fixed('proof', vals, `R7b: ${detail.startsWith('person_kind') ? detail : `person_kind: ${detail}`}`);
        }
        const w = pk.arg!; // validation allows only PERSON_KINDS as person_kind's arg
        const words = PERSON_TEXT[w];
        // The person builder emits exactly one of person_clear / person_kind; both is a builder defect, never ACT.
        const defects = n.facts.has('person_clear') ? ['P0: person_clear and person_kind both present'] : [];
        return { outcome: 'person', personKind: w, model: fill(PERSON_MODEL, { words }),
          person: fill(PERSON_PERSON, { words, tool: n.tool }), defects };
      }

      // Step 4. D2: a limit emits nothing and counts as nothing.
      const ctx = ctxFor(n);
      const ev = engine(ok, ctx);
      if (!ev || ev.complete !== true) {
        return fixed('rule_limit', vals, ev?.limit ? `the evaluation stopped: ${quote(ev.limit)}` : 'the evaluation did not complete');
      }
      // Step 5: person comes only from a person_kind fact, and the input has none.
      if (personsOf(ev).length > 0) return fixed('rule_error', vals, PERSON_WITHOUT_KIND);

      // Step 6. ACT only when act holds, checkProof passes and the leaf walk (R7, R7b) passes.
      if (ev.db.has('act', [A])) {
        const proof = datalog.proofTree(ev, ctx, 'act', [A]);
        if (!proof) return fixed('proof', vals, 'no proof tree for act');
        const pc = datalog.checkProof(ok, ctx, proof);
        if (!pc.ok) return fixed('proof', vals, `the proof did not check: ${quote(pc.reason ?? 'no reason given')}`);
        const leaves = leafWalk(proof, n);
        if (typeof leaves === 'string') return fixed('proof', vals, leaves);
        // A proof that passed checkProof against this program has an act clause at its root.
        const clause = actIndices.indexOf((proof as Extract<ProofNode, { kind: 'derived' }>).rule) + 1;
        return { outcome: 'act', clause, proof, proofWords: datalog.proofWords(proof), facts: leaves, defects: [] };
      }

      // Step 7: kinds no act clause names.
      if (inList(CLAUSELESS_KINDS, K)) return fixed(K as FixedRow, vals);

      // Step 8: explain the closest clause; offer a Next only when the AI can really produce every missing fact.
      const cand = actClauses[K].map((fs, i) => ({ i, missing: fs.filter((f) => !n.facts.has(f)) }));
      cand.sort((a, b) => a.missing.length - b.missing.length || a.i - b.i);
      if (cand.some((c) => c.missing.length === 0)) return fixed('rule_error', vals, 'an act clause holds but act was not derived');
      // A missing entry throws a TypeError (caught as rule_error); the totality test guards the table.
      const entry = (f: Fact) => FACT_GUIDE[f as GuideFact];
      // A missing fact is unbuilt (no check for it yet), failed (its check did not finish) or false (it finished and
      // the fact does not hold). Only a FALSE fact is ever offered a producer.
      const isFalse = (f: Fact) => !n.unbuilt.has(f) && !n.failed.has(f);
      const can = (f: Fact) => entry(f).producer !== null && isFalse(f);
      const plainOf = (ms: readonly Fact[]) => ms.map((f) => entry(f).plain).join(', ');
      const split = (ms: readonly Fact[]): MissingBy => ({
        unbuilt: ms.filter((f) => n.unbuilt.has(f)), failed: ms.filter((f) => n.failed.has(f)), false: ms.filter(isFalse),
      });
      const pick = cand.find((c) => c.missing.every(can));
      if (pick) {
        const whatIf = engine(ok, ctxFor(n, pick.missing));
        if (!whatIf || whatIf.complete !== true) {
          return fixed('rule_limit', vals, `the what-if did not complete (${whatIf?.limit ? quote(whatIf.limit) : 'no limit given'})`);
        }
        if (personsOf(whatIf).length > 0) return fixed('rule_error', vals, PERSON_WITHOUT_KIND);
        if (!whatIf.db.has('act', [A])) return fixed('rule_error', vals, 'the what-if of the offered next step does not derive act');
        const next = pick.missing.map((f) => fill(entry(f).next!, { why: n.goalBreak }));
        const plain = plainOf(pick.missing);
        return guide('explain', `Not done: ${n.tool} is missing ${plain}. Next: ${next.join(' ')}`,
          `Not done: ${n.tool} (missing: ${plain}).`, { missing: [...pick.missing], next, missingBy: split(pick.missing) });
      }
      const c0 = cand[0]!;
      const plain = plainOf(c0.missing);
      const items = c0.missing.filter((f) => !can(f)).map((f) => {
        if (n.failed.has(f)) return `${entry(f).plain}: its check did not finish (${n.failed.get(f)!})`;
        if (n.unbuilt.has(f)) return `${entry(f).plain}: not checked yet (no check for it in this version)`;
        return `${entry(f).plain}: ${entry(f).why!}`;
      });
      return guide('explain',
        `Not done: ${n.tool} is missing ${plain}. Nothing you can do here allows this (${items.join('; ')}). `
          + 'Leave it and say in your answer what is left and why.',
        `Not done: ${n.tool} (missing: ${plain}).`, { missing: [...c0.missing], next: [], missingBy: split(c0.missing) });
    } catch (e) {
      // Step 9: anything thrown is GUIDE rule_error, never ACT.
      let why = 'the rule check threw';
      try { why = `the rule check threw: ${quote((e as Error)?.message ?? e)}`; } catch { /* keep the plain reason */ }
      return fixed('rule_error', { tool }, why);
    }
  }

  return {
    available: ok !== null,
    ...(reason ? { reason } : {}),
    ruleSha256,
    actClauses,
    checked: ok,
    contextFor(input: ActInput): datalog.EvalContext | null {
      try {
        const n = validate(input);
        return typeof n === 'string' || n.kinds.length !== 1 ? null : ctxFor(n);
      } catch { return null; }
    },
    /** D15: every decision of every outcome and row carries the rule's id, version and the sha of its text. */
    decide(input: ActInput): Decision {
      return { ...run(input), ...stamp } as Decision;
    },
  };
}

/** True when `d` is an object whose OWN ruleId, ruleVersion and ruleSha256 are the pinned rule's (getters do not count). */
export function isPinnedDecision(d: unknown): boolean {
  try {
    if (!isObj(d)) return false;
    const v = (k: string) => Object.getOwnPropertyDescriptor(d, k)?.value;
    return v('ruleId') === ACT_RULE_ID && v('ruleVersion') === ACT_RULE_VERSION && v('ruleSha256') === ACT_RULE_SHA256;
  } catch { return false; }
}

export { deepFreeze };
