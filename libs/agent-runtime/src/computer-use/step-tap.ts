/**
 * The read-only step tap. Off unless SCARLOOP_A68_TAP names a directory; then, after each desktop act, it appends one
 * JSON line to <dir>/desktop-tap.jsonl: the keyed state hash, the redacted elements the act's own capture saw before
 * the perform, the action, the verdict and the words. It decides nothing and returns nothing: the act's value is
 * never touched (the observer in agent-desktop-act.tool.ts gets copies and its throws are dropped).
 *
 * The run's name (which task, which run) is read from <dir>/current.json on every act, written by the person's own
 * `node evals/a68/s0/begin-run.mjs`; with no current.json nothing is written. The file stays on this computer. Its
 * lines hold screen text the adapter already redacted, so treat the directory like the audit log.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentDesktopActObservation, AgentDesktopActObserver } from '../tools/agent-desktop-act.tool.js';
import { desktopStateKey } from './desktop-world-model.js';

export const STEP_TAP_ENV = 'SCARLOOP_A68_TAP';
const MAX_ELEMENTS = 400;

type Verdict = 'verified' | 'outcome_unknown' | 'differs' | 'refused' | 'not_delivered';

/** The closed verdict words of the baseline, from the act's own result (never from the model's words). */
export function verdictOf(result: AgentDesktopActObservation['result']): { verdict: Verdict; needsPerson: boolean } {
  switch (result.status) {
    case 'verified': return { verdict: 'verified', needsPerson: false };
    case 'not_delivered': return { verdict: 'not_delivered', needsPerson: false };
    case 'refused': {
      const r = result.result;
      const code = r && r.performed === false ? r.refusal.code : '';
      return { verdict: 'refused', needsPerson: code === 'PERSON_ONLY' };
    }
    default: {
      const outcome = result.result && result.result.performed === true ? result.result.outcome : undefined;
      return { verdict: outcome?.result.verdict === 'mismatched' ? 'differs' : 'outcome_unknown', needsPerson: false };
    }
  }
}

export interface StepTapRun { task: string; run: number; yardstick?: boolean; words?: string }

/** One tap record (pure; the file write is outside it so a test can read it). */
export function stepRecord(
  observation: AgentDesktopActObservation,
  run: StepTapRun,
  step: number,
  hash: (input: string) => string,
): Record<string, unknown> | undefined {
  const { before, args, result } = observation;
  if (!before) return undefined; // nothing was performed or even captured: nothing to record
  const { verdict, needsPerson } = verdictOf(result);
  return {
    v: 1, kind: 'step', surface: 'desktop', task: run.task, run: run.run, step, yardstick: run.yardstick === true,
    stateKey: desktopStateKey(before, hash),
    apps: [args.app],
    elements: before.elements.slice(0, MAX_ELEMENTS).map((e) => ({ role: e.role, name: e.name ?? null, path: e.path, ...(e.value !== undefined ? { value: e.value } : {}) })),
    action: { verb: args.verb, role: args.perceivedRole, name: args.perceivedName ?? null, hasValue: (args as { value?: unknown }).value !== undefined },
    verdict, needsPerson,
    words: run.words ?? null, modelCall: true,
    after: observation.after ? observation.after.elements.slice(0, MAX_ELEMENTS).map((e) => ({ role: e.role, name: e.name ?? null, ...(e.value !== undefined ? { value: e.value } : {}) })) : null,
  };
}

/** The observer for SCARLOOP_A68_TAP, or undefined when the variable is not set (the only setting a product run has). */
export function stepTapFromEnv(env: Record<string, string | undefined>, log: (message: string) => void = () => undefined): AgentDesktopActObserver | undefined {
  const dir = env[STEP_TAP_ENV];
  if (typeof dir !== 'string' || dir === '') return undefined;
  const key = randomBytes(32);
  const hash = (input: string) => createHmac('sha256', key).update(input).digest('hex');
  const counts = new Map<string, number>();
  return (observation) => {
    try {
      const current = JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8')) as StepTapRun;
      if (typeof current.task !== 'string' || !Number.isInteger(current.run)) return;
      const id = `${current.task}#${current.run}`;
      const n = counts.get(id) ?? 0;
      const record = stepRecord(observation, current, n, hash);
      if (!record) return;
      counts.set(id, n + 1);
      appendFileSync(join(dir, 'desktop-tap.jsonl'), `${JSON.stringify(record)}\n`);
    } catch (error) {
      log(`[a68-tap] not written: ${error instanceof Error ? error.name : 'error'}`);
    }
  };
}
