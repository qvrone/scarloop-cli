/**
 * The formalizer's closed records and the compiler.
 *
 * F (the formalizer) answers ONE JSON object, the `FRecord`: compact step records, each citing the numbered span(s)
 * of the source that state it. R1 (the blind test writer) answers an `R1Record`, R2 (the grounding reader) an
 * `R2Record`. Every parser here is STRICT: an unknown key is refused, a wrong type is refused, nothing is coerced;
 * each refusal names its rule id.
 *
 * `compile` turns an admitted-shape `FRecord` into knowledge rows BY CODE, so the AI never writes an id, a prefix or a provenance:
 * row ids, `phase_of` positions (the declared order of `steps`), the kind prefix `u_<id>.` for steps and check ids, fact prefixes
 * (`u_<id>_` for a key this procedure makes or a NEW external key; a registered key such as `ticket_untrusted` stays unprefixed),
 * `fact_key` rows from `makes` and `external` ONLY (a typo in `needs` is not declared, so admission's `ref.fact_key` catches it),
 * `src` blocks (`basis: person`, a locator naming the span, `quote: ""`) and the `SourceEntry` they point to, `goal_of`, `dep`,
 * `needs_when/3`, `check_def` with its behaviour, `check_when`, `texts.says`, `texts.ask_text`, `uses`, `retry_cap` (default 2),
 * `need_cap` for the catalogue tools of `uses`, and one default `blames(C, P)` per check C of step P.
 * Pure apart from reading the pinned shipped procedures once (to know the registered keys). No model, no network, no clock.
 */
import { createHash } from 'node:crypto';
import { loadShippedProcedures } from '../project-reasoner/procedures.js';
import { personKindInfo } from '../project-reasoner/registry.js';
import type { CheckDef, FactSrc, KindFile, KnowledgeRow, KnowledgeSet, SourceEntry } from '../project-reasoner/schema.js';
import { resolveUse, type Catalogue } from './catalogue.js';
import type { EpfProvenance } from './epf-audit.js';

export type SpanKind = 'sentence' | 'item';
export interface Span { n: number; text: string }
export interface FCheck { behaviour: string; evidence_kind: 'datalog' | 'history' | 'probe'; goal?: string; predicate?: string; when: string | null }
export interface FStep {
  label: string; span: number[]; says: string; uses: string[]; needs: string[]; makes: string[];
  needs_when: { fact: string; when: string }[]; after: string[]; phase_when: string | null;
  checks: FCheck[]; retry_cap: number;
}
export interface FRecord {
  v: 1; class: string; covers: string; goals: string[]; steps: FStep[]; external: string[];
  ask_text: Record<string, string>; ignored: { span: number; reason: 'background' | 'example' | 'aside' | 'out_of_scope' }[]; unsure: { span: number; about: string }[];
}
export interface R1Record { v: 1; examples: { request: string; kind: 'positive' | 'negative' }[]; order_pairs: [number, number][] }
export interface R2Record { v: 1; steps: { item: number; from: number[]; depends_on: number[] }[] }
export type Parsed<T> = { ok: true; value: T } | { ok: false; rule: string; detail: string };

/** The S1 bounds (design 3.4 S1). Exported so the pins can hash them. */
export const ENVELOPE_BOUNDS = Object.freeze({
  minSteps: 1, maxSteps: 10, maxRowsPerRelation: 40, maxBytes: 12 * 1024, maxExternal: 6,
  saysChars: 100, coversChars: 120, behaviourChars: 200, askChars: 100, aboutChars: 200, labelChars: 40, requestChars: 300, maxExamples: 8,
});
export const IGNORED_REASONS = Object.freeze(['background', 'example', 'aside', 'out_of_scope'] as const);
export const EVIDENCE = Object.freeze(['datalog', 'history', 'probe'] as const);

class EnvError extends Error { constructor(readonly rule: string, readonly detail: string) { super(detail); } }
const bad = (rule: string, detail: string): never => { throw new EnvError(rule, detail); };
const SNAKE = /^[a-z][a-z0-9_]*$/;
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Closed keys: every key must be allowed and every required key present. */
function keys(o: Record<string, unknown>, allowed: readonly string[], required: readonly string[], what: string, rule = 'env.keys'): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(rule, `${what}: unknown key "${k}" (allowed: ${allowed.join(', ')})`);
  for (const k of required) if (!(k in o)) bad(rule, `${what}: the key "${k}" is missing`);
}
const str = (v: unknown, what: string, rule = 'env.keys'): string => (typeof v === 'string' ? v : bad(rule, `${what} must be a string`));
const strs = (v: unknown, what: string, rule = 'env.keys'): string[] => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : bad(rule, `${what} must be a list of strings`));
const int = (v: unknown, what: string, min: number, rule = 'env.keys'): number => (Number.isInteger(v) && (v as number) >= min ? (v as number) : bad(rule, `${what} must be a whole number from ${min}`));
const ints = (v: unknown, what: string, min: number, rule = 'env.keys'): number[] => (Array.isArray(v) ? v.map((x, i) => int(x, `${what}[${i}]`, min, rule)) : bad(rule, `${what} must be a list of whole numbers`));
const maxLen = (t: string, n: number, what: string): void => { if (t.length > n) bad('env.bounds', `${what} is longer than ${n} characters`); };

/** The raw answer as an object: a JSON string is parsed (a parse error is `invalid_json`), anything else must already be an object. */
function asObject(raw: unknown, invalidRule: string, maxBytes: number): Record<string, unknown> {
  let v = raw;
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) bad('env.bounds', `the answer is larger than ${maxBytes} bytes`);
    try { v = JSON.parse(raw); } catch (e) { bad(invalidRule, `the answer is not valid JSON (${(e as Error).message})`); }
  }
  if (!isObj(v)) return bad(invalidRule, 'the answer is not one JSON object');
  return v;
}

function parseStep(raw: unknown, i: number): FStep {
  const what = `steps[${i}]`;
  if (!isObj(raw)) return bad('env.keys', `${what} must be an object`);
  keys(raw, ['label', 'span', 'says', 'uses', 'needs', 'makes', 'needs_when', 'after', 'phase_when', 'checks', 'retry_cap'], ['label', 'span', 'says', 'uses', 'needs', 'makes', 'checks'], what);
  const label = str(raw.label, `${what}.label`);
  if (!SNAKE.test(label) || label.length > ENVELOPE_BOUNDS.labelChars) bad('env.bounds', `${what}.label "${label}" must be lower-case letters, digits and _ (at most ${ENVELOPE_BOUNDS.labelChars})`);
  const says = str(raw.says, `${what}.says`);
  maxLen(says, ENVELOPE_BOUNDS.saysChars, `${what}.says`);
  const nwRaw = raw.needs_when ?? [];
  if (!Array.isArray(nwRaw)) bad('env.keys', `${what}.needs_when must be a list`);
  const needs_when = (nwRaw as unknown[]).map((x, j) => {
    if (!isObj(x)) return bad('env.keys', `${what}.needs_when[${j}] must be an object`);
    keys(x, ['fact', 'when'], ['fact', 'when'], `${what}.needs_when[${j}]`);
    return { fact: str(x.fact, `${what}.needs_when[${j}].fact`), when: str(x.when, `${what}.needs_when[${j}].when`) };
  });
  const pw = raw.phase_when ?? null;
  if (pw !== null && typeof pw !== 'string') bad('env.keys', `${what}.phase_when must be a string or null`);
  if (!Array.isArray(raw.checks)) bad('env.keys', `${what}.checks must be a list`);
  const checks = (raw.checks as unknown[]).map((c, j): FCheck => {
    const cw = `${what}.checks[${j}]`;
    if (!isObj(c)) return bad('env.keys', `${cw} must be an object`);
    keys(c, ['behaviour', 'evidence_kind', 'goal', 'predicate', 'when'], ['behaviour', 'evidence_kind'], cw);
    const behaviour = str(c.behaviour, `${cw}.behaviour`);
    maxLen(behaviour, ENVELOPE_BOUNDS.behaviourChars, `${cw}.behaviour`);
    const ek = str(c.evidence_kind, `${cw}.evidence_kind`);
    if (!(EVIDENCE as readonly string[]).includes(ek)) bad('env.keys', `${cw}.evidence_kind "${ek}" is not datalog, history or probe`);
    const when = c.when ?? null;
    if (when !== null && typeof when !== 'string') bad('env.keys', `${cw}.when must be a string or null`);
    const out: FCheck = { behaviour, evidence_kind: ek as FCheck['evidence_kind'], when: when as string | null };
    if (c.goal !== undefined) out.goal = str(c.goal, `${cw}.goal`);
    if (c.predicate !== undefined) out.predicate = str(c.predicate, `${cw}.predicate`);
    return out;
  });
  const retry = raw.retry_cap ?? 2;
  if (!Number.isInteger(retry) || (retry as number) < 1 || (retry as number) > 3) bad('env.bounds', `${what}.retry_cap must be a whole number from 1 to 3`);
  return {
    label, span: ints(raw.span, `${what}.span`, 1), says, uses: strs(raw.uses, `${what}.uses`), needs: strs(raw.needs, `${what}.needs`), makes: strs(raw.makes, `${what}.makes`),
    needs_when, after: strs(raw.after ?? [], `${what}.after`), phase_when: pw as string | null, checks, retry_cap: retry as number,
  };
}

/** The strict parse of F's answer. Rules: `env.invalid_json`, `env.keys`, `env.bounds`, `env.condition_not_external`. */
export function parseF(raw: unknown): Parsed<FRecord> {
  try {
    const o = asObject(raw, 'env.invalid_json', ENVELOPE_BOUNDS.maxBytes);
    if (Buffer.byteLength(JSON.stringify(o), 'utf8') > ENVELOPE_BOUNDS.maxBytes) bad('env.bounds', `the record is larger than ${ENVELOPE_BOUNDS.maxBytes} bytes`);
    keys(o, ['v', 'class', 'covers', 'goals', 'steps', 'external', 'ask_text', 'ignored', 'unsure'], ['v', 'class', 'covers', 'goals', 'steps', 'external'], 'the record');
    if (o.v !== 1) bad('env.keys', 'v must be 1');
    const cls = str(o.class, 'class');
    if (!SNAKE.test(cls) || cls.length > ENVELOPE_BOUNDS.labelChars) bad('env.bounds', `class "${cls}" must be one snake_case word of at most ${ENVELOPE_BOUNDS.labelChars} characters`);
    const covers = str(o.covers, 'covers');
    if (!covers.trim()) bad('env.bounds', 'covers must say in plain words what the procedure covers');
    maxLen(covers, ENVELOPE_BOUNDS.coversChars, 'covers');
    const goals = strs(o.goals, 'goals');
    if (goals.length < 1) bad('env.bounds', 'at least one goal');
    if (!Array.isArray(o.steps)) bad('env.keys', 'steps must be a list');
    const stepsRaw = o.steps as unknown[];
    if (stepsRaw.length < ENVELOPE_BOUNDS.minSteps || stepsRaw.length > ENVELOPE_BOUNDS.maxSteps) bad('env.bounds', `a procedure has ${ENVELOPE_BOUNDS.minSteps} to ${ENVELOPE_BOUNDS.maxSteps} steps (got ${stepsRaw.length})`);
    const steps = stepsRaw.map(parseStep);
    const external = strs(o.external, 'external');
    if (external.length > ENVELOPE_BOUNDS.maxExternal) bad('env.bounds', `at most ${ENVELOPE_BOUNDS.maxExternal} keys in external (got ${external.length}): the scenario sweep is 3^k`);
    const askRaw = o.ask_text ?? {};
    if (!isObj(askRaw)) bad('env.keys', 'ask_text must be an object of key to question');
    const ask_text: Record<string, string> = {};
    for (const [k, v] of Object.entries(askRaw as Record<string, unknown>)) { ask_text[k] = str(v, `ask_text.${k}`); maxLen(ask_text[k]!, ENVELOPE_BOUNDS.askChars, `ask_text.${k}`); }
    const ignRaw = o.ignored ?? [];
    if (!Array.isArray(ignRaw)) bad('env.keys', 'ignored must be a list');
    const ignored = (ignRaw as unknown[]).map((x, i) => {
      if (!isObj(x)) return bad('env.keys', `ignored[${i}] must be an object`);
      keys(x, ['span', 'reason'], ['span', 'reason'], `ignored[${i}]`);
      const reason = str(x.reason, `ignored[${i}].reason`);
      if (!(IGNORED_REASONS as readonly string[]).includes(reason)) bad('env.keys', `ignored[${i}].reason "${reason}" is not one of ${IGNORED_REASONS.join(', ')}`);
      return { span: int(x.span, `ignored[${i}].span`, 1), reason: reason as FRecord['ignored'][number]['reason'] };
    });
    const unsRaw = o.unsure ?? [];
    if (!Array.isArray(unsRaw)) bad('env.keys', 'unsure must be a list');
    const unsure = (unsRaw as unknown[]).map((x, i) => {
      if (!isObj(x)) return bad('env.keys', `unsure[${i}] must be an object`);
      keys(x, ['span', 'about'], ['span', 'about'], `unsure[${i}]`);
      const about = str(x.about, `unsure[${i}].about`);
      maxLen(about, ENVELOPE_BOUNDS.aboutChars, `unsure[${i}].about`);
      return { span: int(x.span, `unsure[${i}].span`, 1), about };
    });
    // at most 40 rows per relation (the compiled rows of each kind, counted from the record)
    const count = (n: number, rel: string): void => { if (n > ENVELOPE_BOUNDS.maxRowsPerRelation) bad('env.bounds', `${n} ${rel} rows: at most ${ENVELOPE_BOUNDS.maxRowsPerRelation} per relation`); };
    const sum = (f: (s: FStep) => number): number => steps.reduce((a, s) => a + f(s), 0);
    count(sum((s) => s.needs.length), 'needs'); count(sum((s) => s.makes.length), 'makes'); count(sum((s) => s.uses.length), 'uses');
    count(sum((s) => s.needs_when.length), 'needs_when'); count(sum((s) => s.after.length), 'dep'); count(sum((s) => s.checks.length), 'check');
    count(goals.length, 'goal_of'); count(sum((s) => s.makes.length) + external.length, 'fact_key');
    // every condition key must be in `external`: what bounds the S7 sweep, and what keeps a condition from being coined silently
    const ext = new Set(external);
    for (const s of steps) {
      const conds = [...(s.phase_when === null ? [] : [s.phase_when]), ...s.needs_when.map((n) => n.when), ...s.checks.flatMap((c) => (c.when === null ? [] : [c.when]))];
      for (const c of conds) if (!ext.has(c)) bad('env.condition_not_external', `step ${s.label}: the condition "${c}" is not in external (every condition key is listed there)`);
    }
    return { ok: true, value: { v: 1, class: cls, covers, goals, steps, external, ask_text, ignored, unsure } };
  } catch (e) {
    if (e instanceof EnvError) return { ok: false, rule: e.rule, detail: e.detail };
    throw e;
  }
}

/** The blind test writer: `{v:1, examples:[{request, kind}], order_pairs:[[a,b]]}`. Any problem is `example.r1_invalid`. */
export function parseR1(raw: unknown): Parsed<R1Record> {
  const R = 'example.r1_invalid';
  try {
    const o = asObject(raw, R, ENVELOPE_BOUNDS.maxBytes);
    keys(o, ['v', 'examples', 'order_pairs'], ['v', 'examples', 'order_pairs'], 'R1', R);
    if (o.v !== 1) bad(R, 'v must be 1');
    if (!Array.isArray(o.examples) || o.examples.length > ENVELOPE_BOUNDS.maxExamples) bad(R, `examples must be a list of at most ${ENVELOPE_BOUNDS.maxExamples}`);
    const examples = (o.examples as unknown[]).map((x, i) => {
      if (!isObj(x)) return bad(R, `examples[${i}] must be an object`);
      keys(x, ['request', 'kind'], ['request', 'kind'], `examples[${i}]`, R);
      const request = str(x.request, `examples[${i}].request`, R);
      if (!request.trim() || request.length > ENVELOPE_BOUNDS.requestChars) bad(R, `examples[${i}].request must be 1 to ${ENVELOPE_BOUNDS.requestChars} characters`);
      if (x.kind !== 'positive' && x.kind !== 'negative') bad(R, `examples[${i}].kind must be positive or negative`);
      return { request, kind: x.kind as 'positive' | 'negative' };
    });
    if (!Array.isArray(o.order_pairs) || o.order_pairs.length > ENVELOPE_BOUNDS.maxRowsPerRelation) bad(R, 'order_pairs must be a list');
    const order_pairs = (o.order_pairs as unknown[]).map((p, i): [number, number] => {
      if (!Array.isArray(p) || p.length !== 2) return bad(R, `order_pairs[${i}] must be two span numbers`);
      return [int(p[0], `order_pairs[${i}][0]`, 1, R), int(p[1], `order_pairs[${i}][1]`, 1, R)];
    });
    return { ok: true, value: { v: 1, examples, order_pairs } };
  } catch (e) {
    if (e instanceof EnvError) return { ok: false, rule: e.rule === 'env.bounds' ? R : e.rule, detail: e.detail };
    throw e;
  }
}

/** The grounding reader: `{v:1, steps:[{item, from:[span], depends_on:[span]}]}` (0 = no span). Any problem is `bt.r2_invalid`. */
export function parseR2(raw: unknown): Parsed<R2Record> {
  const R = 'bt.r2_invalid';
  try {
    const o = asObject(raw, R, ENVELOPE_BOUNDS.maxBytes);
    keys(o, ['v', 'steps'], ['v', 'steps'], 'R2', R);
    if (o.v !== 1) bad(R, 'v must be 1');
    if (!Array.isArray(o.steps) || o.steps.length > ENVELOPE_BOUNDS.maxRowsPerRelation) bad(R, 'steps must be a list');
    const steps = (o.steps as unknown[]).map((x, i) => {
      if (!isObj(x)) return bad(R, `steps[${i}] must be an object`);
      keys(x, ['item', 'from', 'depends_on'], ['item', 'from', 'depends_on'], `steps[${i}]`, R);
      return { item: int(x.item, `steps[${i}].item`, 1, R), from: ints(x.from, `steps[${i}].from`, 0, R), depends_on: ints(x.depends_on, `steps[${i}].depends_on`, 0, R) };
    });
    return { ok: true, value: { v: 1, steps } };
  } catch (e) {
    if (e instanceof EnvError) return { ok: false, rule: e.rule === 'env.bounds' ? R : e.rule, detail: e.detail };
    throw e;
  }
}

// ---- compile ---------------------------------------------------------------------------------------------------------

/** The draft's id as the kind's id: lower case, anything but letters, digits and `_` becomes `_`, and it starts with a letter. */
export function slugOf(id: string): string {
  const s = id.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return /^[a-z]/.test(s) ? s : `p${s}`;
}
/** The registry entry of the candidate for this draft id (passed to `admitKnowledge` as `candidates`). */
export const candidateInfo = (id: string) => personKindInfo(slugOf(id));

const sha256hex = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
/** The `SourceEntry` of the person's words (`admit.ts` refuses every row whose source is not listed). */
export function personSourceEntry(source: string): SourceEntry {
  const sha = sha256hex(source);
  return { id: `P.person.${sha.slice(0, 12)}`, short: 'your words', title: "the person's own words", url: '', fetched_on: 'not fetched', file: '', sha256: sha };
}

/** A row's locator from the spans a step cites (`span 2`, `spans 2, 3`); a step that cites none is `no span`. */
export const spanLocator = (span: readonly number[]): string => (span.length === 0 ? 'no span' : span.length === 1 ? `span ${span[0]}` : `spans ${span.join(', ')}`);
/** The spans a locator names (the inverse of `spanLocator`); null for a locator that names no span. */
export function spansOfLocator(loc: string): number[] | null {
  const m = /^spans? (\d+(?:, \d+)*)$/.exec(loc);
  return m ? m[1]!.split(', ').map(Number) : null;
}
export const WHOLE_TEXT_LOCATOR = 'the whole text';

/** The keys other procedures register for reuse: their external facts and their condition keys (never another kind's products). */
export function registeredKeys(ks: KnowledgeSet): Set<string> {
  const out = new Set<string>();
  for (const r of [...ks.kinds.flatMap((k) => k.facts), ...ks.bridge.facts]) {
    if (r.rel === 'external') out.add(String(r.args[0]));
    if (r.rel === 'phase_when' || r.rel === 'check_when' || r.rel === 'app_when' || r.rel === 'excl_when') out.add(String(r.args[1]));
    if (r.rel === 'needs_when') out.add(String(r.args[2]));
  }
  return out;
}
let shippedKeys: Set<string> | null = null;
const defaultRegistered = (): Set<string> => (shippedKeys ??= registeredKeys(loadShippedProcedures()));

/**
 * `provenance`: every row is a `catalogue` row of `provenance.entry`; a step's rows carry that step's library locator
 * (`provenance.locators[label]`), a row about the whole candidate carries `provenance.whole`. Absent: the person's
 * words, exactly as before.
 */
export interface CompileOptions { id: string; registered?: ReadonlySet<string>; provenance?: EpfProvenance }
export type Compiled = { ks: KnowledgeSet; kind: string } | { refused: { rule: string; detail: string } };

/** Compile F's record to knowledge rows (design 3.3 "What code compiles"). Rules: `compile.dangling_label`, `compile.no_unconditional_check`, `compile.check_behaviour`. */
export function compile(f: FRecord, spans: Span[], source: string, catalogue: Catalogue, opts: CompileOptions): Compiled {
  void spans; // the cited spans are checked at S4 (they exist) and S7 (every span is cited or ignored); here they only become locators
  const refused = (rule: string, detail: string): Compiled => ({ refused: { rule, detail } });
  const info = candidateInfo(opts.id);
  const kind = info.kind;
  const labels = new Map<string, FStep>();
  for (const s of f.steps) {
    if (labels.has(s.label)) return refused('compile.dangling_label', `two steps share the label "${s.label}"`);
    labels.set(s.label, s);
  }
  for (const s of f.steps) for (const a of s.after) if (!labels.has(a) || a === s.label) return refused('compile.dangling_label', `step ${s.label}: after names "${a}", which is not another step`);
  for (const s of f.steps) {
    for (const c of s.checks) if (!c.behaviour.trim()) return refused('compile.check_behaviour', `step ${s.label}: a check has no behaviour sentence`);
    if (!s.checks.some((c) => c.when === null)) return refused('compile.no_unconditional_check', `step ${s.label}: every check has a condition, so when it is false the step has no check that is due`);
  }
  const registered = opts.registered ?? defaultRegistered();
  const made = new Set(f.steps.flatMap((s) => s.makes));
  const local = new Set([...made, ...f.external.filter((k) => !registered.has(k))]);
  const key = (name: string): string => (local.has(name) ? `${info.factPrefix}${name}` : name);
  const phase = (label: string): string => `${info.prefix}${label}`;
  const prov = opts.provenance;
  const entry = prov ? prov.entry : personSourceEntry(source);
  const basis: FactSrc['basis'] = prov ? 'catalogue' : 'person';
  const whole = prov ? prov.whole : WHOLE_TEXT_LOCATOR;
  let n = 0;
  const facts: KnowledgeRow[] = [];
  const row = (rel: KnowledgeRow['rel'], args: Array<string | number>, locator: string): void => {
    facts.push({ id: `${kind}.${rel}.${(n += 1)}`, rel, args, src: { id: entry.id, locator, quote: '', basis } });
  };
  const locOf = new Map(f.steps.map((s) => [s.label, prov ? prov.locators[s.label] ?? '' : spanLocator(s.span)]));
  const makerLoc = (k: string): string => locOf.get(f.steps.find((s) => s.makes.includes(k))?.label ?? '') ?? whole;
  // fact keys: what the steps make, then the external keys (registered ones keep their own name)
  const declared = new Set<string>();
  for (const s of f.steps) for (const m of s.makes) if (!declared.has(m)) { declared.add(m); row('fact_key', [key(m)], makerLoc(m)); }
  for (const e of f.external) if (!declared.has(e)) { declared.add(e); row('fact_key', [key(e)], whole); }
  f.steps.forEach((s, i) => row('phase_of', [phase(s.label), kind, i + 1], locOf.get(s.label)!));
  const checkDef: Record<string, CheckDef> = {};
  const says: Record<string, string> = {};
  for (const s of f.steps) {
    const P = phase(s.label);
    const loc = locOf.get(s.label)!;
    for (const x of s.needs) row('needs', [P, key(x)], loc);
    for (const nw of s.needs_when) row('needs_when', [P, key(nw.fact), key(nw.when)], loc);
    for (const x of s.makes) row('makes', [P, key(x)], loc);
    if (s.phase_when !== null) row('phase_when', [P, key(s.phase_when)], loc);
    for (const a of s.after) row('dep', [P, phase(a)], loc);
    s.checks.forEach((c, j) => {
      const C = `${P}.c${j + 1}`;
      const def: CheckDef = { behaviour: c.behaviour, evidence_kind: c.evidence_kind };
      if (c.goal !== undefined) def.goal = c.goal;
      if (c.predicate !== undefined) def.predicate = c.predicate;
      checkDef[C] = def;
      row('check', [P, C], loc);
      if (c.when !== null) row('check_when', [C, key(c.when)], loc);
      row('blames', [C, P], loc);
    });
    row('retry_cap', [P, s.retry_cap], loc);
    for (const u of s.uses) row('uses', [P, u], loc);
    says[P] = s.says;
  }
  for (const e of f.external) row('external', [key(e)], whole);
  row('serves', [kind, f.class], whole);
  for (const g of f.goals) row('goal_of', [kind, key(g)], makerLoc(g));
  const tools = [...new Set(f.steps.flatMap((s) => s.uses))].filter((u) => resolveUse(catalogue, u)?.kind === 'tool');
  for (const t of tools) row('need_cap', [kind, t], whole);
  const ask: Record<string, string> = {};
  for (const [k, t] of Object.entries(f.ask_text)) ask[key(k)] = t;
  const file: KindFile = { kind, kindRank: info.rank, scale: 'person', covers: f.covers, check_def: checkDef, facts, texts: { says, ask_text: ask } };
  return { ks: { kinds: [file], bridge: { kind: 'bridge', facts: [] }, sources: { sources: [entry], pending: [] } }, kind };
}
