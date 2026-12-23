// spike: recursive gate questions answered by a Datalog program in Rust (crates/scarloop-logic), each answer with the
// proof that makes it true.
//
// ZEN decision tables stay the deciding layer for flat rules. This module only answers questions a table
// cannot express (a chain of roles, a chain of dependencies, a chain of derivations from what the owner named),
// and returns the edges of the shortest proof so the caller can write them into the signed audit row.
//
// Fail closed: if the addon cannot be loaded or the input is too large, the answer is `unknown`, which a gate must
// treat as "ask a person", never as "allowed".

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LogicEdge {
  from: string;
  to: string;
  label: string;
}

export interface LogicQuery {
  edges: LogicEdge[];
  from: string[];
  goals: string[];
}

export type LogicAnswer =
  | { goal: string; holds: true; from: string; proof: LogicEdge[] }
  | { goal: string; holds: false; from: null; proof: [] };

export type LogicResult =
  | { status: 'answered'; answers: LogicAnswer[]; facts: number; engine: 'rust-datalog' }
  | { status: 'unknown'; reason: 'addon_not_found' | 'addon_load_failed' | 'too_large' | 'bad_input'; detail: string };

type AddonFn = (json: string) => string;
const here = dirname(fileURLToPath(import.meta.url));
let cached: { fn: AddonFn } | { error: LogicResult & { status: 'unknown' } } | null = null;

function addonPath(env: Record<string, string | undefined>): string | null {
  if (env.SCARLOOP_LOGIC_ADDON) return env.SCARLOOP_LOGIC_ADDON;
  for (let dir = here, i = 0; i < 8; i++, dir = dirname(dir)) {
    const file = join(dir, 'crates', 'scarloop-logic', `scarloop-logic.${process.platform}-${process.arch}.node`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Test hook. */
export function resetLogicAddon(): void {
  cached = null;
}

function load(env: Record<string, string | undefined>): { fn: AddonFn } | { error: LogicResult & { status: 'unknown' } } {
  if (cached) return cached;
  const path = addonPath(env);
  if (!path || !existsSync(path)) {
    cached = { error: { status: 'unknown', reason: 'addon_not_found', detail: 'build it with node crates/scarloop-logic/build-addon.cjs' } };
    return cached;
  }
  try {
    const mod = createRequire(import.meta.url)(path) as { logicAnswer?: unknown };
    if (typeof mod.logicAnswer !== 'function') throw new Error('logicAnswer missing');
    cached = { fn: mod.logicAnswer as AddonFn };
  } catch (e) {
    cached = { error: { status: 'unknown', reason: 'addon_load_failed', detail: String((e as Error).message) } };
  }
  return cached;
}

/** Answer reachability goals with proofs. Never throws; `unknown` means "ask a person". */
export function answerLogic(query: LogicQuery, env: Record<string, string | undefined> = process.env): LogicResult {
  const addon = load(env);
  if ('error' in addon) return addon.error;
  try {
    const out = JSON.parse(addon.fn(JSON.stringify(query))) as { answers: LogicAnswer[]; facts: number };
    return { status: 'answered', answers: out.answers, facts: out.facts, engine: 'rust-datalog' };
  } catch (e) {
    const msg = String((e as Error).message);
    return { status: 'unknown', reason: msg.includes('TOO_LARGE') ? 'too_large' : 'bad_input', detail: msg };
  }
}

// ── The three gate questions ────────────────────────────────────────────────────────────────────────────

/** Can `person` hold `permission` through any chain of memberships, role inheritance and grants? */
export function canAct(
  person: string,
  permission: string,
  facts: { members: [person: string, role: string][]; inherits: [role: string, parent: string][]; grants: [role: string, permission: string][] },
): LogicResult {
  return answerLogic({
    edges: [
      ...facts.members.map(([p, r]) => ({ from: `person:${p}`, to: `role:${r}`, label: 'member' })),
      ...facts.inherits.map(([r, parent]) => ({ from: `role:${r}`, to: `role:${parent}`, label: 'inherits' })),
      ...facts.grants.map(([r, perm]) => ({ from: `role:${r}`, to: `perm:${perm}`, label: 'grants' })),
    ],
    from: [`person:${person}`],
    goals: [`perm:${permission}`],
  });
}

/** Which failed steps block `step`, through any chain of dependencies? Answers per failed step. */
export function blockedBy(step: string, facts: { depends: [step: string, on: string][]; failed: string[] }): LogicResult {
  return answerLogic({
    edges: facts.depends.map(([s, on]) => ({ from: `step:${s}`, to: `step:${on}`, label: 'depends' })),
    from: [`step:${step}`],
    goals: facts.failed.map((f) => `step:${f}`),
  });
}

/** Was `target` named by the owner, directly or through values derived from what the owner named? */
export function ownerNamed(target: string, facts: { ownerNamed: string[]; derived: [from: string, to: string, how: string][] }): LogicResult {
  return answerLogic({
    edges: facts.derived.map(([from, to, how]) => ({ from, to, label: how })),
    from: facts.ownerNamed,
    goals: [target],
  });
}

// ── Reference (tests and benchmarks only): plain BFS, same answers, same shortest proof length ────────────

export function referenceReach(query: LogicQuery): { goal: string; holds: boolean; hops: number | null }[] {
  const out = new Map<string, LogicEdge[]>();
  for (const e of query.edges) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
  const dist = new Map<string, number>();
  const queue: string[] = [];
  for (const s of query.from) if (!dist.has(s)) { dist.set(s, 0); queue.push(s); }
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]!;
    for (const e of out.get(node) ?? []) if (!dist.has(e.to)) { dist.set(e.to, dist.get(node)! + 1); queue.push(e.to); }
  }
  return query.goals.map((goal) => ({ goal, holds: dist.has(goal), hops: dist.get(goal) ?? null }));
}
