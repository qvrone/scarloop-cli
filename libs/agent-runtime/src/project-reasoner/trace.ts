/**
 * The CAPTURE: one line per symbolic evaluation, written locally. A line is a RECORD of what the reasoner did, not an
 * answer key. It holds only closed-vocabulary content (kind names, fact keys, phase ids, verdict and row names,
 * counts), never the person's words or the project name (a short hash stands in), so it can be replayed with no model
 * and shared without leaking text. `captureGaps` is the detector that a missing line is never read as "no requests
 * yet": it compares the run ids the host says it evaluated with the run ids that reached the sink.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, statSync } from 'node:fs';
import { PROGRAM_TEXT } from './program.js';
import { sha256 } from './knowledge.js';
import { deriveProject, type Derivation } from './reason.js';
import type { KnowledgeSet, ProjectFacts } from './schema.js';

export const TRACE_CAP_BYTES = 2_000_000;
const h = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 12);

export interface TraceLine {
  v: 1;
  runId: string;
  project_hash: string;
  program_sha: string;
  kinds: string[];
  has: string[]; lacks: string[]; skip: string[]; done: string[]; off: string[]; denied: string[];
  complete: boolean;
  limit?: string;
  verdict: string;
  rule: string;
  flags: { has_kind: boolean; kb_bad: boolean; any_missing: boolean; any_ask: boolean };
  order: string[];
  missing: number;
  ask: number;
  due: number;
  /** No model touched this record. */
  lm: null;
}

export const PROGRAM_SHA = sha256(PROGRAM_TEXT);

export function traceLineOf(d: Derivation, runId: string): TraceLine {
  const f = d.facts;
  return {
    v: 1, runId, project_hash: h(f.project), program_sha: PROGRAM_SHA, kinds: [...f.kinds].sort(),
    has: f.has, lacks: f.lacks, skip: f.skip, done: f.done, off: f.off, denied: f.denied,
    complete: d.complete, ...(d.limit ? { limit: d.limit } : {}), verdict: d.verdict, rule: d.rule,
    flags: { has_kind: d.inputs.has_kind, kb_bad: d.inputs.kb_bad, any_missing: d.inputs.any_missing, any_ask: d.inputs.any_ask },
    order: d.order, missing: d.missing.length, ask: d.ask.length + d.askCond.length + d.askCheck.length + d.askPhase.length, due: d.due.length, lm: null,
  };
}

/** Where lines go. `write` returns what happened; a sink error is never swallowed by the caller (the bench treats one as a harness fault). */
export interface TraceSink { write(line: TraceLine): 'ok' | 'full' | 'error'; readonly lines: readonly TraceLine[]; errors: number }

export class MemorySink implements TraceSink {
  readonly lines: TraceLine[] = [];
  errors = 0;
  private bytes = 0;
  constructor(private readonly capBytes: number = TRACE_CAP_BYTES) {}
  write(line: TraceLine): 'ok' | 'full' {
    const text = JSON.stringify(line) + '\n';
    if (this.bytes + text.length > this.capBytes) { this.errors += 1; return 'full'; }
    this.bytes += text.length;
    this.lines.push(line);
    return 'ok';
  }
}

/** One file, capped: when the next line would pass the cap the writer STOPS (no rotation, nothing deleted) and counts an error. */
export class FileSink implements TraceSink {
  readonly lines: TraceLine[] = [];
  errors = 0;
  constructor(private readonly path: string, private readonly capBytes: number = TRACE_CAP_BYTES) {}
  write(line: TraceLine): 'ok' | 'full' | 'error' {
    const text = JSON.stringify(line) + '\n';
    try {
      const size = existsSync(this.path) ? statSync(this.path).size : 0;
      if (size + text.length > this.capBytes) { this.errors += 1; return 'full'; }
      appendFileSync(this.path, text, { mode: 0o600 });
      this.lines.push(line);
      return 'ok';
    } catch {
      this.errors += 1;
      return 'error';
    }
  }
}

export interface CaptureGaps { missingLines: string[]; unexpectedLines: string[]; duplicateLines: string[] }

/** Every evaluated run must have exactly one line, and no line may exist for a run nobody evaluated. */
export function captureGaps(evaluatedRunIds: readonly string[], lines: readonly TraceLine[]): CaptureGaps {
  const count = new Map<string, number>();
  for (const l of lines) count.set(l.runId, (count.get(l.runId) ?? 0) + 1);
  const ran = new Set(evaluatedRunIds);
  return {
    missingLines: evaluatedRunIds.filter((r) => !count.has(r)),
    unexpectedLines: [...count.keys()].filter((r) => !ran.has(r)),
    duplicateLines: [...count.entries()].filter(([, n]) => n > 1).map(([r]) => r),
  };
}

/** Replay one recorded line through today's reasoner with no model: what it would say now, and what changed. */
export async function replayLine(ks: KnowledgeSet, line: TraceLine): Promise<{ same: boolean; diff: string[]; now: TraceLine }> {
  const facts: ProjectFacts = { project: 'replay', kinds: line.kinds, has: line.has, lacks: line.lacks, skip: line.skip, done: line.done, off: line.off, denied: line.denied };
  const d = await deriveProject(ks, facts);
  const now = traceLineOf(d, line.runId);
  const diff: string[] = [];
  for (const k of ['verdict', 'rule', 'complete', 'missing', 'ask', 'due'] as const) if (JSON.stringify(now[k]) !== JSON.stringify(line[k])) diff.push(`${k}: ${JSON.stringify(line[k])} -> ${JSON.stringify(now[k])}`);
  if (JSON.stringify(now.order) !== JSON.stringify(line.order)) diff.push(`order: ${line.order.join(',')} -> ${now.order.join(',')}`);
  if (JSON.stringify(now.flags) !== JSON.stringify(line.flags)) diff.push('flags changed');
  return { same: diff.length === 0, diff, now };
}
