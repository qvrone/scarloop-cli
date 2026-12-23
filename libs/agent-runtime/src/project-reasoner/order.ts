/**
 * The total plan order. The Datalog program derives the partial order `before`; the printed order is a TOTAL order
 * made here by Kahn's algorithm: repeatedly take, among phases with no unplaced predecessor, the one with the
 * smallest `(Pos, kindRank, id)`. The result is deterministic, independent of the order the model listed the kinds,
 * and consistent with `before` (checked by `t.b2.total_order` and the independent evaluator).
 */
export interface OrderKey { pos: number; kindRank: number; id: string }

export type OrderCompare = (a: OrderKey, b: OrderKey) => number;
/** The shipped tie-break: position, then kind rank, then id. */
export const byPosRankId: OrderCompare = (a, b) => a.pos - b.pos || a.kindRank - b.kindRank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface TotalOrder { order: string[]; unplaced: string[] }

/**
 * `edges` are `[P, Q]`: P cannot start before Q is done. `keyOf` gives a phase's tie-break key. A phase left over
 * (a cycle) is returned in `unplaced`, never silently dropped.
 */
export function totalOrder(active: readonly string[], edges: ReadonlyArray<readonly [string, string]>, keyOf: (p: string) => OrderKey, compare: OrderCompare = byPosRankId): TotalOrder {
  const preds = new Map<string, Set<string>>(active.map((p) => [p, new Set<string>()]));
  for (const [p, q] of edges) if (preds.has(p) && preds.has(q)) preds.get(p)!.add(q);
  const placed = new Set<string>();
  const order: string[] = [];
  let left = [...active];
  while (left.length) {
    const ready = left.filter((p) => [...preds.get(p)!].every((q) => placed.has(q)));
    if (!ready.length) break;
    ready.sort((a, b) => compare(keyOf(a), keyOf(b)));
    const next = ready[0]!;
    order.push(next);
    placed.add(next);
    left = left.filter((p) => p !== next);
  }
  return { order, unplaced: left };
}
