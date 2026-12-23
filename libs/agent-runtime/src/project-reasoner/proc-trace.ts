/**
 * The CAPTURE of the procedure reasoner: one line per evaluation, written locally. A line is a RECORD of what the
 * reasoner did, not an answer key. It holds closed-vocabulary content only (kind names, fact keys, step ids, verdict
 * and row names, counts): never the person's words and never a value (a fact VALUE never enters the reasoner). Mode
 * 0600, 2 MB cap and STOP (no rotation, nothing deleted), never sent anywhere. `procCaptureGaps` is the detector that
 * a missing line is never read as "no requests yet".
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, statSync } from 'node:fs';
import { PROGRAM_TEXT } from './program.js';
import { sha256 } from './knowledge.js';
import { P0_TEXT } from './select-program.js';
import { P0_JDM } from './select-table.js';
import { deriveProcedure, type ProcDerivation, type ProcFacts } from './derive.js';
import type { KnowledgeSet } from './schema.js';

export const PROC_TRACE_CAP_BYTES = 2_000_000;
export const P0_SHA = sha256(P0_TEXT);
export const P1_SHA = sha256(PROGRAM_TEXT);
export const P0_TABLE_SHA = sha256(JSON.stringify(P0_JDM));

export interface ProcTraceLine {
  v: 1;
  runId: string;
  kind: 'pass0' | 'table' | 'pass1';
  program_sha: string;
  table_sha?: string;
  knowledge_hash: string;
  /** keys only: no value ever enters the reasoner */
  input: { task_class: string | null; has: string[]; has_obs: string[]; lacks: string[]; want_stated: string[]; tool_offered: string[]; done: string[]; failed_check: string[]; attempts: Array<[string, number]>; skip: string[]; denied: string[] };
  output: Record<string, unknown>;
  rule: string;
  us: number;
  /** No model touched this record. */
  lm: null;
}

export const knowledgeHashOf = (ks: KnowledgeSet): string => sha256(JSON.stringify(ks.kinds.map((k) => [k.kind, k.facts.map((r) => [r.rel, r.args])]))).slice(0, 16);
const h = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 12);

const inputOf = (f: ProcFacts): ProcTraceLine['input'] => ({
  task_class: f.task_class, has: [...f.has].sort(), has_obs: [...f.has_obs].sort(), lacks: [...f.lacks].sort(), want_stated: [...f.want_stated].sort(), tool_offered: [...f.tool_offered].sort(),
  done: [...f.done].sort(), failed_check: [...f.failed_check].sort(), attempts: Object.entries(f.attempts).sort(([a], [b]) => (a < b ? -1 : 1)), skip: [...f.skip].sort(), denied: [...f.denied].sort(),
});

/** The lines one derivation produces: pass 0, its table, and pass 1 when it ran. `us` is the whole derivation's time, passed in. */
export function procTraceLines(d: ProcDerivation, ks: KnowledgeSet, runId: string, us: number): ProcTraceLine[] {
  const base = { v: 1 as const, runId, knowledge_hash: knowledgeHashOf(ks), input: inputOf(d.facts), us, lm: null };
  const names = (pred: string) => d.p0(pred).map((t) => t.join(' ')).sort();
  const lines: ProcTraceLine[] = [
    { ...base, kind: 'pass0', program_sha: P0_SHA, rule: d.rule0, output: { complete: d.complete, chosen: d.chosen, off: d.off, reopen: names('reopen'), escalate: names('escalate'), verify_due: names('verify_due'), want_open: names('want_open') } },
    { ...base, kind: 'table', program_sha: P0_SHA, table_sha: P0_TABLE_SHA, rule: d.rule0, output: { flags: d.flags, verdict: d.verdict0 } },
  ];
  if (d.p1) lines.push({ ...base, kind: 'pass1', program_sha: P1_SHA, rule: d.p1.rule, output: { verdict: d.p1.verdict, order: d.p1.order, startable: d.p1.startable, due: d.p1.due.length, missing: d.p1.missing.length } });
  return lines;
}

export interface ProcTraceSink { write(line: ProcTraceLine): 'ok' | 'full' | 'error'; readonly lines: readonly ProcTraceLine[]; errors: number }

export class ProcMemorySink implements ProcTraceSink {
  readonly lines: ProcTraceLine[] = [];
  errors = 0;
  private bytes = 0;
  constructor(private readonly capBytes: number = PROC_TRACE_CAP_BYTES) {}
  write(line: ProcTraceLine): 'ok' | 'full' {
    const text = JSON.stringify(line) + '\n';
    if (this.bytes + text.length > this.capBytes) { this.errors += 1; return 'full'; }
    this.bytes += text.length;
    this.lines.push(line);
    return 'ok';
  }
}

/** One file, capped: when the next line would pass the cap the writer STOPS (no rotation, nothing deleted) and counts an error. Mode 0600. */
export class ProcFileSink implements ProcTraceSink {
  readonly lines: ProcTraceLine[] = [];
  errors = 0;
  constructor(private readonly path: string, private readonly capBytes: number = PROC_TRACE_CAP_BYTES) {}
  write(line: ProcTraceLine): 'ok' | 'full' | 'error' {
    const text = JSON.stringify(line) + '\n';
    try {
      const size = existsSync(this.path) ? statSync(this.path).size : 0;
      if (size + text.length > this.capBytes) { this.errors += 1; return 'full'; }
      appendFileSync(this.path, text, { mode: 0o600 });
      this.lines.push(line);
      return 'ok';
    } catch { this.errors += 1; return 'error'; }
  }
}

/** Every evaluated run must have exactly its lines (2 or 3), and no line may exist for a run nobody evaluated. */
export function procCaptureGaps(evaluated: ReadonlyArray<{ runId: string; passes: number }>, lines: readonly ProcTraceLine[]): { missing: string[]; unexpected: string[]; short: string[] } {
  const count = new Map<string, number>();
  for (const l of lines) count.set(l.runId, (count.get(l.runId) ?? 0) + 1);
  const ran = new Map(evaluated.map((e) => [e.runId, e.passes]));
  return {
    missing: evaluated.filter((e) => !count.has(e.runId)).map((e) => e.runId),
    unexpected: [...count.keys()].filter((r) => !ran.has(r)),
    short: evaluated.filter((e) => count.has(e.runId) && count.get(e.runId) !== e.passes).map((e) => e.runId),
  };
}

/** Replay one recorded line set through today's reasoner with no model: does it say the same thing now? */
export async function replayProc(ks: KnowledgeSet, lines: readonly ProcTraceLine[]): Promise<{ same: boolean; diff: string[] }> {
  const first = lines[0]!;
  const facts: ProcFacts = { ...first.input, attempts: Object.fromEntries(first.input.attempts) };
  const d = await deriveProcedure(ks, facts);
  const now = procTraceLines(d, ks, first.runId, 0);
  const diff: string[] = [];
  if (now.length !== lines.length) diff.push(`passes: ${lines.length} -> ${now.length}`);
  for (const [i, l] of lines.entries()) {
    const n = now[i];
    if (!n) continue;
    if (n.rule !== l.rule) diff.push(`${l.kind} rule: ${l.rule} -> ${n.rule}`);
    if (JSON.stringify(n.output) !== JSON.stringify(l.output)) diff.push(`${l.kind} output changed`);
  }
  void h;
  return { same: diff.length === 0, diff };
}
