/**
 * The source class of every relation the Project Reasoner's program observes, and the per-tuple classes of the
 * project facts that carry origins. Knowledge rows are quoted from a source; `lint` and the safety layer's `off` and
 * `denied` are set by code; `has`, `lacks` and `proj_kind` are stated by the model or by the person (floor model,
 * ceiling said); `skip_phase` is always the person's; `done` is the runner's record (floor said, ceiling seen).
 */
import { tupleKey, type ObservedClasses, type SourceClass, type TupleOverrides } from '../logic/datalog.js';
import type { FactSource, ProjectFacts } from './schema.js';

export const PROJECT_CLASSES: ObservedClasses = Object.freeze({
  lint: 'seen',
  phase_of: 'quoted', dep: 'quoted', needs: 'quoted', needs_when: 'quoted', makes: 'quoted', phase_when: 'quoted',
  check: 'quoted', check_when: 'quoted', external: 'quoted', fact_key: 'quoted', open_end: 'quoted',
  proj_kind: { floor: 'model', ceiling: 'said' },
  has: { floor: 'model', ceiling: 'said' },
  lacks: { floor: 'model', ceiling: 'said' },
  skip_phase: 'said',
  done: { floor: 'said', ceiling: 'seen' },
  off: 'seen',
  denied: 'seen',
});

const saidByPerson = (m: Readonly<Record<string, FactSource>>): Record<string, SourceClass> =>
  Object.fromEntries(Object.entries(m).filter(([, s]) => s === 'person').map(([f]) => [tupleKey([f]), 'said' as const]));

/** The per-tuple classes: a fact the person stated is `said`; the rest stay at the floor (`model`). No origins: none. */
export function overridesOf(facts: ProjectFacts): TupleOverrides {
  const o = facts.origins;
  if (o === undefined) return {};
  return { has: saidByPerson(o.has), lacks: saidByPerson(o.lacks), proj_kind: saidByPerson(o.kinds) };
}

/** The class of one proof leaf. Without origin tracking a stated fact is `said` (nothing is marked as the model's). */
export function classOfLeaf(facts: ProjectFacts, pred: string, args: ReadonlyArray<string | number | null>): SourceClass {
  if (pred === 'has' || pred === 'lacks' || pred === 'proj_kind') {
    const o = facts.origins;
    if (o === undefined) return 'said';
    const byFact = pred === 'has' ? o.has : pred === 'lacks' ? o.lacks : o.kinds;
    const k = String(args[0]);
    return Object.prototype.hasOwnProperty.call(byFact, k) && byFact[k] === 'person' ? 'said' : 'model';
  }
  const c = Object.prototype.hasOwnProperty.call(PROJECT_CLASSES, pred) ? PROJECT_CLASSES[pred] : undefined;
  if (c === undefined) throw new Error(`no source class declared for relation "${pred}"`);
  return typeof c === 'string' ? c : c.floor;
}
