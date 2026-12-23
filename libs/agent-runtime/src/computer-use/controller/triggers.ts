/**
 * `lm_trigger@1`, the CLOSED list of model calls (section 3.3), and the acceptance check of each answer. The list has
 * seven rows. A call for anything else is the stop `no_trigger` and the port is never touched (I2). An answer is a
 * proposal: it becomes an action or a fact only when a fact the model did not write holds (I3, I4).
 *
 * The model is a port the caller injects. S1 has no real model: tests use fakes, and the controller reaches the port
 * only through `askModel`, the one call site in this folder (a census spec reads the sources for any other).
 */
import { RECOVERY_MOVES, effectOf, type DeclaredEffect, type Effect, type RecoveryMove } from './effects.js';
import { candidatesOf, personNeedOf, valueOfWant, type Decision } from './rungs.js';
import { acceptT5, acceptT7 } from './plan.js';
import { recordRaw, screenFactsOf } from './t7-facts.js';
import {
  VERBS, nameKey,
  type Action, type ControllerFacts, type Elem, type Goal, type StopWord, type TriggerId, type Want,
} from './types.js';

export interface TriggerRow {
  id: TriggerId;
  /** `recognizer`: audio goes to a speech recognizer on the computer, never to the language model port */
  carrier: 'recognizer' | 'language_model';
  /** false: the trigger is designed and its check is written, but calling it stops the run with `builtWord` */
  built: boolean;
  builtWord?: StopWord;
  fires: string; modelGets: string; returns: string; accepted: string;
}

/** `lm_trigger@1`. Closed: eight rows or six are a design change and a census row, not a prompt tweak (D3). */
export const LM_TRIGGER_1: readonly TriggerRow[] = Object.freeze([
  { id: 'T1', carrier: 'recognizer', built: false, builtWord: 'not_built', fires: 'the input is audio', modelGets: 'audio goes only to the recognizer', returns: 'text', accepted: 'each slot resolves exactly to an app, an element or a memory entry' },
  { id: 'T2', carrier: 'language_model', built: false, builtWord: 'no_facts_for_screen', fires: 'the tree has too few named elements', modelGets: 'the redacted tree as text, with bounds', returns: 'a point', accepted: 'the hit-test element has the want\'s role and name key' },
  { id: 'T3', carrier: 'language_model', built: true, fires: 'a step needs words no fact holds', modelGets: 'the goal and the slot', returns: 'text', accepted: 'it lands exactly, the secret scan passes, it is never an address' },
  { id: 'T4', carrier: 'language_model', built: true, fires: 'the read-back failed or two candidates are equal', modelGets: 'the redacted tree and a numbered list made by code', returns: 'one number', accepted: 'the number is in the list, its ref resolves on a fresh snapshot, the effect is derived by code' },
  { id: 'T5', carrier: 'language_model', built: true, fires: 'no procedure fits', modelGets: 'the words', returns: 'a small Datalog goal program', accepted: 'well formed, over seen relations, and covering every said constant' },
  { id: 'T6', carrier: 'language_model', built: true, fires: 'the answer is inside page or window text', modelGets: 'the redacted text slice', returns: 'a value', accepted: 'it occurs verbatim in a seen text fact' },
  { id: 'T7', carrier: 'language_model', built: true, fires: 'no procedure kind and no learned path give steps', modelGets: 'the words, the closed verb list, the installed app names, the screen\'s element names and shown values (redacted) and its clear control', returns: 'at most 8 candidate steps', accepted: 'verbs closed, every said constant covered, order producible, person-only never valued' },
] as TriggerRow[]);

export const triggerRow = (id: string): TriggerRow | null => LM_TRIGGER_1.find((r) => r.id === id) ?? null;

/** The language-model port. Injected; S1 has only fakes. */
export interface ModelRequest { trigger: Exclude<TriggerId, 'T1'>; payload: unknown }
export interface ModelPort { call(request: ModelRequest): Promise<unknown> }

export type AskResult = { ok: true; answer: unknown } | { ok: false; word: StopWord; words: string };

/** The ONE place a language model is called. No row, no call (I2). */
export async function askModel(port: ModelPort, trigger: string, payload: unknown): Promise<AskResult> {
  const row = triggerRow(trigger);
  if (row === null) return { ok: false, word: 'no_trigger', words: `"${trigger}" is not a row of lm_trigger@1; no model is called` };
  if (row.carrier === 'recognizer') return { ok: false, word: row.builtWord ?? 'not_built', words: `${row.id} is a speech recognizer on the computer, not a language-model call` };
  if (!row.built) return { ok: false, word: row.builtWord ?? 'not_built', words: `${row.id} is designed, not built` };
  try {
    return { ok: true, answer: await port.call({ trigger: row.id as ModelRequest['trigger'], payload }) };
  } catch (e) {
    return { ok: false, word: 'model_unavailable', words: `the model did not answer (${e instanceof Error ? e.message : 'error'})` };
  }
}

// ---------- T2: a point, judged by the operating system's hit-test ------------------------------------------------
export type T2Verdict = { accepted: true } | { accepted: false; word: 'no_facts_for_screen'; why: string };
/** `hit` is what the operating system's hit-test returned at the model's point (read by code), or null. */
export function acceptT2(want: Pick<Want, 'role' | 'name'>, hit: { role: string; name: string | null } | null): T2Verdict {
  if (hit === null) return { accepted: false, word: 'no_facts_for_screen', why: 'nothing is at that point' };
  if (nameKey(hit.role) !== nameKey(want.role) || nameKey(hit.name) !== nameKey(want.name)) {
    return { accepted: false, word: 'no_facts_for_screen', why: 'the element at that point is not the one the step names' };
  }
  return { accepted: true };
}

// ---------- T3: text ---------------------------------------------------------------------------------------------------
const SECRET = /(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{12,}|-----BEGIN [A-Z ]*KEY-----|\b[A-Fa-f0-9]{40,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/;
const ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+$/i;
export type T3Verdict = { accepted: true; text: string } | { accepted: false; word: 'check_failed'; why: string };
/** Before the text is typed: a string, no secret in it, and not an address (text is never used as one). */
export function acceptT3(answer: unknown): T3Verdict {
  if (typeof answer !== 'string' || answer.trim() === '' || answer.length > 2000) return { accepted: false, word: 'check_failed', why: 'the text is empty, too long or not text' };
  if (SECRET.test(answer)) return { accepted: false, word: 'check_failed', why: 'the secret scan found a key or token in the text' };
  if (ADDRESS.test(answer.trim())) return { accepted: false, word: 'check_failed', why: 'text is never used as an address' };
  return { accepted: true, text: answer };
}
/** After the field was typed: the read-back of the field equals exactly what was sent. */
export const acceptT3Landed = (sent: string, fieldValueAfter: string | null | undefined): boolean => typeof fieldValueAfter === 'string' && fieldValueAfter === sent;

// ---------- T4: one number from a list code made ----------------------------------------------------------------------
type CandidateBody = Candidate extends infer T ? (T extends unknown ? Omit<T, 'n'> : never) : never;
export type Candidate =
  | { n: number; kind: 'want'; action: Action; index: number }
  | { n: number; kind: 'recovery'; move: RecoveryMove; action: Action };

const RECOVERY_ACTION: Record<RecoveryMove, (app: string | null) => Action | null> = {
  back: () => ({ verb: 'navigate', role: 'history', name: 'back' }),
  escape: () => ({ verb: 'press', role: 'key', name: 'Escape' }),
  close_dialog: () => ({ verb: 'press', role: 'button', name: 'Close' }),
  reopen: (app) => (app ? { verb: 'open', role: 'application', name: app } : null),
};

/** The states the memory knows: the keys of its edges and where they lead. A recovery move must land on one. */
export const knownStates = (edges: Readonly<Record<string, string>>): string[] => [...new Set(Object.entries(edges).flatMap(([k, v]) => [k.split('|')[0]!, v]))];

/** The numbered list of T4, made by code: each already matches a want, or is one of the closed recovery moves. */
export function buildCandidates(facts: ControllerFacts): Candidate[] {
  const { screen, plan, history } = facts;
  const progress = history.filter((h) => h.verdict === 'verified' && h.recovery !== true).length;
  const want = plan[progress];
  const out: Candidate[] = [];
  const add = (c: CandidateBody) => out.push({ ...c, n: out.length + 1 } as Candidate);
  if (want) {
    for (const i of candidatesOf(want, screen.elements) ?? []) {
      const e = screen.elements[i]!;
      add({ kind: 'want', index: i, action: { verb: want.verb, role: e.role, name: e.name ?? null, href: e.href ?? null, ref: e.ref ?? null, ...(want.verb === 'type' ? { value: valueOfWant(want, facts.said) } : {}) } });
    }
  }
  if (knownStates(facts.memory.edges).length > 0) {
    for (const move of RECOVERY_MOVES) {
      if (move === 'back' && screen.surface !== 'browser') continue;
      if (move === 'close_dialog' && !screen.elements.some((e) => nameKey(e.role) === 'button' && nameKey(e.name) === 'close')) continue;
      const action = RECOVERY_ACTION[move](screen.app);
      if (action) add({ kind: 'recovery', move, action });
    }
  }
  return out;
}

export type T4Verdict = { accepted: true; action: Action; expect: Effect; recovery: boolean } | { accepted: false; word: StopWord; why: string };

/**
 * The model's answer is ONE NUMBER. Anything else (an object, a string, a ref, a declared effect) is refused. The number
 * must be in the list code made; a want's element must resolve on the FRESH snapshot to the same role and name key the
 * code listed; the expected effect is derived by code from the verb and the goal facts (`effectOf`), never from the answer.
 */
export function acceptT4(answer: unknown, candidates: readonly Candidate[], fresh: readonly Elem[], facts: Pick<ControllerFacts, 'said' | 'goal' | 'memory'>): T4Verdict {
  if (typeof answer !== 'number' || !Number.isInteger(answer)) return { accepted: false, word: 'check_failed', why: 'the answer is not one number' };
  const c = candidates.find((x) => x.n === answer);
  if (!c) return { accepted: false, word: 'check_failed', why: `${answer} is not in the list` };
  if (c.kind === 'recovery') {
    return { accepted: true, action: c.action, expect: { kind: 'known_state', keys: knownStates(facts.memory.edges) }, recovery: true };
  }
  const listed = c.action;
  const same = (e: Elem) => nameKey(e.role) === nameKey(listed.role) && nameKey(e.name) === nameKey(listed.name);
  let el: Elem | undefined;
  if (typeof listed.ref === 'string' && listed.ref !== '') el = fresh.find((e) => e.ref === listed.ref);
  else { const hits = fresh.filter((e) => same(e) && (e.href ?? null) === (listed.href ?? null)); el = hits.length === 1 ? hits[0] : undefined; }
  if (!el || !same(el)) return { accepted: false, word: 'check_failed', why: 'the listed element does not resolve to the same role and name on a fresh snapshot' };
  const need = personNeedOf(el) ?? personNeedOf({ role: listed.role, name: listed.name });
  if (need) return { accepted: false, word: 'needs_person', why: `the listed element is the person's (${need}); a model never picks it` };
  const declared = effectOf(listed.verb, { role: listed.role, name: listed.name, slot: listed.value ?? null }, facts);
  if (!declared) return { accepted: false, word: 'check_failed', why: 'no expected effect can be derived for that action' };
  return { accepted: true, action: { ...listed, ref: el.ref ?? listed.ref ?? null }, expect: declared.effect, recovery: false };
}

// ---------- T6: a value read from outside text ---------------------------------------------------------------------------
export type T6Verdict = { cls: 'seen'; at: number; source: number } | { cls: 'model' };
/** Verbatim in a seen text fact (the substring and its position are the proof); else it stays `model` class and cannot ground a write. */
export function acceptT6(answer: unknown, seenTexts: readonly string[]): T6Verdict {
  if (typeof answer !== 'string' || answer === '') return { cls: 'model' };
  for (const [source, t] of seenTexts.entries()) { const at = t.indexOf(answer); if (at >= 0) return { cls: 'seen', at, source }; }
  return { cls: 'model' };
}

// ---------- T1: a recognizer's text, slot by slot ---------------------------------------------------------------------------
export interface Slot { kind: 'app' | 'element' | 'memory'; text: string }
export interface SlotFacts { apps: readonly string[]; elements: readonly Elem[]; memoryNames: readonly string[] }
/** Each slot resolves EXACTLY to a fact; an unresolved slot is a missing fact (found, then asked only if nowhere). The text stays `model` class until none is left. */
export function acceptT1(slots: readonly Slot[], facts: SlotFacts): { resolved: Slot[]; unresolved: Slot[]; cls: 'seen' | 'model' } {
  const pool = (s: Slot): string[] => (s.kind === 'app' ? [...facts.apps] : s.kind === 'element' ? facts.elements.map((e) => e.name ?? '') : [...facts.memoryNames]);
  const resolved: Slot[] = []; const unresolved: Slot[] = [];
  for (const s of slots) (pool(s).some((n) => nameKey(n) === nameKey(s.text) && nameKey(s.text) !== '') ? resolved : unresolved).push(s);
  return { resolved, unresolved, cls: unresolved.length === 0 && resolved.length > 0 ? 'seen' : 'model' };
}

// ---------- the controller's use of the table ---------------------------------------------------------------------------------
export interface AskContext { /** the person's words */ words: string; installedApps: readonly string[]; /** the redacted tree as text */ treeText?: string }

export type Resolution =
  | { kind: 'plan'; wants: Want[]; goal: Goal | null; declared: Array<DeclaredEffect | null> }
  | { kind: 'goal'; goal: Goal }
  | { kind: 'act'; action: Action; expect: Effect; recovery: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'stop'; word: StopWord; words: string };

/** Resolve an `ask` decision: one port call at most, then the acceptance check of that trigger. `modelCalls` is what the call cost. */
export async function resolveAsk(
  ask: Extract<Decision, { kind: 'ask' }>, facts: ControllerFacts, port: ModelPort, ctx: AskContext,
): Promise<{ resolution: Resolution; modelCalls: number; raw?: string }> {
  // `raw`: the model's own T7 answer, redacted and cut, kept on the device so a refusal can be diagnosed (never sent to the server)
  let raw: string | undefined;
  const done = (resolution: Resolution, modelCalls = 1) => ({ resolution, modelCalls, ...(raw !== undefined ? { raw } : {}) });
  const stop = (word: StopWord, words: string, modelCalls = 1) => done({ kind: 'stop', word, words }, modelCalls);
  const { screen } = facts;
  if ((ask.trigger === 'T7' || ask.trigger === 'T5') && facts.said.length === 0 && ctx.words.trim() !== '') {
    return stop('said_empty', 'the person\'s words gave no constant (a number, a name in quotes, a file, a host or an app) to plan or check against', 0);
  }
  if (ask.trigger === 'T7') {
    const r = await askModel(port, 'T7', { words: ctx.words, verbs: VERBS, apps: ctx.installedApps, said: facts.said, withGoal: ask.withGoal, typing: screen.surface === 'desktop' ? 'not_available' : 'allowed', screen: screenFactsOf(screen) });
    if (!r.ok) return stop(r.word, r.words, r.word === 'model_unavailable' ? 1 : 0);
    raw = recordRaw(r.answer);
    const a = (typeof r.answer === 'object' && r.answer !== null ? r.answer : {}) as { steps?: unknown; goal?: unknown };
    let goal: Goal | null = facts.goal;
    if (ask.withGoal) {
      const g = acceptT5(a.goal, facts.said, 'with_steps');
      if (!g.accepted) return stop(g.word, g.why);
      goal = g.goal;
    }
    const v = acceptT7(a.steps, { said: facts.said, screen, goal, typing: screen.surface === 'desktop' ? 'not_available' : 'allowed' });
    if (!v.accepted) return stop(v.word, v.why);
    return done({ kind: 'plan', wants: v.wants, goal, declared: v.declared });
  }
  if (ask.trigger === 'T5') {
    const r = await askModel(port, 'T5', { words: ctx.words, said: facts.said });
    if (!r.ok) return stop(r.word, r.words, r.word === 'model_unavailable' ? 1 : 0);
    const g = acceptT5((r.answer as { goal?: unknown } | null)?.goal ?? r.answer, facts.said, facts.plan);
    return g.accepted ? done({ kind: 'goal', goal: g.goal }) : stop(g.word, g.why);
  }
  if (ask.trigger === 'T4') {
    const candidates = buildCandidates(facts);
    if (candidates.length === 0) return stop('no_facts_for_screen', 'no candidate matches the step and no recovery move is known', 0);
    const r = await askModel(port, 'T4', { tree: ctx.treeText ?? null, candidates: candidates.map((c) => ({ n: c.n, verb: c.action.verb, role: c.action.role, name: c.action.name })) });
    if (!r.ok) return stop(r.word, r.words, r.word === 'model_unavailable' ? 1 : 0);
    const v = acceptT4(r.answer, candidates, screen.elements, facts);
    return v.accepted ? done({ kind: 'act', action: v.action, expect: v.expect, recovery: v.recovery }) : stop(v.word, v.why);
  }
  if (ask.trigger === 'T3') {
    const r = await askModel(port, 'T3', { words: ctx.words });
    if (!r.ok) return stop(r.word, r.words, r.word === 'model_unavailable' ? 1 : 0);
    const v = acceptT3(r.answer);
    return v.accepted ? done({ kind: 'text', text: v.text }) : stop(v.word, v.why);
  }
  // T2 (not built) and any other: the table decides, and no port call goes out
  const r = await askModel(port, ask.trigger, {});
  return r.ok ? stop('no_trigger', 'unreachable', 0) : stop(r.word, r.words, 0);
}

