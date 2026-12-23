/**
 * The run ledger: pass 0 is STATELESS, so it derives what is stale and what reopens from the ledger the host keeps,
 * and the host must move that ledger by three explicit transitions or a repair deadlocks or resurrects a stale step:
 * (a) COMMIT, only on a `go` verdict: for every `reopen(P)` retract `done(P)`; for every `stale(F)` retract
 * `has_obs(F)` AND
 *       the stated `has(F)`. Without it, clearing `failed_check` makes a stale product look fresh and the runner skips the step
 *       that must re-run on a changed cause. On any other verdict the host stops and retracts NOTHING: committing first erased
 *       `p0.r6.escalate` (it needs `done(P)`), so a step at its cap was started a third time.
 *   (b) CLEAR: `failed_check(C)` is NOT cleared when the step that owns C has not re-run (C usually belongs to a LATER step than
 *       the one it blames). The first time the host sees C failed it records `owner[C]` = the steps `pending` for C ALONE; when
 *       every step in `owner[C]` has completed a fresh run, C is cleared, BEFORE the next derivation. An empty `owner[C]` is
 *       never cleared by an unrelated step finishing.
 *   (c) RESET: when a step completes, `attempts` of every step that needs (through `needs` or `needs_when`) a fact it makes, or
 *       that has a `dep` on it, goes back to 0 (they now run against a new premise); otherwise a ladder climb leaves the step
 *       below it exhausted at once.
 * Termination: every step has a `retry_cap` of 1 to 3, and a global cap on reopen rounds per run (default 6, a host number: the 7th
 * round is refused and nothing is committed) turns the verdict into `escalate` (`host.cap`). A refusal by the safety layer is `denied(P)`, not `failed_check`: it halts P and
 * its dependants and asks you once; it never reopens a step.
 */
import { allRows } from './knowledge.js';
import { deriveProcedure, procFacts, type ProcDerivation, type ProcFacts } from './derive.js';
import type { KnowledgeSet } from './schema.js';

export const DEFAULT_MAX_REOPENS = 6;

export type Turn =
  | { stop: string; why: string; derivation: ProcDerivation }
  | { stop?: undefined; startable: string[]; derivation: ProcDerivation };

export interface LedgerInit {
  done?: string[];
  obs?: string[];
  failed?: string[];
  attempts?: Record<string, number>;
  maxReopens?: number;
  /** The runner's resume (what `snapshot()` wrote): the stated facts, the owner sets, the reopen count, the steps started, the denied steps. */
  has?: string[];
  owner?: Record<string, string[]>;
  reopens?: number;
  started?: string[];
  denied?: string[];
}

export interface LedgerSnapshot {
  done: string[]; obs: string[]; has: string[]; failed: string[]; attempts: Record<string, number>;
  owner: Record<string, string[]>; reopens: number; started: string[]; denied: string[]; maxReopens: number;
}

export class RunLedger {
  readonly done: Set<string>;
  /** `has_obs`: observed by code, or made by a step whose check was proven. The ledger's single set, so COMMIT can retract it. */
  readonly obs: Set<string>;
  /** The stated `has` facts (yours or the AI's). */
  readonly has: Set<string>;
  readonly failed: Set<string>;
  readonly attempts: Record<string, number>;
  readonly owner: Record<string, Set<string>> = {};
  readonly started: string[] = [];
  /** `denied(P)`: the safety layer refused a call of P. It halts P and its dependants and asks you once; it never reopens a step. */
  readonly denied: Set<string>;
  reopens = 0;
  private readonly maxReopens: number;
  private readonly rows: ReturnType<typeof allRows>;

  constructor(private readonly ks: KnowledgeSet, private readonly base: ProcFacts, init: LedgerInit = {}) {
    this.done = new Set(init.done ?? base.done);
    this.obs = new Set([...(init.obs ?? []), ...base.has_obs]);
    this.has = new Set(init.has ?? base.has);
    this.denied = new Set(init.denied ?? base.denied);
    for (const [c, ps] of Object.entries(init.owner ?? {})) this.owner[c] = new Set(ps);
    this.started.push(...(init.started ?? []));
    this.reopens = init.reopens ?? 0;
    this.failed = new Set(init.failed ?? base.failed_check);
    this.attempts = { ...base.attempts, ...(init.attempts ?? {}) };
    this.maxReopens = init.maxReopens ?? DEFAULT_MAX_REOPENS;
    this.rows = allRows(ks);
  }

  private makesOf = (p: string): string[] => this.rows.filter((r) => r.rel === 'makes' && String(r.args[0]) === p).map((r) => String(r.args[1]));
  private checkOwner = (c: string): string => String(this.rows.find((r) => r.rel === 'check' && String(r.args[1]) === c)?.args[0] ?? '');
  private phases = (): string[] => this.rows.filter((r) => r.rel === 'phase_of').map((r) => String(r.args[0]));
  /** Steps strictly downstream of `step`: they need (needs, needs_when) a fact it makes, or depend on it (dep). */
  private downstream = (step: string): string[] => {
    const made = this.makesOf(step);
    return this.phases().filter((q) => q !== step && this.rows.some((r) => ((r.rel === 'needs' || r.rel === 'needs_when') && String(r.args[0]) === q && made.includes(String(r.args[1]))) || (r.rel === 'dep' && String(r.args[0]) === q && String(r.args[1]) === step)));
  };

  /** The facts pass 0 sees now. `failed` overrides the failed set (used to find which steps are pending for one check ALONE). */
  facts(failed: readonly string[] = [...this.failed]): ProcFacts {
    return procFacts({
      ...this.base, has: [...this.has], has_obs: [...this.obs], done: [...this.done], failed_check: [...failed],
      attempts: { ...this.attempts }, denied: [...this.denied],
    });
  }
  derive(failed?: readonly string[]): Promise<ProcDerivation> { return deriveProcedure(this.ks, this.facts(failed)); }

  /** One turn before a step starts: read the verdict, record owners, COMMIT, re-derive. Returns what may start, or why the run stops. */
  async turn(): Promise<Turn> {
    const r = await this.derive();
    if (r.rule0 !== 'p0.r8.go') return { stop: r.verdict0, why: `${r.rule0}${r.p0('escalate').length ? ` ${r.p0('escalate').map((t) => String(t[0])).join(',')}` : ''}`, derivation: r };
    // owner[C]: the steps pending for C ALONE (blamed, or reopened as a root), recorded the first time C is seen
    for (const c of this.failed) if (!this.owner[c]) { const only = await this.derive([c]); this.owner[c] = new Set(only.p0('pending').map((t) => String(t[0]))); }
    // the global cap: one REOPEN is one repair round (a commit that retracts at least one done step); the cap+1st is refused, nothing is committed
    const toReopen = r.p0('reopen').filter((t) => this.done.has(String(t[0])));
    if (toReopen.length > 0 && this.reopens >= this.maxReopens) return { stop: 'escalate', why: `host.cap (${this.reopens} reopens, the cap is ${this.maxReopens})`, derivation: r };
    // (a) COMMIT the invalidation to the ledger (only on a go verdict)
    for (const t of r.p0('reopen')) this.done.delete(String(t[0]));
    for (const t of r.p0('stale')) { this.obs.delete(String(t[0])); this.has.delete(String(t[0])); }
    if (toReopen.length > 0) this.reopens += 1;
    const r2 = await this.derive();
    if (r2.rule0 !== 'p0.r8.go') return { stop: r2.verdict0, why: r2.rule0, derivation: r2 };
    // `needs_input` stops before a mission. The card shows the plan, but nothing starts while an ASK, a missing
    // prerequisite or a refusal is open (this is also why `startable` may list a step whose prerequisite is only
    // `maybe_supplied`: the verdict is not plan_ready, so the host starts nothing).
    if (r2.p1 && r2.p1.verdict !== 'plan_ready') return { stop: r2.p1.verdict, why: r2.p1.rule, derivation: r2 };
    const startable = r2.p1?.startable ?? [];
    if (!startable.length) return { stop: 'none', why: `nothing startable (${r2.rule})`, derivation: r2 };
    const order = r2.p1?.order ?? [];
    return { startable: [...startable].sort((a, b) => order.indexOf(a) - order.indexOf(b)), derivation: r2 };
  }

  /** Everything the ledger holds, as plain data (the runner writes it after every step so a stopped run can resume). */
  snapshot(): LedgerSnapshot {
    return {
      done: [...this.done], obs: [...this.obs], has: [...this.has], failed: [...this.failed], attempts: { ...this.attempts },
      owner: Object.fromEntries(Object.entries(this.owner).map(([c, ps]) => [c, [...ps]])), reopens: this.reopens, started: [...this.started],
      denied: [...this.denied], maxReopens: this.maxReopens,
    };
  }

  /** The safety layer refused a call of this step: it is not a failed check (it never reopens anything); the step is halted until the person decides. */
  deny(step: string): void { this.denied.add(step); }
  /** The person decided to try the step again: the denial is lifted (the gate will decide the new calls itself). */
  undeny(step: string): void { this.denied.delete(step); }

  /** A harness fault (no result came back) is not the model's failure: the attempt that was counted at `begin` is given back. */
  abort(step: string): void {
    this.attempts[step] = Math.max(0, (this.attempts[step] ?? 0) - 1);
    const i = this.started.lastIndexOf(step);
    if (i >= 0) this.started.splice(i, 1);
  }

  /** The runner starts a step: the host counts the attempt (Datalog does not count). */
  begin(step: string): void {
    this.attempts[step] = (this.attempts[step] ?? 0) + 1;
    this.started.push(step);
  }

  /**
   * The runner finished the step. `failCheck` names a check that was evaluated and not proven. A step whose OWN check fails is
   * never marked done; a step that ran and failed a LATER step's check (the check blames it) is done.
   */
  end(step: string, failCheck?: string): void {
    if (failCheck) {
      this.failed.add(failCheck);
      if (this.checkOwner(failCheck) !== step) { this.done.add(step); for (const m of this.makesOf(step)) this.obs.add(m); }
      return;
    }
    this.done.add(step);
    for (const m of this.makesOf(step)) this.obs.add(m);
    // (b) CLEAR a failed check when the last of its owners has completed a fresh run, before the next derivation
    for (const c of [...this.failed]) { if (this.owner[c]) { if (this.owner[c]!.delete(step) && this.owner[c]!.size === 0) { this.failed.delete(c); delete this.owner[c]; } } }
    // (c) RESET attempts of the steps strictly downstream of the one that just completed
    for (const q of this.downstream(step)) this.attempts[q] = 0;
  }
}

export interface ScriptStep { step: string; failCheck?: string }
export interface RunResult { started: string[]; stop: string; why: string; snaps: Array<{ step: string; failed: string[]; has: string[] }>; ledger: RunLedger }

/**
 * Drive a ledger with a script (what the runner will do in a later slice): at every turn start the scripted step if it is
 * startable, else stop with a mismatch. Used by the tests and by the zero-model bench; it never calls a model.
 */
export async function runScript(ks: KnowledgeSet, base: ProcFacts, init: LedgerInit, script: ScriptStep[], maxTurns = 14): Promise<RunResult> {
  const L = new RunLedger(ks, base, init);
  const started: string[] = [];
  const snaps: RunResult['snaps'] = [];
  const todo = [...script];
  let stop = 'turns'; let why = '';
  for (let turn = 0; turn < maxTurns; turn++) {
    const t = await L.turn();
    if (t.stop !== undefined) { stop = t.stop; why = t.why; break; }
    const sc = todo.shift();
    const step = sc && t.startable.includes(sc.step) ? sc.step : t.startable[0]!;
    if (sc && sc.step !== step) { stop = 'script_mismatch'; why = `scripted ${sc.step}, startable ${t.startable.join(',')}`; break; }
    L.begin(step);
    started.push(step);
    L.end(step, sc?.failCheck);
    snaps.push({ step, failed: [...L.failed], has: [...L.has] });
  }
  return { started, stop, why, snaps, ledger: L };
}
