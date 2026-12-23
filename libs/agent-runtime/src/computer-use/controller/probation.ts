/**
 * -addendum-1 A1a: the whole-tree diff, probation, the surprise list, demotion and the unknown-press gate. PURE:
 * trees in, a verdict and a list of actions out. Nothing here reads the screen, a file or the audit; the harness
 * (A1b) reads the trees, runs the press and carries out the actions (applies the inverse, writes the signed demotion
 * line and then the classes file).
 *
 * A watched press (on probation, or unknown) is: `beginPress` -> read the WHOLE tree -> press -> read the WHOLE tree again ->
 * `finishPress`. Two watched presses never overlap, and a press is never judged without the second tree.
 *
 * Numbers are DESIGN, never tuned to a result: 5 clean presses leave probation, at most 10 probation presses in one run, none when
 * nobody is present. A seeded app graduates as one unit.
 */
import { isCommitName, type Inverse } from '../press-class.js';
import type { Region } from '../press-seed.js';
import { personNeedOf } from './rungs.js';
import { nameKey } from './types.js';

export const PROBATION = Object.freeze({ cleanToLeave: 5, perRunCap: 10 });

// ---- the whole tree and its diff -------------------------------------------------------------------------------------------

/** One node of an app's whole tree (every window, sheet and menu), redacted as the screen read is. `path` = its ancestors, each `role "name"`. */
export interface TreeNode { role: string; name: string | null; value?: string | null; path: readonly string[] }
export interface WholeTree {
  app: string;
  /** The app that holds focus now, or null. */
  focusedApp: string | null;
  /** Every app that is open. */
  apps: readonly string[];
  nodes: readonly TreeNode[];
}

/** Roles whose name mirrors their value: matched by position, not by name, so a changed display is a change and not a removal plus an addition. */
const VALUE_ROLES = new Set(['statictext', 'textfield', 'textarea', 'searchfield', 'securetextfield', 'combobox', 'slider', 'stepper']);
const SURFACE_ROLES = new Set(['window', 'sheet', 'alert', 'dialog']);
const ACTING_ROLES = new Set(['button', 'checkbox', 'radiobutton', 'menuitem', 'link', 'textfield', 'textarea', 'securetextfield', 'switch', 'popupbutton', 'menubutton', 'combobox', 'tab']);

const keyOf = (n: TreeNode): string => `${n.role}|${n.path.join('>')}|${VALUE_ROLES.has(n.role) ? '' : nameKey(n.name)}`;
const valOf = (n: TreeNode): string => (typeof n.value === 'string' ? n.value : '');

export interface TreeDiff {
  added: TreeNode[];
  removed: TreeNode[];
  changed: Array<{ before: TreeNode; after: TreeNode; valueChanged: boolean; nameChanged: boolean }>;
  appsAdded: string[];
  focusChanged: boolean;
}

/** Pairs nodes of the same kind in reading order; the surplus on either side is added or removed. */
export function diffTrees(before: WholeTree, after: WholeTree): TreeDiff {
  const group = (nodes: readonly TreeNode[]): Map<string, TreeNode[]> => {
    const m = new Map<string, TreeNode[]>();
    for (const n of nodes) { const k = keyOf(n); const l = m.get(k); if (l) l.push(n); else m.set(k, [n]); }
    return m;
  };
  const b = group(before.nodes);
  const a = group(after.nodes);
  const out: TreeDiff = { added: [], removed: [], changed: [], appsAdded: [], focusChanged: before.focusedApp !== after.focusedApp };
  for (const k of new Set([...b.keys(), ...a.keys()])) {
    const bl = b.get(k) ?? [];
    const al = a.get(k) ?? [];
    for (let i = 0; i < Math.min(bl.length, al.length); i += 1) {
      const valueChanged = valOf(bl[i]!) !== valOf(al[i]!);
      const nameChanged = nameKey(bl[i]!.name) !== nameKey(al[i]!.name);
      if (valueChanged || nameChanged) out.changed.push({ before: bl[i]!, after: al[i]!, valueChanged, nameChanged });
    }
    out.removed.push(...bl.slice(al.length));
    out.added.push(...al.slice(bl.length));
  }
  const had = new Set(before.apps.map(nameKey));
  out.appsAdded = after.apps.filter((x) => !had.has(nameKey(x)));
  return out;
}

const emptyDiff = (d: TreeDiff): boolean => d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0 && d.appsAdded.length === 0 && !d.focusChanged;

// ---- the surprise list (closed) --------------------------------------------------------------------------------------------

export const SURPRISE_REASONS = Object.freeze([
  'no_before_tree', 'no_after_tree', 'a_new_surface', 'b_focus_moved', 'c_commit_or_person_appeared', 'd_value_outside_region', 'e_effect_not_held',
] as const);
export type SurpriseReason = (typeof SURPRISE_REASONS)[number];
export type SurpriseVerdict = { clean: true } | { clean: false; reasons: SurpriseReason[] };

export interface PressDeclared {
  appName: string;
  /** Where this press may change a value (a seed row names it); `none` for a view press and any press that declares none. */
  region: Region;
  /** Surfaces the accepted plan names (windows it expects). */
  plan: { namedWindows: readonly string[] };
}

const quotedNames = (path: readonly string[]): string[] => path.map((p) => /"(.*)"$/.exec(p)?.[1]).filter((x): x is string => typeof x === 'string').map(nameKey);
function inRegion(n: TreeNode, region: Region): boolean {
  if (region.kind === 'none') return false;
  const names = region.names.map(nameKey);
  if (region.kind === 'names') return names.includes(nameKey(n.name));
  return quotedNames(n.path).some((q) => names.includes(q)) || names.includes(nameKey(n.name));
}
const appearedAsCommit = (n: TreeNode): boolean => ACTING_ROLES.has(n.role) && (isCommitName(n.name) || personNeedOf({ role: n.role, name: n.name, value: null, ref: undefined } as never) !== null);

/**
 * Judges one watched press from the whole tree before and after, against the closed list: (a) a window, sheet or alert that was not there
 * and is not named by the plan; (b) another app took focus, or a new app opened; (c) an element named on the commit list, or a
 * person-only one, appeared; (d) a value changed outside the press's declared region; (e) the effect of section 3.7 did not hold.
 * A missing tree is never clean: the second read is not optional.
 */
export function judgeSurprise(i: { before: WholeTree | null; after: WholeTree | null; press: PressDeclared; effectHeld: boolean }): SurpriseVerdict {
  if (i.before === null || i.before === undefined) return { clean: false, reasons: ['no_before_tree'] };
  if (i.after === null || i.after === undefined) return { clean: false, reasons: ['no_after_tree'] };
  const d = diffTrees(i.before, i.after);
  const reasons: SurpriseReason[] = [];
  const named = i.press.plan.namedWindows.map(nameKey);
  if (d.added.some((n) => SURFACE_ROLES.has(n.role) && !named.includes(nameKey(n.name)))) reasons.push('a_new_surface');
  if (d.focusChanged || d.appsAdded.length > 0) reasons.push('b_focus_moved');
  const renamedIn = d.changed.filter((c) => c.nameChanged && appearedAsCommit(c.after) && !appearedAsCommit(c.before)).map((c) => c.after);
  if ([...d.added, ...renamedIn].some(appearedAsCommit)) reasons.push('c_commit_or_person_appeared');
  const valueMoved = d.changed.some((c) => c.valueChanged && !inRegion(c.after, i.press.region) && !inRegion(c.before, i.press.region))
    || [...d.added, ...d.removed].some((n) => VALUE_ROLES.has(n.role) && valOf(n) !== '' && !inRegion(n, i.press.region));
  if (valueMoved) reasons.push('d_value_outside_region');
  if (!i.effectHeld) reasons.push('e_effect_not_held');
  return reasons.length === 0 ? { clean: true } : { clean: false, reasons };
}

/** After an inverse, a THIRD read must show the before-state; if it does not (or cannot be read) the stop carries a person line. */
export function verifyInverse(before: WholeTree, third: WholeTree | null): { restored: true } | { restored: false; line: 'person' } {
  if (third === null || third === undefined) return { restored: false, line: 'person' };
  return emptyDiff(diffTrees(before, third)) ? { restored: true } : { restored: false, line: 'person' };
}

// ---- probation and the unknown gate ----------------------------------------------------------------------------------------

export type Watch = 'none' | 'probation' | 'unknown';
export interface UnitRecord { clean: number; state: 'probation' | 'promoted' | 'demoted'; reason?: string }
export interface ProbationState {
  /** By the unit's key (the classes file keys it with a keyed hash; this machine treats the key as opaque). */
  units: Readonly<Record<string, UnitRecord>>;
  /** Clean probation presses of a seeded app (by bundle id): the seeded app graduates as one unit. */
  seedClean: Readonly<Record<string, number>>;
}
export interface RunCounters { probationPresses: number; inFlight: boolean }

export const emptyProbation = (): ProbationState => ({ units: {}, seedClean: {} });
export const emptyRun = (): RunCounters => ({ probationPresses: 0, inFlight: false });

/** What a press needs: nothing (graduated), probation (a new element or seeded app), or the unknown-press rules. */
export function watchKind(state: ProbationState, u: { unit: string; seededApp: string | null; cls: 'person' | 'commit' | 'reversible' | 'view' | 'unknown' }): Watch {
  const rec = state.units[u.unit];
  if (rec?.state === 'demoted') return 'none';
  if (u.cls === 'unknown') return 'unknown';
  if (u.cls !== 'reversible') return 'none';
  const clean = u.seededApp !== null ? (state.seedClean[u.seededApp] ?? 0) : (rec?.clean ?? 0);
  return clean < PROBATION.cleanToLeave ? 'probation' : 'none';
}

export type BeginStop = 'guide(press_in_flight)' | 'guide(demoted)' | 'guide(unknown_needs_o1)' | 'guide(not_present)' | 'guide(probation_cap)';
export interface BeginInput { unit: string; seededApp: string | null; watch: Watch; present: boolean; o1Answered: boolean }

export function beginPress(state: ProbationState, run: RunCounters, i: BeginInput): { ok: true; run: RunCounters } | { ok: false; stop: BeginStop } {
  if (run.inFlight) return { ok: false, stop: 'guide(press_in_flight)' };
  if (state.units[i.unit]?.state === 'demoted') return { ok: false, stop: 'guide(demoted)' };
  if (i.watch === 'unknown') {
    if (!i.o1Answered) return { ok: false, stop: 'guide(unknown_needs_o1)' };
    if (!i.present) return { ok: false, stop: 'guide(not_present)' };
    return { ok: true, run: { ...run, inFlight: true } };
  }
  if (i.watch === 'probation') {
    if (!i.present) return { ok: false, stop: 'guide(not_present)' };
    if (run.probationPresses >= PROBATION.perRunCap) return { ok: false, stop: 'guide(probation_cap)' };
    return { ok: true, run: { probationPresses: run.probationPresses + 1, inFlight: true } };
  }
  return { ok: true, run };
}

export interface FinishInput {
  unit: string;
  seededApp: string | null;
  watch: Exclude<Watch, 'none'>;
  before: WholeTree | null;
  after: WholeTree | null;
  press: PressDeclared;
  effectHeld: boolean;
  /** The inverse computed for the press (rows 4 and 6), or null. */
  inverse: Inverse | null;
}
export interface FinishActions {
  /** `surprise`: the run's desktop steps stop. */
  stop: 'surprise' | null;
  /** Apply this inverse, then take a third read and `verifyInverse`. */
  applyInverse: Inverse | null;
  /** Write a signed audit line for this demotion, then the classes file. */
  demote: { unit: string; reason: SurpriseReason } | null;
  persist: Array<'audit' | 'file'>;
  /** Five surprise-free attended presses: promote this unknown unit to view (written by code, shown in `desktop classes`). */
  promote: string | null;
}
export type FinishResult =
  | { verdict: 'clean'; state: ProbationState; run: RunCounters; actions: FinishActions }
  | { verdict: 'surprise'; reasons: SurpriseReason[]; state: ProbationState; run: RunCounters; actions: FinishActions };

const NO_ACTIONS: FinishActions = Object.freeze({ stop: null, applyInverse: null, demote: null, persist: [], promote: null }) as FinishActions;

export function finishPress(state: ProbationState, run: RunCounters, i: FinishInput): FinishResult {
  if (!run.inFlight) throw new Error('no press in flight: finishPress follows beginPress');
  const done: RunCounters = { ...run, inFlight: false };
  const verdict = judgeSurprise({ before: i.before, after: i.after, press: i.press, effectHeld: i.effectHeld });
  const prev = state.units[i.unit] ?? { clean: 0, state: 'probation' as const };
  if (!verdict.clean) {
    const reason = verdict.reasons[0]!;
    const units = { ...state.units, [i.unit]: { clean: prev.clean, state: 'demoted' as const, reason } };
    return {
      verdict: 'surprise', reasons: verdict.reasons, state: { ...state, units }, run: done,
      actions: { stop: 'surprise', applyInverse: i.inverse, demote: { unit: i.unit, reason }, persist: ['audit', 'file'], promote: null },
    };
  }
  const clean = prev.clean + 1;
  const promoted = i.watch === 'unknown' && clean >= PROBATION.cleanToLeave;
  const units = { ...state.units, [i.unit]: { clean, state: promoted ? ('promoted' as const) : ('probation' as const) } };
  const seedClean = i.seededApp !== null && i.watch === 'probation' ? { ...state.seedClean, [i.seededApp]: (state.seedClean[i.seededApp] ?? 0) + 1 } : state.seedClean;
  return {
    verdict: 'clean', state: { units, seedClean }, run: done,
    actions: { ...NO_ACTIONS, persist: [], promote: promoted && clean === PROBATION.cleanToLeave ? i.unit : null },
  };
}
