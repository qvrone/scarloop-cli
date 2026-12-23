/**
 * Automation drafts (AB-1): what Argus proposes in a conversation, what the
 * person tests and approves, and the exact shape the Main chat renders.
 *
 * The browser contract (`AutomationDraft`) is lane U's R17, parsed strictly by
 * `apps/web/src/lib/automations-api.ts` (`parseDraft`); everything here that
 * builds it keeps to those bounds. The stored record carries more than the
 * contract shows (step arguments, the trigger's cron or event, the test's
 * rules), because a recipe has to be replayable from it.
 *
 * Pure: no database, no model, no clock of its own.
 */

import type { StoredCondition } from './condition.js';
import { describeFlow, hasFlow, type FlowStepFields } from './flow.js';
import { DRY_RUN_APPROVE_RULE, describeActionClass, dryRunMayApprove, type ConnectionMode, type TestedAs } from './test-mode.js';
import { mayStillBeInFlight, settleWaitUntil } from './settle.js';

export const AUTOMATION_TOOL_NAMES = ['propose_automation', 'revise_automation', 'propose_from_blueprint', 'run_automation'] as const;

export const AUTOMATION_LIMITS = Object.freeze({
  title: 80,
  request: 500,
  summary: 200,
  id: 200,
  detail: 200,
  appName: 80,
  appId: 40,
  timezone: 64,
  steps: 20,
  apps: 20,
  list: 100,
  stepArgsChars: 4096,
  cron: 100,
  eventName: 80,
  openDraftsPerSession: 50,
  /** A test still `testing` this long after it started is read as stopped. */
  testLeaseMs: 10 * 60_000,
  /** Step claims kept on one draft (migration 275 CHECKs the same). */
  claims: 400,
});

export type TriggerKind = 'schedule' | 'event' | 'condition' | 'manual';

export interface StoredTrigger {
  kind: TriggerKind;
  summary: string;
  timezone: string | null;
  /** Five-field cron for `schedule` and `condition`; null otherwise. */
  cron: string | null;
  /** The app event for `event`; null otherwise. */
  event: { app: string; name: string } | null;
  /**
   * An example of the trigger's data (`event` and `condition` only), written when a step reads it. The test uses it
   * as the trigger's data; no live run ever does. Absent when no step reads the trigger.
   */
  sample?: Record<string, unknown>;
  /**
   * For a `condition` trigger, the READ it runs on the schedule and the test over its answer (inside the plan hash).
   * Absent on a condition trigger written before ANY-5: it has nothing to evaluate, so it cannot be scheduled.
   */
  condition?: StoredCondition;
}

/**
 * The one sign-in a step acts on: a connection's id, its label as the person knows it, and the generation it was
 * signed in at. Connecting the same connection again (possibly as another account) moves the generation, and the step
 * no longer runs until a revision binds it again.
 */
export interface StepConnection {
  id: string;
  label: string | null;
  generation: number;
}

export interface StoredStep extends FlowStepFields {
  /**
   * The tool's name in a run that has exactly this step's account (no account
   * suffix), e.g. `mcp__razorpay__create_payment_link`, or a built-in such as `find_customer`.
   */
  tool: string;
  /** The connector this step uses, or null for a built-in tool. */
  app: string | null;
  summary: string;
  /**
   * Literal arguments, replayed as they are. Always `{}` while the step is unbound. An argument that takes its value
   * from the trigger, an earlier step or the current item is in `bindings` instead, never here.
   */
  args: Record<string, unknown>;
  /** From the tool's definition (or `write` when it cannot be known yet), never from the model. */
  effect: 'read' | 'write';
  /**
   * The account this step acts on, fixed when the plan was made. Null for a
   * built-in tool, or for an app that had no account then (unbound: it cannot
   * be tested until a revision binds it).
   */
  connection: StepConnection | null;
  /** `toolFingerprint` of the tool as planned; null while unbound. */
  toolFingerprint: string | null;
}

/**
 * `dry_run` (ANY-1): the step's tool declared a dry run and the test ran that, not the write. Nothing was written, so it
 * is NOT verified. The browser contract has no such outcome: it is shown as `not_confirmed` with a detail that says so.
 */
export type TestOutcome = 'verified' | 'not_confirmed' | 'failed' | 'refused' | 'not_run' | 'dry_run';
export type RuleDecision = 'allow' | 'ask' | 'refuse';

export interface StepRule {
  id: string;
  decision: RuleDecision;
}

export interface TestStepResult {
  index: number;
  outcome: TestOutcome;
  detail: string | null;
  /** The rule the signed audit recorded for this step's call; null when no rule decided it. */
  rule: StepRule | null;
  /** The sign-in and tool the step was checked against in this test; absent when it never got that far. */
  binding?: { connectionId: string | null; connectionGeneration: number | null; toolFingerprint: string };
  /** For a step that writes, how the test treated it (rule ANY1-TEST-MODE-1) and its action class. */
  testedAs?: TestedAs;
}

export interface StoredTest {
  runId: string;
  revision: number;
  startedAt: string;
  finishedAt: string | null;
  steps: TestStepResult[];
}

export type StoredStatus = 'proposed' | 'testing' | 'tested' | 'test_failed' | 'live' | 'declined';

/**
 * Where one step of one revision stands across every test of that revision. `claimed`: the runner reserved it;
 * `dispatched`: the gateway's fence admitted it and it may act; then exactly one of the settled states.
 */
export type ClaimState =
  | 'claimed'
  | 'dispatched'
  | 'succeeded'
  | 'not_executed'
  | 'uncertain'
  | 'awaiting_approval'
  | 'cancelled';

export interface StepClaim {
  revision: number;
  index: number;
  runId: string;
  token: string;
  effect: 'read' | 'write';
  state: ClaimState;
  claimedAt: string;
  settledAt: string | null;
  /** Set when the person recorded what happened to an unconfirmed write. */
  resolution?: ClaimResolution;
}

/**
 * How an unconfirmed write was settled: who recorded it, what they said, and
 * whether the signed audit decided it instead (a success row wins over the person).
 */
export interface ClaimResolution {
  by: string;
  at: string;
  said: 'happened' | 'not_happened';
  evidence: 'audit' | 'person';
}

/**
 * `claimed`: invoke now, under this token. `done`: it already took effect;
 * read its verdict, never run it again. `unsettled`: a write that may have
 * acted and was never confirmed; do not run it. `stopped`: this test is no
 * longer the draft's current one; stop.
 */
export type ClaimResult =
  | { kind: 'claimed'; token: string }
  | { kind: 'done' }
  | { kind: 'unsettled'; token: string }
  | { kind: 'stopped' };

/** What happened to a claimed call, as the runner saw it. */
export type SettleInput = 'success' | 'no_effect' | 'awaiting_approval' | 'error';

/**
 * A usable connection of this person, as the builder sees it. `environment` is
 * 'test' only when proven; `generation` is the connection's sign-in generation
 * now, null when it could not be read (such an account cannot be chosen).
 */
export interface AccountView {
  id: string;
  connectorId: string;
  label: string | null;
  /** The connection's mode, set by a workspace admin. 'test' only when set; null is unknown and read as live. */
  environment: ConnectionMode | null;
  generation: number | null;
}

/** The person's usable accounts now, and app display names, for one decision. */
export interface AccountsNow {
  accounts: readonly AccountView[];
  nameOf(connectorId: string): string;
}

export interface AutomationDraftRecord {
  id: string;
  workspaceId: string;
  sessionId: string;
  createdBy: string;
  revision: number;
  title: string;
  request: string;
  trigger: StoredTrigger;
  steps: StoredStep[];
  planHash: string;
  status: StoredStatus;
  test: StoredTest | null;
  recipeId: string | null;
  /** Step claims of this draft's tests; kept across tests and, while unsettled, across revisions. */
  claims: StepClaim[];
  createdAt: string;
  updatedAt: string;
}

export type DraftStatus = 'needs_connection' | 'ready_to_test' | 'testing' | 'tested' | 'test_failed' | 'live' | 'declined';

export interface DraftApp {
  connectorId: string;
  name: string;
  connected: boolean;
  /** The bound account's mode (test or live), when the plan is bound to one and it is known. */
  mode?: ConnectionMode;
}

/** exactly. */
export interface AutomationDraft {
  draftId: string;
  sessionId: string;
  revision: number;
  title: string;
  request: string;
  trigger: { kind: TriggerKind; summary: string; timezone: string | null };
  steps: { tool: string; summary: string; connectorId: string | null; effect: 'read' | 'write'; rule: StepRule | null; flow?: string[]; mode?: ConnectionMode }[];
  apps: DraftApp[];
  status: DraftStatus;
  test: { runId: string; finishedAt: string | null; steps: { index: number; outcome: TestOutcome; detail: string | null; dryRun?: true }[] } | null;
  recipeId: string | null;
  updatedAt: string;
}

/** One line, at most `max` characters: server text shown in a card or stored on a step. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** How a person knows one account: `Gmail (sales@example.com)`, or the app's name alone. */
export function accountName(appName: string, label: string | null): string {
  return oneLine(label ? `${appName} (${label})` : appName, AUTOMATION_LIMITS.appName);
}

/** How the person knows where a step acts: `the gmail account "sales@example.com"`. */
export function stepPlace(step: Pick<StoredStep, 'app' | 'connection'>): string {
  if (!step.app) return 'this workspace';
  return step.connection?.label ? `the ${step.app} account "${step.connection.label}"` : `the ${step.app} account`;
}

/** The account the plan's steps on this app are bound to (one per app), or null. */
export function boundAccount(record: Pick<AutomationDraftRecord, 'steps'> & { trigger?: StoredTrigger }, connectorId: string): StepConnection | null {
  const read = record.trigger?.condition?.read;
  return record.steps.find((step) => step.app === connectorId && step.connection)?.connection
    ?? (read && read.app === connectorId ? read.connection : null)
    ?? null;
}

/**
 * The plan's apps in first-appearance order (steps, then the trigger's event),
 * with live connection state. A bound app is named with its account and is
 * connected only while THAT connection is usable, never because another
 * account of the same app is; an unbound app is connected when the app has
 * any usable account, and says its account is not chosen yet.
 */
export function draftApps(
  record: Pick<AutomationDraftRecord, 'steps' | 'trigger'>,
  accounts: readonly AccountView[],
  nameOf: (connectorId: string) => string,
): DraftApp[] {
  const ids: string[] = [];
  for (const step of record.steps) if (step.app && !ids.includes(step.app)) ids.push(step.app);
  const eventApp = record.trigger.event?.app;
  if (eventApp && !ids.includes(eventApp)) ids.push(eventApp);
  // The app a condition trigger reads from is one the person connects and approves like any step's.
  const conditionApp = record.trigger.condition?.read.app;
  if (conditionApp && !ids.includes(conditionApp)) ids.push(conditionApp);
  return ids.map((connectorId) => {
    const appName = nameOf(connectorId) || connectorId;
    const bound = boundAccount(record, connectorId);
    if (bound) {
      const mode = accounts.find((a) => a.id === bound.id)?.environment;
      return { connectorId, name: accountName(appName, bound.label), connected: accounts.some((a) => a.id === bound.id), ...(mode ? { mode } : {}) };
    }
    const connected = accounts.some((a) => a.connectorId === connectorId);
    const unboundStep = record.steps.some((step) => step.app === connectorId) || record.trigger.condition?.read.app === connectorId;
    return {
      connectorId,
      name: oneLine(connected && unboundStep ? `${appName} (no account chosen yet)` : appName, AUTOMATION_LIMITS.appName),
      connected,
    };
  });
}

/**
 * The record as it stands at `now`: a test still `testing` past its lease
 * stopped without finishing (the process died, or it hung), so it reads as
 * failed, with the first unreported step saying why.
 */
export function effectiveState(record: AutomationDraftRecord, now: number): { status: StoredStatus; test: StoredTest | null; stale: boolean } {
  if (record.status !== 'testing' || !record.test) return { status: record.status, test: record.test, stale: false };
  const started = Date.parse(record.test.startedAt);
  if (!Number.isFinite(started) || now - started < AUTOMATION_LIMITS.testLeaseMs) {
    return { status: record.status, test: record.test, stale: false };
  }
  const steps = [...record.test.steps];
  if (steps.length < record.steps.length) {
    steps.push({
      index: steps.length,
      outcome: 'not_run',
      detail: 'The test stopped before this step finished; run it again.',
      rule: null,
    });
  }
  return {
    status: 'test_failed',
    test: { ...record.test, finishedAt: new Date(started + AUTOMATION_LIMITS.testLeaseMs).toISOString(), steps },
    stale: true,
  };
}

/** The browser contract for one record. `apps` must come from `draftApps` for the same record. */
export function toAutomationDraft(record: AutomationDraftRecord, apps: DraftApp[], now: number): AutomationDraft {
  const state = effectiveState(record, now);
  const testOfThisRevision = state.test && state.test.revision === record.revision ? state.test : null;
  const status: DraftStatus = state.status === 'proposed'
    ? (apps.every((app) => app.connected) ? 'ready_to_test' : 'needs_connection')
    : state.status;
  return {
    draftId: record.id,
    sessionId: record.sessionId,
    revision: record.revision,
    title: record.title,
    request: record.request,
    trigger: { kind: record.trigger.kind, summary: record.trigger.summary, timezone: record.trigger.timezone },
    steps: record.steps.map((step, index) => ({
      tool: step.tool,
      summary: step.summary,
      connectorId: step.app,
      effect: step.effect,
      rule: testOfThisRevision?.steps.find((s) => s.index === index)?.rule ?? null,
      ...(step.app && apps.find((app) => app.connectorId === step.app)?.mode ? { mode: apps.find((app) => app.connectorId === step.app)!.mode! } : {}),
      // What the step takes from the trigger or an earlier step, and whether it repeats or is conditional.
      ...(hasFlow(step) ? { flow: describeFlow(step).map((line) => oneLine(line, AUTOMATION_LIMITS.detail)) } : {}),
    })),
    apps,
    status,
    test: testOfThisRevision
      ? {
        runId: testOfThisRevision.runId,
        finishedAt: testOfThisRevision.finishedAt,
        // The browser contract has no `dry_run`: a dry run reads as not confirmed (it is not verified), flagged and said in the detail.
        steps: testOfThisRevision.steps.map((s) => (s.outcome === 'dry_run'
          ? { index: s.index, outcome: 'not_confirmed' as const, detail: s.detail, dryRun: true as const }
          : { index: s.index, outcome: s.outcome, detail: s.detail })),
      }
      : null,
    recipeId: record.recipeId,
    updatedAt: new Date(Date.parse(record.updatedAt)).toISOString(),
  };
}

const STALE_REVISION = 'This plan changed; look at the new version first.';

/**
 * Whether a bound sign-in is still the one the plan was made on: the same
 * connection at the same generation. A connection connected again since (the
 * same row, possibly another account) is not.
 */
export function sameSignIn(bound: StepConnection, accounts: readonly AccountView[]): boolean {
  const now = accounts.find((a) => a.id === bound.id);
  return now !== undefined && Number.isInteger(bound.generation) && now.generation === bound.generation;
}

/** The first app the plan cannot use now, as a sentence; null when every app is usable. */
function accountRefusal(record: AutomationDraftRecord, live: AccountsNow): string | null {
  for (const app of draftApps(record, live.accounts, live.nameOf)) {
    const appName = live.nameOf(app.connectorId) || app.connectorId;
    const unbound = record.steps.some((step) => step.app === app.connectorId && !step.connection);
    if (unbound && app.connected) {
      return `${appName} is connected now, but this plan was made before it was: ask Argus to update the plan for that account.`;
    }
    if (!app.connected) return `Connect ${unbound ? appName : app.name} first.`;
    const bound = boundAccount(record, app.connectorId);
    if (bound && !sameSignIn(bound, live.accounts)) {
      return `${app.name} was connected again since this plan was made, so it may be another account now: ask Argus to update the plan for it.`;
    }
  }
  return null;
}

/** A write that may have acted and was never confirmed: admitted (in flight) or uncertain. */
export function isUnresolvedWrite(claim: StepClaim): boolean {
  return claim.effect === 'write' && (claim.state === 'dispatched' || claim.state === 'uncertain');
}

const RECORD_FIRST = 'record whether it happened';

/** Why a test may not start now, or null. A fresh `testing` is not refused: the caller returns it as is. */
export function testRefusal(record: AutomationDraftRecord, live: AccountsNow, revision: number, now: number): string | null {
  if (revision !== record.revision) return STALE_REVISION;
  if (record.status === 'live') return 'It is already on.';
  if (record.status === 'declined') return 'It was declined.';
  if (record.status === 'testing' && !effectiveState(record, now).stale) return null;
  // A write an earlier version left unconfirmed is never repeated under this version's keys.
  const earlier = (record.claims ?? []).find((c) => isUnresolvedWrite(c) && c.revision !== record.revision);
  if (earlier) {
    return `An earlier version of this plan left step ${earlier.index + 1} unconfirmed: it may have taken effect. `
      + `Record whether it happened first, or decline this plan.`;
  }
  return accountRefusal(record, live);
}

/**
 * Why this revision may not go live, or null. The UI applies the same rule before offering Turn on; this is the one
 * that decides.
 */
export function approvalRefusal(record: AutomationDraftRecord, live: AccountsNow, revision: number): string | null {
  if (revision !== record.revision) return STALE_REVISION;
  if (record.status === 'declined') return 'It was declined.';
  const unresolved = (record.claims ?? []).find(isUnresolvedWrite);
  if (unresolved) return `Step ${unresolved.index + 1} may have taken effect without confirmation; ${RECORD_FIRST} first.`;
  const test = record.test;
  if (record.status !== 'tested' || !test || test.revision !== record.revision || test.finishedAt === null) {
    return 'Run a test that passes first.';
  }
  for (let index = 0; index < record.steps.length; index += 1) {
    const result = test.steps.find((s) => s.index === index);
    if (!result) return `Step ${index + 1} was not verified in the test.`;
    if (result.outcome === 'dry_run') {
      // A declared dry run stands in for a verified write only for a reversible write.
      if (!dryRunMayApprove(result.testedAs)) {
        const what = result.testedAs ? describeActionClass(result.testedAs.actionClass) : 'step of an unknown class';
        return `Step ${index + 1} was only dry-run, and a ${what} must be verified on a test-mode account first (rule ${DRY_RUN_APPROVE_RULE}).`;
      }
      continue;
    }
    if (result.outcome !== 'verified') return `Step ${index + 1} was not verified in the test.`;
    // A write verified on a test-mode connection counts only while that connection is still in test mode.
    if (result.testedAs?.mode === 'test') {
      const bound = record.steps[index]!.connection;
      const now = bound ? live.accounts.find((a) => a.id === bound.id)?.environment : null;
      if (now !== 'test') return `Step ${index + 1} was verified on an account in test mode, which is not in test mode now; run the test again.`;
    }
  }
  if (test.steps.length !== record.steps.length) return 'Run a test that passes first.';
  for (let index = 0; index < record.steps.length; index += 1) {
    const rule = test.steps.find((s) => s.index === index)?.rule;
    if (!rule || rule.decision === 'refuse') return `Step ${index + 1} has no rule that allows it.`;
  }
  // What was tested is what goes live: the same account and the same tool, per step.
  for (let index = 0; index < record.steps.length; index += 1) {
    const step = record.steps[index]!;
    const binding = test.steps.find((s) => s.index === index)?.binding;
    if (!binding || step.toolFingerprint === null || binding.toolFingerprint !== step.toolFingerprint
      || binding.connectionId !== (step.connection?.id ?? null)
      || binding.connectionGeneration !== (step.connection?.generation ?? null)) {
      return `Step ${index + 1} was tested on a different account or tool; run the test again.`;
    }
  }
  return accountRefusal(record, live);
}

// ------------------------------------------------------------- step claims
//
// The rules of bar §.1, pure, used under the draft's row lock by both stores.

const iso = (now: number) => new Date(now).toISOString();

function currentTest(record: AutomationDraftRecord, revision: number, runId: string, now: number): boolean {
  const test = record.test;
  if (record.status !== 'testing' || record.revision !== revision || !test || test.runId !== runId || test.revision !== revision) return false;
  const started = Date.parse(test.startedAt);
  return Number.isFinite(started) && now - started < AUTOMATION_LIMITS.testLeaseMs;
}

/**
 * Reserve one step of the running test before it is invoked. A step that
 * already took effect is `done`; a write that may have acted and was never
 * confirmed is `unsettled` and is not run again; a test that is no longer the
 * draft's current one (declined, revised, replaced, past its lease) is `stopped`.
 */
export function claimDecision(
  record: AutomationDraftRecord,
  input: { revision: number; runId: string; index: number; effect: 'read' | 'write'; now: number; token: string },
): { result: ClaimResult; claims: StepClaim[] } {
  const claims = record.claims ?? [];
  if (!currentTest(record, input.revision, input.runId, input.now)
    || !Number.isInteger(input.index) || input.index < 0 || input.index >= record.steps.length) {
    return { result: { kind: 'stopped' }, claims };
  }
  const existing = claims.find((c) => c.revision === input.revision && c.index === input.index);
  if (existing?.state === 'succeeded') return { result: { kind: 'done' }, claims };
  // Recorded as having happened (by the person, or the audit): done, whatever an earlier build left in its state.
  if (existing?.resolution && (existing.resolution.said === 'happened' || existing.resolution.evidence === 'audit')) {
    return { result: { kind: 'done' }, claims };
  }
  const writes = input.effect === 'write' || existing?.effect === 'write';
  if (existing && writes && (existing.state === 'dispatched' || existing.state === 'uncertain')) {
    return { result: { kind: 'unsettled', token: existing.token }, claims };
  }
  const claim: StepClaim = {
    revision: input.revision,
    index: input.index,
    runId: input.runId,
    token: input.token,
    effect: writes ? 'write' : 'read',
    state: 'claimed',
    claimedAt: iso(input.now),
    settledAt: null,
  };
  return { result: { kind: 'claimed', token: input.token }, claims: [...claims.filter((c) => c !== existing), claim] };
}

/** The fence: admit a claimed step only while its test is still the current one; it becomes `dispatched`. */
export function admitDecision(
  record: AutomationDraftRecord,
  input: { revision: number; runId: string; index: number; token: string; now: number },
): { admitted: boolean; claims: StepClaim[] } {
  const claims = record.claims ?? [];
  const claim = claims.find((c) => c.revision === input.revision && c.index === input.index && c.token === input.token);
  if (!claim || claim.state !== 'claimed' || claim.runId !== input.runId || !currentTest(record, input.revision, input.runId, input.now)) {
    return { admitted: false, claims };
  }
  return { admitted: true, claims: claims.map((c) => (c === claim ? { ...c, state: 'dispatched' as const } : c)) };
}

/** The settled state of a claim after its call, whatever the draft's status now. */
export function settledState(claim: StepClaim, result: SettleInput): ClaimState {
  switch (result) {
    case 'success':
      return 'succeeded';
    case 'awaiting_approval':
      return 'awaiting_approval';
    case 'no_effect':
      return claim.state === 'cancelled' ? 'cancelled' : 'not_executed';
    case 'error':
    default:
      if (claim.state === 'dispatched' || claim.state === 'uncertain') return claim.effect === 'write' ? 'uncertain' : 'not_executed';
      return claim.state === 'cancelled' ? 'cancelled' : 'not_executed';
  }
}

/**
 * Whether a runner holding this claim's token may still settle it: only while the claim is reserved or admitted, or
 * for an `uncertain` write the signed audit now proves succeeded. Every settled state is final, so a runner that
 * outlived its lease never overwrites what a person recorded.
 */
function runnerMaySettle(claim: StepClaim, result: SettleInput): boolean {
  if (claim.state === 'claimed' || claim.state === 'dispatched') return true;
  return claim.state === 'uncertain' && result === 'success';
}

export function settleDecision(
  claims: readonly StepClaim[],
  input: { revision: number; index: number; token: string; result: SettleInput; now: number },
): { state: ClaimState | null; claims: StepClaim[] } {
  const claim = claims.find((c) => c.revision === input.revision && c.index === input.index && c.token === input.token);
  if (!claim || !runnerMaySettle(claim, input.result)) return { state: null, claims: [...claims] };
  const state = settledState(claim, input.result);
  return { state, claims: claims.map((c) => (c === claim ? { ...c, state, settledAt: iso(input.now) } : c)) };
}

/** Decline, revise and a newer test cancel every step that was claimed and not yet admitted by the fence. */
export function cancelClaimed(claims: readonly StepClaim[], now: number): StepClaim[] {
  return claims.map((c) => (c.state === 'claimed' ? { ...c, state: 'cancelled' as const, settledAt: iso(now) } : c));
}

/** After a revision: what may still be acting or unconfirmed stays as evidence; the rest is dropped. */
export function claimsAfterRevise(claims: readonly StepClaim[], now: number): StepClaim[] {
  return cancelClaimed(claims, now).filter((c) => c.state === 'dispatched' || c.state === 'uncertain' || c.state === 'awaiting_approval');
}

/**
 * Why this plan may not be changed now, or null. A revision mints new step keys, so it is refused while any write of
 * any test may have acted without confirmation: in flight, or uncertain. A title change is a revision too. The person
 * records what happened (`reconcileDecision`) first.
 */
export function revisionRefusal(record: AutomationDraftRecord, now: number): string | null {
  const claim = (record.claims ?? []).find(isUnresolvedWrite);
  if (!claim) return null;
  const step = claim.revision === record.revision ? record.steps[claim.index] : undefined;
  const where = step ? stepPlace(step) : 'the app';
  if (claim.state === 'dispatched' && mayStillBeInFlight(Date.parse(claim.claimedAt), now, AUTOMATION_LIMITS.testLeaseMs)) {
    return `Step ${claim.index + 1} is still running in a test; wait for it to finish before changing this plan.`;
  }
  return `Step ${claim.index + 1} may already have taken effect in a test, and that was never confirmed. `
    + `Check ${where}, then ${RECORD_FIRST} before changing this plan.`;
}

/**
 * The person records what happened to an unconfirmed write of the current revision. The signed audit wins: a success
 * row for the step's original key settles it as done whatever was said. A call may still be acting until its lease
 * has passed: an admitted one, and an uncertain one too, since the gateway gives up on a timed-out write while its
 * handler runs on and drops a late success. Inside the lease an admitted call is not settled by a person at all, and
 * an uncertain one only as `happened`. `happened` → succeeded (never run again in this revision; a revision may now
 * run it again, as the person chose); `not_happened` → not_executed (the same revision's next test runs it again
 * under the same key).
 */
export function reconcileDecision(
  record: AutomationDraftRecord,
  input: { revision: number; index: number; outcome: 'happened' | 'not_happened'; auditSucceeded: boolean; userId: string; now: number },
): { refusal: string } | { state: ClaimState; claims: StepClaim[] } {
  if (input.revision !== record.revision) return { refusal: STALE_REVISION };
  const claims = record.claims ?? [];
  const claim = claims.find((c) => c.revision === input.revision && c.index === input.index && isUnresolvedWrite(c));
  if (!claim) return { refusal: `Step ${input.index + 1} is not waiting for a check.` };
  const until = settleWaitUntil(Date.parse(claim.claimedAt), AUTOMATION_LIMITS.testLeaseMs);
  if (!input.auditSucceeded && input.now < until && (claim.state === 'dispatched' || input.outcome === 'not_happened')) {
    return { refusal: `Step ${input.index + 1} may still be running. Record what happened after ${iso(until)}.` };
  }
  const state: ClaimState = input.auditSucceeded || input.outcome === 'happened' ? 'succeeded' : 'not_executed';
  const resolution: ClaimResolution = {
    by: input.userId,
    at: iso(input.now),
    said: input.outcome,
    evidence: input.auditSucceeded ? 'audit' : 'person',
  };
  return { state, claims: claims.map((c) => (c === claim ? { ...c, state, settledAt: iso(input.now), resolution } : c)) };
}
