/**
 * §3.1: the `reasoning@1` report, as a strict zod schema. One report per run (stage `live` after an accepted goal,
 * `final` at the end): the goal as the engine read it back, the plan it derived, what is missing, each check, the
 * actions and the proof. Every piece of words is a list of segments, each with its origin (D1, D3): text -> `rule`
 * the engine's own words name -> `proposed` a predicate the model named var -> `proposed` an unbound variable's own
 * (model-chosen) name const -> `proposed` a constant, or a value bound by `=`, a derived predicate, a comparison or a
 * built-in bound -> `fact` a value a positive literal of an observed relation bound, with its class and source masked
 * a value its role hides (D6, RS1a3): `pii`, an undeclared field, or a value the person stated.
 *                         It has no value at all, only the words of its kind ("a phone number"); a masked fact keeps its
 *                         class and source, a masked proposal has neither.
 * The schema itself refuses a segment whose kind and origin disagree, and a fact with no class. Bounds are D13's.
 */
import { z } from 'zod';
import { MASK_KINDS } from './mask-words.js';

export const REASONING_V = 'reasoning@1';

/** D13 (DESIGN). Lists not named in D13 (missing items, must-stay-false, caveats, actions, looked) take the nearest named bound. */
export const REASONING_BOUNDS = Object.freeze({
  bytes: 24 * 1024,
  goalChars: 1_200,
  gaps: 8,
  steps: 24,
  checks: 48,
  proofLines: 40,
  segsPerLine: 40,
  stringChars: 300,
  valueChars: 120,
  whyLines: 24,
  items: 24,
  mustStayFalse: 24,
  caveats: 8,
  actions: 32,
  looked: 16,
  usedKept: 8,
  weakest: 8,
});
const B = REASONING_BOUNDS;

/** §3.3: the closed list of goal states. */
export const GOAL_STATES = ['written', 'refused_only', 'none_written', 'off', 'replayed', 'skipped', 'stopped', 'stopped_budget', 'abstained', 'not_written'] as const;
export type GoalState = (typeof GOAL_STATES)[number];

const value = z.union([z.string().max(B.valueChars), z.number().finite()]);

export const reasoningSegSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('text'), v: z.string().max(B.stringChars), origin: z.literal('rule') }).strict(),
  z.object({ t: z.literal('name'), v: z.string().max(B.valueChars), origin: z.literal('proposed') }).strict(),
  z.object({ t: z.literal('var'), v: z.string().max(B.valueChars), origin: z.literal('proposed') }).strict(),
  z.object({ t: z.literal('const'), v: value, origin: z.literal('proposed') }).strict(),
  z.object({
    t: z.literal('bound'), v: value, origin: z.literal('fact'), cls: z.enum(['seen', 'said', 'quoted']), source: z.string().min(1).max(B.valueChars),
    readAt: z.string().max(40).optional(), role: z.string().max(40).optional(),
  }).strict(),
  z.object({
    t: z.literal('masked'), origin: z.enum(['fact', 'proposed']), role: z.enum(['pii', 'undeclared', 'stated']), kind: z.enum(MASK_KINDS),
    cls: z.enum(['seen', 'said', 'quoted']).optional(), source: z.string().min(1).max(B.valueChars).optional(),
  }).strict().refine((s) => (s.origin === 'fact') === (s.cls !== undefined && s.source !== undefined) && (s.cls === undefined) === (s.source === undefined), {
    message: 'a masked fact keeps its class and source; a masked proposal has neither',
  }),
]);
export type ReasoningSeg = z.infer<typeof reasoningSegSchema>;

const line = z.array(reasoningSegSchema).max(B.segsPerLine);
/** A list of lines that may end with one more line, "N more". */
const lines = (cap: number) => z.array(line).max(cap + 1);
const count = z.number().int().min(0);

const step = z.object({
  n: z.number().int().min(1), key: z.string().min(1).max(64), words: line, tool: reasoningSegSchema,
  state: z.enum(['done', 'next', 'later', 'not_checked']),
}).strict();
const check = z.object({ key: z.string().min(1).max(64), words: line, verdict: z.enum(['held', 'not_held', 'not_run', 'not_observed', 'unknown']) }).strict();
const item = z.object({ words: line, kind: z.enum(['not_held', 'not_run', 'not_observed', 'blocked']) }).strict();
const looked = z.object({ source: z.string().min(1).max(B.valueChars), outcome: z.string().max(40) }).strict();
const action = z.object({
  words: line, readBack: z.enum(['verified', 'unverified', 'not_done']), reason: z.string().max(40), auditId: z.string().max(128).nullable(),
}).strict();
const trust = z.union([
  z.literal('unchecked'),
  z.object({
    rank: z.number().int().min(1).max(3).nullable(),
    weakest: z.array(z.object({ relation: z.string().min(1).max(B.valueChars), cls: z.enum(['seen', 'said', 'quoted', 'model']) }).strict()).max(B.weakest),
    positiveSeen: z.boolean(), ownOnly: z.boolean(),
  }).strict(),
]);

export const reasoningSchema = z.object({
  v: z.literal(REASONING_V),
  runId: z.string().min(1).max(128),
  tier: z.enum(['server_observed', 'device_reported']),
  stage: z.enum(['live', 'final']),
  builtAt: z.string().max(40),
  goal: z.object({
    state: z.enum(GOAL_STATES),
    words: lines(Number.MAX_SAFE_INTEGER),
    revisions: count,
    usedKept: lines(B.usedKept),
    gaps: lines(B.gaps),
  }).strict(),
  plan: z.object({
    status: z.enum(['proven', 'open', 'stuck', 'unknown', 'none']),
    option: count,
    revision: count,
    orderRule: line,
    steps: z.array(step).max(B.steps),
    mustStayFalse: lines(B.mustStayFalse),
    why: line.optional(),
  }).strict(),
  missing: z.object({
    items: z.array(item).max(B.items),
    /** The why-not trace (D1c): what held, then the first thing that did not, down to the missing observed fact. */
    why: lines(B.whyLines),
    looked: z.array(looked).max(B.looked),
  }).strict(),
  checks: z.array(check).max(B.checks),
  actions: z.array(action).max(B.actions),
  proof: z.object({
    status: z.enum(['proven', 'not_proven', 'not_observed', 'unknown', 'none']),
    trust: trust.optional(),
    words: lines(B.proofLines),
    caveats: z.array(line).max(B.caveats),
    readBack: z.object({ effects: count, verified: count, unverified: count, notDone: count }).strict(),
    observed: z.object({ complete: z.boolean(), unobserved: z.array(line).max(B.items) }).strict(),
  }).strict(),
  /** How many records a list of records left out ("N more"). */
  more: z.object({ steps: count, checks: count, items: count, actions: count, looked: count }).partial().strict().optional(),
}).strict().superRefine((r, ctx) => {
  const chars = r.goal.words.reduce((n, l) => n + l.reduce((m, s) => m + (s.t === 'masked' ? s.kind.length : String(s.v).length), 0) + 1, 0);
  if (chars > B.goalChars + 40) ctx.addIssue({ code: 'custom', message: `goal words are ${chars} characters (bound ${B.goalChars})` });
  const size = Buffer.byteLength(JSON.stringify(r), 'utf8');
  if (size > B.bytes) ctx.addIssue({ code: 'custom', message: `the report is ${size} bytes (bound ${B.bytes})` });
});
export type Reasoning = z.infer<typeof reasoningSchema>;

/** §3.2.3: the closed map of proof status words; `unknown` is neither proven nor failed. */
export const PROOF_STATUS_WORDS: Readonly<Record<Reasoning['proof']['status'], string>> = Object.freeze({
  proven: 'proven',
  not_proven: 'not proven',
  not_observed: 'no condition failed, but not everything could be observed',
  unknown: 'could not check (the check stopped at a limit)',
  none: 'nothing checked the request as a whole',
});

// ─── D5, §3.5.5-6: when the reasoning of a run cannot be shown (RS1a3: the words and their schema; used from RS1b2/RS1b3) ──

/** What the route answers when it shows no report: no row and none expected; no row though one was; rows, none verified. */
export const REASONING_RECORDS = ['none', 'not_kept', 'unverified'] as const;
export type ReasoningRecord = (typeof REASONING_RECORDS)[number];
/** The final snapshot field of a run's stream: the row was written and read back; it was expected and is not; none. */
export const REASONING_SNAPSHOTS = ['kept', 'not_kept', 'none'] as const;
export type ReasoningSnapshot = (typeof REASONING_SNAPSHOTS)[number];

/** The words a person reads for each (null: nothing is drawn). */
export const REASONING_RECORD_WORDS: Readonly<Record<ReasoningRecord | ReasoningSnapshot, string | null>> = Object.freeze({
  kept: null,
  none: null,
  not_kept: 'not kept',
  unverified: 'could not be verified',
});

/** `GET /api/runs/:runId/reasoning` (RS1b3): the verified report, or which of the three it is. */
export const reasoningRouteSchema = z.union([
  z.object({ record: z.literal('kept'), report: reasoningSchema }).strict(),
  z.object({ record: z.enum(REASONING_RECORDS) }).strict(),
]);
export type ReasoningRouteAnswer = z.infer<typeof reasoningRouteSchema>;
/** The final snapshot's `reasoning` field (RS1b2). The stream reads back its own row, so it never says unverified. */
export const reasoningSnapshotSchema = z.enum(REASONING_SNAPSHOTS);
