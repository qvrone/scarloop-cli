import { z } from 'zod';
import type { ExecutionMode } from '../types.js';

/**
 * Playbook schema — OKF-shaped frontmatter plus a markdown body.
 *
 * The field names deliberately mirror the Open Knowledge Format so that
 * exporting real OKF bundles later is a serialiser rather than a migration.
 */

export const EXECUTION_MODES = ['assisted', 'supervised', 'bypass'] as const;

/** Frontmatter as authored. `version`/`validFrom` are assigned by the store. */
export const playbookSchema = z.object({
  // --- OKF core ---
  type: z.string().min(1, 'type is required'),
  title: z.string().min(1, 'title is required'),
  description: z.string().optional(),
  tags: z.array(z.string()).default([]),

  // --- identity ---
  playbookKey: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9_-]*$/, 'playbookKey must be lowercase slug'),

  // --- agent wiring ---
  intentTriggers: z.array(z.string().min(1)).default([]),
  toolAllowlist: z.array(z.string().min(1)).default([]),
  decisionTableRef: z.string().min(1).optional(),
  executionMode: z.enum(EXECUTION_MODES).default('assisted'),
  evalDatasetRef: z.string().min(1).optional(),

  body: z.string().default(''),
});

export type PlaybookInput = z.input<typeof playbookSchema>;
export type Playbook = z.output<typeof playbookSchema>;

export interface StoredPlaybook extends Playbook {
  id: string;
  workspaceId: string;
  version: number;
  createdBy: string;
  createdAt: Date;
  validFrom: Date;
  /** Null while this is the live version. */
  validTo: Date | null;
}

export type LintSeverity = 'error' | 'warning' | 'info';

export interface LintFinding {
  playbookKey: string;
  /** The other playbook, when the finding is about a pair. */
  relatedPlaybookKey?: string;
  severity: LintSeverity;
  /** Stable machine code for logs and dashboards. */
  code: LintCode;
  /** Human-readable. The tenant acts on this, so it must name both sides. */
  message: string;
}

/** A persisted lint finding, as read back from the store. */
export interface StoredLintFinding extends LintFinding {
  id: string;
  workspaceId: string;
  detectedAt: Date;
}

export type LintCode =
  | 'DUPLICATE_INTENT_DIFFERENT_MODE'
  | 'OVERLAPPING_TRIGGERS_DIFFERENT_TABLE'
  | 'CONFLICTING_THRESHOLD'
  | 'POSSIBLE_OVERLAP'
  | 'UNKNOWN_TOOL_IN_ALLOWLIST';

export class PlaybookValidationError extends Error {
  readonly code: string;
  readonly issues: string[];

  constructor(code: string, message: string, issues: string[] = []) {
    super(message);
    this.name = 'PlaybookValidationError';
    this.code = code;
    this.issues = issues;
  }
}

export type { ExecutionMode };
