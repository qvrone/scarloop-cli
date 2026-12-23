/**
 * The expected effect of a step, and the read-back that judges it (sections 3.3 T4, 3.3a (c), carried row C3).
 * `effectOf` is derived by CODE from the verb and the goal facts. A model's own words about what a step does are
 * never read (invariant I3). `readBack` compares a fresh screen with the declared effect and never says `verified`
 * for a screen that did not change (invariant I5).
 */
import { nameKey, type Action, type Goal, type Screen, type Verb, type Verdict, type Want } from './types.js';

export type Effect =
  | { kind: 'state_changed' }
  /** a press whose exact effect cannot be derived from goal facts (a clear key, a mode key): the screen's keyed state changed, no value expected (3.3a (e)) */
  | { kind: 'keyed_state_changed' }
  | { kind: 'page_changed' }
  | { kind: 'app_open'; name: string }
  | { kind: 'field_equals'; role: string; name: string | null; value: string }
  | { kind: 'known_state'; keys: readonly string[] }
  | { kind: 'observed' };

/** Roles whose press brings new elements to the screen (a link, a tab, a menu). A plain button does not. DESIGN. */
export const REVEALING_ROLES: ReadonlySet<string> = new Set(['link', 'tab', 'menubutton', 'menuitem', 'menu', 'disclosure', 'combobox', 'popupbutton']);

/**
 * Controls whose press does different things on different screens (3.3a (e)): macOS Calculator's Clear is C (clear the
 * entry) on the first press and AC (clear all) on the second, and the key's own name changes with it. Compared by name key,
 * never "contains". The first group is the clear family, in preference order (the first one a screen shows is its clear control).
 */
export const CLEAR_NAMES: readonly string[] = Object.freeze(['all clear', 'clear', 'clear all', 'ac', 'c', 'reset', 'clear entry', 'ce']);
const MODE_NAMES: readonly string[] = Object.freeze(['mode', 'change mode', 'shift', '2nd', 'inv', 'deg', 'rad']);
const PRESS_ROLES: ReadonlySet<string> = new Set(['button', 'menubutton', 'popupbutton']);
export const isClearControl = (role: unknown, name: unknown): boolean => PRESS_ROLES.has(nameKey(role)) && CLEAR_NAMES.includes(nameKey(name));
/** A press whose result depends on the app's state, so no exact value can be derived for it. */
export const isStateDependentPress = (role: unknown, name: unknown): boolean => isClearControl(role, name) || (PRESS_ROLES.has(nameKey(role)) && MODE_NAMES.includes(nameKey(name)));

/**
 * Does the screen read as the app's start state? `clean`: every value shown outside a control reads 0 (or nothing), and at
 * least one does. `unknown`: the screen shows no value at all (nothing to check, so nothing is repeated). Code only.
 */
export function displayState(screen: Pick<Screen, 'elements'>): 'clean' | 'dirty' | 'unknown' {
  const shown = screen.elements.filter((e) => !PRESS_ROLES.has(nameKey(e.role)) && typeof e.value === 'string' && nameKey(e.value) !== '');
  if (shown.length === 0) return 'unknown';
  return shown.every((e) => /^[-+]?0+(\.0*)?$/.test(nameKey(e.value).replace(/,/g, ''))) ? 'clean' : 'dirty';
}

/** The clear control a screen shows: the first of the clear family, in preference order. */
export function clearElementOf(elements: readonly { role: string; name: string | null; ref?: string }[]): { role: string; name: string | null; ref?: string } | null {
  for (const want of CLEAR_NAMES) {
    const hit = elements.find((e) => PRESS_ROLES.has(nameKey(e.role)) && nameKey(e.name) === want);
    if (hit) return hit;
  }
  return null;
}

export interface DeclaredEffect { effect: Effect; /** may a later step find elements it could not see before? */ reveals: boolean }

/**
 * What a step must change, derived from the verb and the want. `said` is the set of said constants a `type` value may
 * come from; a type with no said value has no derivable effect (null): it is not an action. `goal` is accepted so the
 * rule table can grow (a press toward a goal condition); S1 declares `state_changed` for it.
 */
export function effectOf(verb: Verb, want: Pick<Want, 'role' | 'name' | 'slot'>, ctx: { said: readonly string[]; goal?: Goal | null }): DeclaredEffect | null {
  switch (verb) {
    case 'open': return want.name === null ? null : { effect: { kind: 'app_open', name: want.name }, reveals: true };
    case 'navigate': return { effect: { kind: 'page_changed' }, reveals: true };
    case 'press':
      // 3.3a (e): a state-dependent press expects only that the keyed state changed. It never expects a value, and it never proves the run.
      if (isStateDependentPress(want.role, want.name)) return { effect: { kind: 'keyed_state_changed' }, reveals: false };
      return { effect: { kind: 'state_changed' }, reveals: REVEALING_ROLES.has(nameKey(want.role)) };
    case 'scroll': return { effect: { kind: 'state_changed' }, reveals: true };
    case 'read': return { effect: { kind: 'observed' }, reveals: false };
    case 'type': {
      const slot = want.slot;
      if (typeof slot !== 'string' || !ctx.said.some((s) => nameKey(s) === nameKey(slot))) return null;
      return { effect: { kind: 'field_equals', role: want.role, name: want.name, value: slot }, reveals: false };
    }
    default: return null;
  }
}

/** The closed recovery moves of T4 (section 3.3): each must reach a state key the memory already knows. */
export const RECOVERY_MOVES = Object.freeze(['back', 'close_dialog', 'escape', 'reopen'] as const);
export type RecoveryMove = (typeof RECOVERY_MOVES)[number];

/** Judge a fresh screen against the declared effect. Pure. Nothing that did not show on the screen is `verified`. */
export function readBack(effect: Effect, before: Screen, after: Screen): Verdict {
  switch (effect.kind) {
    case 'state_changed':
    case 'keyed_state_changed':
    case 'page_changed':
      return after.stateKey !== before.stateKey ? 'verified' : 'outcome_unknown';
    case 'app_open':
      return after.apps !== null && after.apps.map(nameKey).includes(nameKey(effect.name)) ? 'verified' : 'outcome_unknown';
    case 'field_equals': {
      const field = after.elements.filter((e) => nameKey(e.role) === nameKey(effect.role) && (effect.name === null || nameKey(e.name) === nameKey(effect.name)));
      if (field.length === 0) return 'outcome_unknown';
      return field.some((e) => nameKey(e.value) === nameKey(effect.value)) ? 'verified' : 'differs';
    }
    case 'known_state':
      return effect.keys.includes(after.stateKey) ? 'verified' : 'differs';
    case 'observed':
      return after.elements.length > 0 ? 'verified' : 'outcome_unknown';
    default: return 'outcome_unknown';
  }
}

/** The declared effect of an action the controller chose (it carries no effect text of its own). */
export function effectOfAction(a: Action, ctx: { said: readonly string[]; goal?: Goal | null }): DeclaredEffect | null {
  return effectOf(a.verb, { role: a.role, name: a.name, slot: a.value ?? null }, ctx);
}
