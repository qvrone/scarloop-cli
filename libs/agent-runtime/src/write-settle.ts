import { createHash } from 'node:crypto';
import { ZenDecisionContent, ZenEngine } from '@gorules/zen-engine';
import { z } from 'zod';
import { buildDecisionTableJdm } from './policy/fixtures.js';
import { exactlyOnceOf, requiredDedupeWindowMs, type ExactlyOnce } from './connectors/exactly-once.js';
import type { IntentHistory } from './audit-intent-history.js';
import type { SettleVerdict } from './types.js';

/**
 * The table `write_settle@1`.
 *
 * Every input is a fact the gateway computed from the signed audit (the `doubt` and `done` reads), the tool's
 * declaration and the clock. No model reads or writes this table, and no model is called while it is used (I11).
 *
 * Pinned in code (I10): `WRITE_SETTLE_SHA256` is the sha256 of the table as built here, and the gateway checks it in
 * its constructor, so an edited cell stops every gateway from starting. It is evaluated on its own engine with this
 * table only (the `MISSION_HANDOFF_JDM` mechanism), so no workspace table can loosen it. Hit policy first: row order IS
 * precedence, and every row that looks at an in-doubt attempt comes before S7 (I16). A fact set no row matches, a
 * malformed table or an off-schema answer is a FAULT, which the gateway refuses (never "run").
 */

export const WRITE_SETTLE_TABLE = 'write_settle' as const;
/** The version the gateway runs: `write_settle@2`. `@1` is kept below, unchanged and pinned. */
export const WRITE_SETTLE_VERSION = 2;

/**
 * Native: `vendor_key` only with a key floor and a reader; `state_check` only with an allow-listed declaration and a
 * reader; else `manual`. Connector: the contract's class.
 */
export type SettleClass = 'vendor_key' | 'bounded' | 'manual' | 'state_check';
/**
 * `none`: no in-doubt attempt, nothing was read. `happened`/`not_found` come from a key-floor read; `holds`/`differs`
 * from a state-check read (section 12.3). `unreadable`: a throw, a timeout, no reader, or more than one row.
 */
export type SettleRead = 'none' | 'happened' | 'not_found' | 'unreadable' | 'holds' | 'differs';
export type SettleAction = 'replay' | 'found' | 'holds' | 'guarded' | 'resend' | 'absent' | 'expired' | 'hold' | 'run';

export interface WriteSettleFacts {
  hasDoubt: boolean;
  hasDone: boolean;
  cls: SettleClass;
  native: boolean;
  read: SettleRead;
  /** now >= t0 + maxInFlightMs (bounded tools only; false otherwise). */
  pastBound: boolean;
  /** now >= t0 + window(t) (false when the window is unlimited). */
  pastWindow: boolean;
  /**
   * @2 only (E6): the call's action declares a revision guard whose argument the input schema requires (checked at
   * registration) and the call carries it.
   */
  guarded: boolean;
}

type Input = { id: string; name: string; field: keyof WriteSettleFacts };

const INPUTS_V1: ReadonlyArray<Input> = [
  { id: 'i1', name: 'Attempt in doubt', field: 'hasDoubt' },
  { id: 'i2', name: 'Intent done', field: 'hasDone' },
  { id: 'i3', name: 'Class', field: 'cls' },
  { id: 'i4', name: 'Native tool', field: 'native' },
  { id: 'i5', name: 'Read by the earlier key', field: 'read' },
  { id: 'i6', name: 'Past the in-flight bound', field: 'pastBound' },
  { id: 'i7', name: 'Past the window', field: 'pastWindow' },
];
const INPUTS_V2: ReadonlyArray<Input> = [...INPUTS_V1, { id: 'i8', name: 'Revision guard', field: 'guarded' }];

function rowOf(inputs: ReadonlyArray<Input>) {
  return (id: string, when: Partial<Record<keyof WriteSettleFacts, string>>, action: SettleAction) => {
    const cells: Record<string, string> = {};
    for (const input of inputs) cells[input.id] = when[input.field] ?? '';
    return { _id: id, ...cells, o1: JSON.stringify(action), o2: JSON.stringify(id) };
  };
}

const OUTPUTS = [
  { id: 'o1', name: 'Action', field: 'action' },
  { id: 'o2', name: 'Rule', field: 'rule' },
];

/** `write_settle@1` exactly as S2 pinned it (its sha is unchanged); no gateway runs it any more. */
const row1 = rowOf(INPUTS_V1);
export const WRITE_SETTLE_V1_JDM = buildDecisionTableJdm({
  name: WRITE_SETTLE_TABLE,
  inputs: INPUTS_V1.map((i) => ({ ...i })),
  outputs: OUTPUTS,
  rules: [
    row1('S1-REPLAY', { hasDone: 'true', hasDoubt: 'false' }, 'replay'),
    row1('S2-FOUND', { hasDoubt: 'true', read: '"happened"' }, 'found'),
    row1('S3-KEYED', { hasDoubt: 'true', cls: '"vendor_key"', read: '"not_found", "unreadable"' }, 'resend'),
    row1('S4-BOUND-PASSED', { hasDoubt: 'true', cls: '"bounded"', read: '"not_found"', pastBound: 'true' }, 'absent'),
    row1('S5-EXPIRED', { hasDoubt: 'true', native: 'true', cls: '"manual"', pastWindow: 'true' }, 'expired'),
    row1('S6-HOLD', { hasDoubt: 'true' }, 'hold'),
    row1('S7-CLEAR', { hasDoubt: 'false' }, 'run'),
  ],
});
export const WRITE_SETTLE_V1_SHA256 = '1c032ee356345634dc0c0397b3637c66559f97960028b8dc94862afa60781acf';

/**
 * `write_settle@2`: @1's rows unchanged, plus S2-HOLDS and S3-GUARDED after S2-FOUND and before S3-KEYED, and
 * `state_check` written into S5 as native `manual` (S6 matches any class). I16 kept: every row that looks at an
 * in-doubt attempt comes before S7.
 */
const row2 = rowOf(INPUTS_V2);
export const WRITE_SETTLE_JDM = buildDecisionTableJdm({
  name: WRITE_SETTLE_TABLE,
  inputs: INPUTS_V2.map((i) => ({ ...i })),
  outputs: OUTPUTS,
  rules: [
    row2('S1-REPLAY', { hasDone: 'true', hasDoubt: 'false' }, 'replay'),
    row2('S2-FOUND', { hasDoubt: 'true', read: '"happened"' }, 'found'),
    row2('S2-HOLDS', { hasDoubt: 'true', cls: '"state_check"', read: '"holds"' }, 'holds'),
    row2('S3-GUARDED', { hasDoubt: 'true', cls: '"state_check"', read: '"differs"', guarded: 'true' }, 'guarded'),
    row2('S3-KEYED', { hasDoubt: 'true', cls: '"vendor_key"', read: '"not_found", "unreadable"' }, 'resend'),
    row2('S4-BOUND-PASSED', { hasDoubt: 'true', cls: '"bounded"', read: '"not_found"', pastBound: 'true' }, 'absent'),
    row2('S5-EXPIRED', { hasDoubt: 'true', native: 'true', cls: '"manual", "state_check"', pastWindow: 'true' }, 'expired'),
    row2('S6-HOLD', { hasDoubt: 'true' }, 'hold'),
    row2('S7-CLEAR', { hasDoubt: 'false' }, 'run'),
  ],
});

/** sha256 of the pinned @2 table. Changing a cell changes this; update it only with a reviewed design change. */
export const WRITE_SETTLE_SHA256 = 'fa0c2672d3c8bfeb09aa3d1306d40689b522475c3feac3eca1ae8f0488273a41';

export function writeSettleSha(jdm: unknown = WRITE_SETTLE_JDM): string {
  return createHash('sha256').update(JSON.stringify(jdm)).digest('hex');
}

/** I10/J13: throws when the table in code is not the pinned one (and when @1 drifted). The gateway calls it in its constructor. */
export function assertWriteSettlePinned(jdm: unknown = WRITE_SETTLE_JDM, v1: unknown = WRITE_SETTLE_V1_JDM): void {
  const sha = writeSettleSha(jdm);
  if (sha !== WRITE_SETTLE_SHA256) {
    throw new Error(`write_settle@${WRITE_SETTLE_VERSION} is not the pinned table (sha256 ${sha}, pinned ${WRITE_SETTLE_SHA256}); the gateway does not start`);
  }
  const sha1 = writeSettleSha(v1);
  if (sha1 !== WRITE_SETTLE_V1_SHA256) {
    throw new Error(`write_settle@1 changed (sha256 ${sha1}, pinned ${WRITE_SETTLE_V1_SHA256}); @1 rows are unchanged by design (E8)`);
  }
}

export interface WriteSettleDecision {
  action: SettleAction | 'fault';
  /** The row id (`S1-REPLAY` ... `S7-CLEAR`), or `WRITE_SETTLE_FAULT`. */
  rule: string;
}

const OutputSchema = z.object({
  action: z.enum(['replay', 'found', 'holds', 'guarded', 'resend', 'absent', 'expired', 'hold', 'run']),
  rule: z.enum(['S1-REPLAY', 'S2-FOUND', 'S2-HOLDS', 'S3-GUARDED', 'S3-KEYED', 'S4-BOUND-PASSED', 'S5-EXPIRED', 'S6-HOLD', 'S7-CLEAR']),
});

/** Each action belongs to exactly one row, so an answer whose action and rule disagree is off-schema. */
const RULE_OF: Record<SettleAction, string> = {
  replay: 'S1-REPLAY', found: 'S2-FOUND', holds: 'S2-HOLDS', guarded: 'S3-GUARDED', resend: 'S3-KEYED',
  absent: 'S4-BOUND-PASSED', expired: 'S5-EXPIRED', hold: 'S6-HOLD', run: 'S7-CLEAR',
};

const FAULT: WriteSettleDecision = { action: 'fault', rule: 'WRITE_SETTLE_FAULT' };

let engine: { zen: ZenEngine; content: ZenDecisionContent } | null | undefined;
function engineFor(): { zen: ZenEngine; content: ZenDecisionContent } | null {
  if (engine !== undefined) return engine;
  try {
    engine = { zen: new ZenEngine(), content: new ZenDecisionContent(WRITE_SETTLE_JDM as object) };
  } catch {
    engine = null;
  }
  return engine;
}

/** Runs `write_settle@2` on the facts. Only the pinned table is ever evaluated; any error is a FAULT. */
export async function decideWriteSettle(facts: WriteSettleFacts): Promise<WriteSettleDecision> {
  const e = engineFor();
  if (!e) return FAULT;
  try {
    const response = await e.zen.createDecision(e.content).evaluate({ ...facts });
    const parsed = OutputSchema.safeParse(response.result);
    if (!parsed.success || parsed.data.rule !== RULE_OF[parsed.data.action]) return FAULT;
    return parsed.data;
  } catch {
    return FAULT;
  }
}

/** The verdict a `settled` row records for each action that settles an earlier attempt. */
export const SETTLE_VERDICT: Partial<Record<SettleAction, SettleVerdict>> = {
  // `holds` never vouches that the earlier attempt landed (someone else may have made the change).
  found: 'happened', holds: 'holds', guarded: 'resent', resend: 'resent', absent: 'absent', expired: 'expired',
};

/** A tool's settle class and window (section 3.1). `contract` is a connector tool's R4 declaration holder. */
export interface SettleShape {
  native: boolean;
  cls: SettleClass;
  /** Look-alike window and hold exit in ms; null = unlimited (a connector `manual` tool keeps HX-5's permanence). */
  windowMs: number | null;
  /** The bounded class's in-flight bound, else null. */
  maxInFlightMs: number | null;
}

export function settleShapeOf(input: { native: boolean; hasKeyFloorReader: boolean; hasStateCheck?: boolean; exactlyOnce?: ExactlyOnce }): SettleShape {
  if (input.native) {
    const cls: SettleClass = input.hasKeyFloorReader ? 'vendor_key' : input.hasStateCheck ? 'state_check' : 'manual';
    return { native: true, cls, windowMs: requiredDedupeWindowMs({}), maxInFlightMs: null };
  }
  const declared = exactlyOnceOf({ exactlyOnce: input.exactlyOnce });
  if (declared.kind === 'manual') return { native: false, cls: 'manual', windowMs: null, maxInFlightMs: null };
  return {
    native: false,
    cls: declared.kind,
    windowMs: requiredDedupeWindowMs({ exactlyOnce: declared }),
    maxInFlightMs: declared.kind === 'bounded' ? declared.maxInFlightMs : null,
  };
}

/** The table's facts, from the two reads, the read by `k0` and the clock. Pure. */
export function settleFactsOf(history: IntentHistory, shape: SettleShape, read: SettleRead, nowMs: number, guarded = false): WriteSettleFacts {
  const t0 = history.doubt?.recordedAtMs;
  return {
    hasDoubt: history.doubt !== null,
    hasDone: history.done !== null,
    cls: shape.cls,
    native: shape.native,
    read: history.doubt ? read : 'none',
    pastBound: t0 !== undefined && shape.maxInFlightMs !== null && nowMs >= t0 + shape.maxInFlightMs,
    pastWindow: t0 !== undefined && shape.windowMs !== null && nowMs >= t0 + shape.windowMs,
    guarded: history.doubt !== null && shape.cls === 'state_check' && guarded,
  };
}

/** When a held attempt is looked at again: the earlier of the bound and the window; null = never (connector `manual`). */
export function recheckAtMs(t0: number, shape: SettleShape): number | null {
  const ends = [shape.maxInFlightMs, shape.windowMs].filter((v): v is number => v !== null).map((v) => t0 + v);
  return ends.length > 0 ? Math.min(...ends) : null;
}
