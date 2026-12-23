/**
 * The turn path's writer into the run ledger.
 *
 * WHY THIS EXISTS
 *
 * A tested, proven, empty log is still empty.
 *
 * WHY IT NEVER THROWS, WHEN THE STORE DOES
 *
 * `PostgresLedgerStore.append` throws on purpose: a caller asking for a durable
 * fact must learn if it did not land. But the caller here is a live turn, often
 * a phone call. Failing a customer's call because a bookkeeping row could not be
 * written trades a large harm for a small one.
 *
 * So the policy lives here, not in the store: every failure is contained and
 * handed to `onError` with the event kind and run id attached. That is
 * deliberately NOT a silent swallow — the report names exactly which fact is
 * missing, so a gap is identifiable rather than merely invisible. The residual
 * risk is real and worth stating: a run whose `run.succeeded` was lost looks
 * stuck at `running`. A reconciliation pass that compares ledger heads against
 * `tool_call_audit` activity is the eventual answer; it does not exist yet.
 *
 * PROGRESS EVENTS (step.started / step.finished / tool_call.recorded)
 *
 * Written from the Agent's real provider and tool events so a run can be
 * followed while it works. They carry only what is safe to keep: a fixed step
 * label, the registered tool name and the gateway's outcome word. Never
 * arguments, results, errors or model text — `tool_call_audit` owns those, and
 * a second copy here would be the two-disagreeing-histories problem the ledger
 * exists to prevent. The audit row id is not in scope on this path (it is
 * produced inside `ToolGateway`), so `tool_call.recorded` carries no `auditId`
 * yet; the call id the model used is the only correlation key.
 *
 * They are written through a single ordered queue and never awaited by the
 * turn, so a slow ledger cannot slow a live call. `close()` drains the queue
 * before the terminal event, which keeps seq order (and a progress event never
 * lands after a terminal). A progress write that fails is reported once and
 * progress is then muted for the run — a dead store must not produce one
 * warning per event — while the terminal write is still attempted.
 *
 * TOOL INTENTS (HX-3)
 *
 * A call that can act is different. `toolCallIntended` writes
 * `run.tool_call.intended` on the same ordered queue and the caller WAITS for
 * it, because the point is that it is durable before the effect starts: a
 * process that dies inside the write leaves an intent with no
 * `tool_call.recorded`, not a silence. If it cannot be written the answer is
 * `unrecorded` and the caller must not dispatch: reporting and carrying on is
 * exactly the silent crash this exists to prevent. The state machine refuses an
 * intent once a Stop is written, so a refusal that turns out to be a Stop is
 * `cancelled` (not a fault), and no call starts after a recorded Stop. With the
 * ledger on, a run that is not recording (its `open()` failed or did not adopt
 * the run, or it is closed) answers `unrecorded` too: no intent, no call. A run
 * whose head already read `cancelling` or `cancelled` at `open()` is stopped.
 *
 * CANCELLATION ARRIVING FROM ANOTHER PROCESS
 *
 * A Stop is a `run.cancellation.requested` fact in this same ledger, and the
 * process that receives the HTTP request is not necessarily the one running the
 * turn. The ledger is therefore the durable signal: while the turn runs, this
 * recorder reads the scoped run head — at each checkpoint the Agent asks for
 * (before a provider call, before each tool) and on a bounded poll — and when
 * it reads `cancelling` (or `cancelled`) it calls `onCancelled`, which aborts
 * the run's effective signal. Nothing new is started after that; effects that
 * already ran stay recorded.
 *
 * The watch is bounded in every direction: each head read has its own timeout,
 * one failure is reported and `maxFailures` in a row stops the watch (reported
 * again, so "this run can no longer be stopped from another process" is
 * audible), it only lives between `startCancelWatch` and `stopCancelWatch` /
 * `close`, and its timers are unref'd and cleared on stop. A run that has
 * observed cancellation always finishes `cancelled`, exactly one terminal, and
 * a request already written by someone else is never written a second time.
 *
 * WHEN THE HEAD CANNOT BE READ
 *
 * Bookkeeping and control are different jobs. For a run an authenticated
 * operator started (`channel: 'operator'`, a user actor) the Stop button is
 * only as good as this read, so "could not read the head" cannot mean "nobody
 * asked": a checkpoint that gets no answer — the read failed, timed out, found
 * no run, found the run in a state a running turn cannot be in, or the watch
 * already gave up — answers `unavailable`, and the Agent starts no further
 * model call or tool. The run then ends `control_unavailable`: not `cancelled`
 * (nobody pressed Stop, and no request is written for it), not `completed`.
 * Effects that already ran stay recorded, and the outcome is reported through
 * `onError` once, at the decision. Every other channel (voice, widget, api,
 * workflow) and a run with `cancelWatch: false` keep the original policy: an
 * unreadable head is reported and the call carries on, because failing a
 * customer's phone call over a bookkeeping read trades a large harm for a small
 * one. A run whose `open()` never went live has no ledger control at all — that
 * is reported at `open()`, and its caller's own abort signal is the only Stop.
 */
import { logSafeError } from '../guard/log-safe.js';
import {
  buildRunClaimsBlock,
  gradeRunClaims,
  type CompletionVerdict,
  type RunClaimsBlock,
  type RunClaimsInput,
} from './claims.js';
import { ExecutionContextSchema, type ExecutionContext } from './context.js';
import type { LedgerEventKind } from './events.js';
import type { LedgerStore } from './store.js';
import { isTerminalRunStatus, type RunStatus } from './transitions.js';
import type { RunEndReason } from '../loop.js';
import {
  fallbackRecordForLedger, providerCallForLedger, type FallbackRecord, type ProviderCallRecord,
} from '../providers/errors.js';

/** Context handed to `onError` so a missing fact can be named, not just counted. */
export interface RunLedgerFailure {
  kind: LedgerEventKind;
  runId: string;
  workspaceId: string;
}

export interface RunLedgerOptions {
  /**
   * Off unless explicitly enabled.
   *
   * The flag lives with the caller rather than being read from the environment
   * here, matching `AgentMemoryWriteOptions`: the library stays testable and the
   * decision to persist is made in one visible place.
   */
  enabled: boolean;
  store: LedgerStore;
  /** Where a write failure goes. Defaults to console.warn. */
  onError?: (error: unknown, failure: RunLedgerFailure) => void;
  /** ISO instant with a zone. Injected so a test never asserts against real time. */
  now?: () => string;
  /** Event ids. Injected so event ordering in a test is readable. */
  newId?: () => string;
  /**
   * Reading a Stop that another process wrote. On by default when the ledger is
   * enabled; `false` turns off the poll and the checkpoints.
   */
  cancelWatch?: false | CancelWatchOptions;
}

export interface CancelWatchOptions {
  /** Gap between polls while a run works. */
  pollMs?: number;
  /** Each head read is abandoned after this long and counted as a failure. */
  headTimeoutMs?: number;
  /** Consecutive failed reads before the watch stops for good. */
  maxFailures?: number;
}

const DEFAULT_CANCEL_WATCH: Required<CancelWatchOptions> = {
  pollMs: 1000,
  headTimeoutMs: 2000,
  maxFailures: 3,
};

/** How a run may proceed at a dispatch point. */
export type CheckpointResult = 'clear' | 'cancelled' | 'unavailable';

/** What a run's terminal fact can say: the loop's reasons plus losing control of it. */
export type RecordedEndReason = RunEndReason | 'control_unavailable' | 'denial_limit';

/** The named rule a `denial_limit` run ended on, written into its terminal fact. Codes only. */
export interface RunStopFact {
  rule: string;
  toolName: string;
  codes: string[];
}

/**
 * The run's quality summary for its terminal event (GAP 5), given the end the
 * ledger actually recorded — which can differ from the one the loop reported
 * (a late Stop turns `completed` into `cancelled`). Counts and enums only; it is
 * written as `payload.quality` on whichever terminal fact is appended.
 */
export type TerminalQuality = (recordedEnd: RecordedEndReason | 'error') => Record<string, unknown>;

/** A call about to be dispatched to a handler that can act. References only, never arguments. */
export interface ToolIntent {
  /** A registered tool's name. */
  toolName: string;
  /** The model's call id; `tool_call.recorded` carries the same one. */
  callId: string;
  riskClass: string;
  /** The gateway's per-intent key (`intentKeyFor`), which the audit `started` row also stores. */
  intentKey?: string;
}

/**
 * May the call be dispatched?
 *
 *   recorded       yes: the intent is durable
 *   not_recording  only with the ledger off; with it on, the caller refuses anything but `recorded`
 *   cancelled      no: a Stop is recorded (also when `open()` read one)
 *   unrecorded     no: the intent could not be written, or this run is not recording (reported)
 */
export type IntentResult = 'recorded' | 'not_recording' | 'cancelled' | 'unrecorded';

type HeadRead =
  | { outcome: 'read'; status: RunStatus | null }
  | { outcome: 'unread'; stopped: boolean; error?: unknown };

/** Bound on any name a progress event carries. */
const MAX_NAME = 80;

/**
 * Bound on an intent key. A key is a join key: above this it is left out, never
 * cut, because a truncated key points at nothing. The backend's is 81 chars.
 */
const MAX_INTENT_KEY = 256;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultOnError(error: unknown, failure: RunLedgerFailure) {
  console.warn(
    `[RunLedgerRecorder] failed to record ${failure.kind} for run ${failure.runId} ` +
      `(workspace ${failure.workspaceId}):`,
    logSafeError(error),
  );
}

const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;

/**
 * The machine code of an error, when it has one that is safe to keep: an
 * upper-case `code` such as `BUDGET_EXCEEDED`. Never the message.
 */
export function ledgerErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && ERROR_CODE_RE.test(code) ? code : null;
}

/**
 * The configured reporter, for callers that must report a failure BEFORE a
 * recorder can be built — a run with no id or no origin never gets one, and
 * that silence is exactly what has to be audible.
 */
export function runLedgerErrorReporter(
  options: RunLedgerOptions,
): (error: unknown, failure: RunLedgerFailure) => void {
  return contained(options.onError ?? defaultOnError);
}

/** A reporter that throws must not take the run — or the recorder's own state — with it. */
function contained(
  report: (error: unknown, failure: RunLedgerFailure) => void,
): (error: unknown, failure: RunLedgerFailure) => void {
  return (error, failure) => {
    try {
      report(error, failure);
    } catch {
      // The report is the fallback of last resort; there is nowhere further to send it.
    }
  };
}

/**
 * One recorder per run. Not reusable: `open()` establishes whether this
 * recorder owns the run, and everything after is conditional on that.
 */
/** Which playbook a run used, by id and version, and the deterministic rule that chose it. */
export interface RunAdvisoryRecord {
  playbookId: string;
  playbookKey: string;
  playbookVersion: number;
  rule: string;
}

export class RunLedgerRecorder {
  private readonly onError: (error: unknown, failure: RunLedgerFailure) => void;

  private readonly now: () => string;

  private readonly newId: () => string;

  /** Set by `open()`. Nothing is written until it is true, and never after close. */
  private live = false;

  /**
   * True once `open()` brought this run to `running` itself: the ledger holds a
   * run of this id and this recorder owns its lifecycle. Only then may the run
   * id be stamped on audit records as the run a tool call belonged to.
   */
  get isLive(): boolean {
    return this.options.enabled && this.live;
  }

  private closed = false;

  /** Ordered tail of queued progress writes; `close()` drains it. */
  private tail: Promise<void> = Promise.resolve();

  /** Set after the first failed progress write; progress goes quiet, the terminal does not. */
  private progressMuted = false;

  /** How `close()` recorded the run, when it recorded a terminal fact for it. */
  recordedEnd: RecordedEndReason | null = null;

  /**
   * Set when `close('completed', …, claims)` was refused by the claims gate. The run was then recorded `run.failed`
   * (endReason `claims_unverified` or `claims_invalid`) and `recordedEnd` stays null: it did not end as asked.
   */
  refusedCompletion: Extract<CompletionVerdict, { outcome: 'refused' }> | null = null;

  /** The claims block every terminal carries (TL-3). Empty until `close()` is given claims. */
  private claimsBlock: RunClaimsBlock = buildRunClaimsBlock();
  /** Ids of the procedural rules this run loaded, written on its terminal. */
  private proceduralLoaded: string[] | null = null;

  /** The ledger said `cancelling` or `cancelled`. Never unset. */
  private cancelSeen = false;

  private onCancelled: (() => void) | null = null;

  private watchActive = false;

  private watchTimer: ReturnType<typeof setTimeout> | null = null;

  private watchFailures = 0;

  private watchGaveUp = false;

  /** A checkpoint denied dispatch; sticky, so a recovered store cannot revoke the denial. */
  private dispatchDenied = false;

  /** Aborts for head reads still in flight, so stopping the watch clears their timers. */
  private readonly pendingReads = new Set<() => void>();

  constructor(
    private readonly options: RunLedgerOptions,
    private readonly runId: string,
    private readonly context: ExecutionContext,
    /** The playbook this turn chose and the rule that chose it, recorded on `run.created`. */
    private readonly advisory?: RunAdvisoryRecord,
  ) {
    this.onError = contained(options.onError ?? defaultOnError);
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => crypto.randomUUID());
  }

  /**
   * Bring the run to `running`, creating it first if nobody else has.
   *
   * The two-step (`head()` then append) is not a lock. If another writer wins
   * the race, the append is refused by the state machine and reported — which
   * is the correct outcome, because two writers both believing they own a run's
   * lifecycle is the bug, not the append that revealed it.
   */
  async open(): Promise<void> {
    if (!this.options.enabled || this.closed) return;

    if (!UUID_RE.test(this.runId)) {
      // Not skipped quietly: a non-uuid run id means this turn will have no
      // timeline at all, and the caller should know why.
      this.onError(new Error(`run id ${this.runId} is not a uuid; nothing can be recorded`), {
        kind: 'run.created',
        runId: this.runId,
        workspaceId: this.context.workspaceId,
      });
      return;
    }

    const parsed = ExecutionContextSchema.safeParse(this.context);
    if (!parsed.success) {
      this.onError(parsed.error, {
        kind: 'run.created',
        runId: this.runId,
        workspaceId: this.context.workspaceId,
      });
      return;
    }

    const scope = { workspaceId: this.context.workspaceId };

    try {
      const head = await this.options.store.head(scope, this.runId);

      if (head === null) {
        const created = await this.write('run.created', { context: parsed.data, ...(this.advisory ? { advisory: { ...this.advisory } } : {}) });
        if (!created) return;
      } else if (head.status !== 'created') {
        // A Stop already recorded for this run stops this turn too: nothing new
        // may start on a run the ledger says is cancelling or cancelled.
        if (head.status === 'cancelling' || head.status === 'cancelled') this.cancelSeen = true;
        // Someone else is already driving this run. Adopting it would let two
        // writers disagree about its lifecycle.
        this.onError(
          new Error(`run ${this.runId} is already ${head.status}; this recorder will not adopt it`),
          { kind: 'run.started', runId: this.runId, workspaceId: this.context.workspaceId },
        );
        return;
      }

      this.live = await this.write('run.started', {});
    } catch (error) {
      this.onError(error, {
        kind: 'run.created',
        runId: this.runId,
        workspaceId: this.context.workspaceId,
      });
    }
  }

  /**
   * Which procedural rules (ids, never text) loaded into this run, so an owner reading the run can see a trigger
   * miss. Carried on the terminal fact.
   */
  memoryLoaded(proceduralIds: readonly string[]): void {
    this.proceduralLoaded = [...proceduralIds];
  }

  /** A provider step began. `label` is fixed text chosen by the runtime, never model output. */
  stepStarted(stepId: string, label: string): void {
    this.progress('run.step.started', { stepId, label });
  }

  /** A provider step ended normally. Not called for a step the run was stopped inside. */
  /** `model` (R1): which model served the step, under which routing rule, and its token use. */
  stepFinished(stepId: string, model?: Record<string, unknown>): void {
    this.progress('run.step.finished', { stepId, outcome: 'completed', ...(model ? { model } : {}) });
  }

  /**
   * A provider step failed after the retry ladder gave up. Carries the attempt count, the error kinds and why it
   * stopped, never the provider's message: a 400's detail can echo request text.
   */
  stepFailed(stepId: string, providerCall: ProviderCallRecord, fallback?: FallbackRecord): void {
    this.progress('run.step.finished', {
      stepId,
      outcome: 'failed',
      providerCall: providerCallForLedger(providerCall),
      ...(fallback ? { fallback: fallbackRecordForLedger(fallback) } : {}),
    });
  }

  /**
   * A tool call finished, by name and outcome only.
   *
   * `toolName` must already be a registered tool: a name the model made up is
   * model text, so the caller passes `null` and the event says nothing about it.
   */
  toolCall(call: {
    toolName: string | null; outcome: string; callId: string; code?: string;
    /** The registered tool's risk class (read, reversible_write, ...): a fixed word, never content. */
    riskClass?: string;
    /** The result screen flagged this result (or ran out of budget). Fixed rule ids and the mode, never content. */
    screen?: { suspected: boolean; rules: string[]; timedOut: boolean; mode: string };
  }): void {
    this.progress('run.tool_call.recorded', {
      ...(call.toolName ? { toolName: call.toolName.slice(0, MAX_NAME) } : {}),
      outcome: call.outcome.slice(0, MAX_NAME),
      callId: call.callId.slice(0, MAX_NAME),
      ...(call.toolName && call.riskClass && /^[a-z_]{1,40}$/.test(call.riskClass) ? { riskClass: call.riskClass } : {}),
      // Why the agent refused it without running it (`identical_repeat`). A fixed code, never text.
      ...(call.code ? { code: call.code.slice(0, MAX_NAME) } : {}),
      ...(call.screen
        ? {
            injectionSuspected: call.screen.suspected,
            screenRules: call.screen.rules.slice(0, 16).map((r) => r.slice(0, MAX_NAME)),
            screenMode: call.screen.mode.slice(0, MAX_NAME),
            ...(call.screen.timedOut ? { screenTimedOut: true } : {}),
          }
        : {}),
    });
  }

  /**
   * Before a call that can act: record that it is about to run, and wait.
   * Never throws. See TOOL INTENTS for what the caller does with each answer.
   */
  async toolCallIntended(intent: ToolIntent): Promise<IntentResult> {
    if (this.cancelSeen) return 'cancelled';
    if (!this.options.enabled) return 'not_recording';
    if (!this.live || this.closed) {
      // The ledger is on but this run is not recording: the call must not run
      // without its intent, and each refusal is named.
      this.onError(
        new Error(`run ${this.runId} is not recording (its timeline did not open, or is closed); ${intent.toolName} will not be dispatched without its intent`),
        { kind: 'run.tool_call.intended', runId: this.runId, workspaceId: this.context.workspaceId },
      );
      return 'unrecorded';
    }
    const payload: Record<string, unknown> = {
      toolName: intent.toolName.slice(0, MAX_NAME),
      callId: intent.callId.slice(0, MAX_NAME),
      riskClass: intent.riskClass.slice(0, MAX_NAME),
      ...(intent.intentKey && intent.intentKey.length <= MAX_INTENT_KEY ? { intentKey: intent.intentKey } : {}),
    };
    // On the progress queue, so it lands after the step that proposed the call
    // and before the call's own `tool_call.recorded`; a second writer would race
    // them for the same seq. A muted queue does not skip it: this is not progress.
    const write = this.tail.then(() => this.attempt('run.tool_call.intended', payload));
    this.tail = write.then(() => undefined, () => undefined);
    const failure = await write;
    if (failure === null) return 'recorded';
    // Refused because a Stop is recorded: the call must not start, and that is
    // not a fault. Not abortable by the watch, like the step-start case.
    const read = await this.readHead(false);
    if (read.outcome === 'read' && this.absorb(read)) return 'cancelled';
    this.onError(failure.error, {
      kind: 'run.tool_call.intended',
      runId: this.runId,
      workspaceId: this.context.workspaceId,
    });
    return 'unrecorded';
  }

  private progress(kind: LedgerEventKind, payload: Record<string, unknown>): void {
    if (!this.options.enabled || !this.live || this.closed || this.progressMuted) return;
    this.tail = this.tail.then(async () => {
      if (this.closed || this.progressMuted) return;
      // The state machine refuses new work once a Stop is written, so a step
      // that never started is not a fault to report.
      if (kind === 'run.step.started' && this.cancelSeen) return;
      const failure = await this.attempt(kind, payload);
      if (failure === null) return;
      if (kind === 'run.step.started') {
        // Not abortable by the watch: stopping the poll must not turn "the run was
        // stopped" into "the step failed" for a read that decides exactly that.
        const read = await this.readHead(false);
        if (read.outcome === 'read' && this.absorb(read)) return;
      }
      this.onError(failure.error, {
        kind,
        runId: this.runId,
        workspaceId: this.context.workspaceId,
      });
      this.progressMuted = true;
    });
  }

  private get watchConfig(): Required<CancelWatchOptions> | null {
    const option = this.options.cancelWatch;
    if (option === false) return null;
    return { ...DEFAULT_CANCEL_WATCH, ...(option ?? {}) };
  }

  /** Whether an unreadable head must stop this run: an authenticated operator's Stop depends on it. */
  private get failClosed(): boolean {
    return this.context.channel === 'operator' && this.context.actor.kind === 'user' && Boolean(this.context.actor.id);
  }

  /**
   * May the run start its next model call or tool?
   *
   *   clear        yes
   *   cancelled    no: the ledger says a Stop was requested (sticky)
   *   unavailable  no: the head could not be trusted and this run's Stop depends
   *                on it (see WHEN THE HEAD CANNOT BE READ). Sticky, and only
   *                ever returned for a fail-closed run.
   *
   * Reads the head now, bounded by the head timeout. Never throws. For a run that
   * is not fail-closed an unreadable head is reported through `onError` and
   * answers `clear`, as this recorder always has.
   */
  async checkpoint(): Promise<CheckpointResult> {
    if (this.cancelSeen) return 'cancelled';
    if (!this.options.enabled || !this.live || this.closed) return 'clear';
    if (!this.watchConfig) return 'clear';
    if (this.dispatchDenied) return 'unavailable';
    if (this.watchGaveUp) return this.failClosed ? this.deny('the cancellation watch gave up') : 'clear';

    const read = await this.readHead();
    if (this.absorb(read)) return 'cancelled';
    if (!this.failClosed) return 'clear';
    if (read.outcome === 'read' && (read.status === 'running' || read.status === 'awaiting_approval')) return 'clear';
    if (this.watchGaveUp) return this.deny('the cancellation watch gave up');
    if (read.outcome === 'unread') {
      return this.deny(read.stopped ? 'the head read was interrupted' : 'the head could not be read');
    }
    return this.deny(read.status ? `the ledger reads this run as ${read.status}` : 'the ledger has no such run');
  }

  private deny(reason: string): 'unavailable' {
    if (!this.dispatchDenied) {
      this.dispatchDenied = true;
      this.onError(
        new Error(
          `run control unavailable (${reason}); no further model call or tool will start. ` +
            'This is not a Stop and nothing was cancelled; actions already taken stay recorded.',
        ),
        { kind: 'run.failed', runId: this.runId, workspaceId: this.context.workspaceId },
      );
    }
    return 'unavailable';
  }

  /** True once the ledger has been read saying the run is cancelling or cancelled. */
  get cancellationObserved(): boolean {
    return this.cancelSeen;
  }

  /**
   * Poll the run head until `stopCancelWatch()`, `close()`, a terminal head or
   * the failure limit. `onCancelled` is called at most once.
   */
  startCancelWatch(onCancelled: () => void): void {
    if (!this.options.enabled || !this.live || this.closed || this.watchActive) return;
    if (!this.watchConfig || this.watchGaveUp) return;
    this.onCancelled = onCancelled;
    if (this.cancelSeen) {
      onCancelled();
      return;
    }
    this.watchActive = true;
    this.scheduleTick();
  }

  stopCancelWatch(): void {
    this.watchActive = false;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    for (const abort of [...this.pendingReads]) abort();
  }

  private scheduleTick(): void {
    const config = this.watchConfig;
    if (!this.watchActive || !config) return;
    const timer = setTimeout(() => {
      this.watchTimer = null;
      void this.tick();
    }, config.pollMs);
    timer.unref?.();
    this.watchTimer = timer;
  }

  private async tick(): Promise<void> {
    if (!this.watchActive) return;
    const read = await this.readHead();
    if (!this.watchActive) return;
    this.absorb(read);
    this.scheduleTick();
  }

  /** One head read that cannot outlive its timeout or the watch. Never throws. */
  private readHead(abortable = true): Promise<HeadRead> {
    const config = this.watchConfig ?? DEFAULT_CANCEL_WATCH;
    return new Promise<HeadRead>((resolve) => {
      let settled = false;
      const finish = (result: HeadRead) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortable) this.pendingReads.delete(abort);
        resolve(result);
      };
      const abort = () => finish({ outcome: 'unread', stopped: true });
      const timer = setTimeout(
        () => finish({ outcome: 'unread', stopped: false, error: new Error(`run head read exceeded ${config.headTimeoutMs}ms`) }),
        config.headTimeoutMs,
      );
      if (abortable) this.pendingReads.add(abort);
      this.options.store
        .head({ workspaceId: this.context.workspaceId }, this.runId)
        .then(
          (head) => finish({ outcome: 'read', status: head ? head.status : null }),
          (error) => finish({ outcome: 'unread', stopped: false, error }),
        );
    });
  }

  /** Fold one head read into the watch's state; true when cancellation is (now) observed. */
  private absorb(read: HeadRead): boolean {
    if (read.outcome === 'unread') {
      if (!read.stopped) this.noteReadFailure(read.error);
      return this.cancelSeen;
    }
    this.watchFailures = 0;
    if (read.status === 'cancelling' || read.status === 'cancelled') {
      this.noteCancelled();
      return true;
    }
    // Somebody else closed the run; there is nothing left to watch for.
    if (read.status && isTerminalRunStatus(read.status)) this.stopCancelWatch();
    return this.cancelSeen;
  }

  private noteCancelled(): void {
    if (this.cancelSeen) return;
    this.cancelSeen = true;
    this.stopCancelWatch();
    this.onCancelled?.();
  }

  private noteReadFailure(error: unknown): void {
    const config = this.watchConfig ?? DEFAULT_CANCEL_WATCH;
    this.watchFailures += 1;
    const failure = { kind: 'run.cancellation.requested' as const, runId: this.runId, workspaceId: this.context.workspaceId };
    if (this.watchFailures === 1) this.onError(error, failure);
    if (this.watchFailures >= config.maxFailures && !this.watchGaveUp) {
      this.watchGaveUp = true;
      this.stopCancelWatch();
      this.onError(
        new Error(
          `cancellation watch stopped after ${this.watchFailures} failed head reads; ` +
            'a Stop from another process can no longer interrupt this run',
        ),
        failure,
      );
    }
  }

  /**
   * The run ended in an error before `close()`. Stops watching, and if a Stop
   * had been observed finishes the run `cancelled` rather than leaving it in
   * `cancelling` forever.
   *
   * Otherwise the run is recorded `run.failed` with `endReason: 'error'`. It used to be left `running`, so every run
   * that threw — a provider outage, a refused budget — looked in flight forever and no report could tell a failure
   * from a run still working. Only the error's own `code` is kept, and only when it looks like one
   * (`BUDGET_EXCEEDED`): an error message can carry a caller's words, and the ledger never holds model or customer
   * text.
   */
  async abandon(error?: unknown, quality?: TerminalQuality): Promise<void> {
    this.stopCancelWatch();
    if (this.cancelSeen) {
      await this.close('cancelled', quality);
      return;
    }
    if (!this.options.enabled || !this.live || this.closed) return;
    await this.tail;
    this.closed = true;
    const errorCode = ledgerErrorCode(error);
    await this.write('run.failed', this.terminal({ endReason: 'error', ...(errorCode ? { errorCode } : {}) }, 'error', quality));
  }

  /**
   * Record how the run ended.
   *
   * A cancelled run is written as `run.cancellation.requested` then
   * `run.cancelled`, because the state machine refuses to jump straight to a
   * cancelled terminal — and rightly so: a cancellation nobody asked for is not
   * a cancellation. The abort already happened, so the request is real.
   *
   * If the ledger already reads `cancelling` — a Stop request written by the
   * HTTP route, or by another backend process — the request is not written a
   * second time (the state machine would refuse it and the run would be stuck):
   * only `run.cancelled` is. A run already terminal gets nothing.
   *
   * `recordedEnd` then says how the run was actually recorded: a run that
   * finished its work but was asked to stop first reads `cancelled`, so the
   * caller does not report a success the ledger refused to record.
   */
  async close(endReason: RecordedEndReason, quality?: TerminalQuality, claims?: RunClaimsInput, stop?: RunStopFact): Promise<void> {
    if (!this.options.enabled || !this.live || this.closed) return;
    // Progress writes queued before the end land before the terminal fact.
    await this.tail;
    this.closed = true;
    this.stopCancelWatch();

    // Grade the run's claims before anything terminal is written. A block that cannot be built is not dropped: on a
    // completed run it refuses completion, exactly like a self-assessed write-backed claim.
    let verdict: CompletionVerdict = { outcome: 'allowed' };
    if (claims) {
      const graded = gradeRunClaims(claims);
      verdict = graded.verdict;
      if (graded.block) this.claimsBlock = graded.block;
    }

    // A Stop was read from the ledger: whatever else happened, the run ends
    // cancelled — the state machine would refuse `succeeded` anyway.
    if (endReason === 'cancelled' || this.cancelSeen) {
      await this.finishCancelled(quality);
      this.recordedEnd = 'cancelled';
      return;
    }

    if (endReason === 'completed' && verdict.outcome === 'refused') {
      this.refusedCompletion = verdict;
      const detail =
        verdict.reason === 'claims_unverified'
          ? { blockingClaimIds: verdict.blockingClaimIds }
          : { claimIssues: verdict.issues.slice(0, 10) };
      await this.write('run.failed', this.terminal({ endReason: verdict.reason, ...detail }, 'completed', quality));
      return;
    }

    if (endReason === 'completed') {
      const failure = await this.attempt('run.succeeded', this.terminal({}, 'completed', quality));
      if (failure === null) {
        this.recordedEnd = 'completed';
        return;
      }
      // A Stop written after the last read makes `succeeded` illegal. That run
      // is not relabelled a success: it finishes cancelled, once.
      const status = await this.headStatus('run.succeeded');
      if (status === 'cancelling') {
        await this.write('run.cancelled', this.terminal({}, 'cancelled', quality));
        this.recordedEnd = 'cancelled';
        return;
      }
      if (status && isTerminalRunStatus(status)) return;
      this.onError(failure.error, {
        kind: 'run.succeeded',
        runId: this.runId,
        workspaceId: this.context.workspaceId,
      });
      return;
    }

    // max_iterations, max_wall_clock, max_spend, control_unavailable, denial_limit. The run did not complete, and
    // there is no "exhausted" terminal — recording it as succeeded would be a lie and the reason belongs in the
    // payload, not in the kind. A denial_limit end names its rule, the tool and the refusal codes (fixed identifiers,
    // never text or arguments).
    const stopFact = endReason === 'denial_limit' && stop
      ? { stop: { rule: stop.rule, toolName: stop.toolName, codes: stop.codes.slice(0, 20) } }
      : {};
    await this.write('run.failed', this.terminal({ endReason, ...stopFact }, endReason, quality));
    this.recordedEnd = endReason;
  }

  /**
   * A terminal payload with the run's quality summary added. A summary that
   * cannot be built is reported and left out: it never blocks the terminal.
   */
  private terminal(
    payload: Record<string, unknown>,
    end: RecordedEndReason | 'error',
    quality?: TerminalQuality,
  ): Record<string, unknown> {
    payload = { ...payload, claims: this.claimsBlock };
    if (this.proceduralLoaded) payload = { ...payload, memory: { proceduralLoaded: this.proceduralLoaded } };
    if (!quality) return payload;
    try {
      return { ...payload, quality: quality(end) };
    } catch (error) {
      const kind = end === 'completed' ? 'run.succeeded' : end === 'cancelled' ? 'run.cancelled' : 'run.failed';
      this.onError(error, { kind, runId: this.runId, workspaceId: this.context.workspaceId });
      return payload;
    }
  }

  private async headStatus(kind: LedgerEventKind): Promise<RunStatus | null> {
    try {
      const head = await this.options.store.head({ workspaceId: this.context.workspaceId }, this.runId);
      return head ? head.status : null;
    } catch (error) {
      this.onError(error, { kind, runId: this.runId, workspaceId: this.context.workspaceId });
      return null;
    }
  }

  private async finishCancelled(quality?: TerminalQuality): Promise<void> {
    const status = await this.headStatus('run.cancelled');
    if (status && isTerminalRunStatus(status)) return;
    const cancelled = this.terminal({}, 'cancelled', quality);
    if (status === 'cancelling') {
      await this.write('run.cancelled', cancelled);
      return;
    }

    const failure = await this.attempt('run.cancellation.requested', {});
    if (failure === null) {
      await this.write('run.cancelled', cancelled);
      return;
    }
    // Another writer may have requested cancellation between the head read and
    // this append; then only the terminal is missing, and the refusal is not a fault.
    const after = await this.headStatus('run.cancelled');
    if (after === 'cancelling') {
      await this.write('run.cancelled', cancelled);
      return;
    }
    if (after && isTerminalRunStatus(after)) return;
    this.onError(failure.error, {
      kind: 'run.cancellation.requested',
      runId: this.runId,
      workspaceId: this.context.workspaceId,
    });
  }

  /** One append, with the failure returned instead of reported. */
  private async attempt(
    kind: LedgerEventKind,
    payload: Record<string, unknown>,
  ): Promise<null | { error: unknown }> {
    try {
      await this.options.store.append(
        { workspaceId: this.context.workspaceId },
        {
          contractVersion: 1,
          eventId: this.newId(),
          workspaceId: this.context.workspaceId,
          runId: this.runId,
          kind,
          occurredAt: this.now(),
          actor: this.context.actor,
          payload,
        },
      );
      return null;
    } catch (error) {
      return { error };
    }
  }

  private async write(kind: LedgerEventKind, payload: Record<string, unknown>): Promise<boolean> {
    const failure = await this.attempt(kind, payload);
    if (failure === null) return true;
    this.onError(failure.error, {
      kind,
      runId: this.runId,
      workspaceId: this.context.workspaceId,
    });
    return false;
  }
}
