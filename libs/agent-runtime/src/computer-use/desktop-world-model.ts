/**
 * World model for desktop acts, predict-only (2026-11-10). Pure: no I/O, no clock.
 *
 * The vocabulary is `arc/world-model.ts`'s: a STATE is one screen, an EDGE is an observed effect
 * (state, action -> state), and a CONFLICT is an observation whose target differs from the existing edge's (the
 * observed edge replaces it and the conflict is counted). Nothing here, and nothing that calls it, decides anything:
 * no gate, approval, autonomy level, read-back verdict or ladder outcome reads a prediction.
 *
 * Keys are keyed hashes (`hash` is injected: HMAC-SHA256 with a server key in production), so a stored key cannot be
 * recomputed offline from a guessed screen, and no screen text, element name or typed value is ever stored.
 */
import type { Snapshot, SnapshotElement } from './types.js';
import type { ActionVerb } from './gate.js';

/** Keyed hash, injected. Production: HMAC-SHA256 hex with the audit signing key and a fixed label. */
export type DesktopKeyHash = (input: string) => string;

const STATE_LABEL = 'qvrone.desktop-world.state.v1';
const ACTION_LABEL = 'qvrone.desktop-world.action.v1';
const VALUE_LABEL = 'qvrone.desktop-world.value.v1';

/** Verbs whose action carries a value (the adapter types/selects it); the value enters a key only as its keyed hash. */
const VALUE_VERBS: ReadonlySet<string> = new Set(['type', 'select']);

/**
 * The screen's state key: every element of the (already redacted) snapshot as role, name, value and path, sorted, so
 * element order does not matter and a repeated element still counts. `ref` is per-snapshot and `state` flags (focus,
 * enabled) are left out by design (brief: role, name, value, path). The key is the keyed hash of that serialisation.
 */
export function desktopStateKey(snapshot: Pick<Snapshot, 'elements'>, hash: DesktopKeyHash): string {
  const rows = snapshot.elements.map((e) => JSON.stringify([e.role, e.name, e.value ?? null, e.path]));
  rows.sort();
  return hash(JSON.stringify([STATE_LABEL, rows]));
}

/**
 * The action key: verb + the resolved element's role, name and ONE-segment container (the nearest ancestor path
 * segment, the same one-segment form a desktop rule's `container` takes, desktop-rule-admission.ts), and for type /
 * select the keyed hash of the value. The whole tuple is hashed again, so the key holds no name either.
 */
export function desktopActionKey(
  args: { verb: ActionVerb | string; value?: string },
  resolvedElement: Pick<SnapshotElement, 'role' | 'name' | 'path'>,
  hash: DesktopKeyHash,
): string {
  const path = resolvedElement.path;
  const container = path.length > 0 ? path[path.length - 1] : null;
  const value = VALUE_VERBS.has(args.verb) ? hash(JSON.stringify([VALUE_LABEL, args.value ?? ''])) : null;
  return hash(JSON.stringify([ACTION_LABEL, args.verb, resolvedElement.role, resolvedElement.name ?? null, container, value]));
}

/** What a prediction turned out to be. `not_observed`: the act's outcome is unknown, so nothing was observed. */
export type DesktopPredictionOutcome = 'unknown' | 'matched' | 'mismatched' | 'not_observed';

export function comparePrediction(predicted: string | undefined, observed: string): 'unknown' | 'matched' | 'mismatched' {
  if (predicted === undefined) return 'unknown';
  return predicted === observed ? 'matched' : 'mismatched';
}

/** One question, workspace- and app-scoped: what state follows `fromState` under `actionKey`? */
export interface DesktopWorldModelQuery {
  workspaceId: string;
  app: string;
  fromState: string;
  actionKey: string;
}

/**
 * One prediction row, and (only when `outcome` is not `not_observed` and `observedState` is set) the observed edge.
 * A store writes the row always and upserts the edge exactly in that case.
 */
export interface DesktopWorldModelObservation extends DesktopWorldModelQuery {
  predictedState?: string;
  observedState?: string;
  outcome: DesktopPredictionOutcome;
}

export interface DesktopWorldModelPort {
  /** The known target state, or undefined when the edge was never observed. */
  predict(query: DesktopWorldModelQuery): Promise<string | undefined>;
  /** Records the prediction row and, when observed, the edge. `conflict`: an existing edge had a different target. */
  observe(observation: DesktopWorldModelObservation): Promise<{ conflict: boolean }>;
}

/** Whether an observation carries an edge to record (the one rule every store applies). */
export function observedEdge(o: DesktopWorldModelObservation): { from: string; action: string; to: string } | null {
  if (o.outcome === 'not_observed' || typeof o.observedState !== 'string') return null;
  return { from: o.fromState, action: o.actionKey, to: o.observedState };
}

/** What the act's result carries: state keys only, never screen text. */
export type DesktopWorldModelResult =
  | {
    prediction: 'unknown' | 'matched' | 'mismatched';
    fromState: string;
    predictedState?: string;
    observedState: string;
    conflict: boolean;
  }
  | { prediction: 'not_observed'; fromState: string; predictedState?: string }
  | { prediction: 'error'; code: DesktopWorldModelErrorCode; fromState?: string };

export type DesktopWorldModelErrorCode =
  | 'WORLD_MODEL_KEY_FAILED'
  | 'WORLD_MODEL_PREDICT_FAILED'
  | 'WORLD_MODEL_OBSERVE_FAILED'
  | 'WORLD_MODEL_TIMEOUT'
  | 'WORLD_MODEL_NO_SNAPSHOT';
