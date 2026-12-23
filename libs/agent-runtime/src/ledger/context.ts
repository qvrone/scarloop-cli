/**
 * The correlation envelope every governed run carries.
 *
 * WHY THIS EXISTS
 *
 * `RunContext` (types.ts) is the *runtime* slice: the fields `ToolGateway` and
 * the agent loop need in hand while a turn executes. It grew from the voice
 * path, so it is optional almost everywhere and says nothing about which
 * channel the work arrived on or how sensitive it is.
 *
 * P1 needs a different thing: one shape that a software run, a widget chat, a
 * voice call and a background worker all serialise identically, so a stored
 * event can be attributed years later without knowing which subsystem wrote it.
 * That is this file. It does not replace `RunContext` — `RunContext` stays the
 * in-process argument, and `executionContextFromRunContext` lifts it.
 *
 * WHAT IS DELIBERATELY REQUIRED
 *
 * `workspaceId`, `channel`, `sensitivity` and `authorization.executionMode`
 * have no defaults. Every one of them has a "safe" value that would be wrong to
 * assume: an absent workspace must not read as "all workspaces", an absent
 * sensitivity must not read as "public", and an absent execution mode must not
 * read as "bypass". A missing field fails to parse instead.
 */
import { z } from 'zod';

import type { ExecutionMode, RunContext } from '../types.js';

/** Bumped only when a stored envelope stops being readable by the old parser. */
export const EXECUTION_CONTEXT_VERSION = 1;

/**
 * Where the work arrived from.
 */
export const EXECUTION_CHANNELS = [
  'software',
  'widget',
  'voice',
  'email',
  'operator',
  'workflow',
  'api',
] as const;
export type ExecutionChannel = (typeof EXECUTION_CHANNELS)[number];

/** Who is acting. `user` is the signed-in operator; `subject` is the end customer. */
export const ACTOR_KINDS = ['user', 'agent', 'system', 'connector'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/**
 * How far a payload may travel. Drives redaction and export decisions later;
 * recorded now so old events do not have to be re-classified retroactively.
 */
export const SENSITIVITY_LEVELS = ['public', 'internal', 'confidential', 'restricted'] as const;
export type SensitivityLevel = (typeof SENSITIVITY_LEVELS)[number];

export const ActorRefSchema = z
  .object({
    kind: z.enum(ACTOR_KINDS),
    /** Internal UUID or stable identifier. Never an email — see RunContext.userId. */
    id: z.string().min(1).optional(),
    /** Clerk `sub`, when the session came from Clerk. */
    clerkUserId: z.string().min(1).optional(),
  })
  .strip();
export type ActorRef = z.infer<typeof ActorRefSchema>;

export const AuthorizationSchema = z
  .object({
    executionMode: z.enum(['assisted', 'supervised', 'bypass']),
    /** Capability names granted for this context. Empty means "registry defaults only". */
    scopes: z.array(z.string().min(1)).default([]),
    /** The approval row that unlocked an elevated mode, when one did. */
    approvalId: z.uuid().optional(),
  })
  .strip();
export type Authorization = z.infer<typeof AuthorizationSchema>;

export const ExecutionContextSchema = z
  .object({
    contractVersion: z.literal(EXECUTION_CONTEXT_VERSION),
    workspaceId: z.uuid(),
    actor: ActorRefSchema,
    /** End customer (caller / visitor), not the operator. Not a uuid by rule. */
    subjectId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    channel: z.enum(EXECUTION_CHANNELS),
    authorization: AuthorizationSchema,
    /** Absent means "use the workspace default", not "English". */
    locale: z.string().min(2).optional(),
    sensitivity: z.enum(SENSITIVITY_LEVELS),
  })
  .strip();
export type ExecutionContext = z.infer<typeof ExecutionContextSchema>;

export interface ExecutionContextOrigin {
  channel: ExecutionChannel;
  sensitivity: SensitivityLevel;
  scopes?: string[];
  /** Belongs to the arrival, not to `RunContext`, which has no locale. */
  locale?: string;
}

/**
 * Lift the in-process `RunContext` into the durable envelope.
 *
 * Throws on a missing workspace rather than emitting an unscoped context: an unscoped context is the bug that shipped
 * three times, and it fails as zero rows rather than as an error unless something raises here.
 */
export function executionContextFromRunContext(
  context: Pick<
    RunContext,
    'workspaceId' | 'userId' | 'clerkUserId' | 'sessionId' | 'subjectId' | 'executionMode' | 'approvalId'
  >,
  origin: ExecutionContextOrigin,
): ExecutionContext {
  if (!context.workspaceId) {
    throw new Error('executionContextFromRunContext: workspaceId is required');
  }

  const executionMode: ExecutionMode = context.executionMode ?? 'assisted';
  const actor: ActorRef = context.userId
    ? { kind: 'user', id: context.userId, ...(context.clerkUserId ? { clerkUserId: context.clerkUserId } : {}) }
    : { kind: 'system' };

  return ExecutionContextSchema.parse({
    contractVersion: EXECUTION_CONTEXT_VERSION,
    workspaceId: context.workspaceId,
    actor,
    ...(context.subjectId ? { subjectId: context.subjectId } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    channel: origin.channel,
    ...(origin.locale ? { locale: origin.locale } : {}),
    authorization: {
      executionMode,
      scopes: origin.scopes ?? [],
      ...(context.approvalId ? { approvalId: context.approvalId } : {}),
    },
    sensitivity: origin.sensitivity,
  });
}
