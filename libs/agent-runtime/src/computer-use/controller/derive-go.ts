/**
 * -addendum-1 A1b: the derived go of one press and the whole tree with full ancestors that probation judges
 * (RESULT.md "What A1b needs", item 3). PURE: the harness reads the identity, the classes file, the presence and the
 * raw captures and passes them in; this file reads nothing and presses nothing.
 *
 *   resolve target (the controller) -> press_class@1 -> facts -> decide(act_rule@3) -> probation's beginPress -> go, or not
 *
 * A go is only ever: a `click` (A1b), a SEED press (row 5, scratch, a read identity), ACT by the pinned rule, and let through by probation
 * (on probation: a person present, under the per-run cap; graduated: no watch). Everything else is not a go and the press is put to the
 * person exactly as today (the wrapper falls back to its card). Unknown presses stay GUIDE: O1 is unanswered (AD6).
 */
import type { RawElement } from '../types.js';
import type { AppIdentity } from '../app-identity.js';
import { classifyPress, type Inverse, type LearnedView, type PressClass, type Unit } from '../press-class.js';
import type { Region } from '../press-seed.js';
import { actRecord, type ActRecord, type RecordFactInput } from './act-record.js';
import { beginPress, watchKind, type ProbationState, type RunCounters, type TreeNode, type Watch, type WholeTree } from './probation.js';
import { pressFacts, toActInput, type RuleKind } from './press-facts.js';

// ---- the whole tree --------------------------------------------------------------------------------------------------

/**
 * The adapter's raw capture as a WholeTree: every node, each with its FULL ancestor chain (`role "name"`, or the bare role for an unnamed
 * node), so a seed region (`statictext` inside `scrollarea "Edit field"`) can be matched. The controller's own Screen keeps only named
 * structural ancestors (snapshot.ts), which is why probation does not use it. `apps` and `focusedApp` come from the OS app list.
 * No capture is no tree (null), never an empty tree.
 */
export function wholeTreeOf(capture: { app: string; root: RawElement } | null | undefined, ctx: { apps: readonly string[]; focusedApp: string | null }): WholeTree | null {
  if (!capture || !capture.root) return null;
  const nodes: TreeNode[] = [];
  const visit = (n: RawElement, path: string[]): void => {
    const role = String(n.role ?? 'unknown').toLowerCase();
    const name = typeof n.name === 'string' && n.name.trim() !== '' ? n.name : null;
    nodes.push({ role, name, value: typeof n.value === 'string' ? n.value : null, path });
    const here = name === null ? role : `${role} "${name}"`;
    for (const c of n.children ?? []) visit(c, [...path, here]);
  };
  visit(capture.root, []);
  return { app: capture.app, focusedApp: ctx.focusedApp, apps: [...ctx.apps], nodes };
}

// ---- the derived go ---------------------------------------------------------------------------------------------------

export interface PressDeriveInput {
  /** The app's name as the adapter reported it (keys a unit only when the identity is unreadable; never picks a row). */
  app: string;
  verb: string;
  role: string;
  name: string | null;
  /** Read from the OS right before this press (the pid can change if the app relaunches). */
  identity: AppIdentity;
  learned: LearnedView;
  /** The classes file's counters (units by keyed hash, seedClean by bundle id). */
  probation: ProbationState;
  /** This run's probation counters. */
  run: RunCounters;
  /** The keyed hash of a unit (the classes file's keyOf, with the install's secret salt). */
  keyOf: (unit: Unit) => string;
  /** `interactive_session` (AD11): a terminal start, no ref, a live bound watcher. */
  present: boolean;
  /** What the controller's hands said about THIS press; null when the call did not come from the controller's hands (never a go). */
  press: { hasGoal: boolean; readBackDeclared: boolean } | null;
  /** The owner's answer to O1. A1b: always false. */
  o1Answered: boolean;
  /** The pinned production rule's decide. */
  decide: (input: ReturnType<typeof toActInput>) => { outcome: string; clause?: number };
  /** The LOADED rule's id, version and sha-256 (its exported constants): the record names this rule, never a copy written here. */
  rule?: { ruleId: string; ruleVersion: number; ruleSha256: string };
}

export type PressDerive =
  | {
    go: true; kind: RuleKind; cls: PressClass; row: number; why: string; facts: RecordFactInput[]; record: ActRecord;
    watch: Watch; unit: string; unitRow: Unit; seededApp: string | null; region: Region | null; inverse: Inverse | null; run: RunCounters;
  }
  | { go: false; why: string; cls?: PressClass };

const PRESS_VERBS = ['click'];

export function derivePress(i: PressDeriveInput): PressDerive {
  if (!PRESS_VERBS.includes(i.verb)) return { go: false, why: 'verb_not_derived' };
  if (i.press === null || i.press === undefined) return { go: false, why: 'no_press_context' };
  // A person must be present for EVERY derived press: a graduated key is not watched, but it is not pressed unattended either (clause 10
  // does not read interactive_session). Checked before the class, so no class can skip it.
  if (i.present !== true) return { go: false, why: 'not_present' };
  const result = classifyPress({ appName: i.app, identity: i.identity, verb: 'click', element: { role: i.role, name: i.name }, learned: i.learned });
  // A1b derives ONLY a seed press: row 5, scratch, an identity the OS read (the seed row itself needs the Apple
  // signature). Views (tabs, menu buttons, Back/Show/Expand) and inverse presses (Undo, Redo, rows 4 and 6) are: they
  // stay a card.
  if (result.cls !== 'reversible' || result.row !== 5 || result.scratch !== true || i.identity?.status !== 'read') return { go: false, why: `${result.cls}:${result.why}`, cls: result.cls };
  const pf = pressFacts(result, {
    readBackDeclared: i.press.readBackDeclared === true, hasGoal: i.press.hasGoal === true, goalIntact: i.press.hasGoal === true,
    interactiveSession: i.present === true, o1Answered: i.o1Answered === true,
  });
  const decision = i.decide(toActInput(pf));
  if (decision?.outcome !== 'act') return { go: false, why: `rule_${String(decision?.outcome ?? 'unavailable')}`, cls: result.cls };
  const unit = i.keyOf(result.unit);
  const seededApp = result.scratch ? result.identityKey : null;
  const watch = watchKind(i.probation, { unit, seededApp, cls: result.cls });
  const begin = beginPress(i.probation, i.run, { unit, seededApp, watch, present: i.present === true, o1Answered: i.o1Answered === true });
  if (!begin.ok) return { go: false, why: begin.stop, cls: result.cls };
  const facts: RecordFactInput[] = [
    { fact: 'kind', arg: pf.kind },
    ...pf.facts.map((f) => (f.arg === undefined ? { fact: f.fact } : { fact: f.fact, arg: f.arg })),
    { fact: 'app_identity', arg: pf.identity },
    { fact: 'press_class', arg: pf.cls },
    { fact: 'press_row', arg: String(pf.row) },
    { fact: 'press_why', arg: pf.why },
  ];
  const record = actRecord(facts, { clause: decision.clause ?? null, watch }, i.rule ? { rule: i.rule } : {});
  return { go: true, kind: pf.kind, cls: result.cls, row: result.row, why: result.why, facts, record, watch, unit, unitRow: result.unit, seededApp, region: result.region, inverse: result.inverse, run: begin.run };
}
