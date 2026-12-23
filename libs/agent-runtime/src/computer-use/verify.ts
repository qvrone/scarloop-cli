/**
 * Stage 3 — postcondition verify. Architecture spec §5, proven against the bar
 * in `evals/BAR-2026-09-17-computer-use-stage-3-verification.md`.
 *
 * The premise: acting is not evidence of effect. The macOS accessibility API reports success on a Chrome/Safari
 * web-view press that changes nothing --- a "success" return from the platform is an artefact, never an outcome. The
 * only trustworthy signal is re-reading the tree and comparing it to what the action DECLARED it would do.
 *
 * This file is pure: it never calls an adapter or performs an action. It knows
 * how to compare two `Snapshot`s to one `ExpectedEffect` and produce a
 * three-way verdict. `verify-gate.ts` enforces that every action carries an
 * effect to compare against; `verify-act.ts` wires this to a live `TreeAdapter`
 * and a `perform` callback.
 */
import type { Snapshot, SnapshotElement } from './types.js';

/**
 * What an action targets or a check reads --- role, name and (optionally) the
 * ancestor path, matched as a FULL triple, never on name alone.
 *
 * Matching on name alone is precisely the bug the triage's `replay.py`
 * (`tools/computer-use-triage/replay.py:114`) was written to avoid: an app
 * with three buttons named "Edit" would let a name-only match silently resolve
 * to an arbitrary one. `path` is optional only because a caller may not know
 * it yet (e.g. describing "the confirm button, wherever it is") --- omitting it
 * does not skip the ambiguity check, it just widens what counts as a match,
 * and a widened match that resolves to more than one element is reported
 * exactly as any other ambiguity would be.
 */
export interface ElementSelector {
  role: string;
  /**
   * `null` is a real, matchable value here, not "absent" --- widened from
   * `string` for Stage 2 tier-2 addressing
   * (BAR-2026-09-22-computer-use-stage-2-act.md item c): the whole point of
   * tier 2 is addressing an element the platform exposes with NO accessible
   * name (Notes' note body, Finder's list-view switcher). `matchSelector`'s
   * `el.name !== selector.name` already compares correctly whether `name` is
   * a string or `null` --- this is a type widening, not a behaviour change,
   * and every existing caller passes a non-null string and is unaffected.
   */
  name: string | null;
  /** Ancestor chain, nearest last --- same shape as `SnapshotElement.path`. */
  path?: string[];
}

/**
 * The three shapes of declared effect named in architecture spec §5:
 * "dialog with title X is now present / absent", "field named Y now has
 * value Z", "element named W is now selected / disabled / gone". `gone` is
 * `absent`; `selected` / `disabled` are `state`.
 */
export type ExpectedEffect =
  | { kind: 'present'; selector: ElementSelector }
  | { kind: 'absent'; selector: ElementSelector }
  | { kind: 'value'; selector: ElementSelector; value: string }
  | { kind: 'state'; selector: ElementSelector; has?: string[]; lacks?: string[] };

export type VerifyVerdict = 'matched' | 'mismatched' | 'ambiguous';

export interface VerifyResult {
  verdict: VerifyVerdict;
  effect: ExpectedEffect;
  /**
   * EVERY element that matched the selector in the snapshot being checked,
   * never just the first. A caller that reads `matches[0]` and ignores this
   * array has reintroduced the exact bug `ambiguous` exists to prevent.
   */
  matches: SnapshotElement[];
  /** Human-readable, for logs and for the audit trail architecture spec §8 asks for. */
  reason: string;
}

/**
 * `ambiguous` is a distinct verdict from `mismatched` on purpose (bar item 4):
 * a caller must not be able to fold "cannot determine" into "it worked" by
 * accident. This is the single place that decision is made, so no downstream
 * code re-derives it differently.
 */
export function isSuccess(verdict: VerifyVerdict): boolean {
  return verdict === 'matched';
}

function pathsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

/**
 * All elements in `snapshot` matching `selector`, exact triple match. Returns
 * every match --- the caller decides what >1 means, this function never guesses.
 */
export function matchSelector(snapshot: Snapshot, selector: ElementSelector): SnapshotElement[] {
  return snapshot.elements.filter((el) => {
    if (el.role !== selector.role) return false;
    if (el.name !== selector.name) return false;
    if (selector.path !== undefined && !pathsEqual(el.path, selector.path)) return false;
    return true;
  });
}

/**
 * Compare a declared expected effect against the tree state after an action.
 * `before` is only used by callers that want it for logging/diagnosis; the
 * verdict itself is computed entirely from `after`, because the declaration is
 * a claim about the state that should now exist, not about the delta.
 */
export function verifyEffect(before: Snapshot, after: Snapshot, effect: ExpectedEffect): VerifyResult {
  switch (effect.kind) {
    case 'present': {
      const matches = matchSelector(after, effect.selector);
      if (matches.length === 1) {
        return { verdict: 'matched', effect, matches, reason: 'exactly one match found after the action' };
      }
      if (matches.length === 0) {
        return { verdict: 'mismatched', effect, matches, reason: 'expected element did not appear' };
      }
      return {
        verdict: 'ambiguous', effect, matches,
        reason: `${matches.length} elements match the selector; cannot determine which one is "the" element`,
      };
    }

    case 'absent': {
      const matches = matchSelector(after, effect.selector);
      if (matches.length === 0) {
        return { verdict: 'matched', effect, matches, reason: 'element is correctly gone' };
      }
      // >1 leftover match is still "not gone" --- there is no reading of the
      // declaration under which more copies of the target existing counts as
      // success, so this stays `mismatched` rather than `ambiguous`.
      return {
        verdict: 'mismatched', effect, matches,
        reason: `element still present (${matches.length} match(es)) --- the action may have no-opped`,
      };
    }

    case 'value': {
      const matches = matchSelector(after, effect.selector);
      if (matches.length === 0) {
        // Spec §5's own example of ambiguity: "element gone". A vanished field
        // cannot be read, so whether it holds the expected value is UNKNOWN,
        // not false. Conflating this with `mismatched` would let a flow read
        // "the field disappeared" as a definite failure when it might have
        // been consumed by, say, a dialog closing after a successful submit.
        return { verdict: 'ambiguous', effect, matches, reason: 'target element is gone; cannot determine whether its value changed' };
      }
      if (matches.length > 1) {
        return { verdict: 'ambiguous', effect, matches, reason: `${matches.length} elements match; cannot determine which one to read` };
      }
      const [el] = matches;
      // A redacted value (snapshot.ts / redact.ts) was never read into the
      // snapshot, so whether it equals the expectation is UNKNOWN --- not a
      // mismatch (which would invite a retry that re-types a secret), and
      // never a match. Checked before the comparison so a placeholder can
      // never "match" an expectation that happens to spell the placeholder.
      if (el.redacted?.value !== undefined) {
        return {
          verdict: 'ambiguous', effect, matches,
          reason: `value is redacted at capture (${el.redacted.value}); cannot determine whether it holds the expected value`,
        };
      }
      if (el.value === effect.value) {
        return { verdict: 'matched', effect, matches, reason: `value is "${effect.value}" as expected` };
      }
      return {
        verdict: 'mismatched', effect, matches,
        reason: `value is ${el.value === undefined ? '(none)' : `"${el.value}"`}, expected "${effect.value}"`,
      };
    }

    case 'state': {
      const matches = matchSelector(after, effect.selector);
      if (matches.length === 0) {
        return { verdict: 'ambiguous', effect, matches, reason: 'target element is gone; cannot determine its state' };
      }
      if (matches.length > 1) {
        return { verdict: 'ambiguous', effect, matches, reason: `${matches.length} elements match; cannot determine whose state to read` };
      }
      const [el] = matches;
      const has = effect.has ?? [];
      const lacks = effect.lacks ?? [];
      const missingHas = has.filter((s) => !el.state.includes(s));
      const presentLacks = lacks.filter((s) => el.state.includes(s));
      if (missingHas.length === 0 && presentLacks.length === 0) {
        return { verdict: 'matched', effect, matches, reason: `state is [${el.state.join(',')}] as expected` };
      }
      const problems = [
        ...missingHas.map((s) => `missing "${s}"`),
        ...presentLacks.map((s) => `unexpectedly has "${s}"`),
      ];
      return { verdict: 'mismatched', effect, matches, reason: `state [${el.state.join(',')}] ${problems.join(', ')}` };
    }
  }
}
