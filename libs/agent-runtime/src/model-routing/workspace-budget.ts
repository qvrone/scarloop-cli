import type { ChatRequest } from '../providers/types.js';
import { logSafeError } from '../guard/log-safe.js';
import type { SqlClient, SqlPool } from '../memory/sql.js';
import { costMicros, isValidPrice, priceForModels, type ModelPriceTable } from './prices.js';
import type { RoutedCall, StepFacts, StepRouter } from './step-router.js';

/**
 * — per-workspace budget caps.
 *
 * Every model call in the agent loop goes through one seam, `StepRouter.chat` (agent.ts). This router wraps any other
 * router — the plain single-model one or the .5 orchestrator's — and before each call asks the store how much the
 * workspace has spent today and this month (UTC) against its caps. Over a cap, the call is refused before the
 * provider is reached. After a call, what it cost is added to the workspace's day.
 *
 * The check is BEFORE the call (BUILD-GUIDE day 19: "after is only a report").
 * It is a cap on starting new calls, not a meter that cuts one off: runs in the
 * same workspace that pass the check together can overshoot by one call each.
 *
 * Fails closed: a store that cannot answer in time refuses the call. A cost cap
 * the router cannot price refuses too, rather than reading the spend as free:
 * no price table, or a table with no valid price in it (`{}` would charge every
 * call 0).
 */

export const DEFAULT_BUDGET_CHECK_TIMEOUT_MS = 2_000;
export const DEFAULT_BUDGET_RECORD_TIMEOUT_MS = 2_000;
/** A calendar month has at most 31 UTC days, so at most 31 spend rows. */
const MAX_SPEND_ROWS = 31;

export interface WorkspaceBudget {
  dailyTokens: number | null;
  monthlyTokens: number | null;
  dailyCostMicros: number | null;
  monthlyCostMicros: number | null;
}

export interface SpendTotals {
  tokens: number;
  costMicros: number;
}

export interface WorkspaceSpend {
  day: SpendTotals;
  month: SpendTotals;
}

export interface BudgetCheck {
  /** Null when the workspace has no budget row: no cap at all. */
  budget: WorkspaceBudget | null;
  spend: WorkspaceSpend;
}

export interface WorkspaceBudgetStore {
  /** `day` and `monthStart` are UTC calendar dates, `YYYY-MM-DD`. */
  check(workspaceId: string, day: string, monthStart: string): Promise<BudgetCheck>;
  record(workspaceId: string, day: string, spend: SpendTotals): Promise<void>;
}

export type WorkspaceBudgetCode = 'BUDGET_EXCEEDED' | 'BUDGET_UNAVAILABLE' | 'BUDGET_UNPRICED';
export type BudgetWindow = 'day' | 'month';
export type WorkspaceBudgetDimension = 'tokens' | 'cost';

/**
 * `code` is `BUDGET_EXCEEDED` on purpose — the same code as the .5 per-run budget — so an entry point maps both to
 * one "handed to a person" reply. `scope: 'workspace'` tells them apart.
 */
export class WorkspaceBudgetError extends Error {
  readonly scope = 'workspace' as const;

  constructor(
    readonly code: WorkspaceBudgetCode,
    readonly workspaceId: string,
    readonly window: BudgetWindow | null = null,
    readonly dimension: WorkspaceBudgetDimension | null = null,
    readonly used: number | null = null,
    readonly cap: number | null = null,
  ) {
    // A fixed sentence: entry points show `message` to whoever is talking to the
    // agent, an anonymous widget visitor included. The id and the numbers stay
    // on the fields above, for logs and alerts.
    super(
      code === 'BUDGET_EXCEEDED'
        ? 'BUDGET_EXCEEDED: this workspace has reached its usage limit; no further model call starts.'
        : code === 'BUDGET_UNPRICED'
          ? 'BUDGET_UNPRICED: this workspace has a cost limit that cannot be counted yet; no model call starts.'
          : 'BUDGET_UNAVAILABLE: the workspace usage limit could not be checked; no model call starts.',
    );
    this.name = 'WorkspaceBudgetError';
  }
}

export type BudgetErrorPlace = 'check' | 'record' | 'price';

export interface WorkspaceBudgetRouterOptions {
  inner: StepRouter;
  store: WorkspaceBudgetStore;
  /** Null, or no valid price in it: token caps still hold; a workspace with a cost cap is refused BUDGET_UNPRICED. */
  prices: ModelPriceTable | null;
  now?: () => Date;
  checkTimeoutMs?: number;
  recordTimeoutMs?: number;
  /** Once per refused call. Wire to an alert. */
  onRefused?: (error: WorkspaceBudgetError) => void;
  onError?: (error: unknown, where: BudgetErrorPlace) => void;
}

/** UTC calendar day and the first day of its month, `YYYY-MM-DD`. Never a local wall clock. */
export function utcBudgetDays(at: Date): { day: string; monthStart: string } {
  const day = at.toISOString().slice(0, 10);
  return { day, monthStart: `${day.slice(0, 8)}01` };
}

/** The first cap the spend has reached, in the order day-tokens, day-cost, month-tokens, month-cost. */
export function exceededCap(
  budget: WorkspaceBudget,
  spend: WorkspaceSpend,
): { window: BudgetWindow; dimension: WorkspaceBudgetDimension; used: number; cap: number } | null {
  const caps: Array<[BudgetWindow, WorkspaceBudgetDimension, number, number | null]> = [
    ['day', 'tokens', spend.day.tokens, budget.dailyTokens],
    ['day', 'cost', spend.day.costMicros, budget.dailyCostMicros],
    ['month', 'tokens', spend.month.tokens, budget.monthlyTokens],
    ['month', 'cost', spend.month.costMicros, budget.monthlyCostMicros],
  ];
  for (const [window, dimension, used, cap] of caps) {
    if (cap !== null && used >= cap) return { window, dimension, used, cap };
  }
  return null;
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class WorkspaceBudgetRouter implements StepRouter {
  private readonly now: () => Date;

  private readonly onError: (error: unknown, where: BudgetErrorPlace) => void;

  /** Model ids already reported as unpriced, so a missing price is said once, not per call. */
  private readonly reportedUnpriced = new Set<string>();

  /** The table holds at least one valid price. Without one, every call would cost 0. */
  private readonly priced: boolean;

  constructor(private readonly options: WorkspaceBudgetRouterOptions) {
    this.now = options.now ?? (() => new Date());
    this.priced = options.prices !== null && Object.values(options.prices.prices).some(isValidPrice);
    this.onError = options.onError ?? ((error, where) => console.warn(`[workspace-budget] ${where} failed:`, logSafeError(error)));
  }

  async chat(facts: StepFacts, request: ChatRequest): Promise<RoutedCall> {
    const { workspaceId } = facts;
    if (!workspaceId) throw new WorkspaceBudgetError('BUDGET_UNAVAILABLE', '(none)');

    const { day, monthStart } = utcBudgetDays(this.now());
    let checked: BudgetCheck;
    try {
      checked = await withTimeout(
        this.options.store.check(workspaceId, day, monthStart),
        this.options.checkTimeoutMs ?? DEFAULT_BUDGET_CHECK_TIMEOUT_MS,
        'budget check',
      );
    } catch (error) {
      this.contained(error, 'check');
      throw this.refuse(new WorkspaceBudgetError('BUDGET_UNAVAILABLE', workspaceId));
    }

    const { budget, spend } = checked;
    if (budget) {
      if (!this.priced && (budget.dailyCostMicros !== null || budget.monthlyCostMicros !== null)) {
        throw this.refuse(new WorkspaceBudgetError('BUDGET_UNPRICED', workspaceId));
      }
      const over = exceededCap(budget, spend);
      if (over) throw this.refuse(new WorkspaceBudgetError('BUDGET_EXCEEDED', workspaceId, over.window, over.dimension, over.used, over.cap));
    }

    const routed = await this.options.inner.chat(facts, request);

    const tokens = routed.usage.totalTokens;
    if (tokens > 0) {
      const spent = { tokens, costMicros: this.cost(routed) };
      try {
        await withTimeout(
          this.options.store.record(workspaceId, utcBudgetDays(this.now()).day, spent),
          this.options.recordTimeoutMs ?? DEFAULT_BUDGET_RECORD_TIMEOUT_MS,
          'budget record',
        );
      } catch (error) {
        // The call already happened and its answer is good; failing the turn
        // over bookkeeping trades a large harm for a small one. Reported, and
        // the spend is under-counted by this one call.
        this.contained(error, 'record');
      }
    }
    return routed;
  }

  private cost(routed: RoutedCall): number {
    const table = this.options.prices;
    if (!table) return 0;
    const { price, unknown } = priceForModels(table, [...routed.attemptedModelIds, routed.modelId]);
    for (const id of unknown) {
      if (this.reportedUnpriced.has(id)) continue;
      this.reportedUnpriced.add(id);
      this.contained(new Error(`model ${id} has no price in table ${table.version}; charged at the table's highest price`), 'price');
    }
    return costMicros(routed.usage, price);
  }

  private refuse(error: WorkspaceBudgetError): WorkspaceBudgetError {
    try {
      this.options.onRefused?.(error);
    } catch {
      // A refusal is reported by the throw itself; a broken listener must not change it.
    }
    return error;
  }

  private contained(error: unknown, where: BudgetErrorPlace): void {
    try {
      this.onError(error, where);
    } catch {
      // Nowhere further to send it.
    }
  }
}

/** Process-local store for tests and single-process tools. */
export class InMemoryWorkspaceBudgetStore implements WorkspaceBudgetStore {
  private readonly budgets = new Map<string, WorkspaceBudget>();

  private readonly spend = new Map<string, Map<string, SpendTotals>>();

  setBudget(workspaceId: string, budget: Partial<WorkspaceBudget>): void {
    this.budgets.set(workspaceId, { dailyTokens: null, monthlyTokens: null, dailyCostMicros: null, monthlyCostMicros: null, ...budget });
  }

  async check(workspaceId: string, day: string, monthStart: string): Promise<BudgetCheck> {
    const budget = this.budgets.get(workspaceId) ?? null;
    const spend: WorkspaceSpend = { day: { tokens: 0, costMicros: 0 }, month: { tokens: 0, costMicros: 0 } };
    if (!budget) return { budget, spend };
    for (const [d, totals] of this.spend.get(workspaceId) ?? []) {
      if (d < monthStart || d > day) continue;
      spend.month.tokens += totals.tokens;
      spend.month.costMicros += totals.costMicros;
      if (d === day) spend.day = { ...totals };
    }
    return { budget: { ...budget }, spend };
  }

  async record(workspaceId: string, day: string, spent: SpendTotals): Promise<void> {
    const days = this.spend.get(workspaceId) ?? new Map<string, SpendTotals>();
    const prev = days.get(day) ?? { tokens: 0, costMicros: 0 };
    days.set(day, { tokens: prev.tokens + spent.tokens, costMicros: prev.costMicros + spent.costMicros });
    this.spend.set(workspaceId, days);
  }
}

const toNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/**
 * Migration 280's tables, read and written as `scarloop_app` under the
 * canonical RLS policy: every method runs in its own transaction with a
 * transaction-local `app.workspace_id`.
 */
export class PostgresWorkspaceBudgetStore implements WorkspaceBudgetStore {
  constructor(private readonly pool: SqlPool) {}

  async check(workspaceId: string, day: string, monthStart: string): Promise<BudgetCheck> {
    return this.inWorkspace(workspaceId, async (client) => {
      const spend: WorkspaceSpend = { day: { tokens: 0, costMicros: 0 }, month: { tokens: 0, costMicros: 0 } };
      const { rows: budgets } = await client.query<Record<string, unknown>>(
        `SELECT daily_tokens, monthly_tokens, daily_cost_micros, monthly_cost_micros
           FROM workspace_budgets
          WHERE workspace_id = $1::uuid
          LIMIT 1`,
        [workspaceId],
      );
      const row = budgets[0];
      if (!row) return { budget: null, spend };
      const { rows } = await client.query<{ day: string; tokens: string; cost_micros: string }>(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, tokens::text AS tokens, cost_micros::text AS cost_micros
           FROM workspace_spend_daily
          WHERE workspace_id = $1::uuid AND day >= $3::date AND day <= $2::date
          ORDER BY day
          LIMIT ${MAX_SPEND_ROWS}`,
        [workspaceId, day, monthStart],
      );
      for (const r of rows) {
        const totals = { tokens: Number(r.tokens), costMicros: Number(r.cost_micros) };
        spend.month.tokens += totals.tokens;
        spend.month.costMicros += totals.costMicros;
        if (r.day === day) spend.day = totals;
      }
      return {
        budget: {
          dailyTokens: toNumber(row.daily_tokens),
          monthlyTokens: toNumber(row.monthly_tokens),
          dailyCostMicros: toNumber(row.daily_cost_micros),
          monthlyCostMicros: toNumber(row.monthly_cost_micros),
        },
        spend,
      };
    });
  }

  async record(workspaceId: string, day: string, spent: SpendTotals): Promise<void> {
    await this.inWorkspace(workspaceId, (client) => client.query(
      `INSERT INTO workspace_spend_daily (workspace_id, day, tokens, cost_micros, calls)
       VALUES ($1::uuid, $2::date, $3, $4, 1)
       ON CONFLICT (workspace_id, day) DO UPDATE
          SET tokens = workspace_spend_daily.tokens + EXCLUDED.tokens,
              cost_micros = workspace_spend_daily.cost_micros + EXCLUDED.cost_micros,
              calls = workspace_spend_daily.calls + 1,
              updated_at = now()`,
      [workspaceId, day, spent.tokens, spent.costMicros],
    ));
  }

  private async inWorkspace<T>(workspaceId: string, fn: (client: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Third arg true = transaction-local. Never pass false.
      await client.query(`SELECT set_config('app.workspace_id', $1, true)`, [workspaceId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* the original error matters more */ }
      throw error;
    } finally {
      client.release();
    }
  }
}
