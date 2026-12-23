/**
 * The held-out tests, which the learner never wrote and never sees.
 *
 * The evaluator splits a pattern's occurrences, not the learner: ordered by sha256 of the run id, the first
 * ceil(n/3) (at least one) are held out and only the rest go to the learner. Each held-out occurrence is one test,
 * built from the recording alone: the candidate is run on the recorded inputs against a replay of the recorded calls,
 * and passes only when it makes exactly the recorded calls (same tools, same arguments, same count, same order) and
 * returns every value of the recorded final result. A literal the learner guessed from its training runs, a wrong
 * reference, a missing or extra step or a wrong output all fail here.
 */
import { createHash } from 'node:crypto';
import { runProgram } from './program.js';
import type { Occurrence } from './miner.js';
import type { LearnedToolSpec } from './spec.js';

export interface Split { training: Occurrence[]; heldOut: Occurrence[] }
export interface HeldOutReport { cases: number; passed: number; failures: { runId: string; reason: string }[] }

const order = (runId: string) => createHash('sha256').update(runId).digest('hex');

/** The evaluator's split. Undefined when there is not at least one held-out and two training occurrences. */
export function splitOccurrences(occurrences: readonly Occurrence[]): Split | undefined {
  const sorted = [...occurrences].sort((a, b) => order(a.runId).localeCompare(order(b.runId)));
  const held = Math.max(1, Math.ceil(sorted.length / 3));
  const split = { heldOut: sorted.slice(0, held), training: sorted.slice(held) };
  return split.training.length >= 2 ? split : undefined;
}

function sameArgs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

class Mismatch extends Error {}

async function runCase(spec: LearnedToolSpec, occ: Occurrence): Promise<string | undefined> {
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(spec.inputSchema.properties)) {
    const at = spec.steps.findIndex((s) => Object.values(s.args).some((v) => typeof v === 'object' && v.$ref === `input.${key}`));
    const arg = at < 0 ? undefined : Object.entries(spec.steps[at]!.args).find(([, v]) => typeof v === 'object' && v.$ref === `input.${key}`)?.[0];
    const value = at < 0 || !arg ? undefined : occ.calls[at]?.args[arg];
    if (value !== undefined) input[key] = value;
  }
  let c = 0;
  try {
    const output = await runProgram(spec, input, async (tool, args) => {
      const expected = occ.calls[c];
      if (!expected) throw new Mismatch(`call ${c} (${tool}) is not in the recording`);
      if (expected.tool !== tool) throw new Mismatch(`call ${c}: ${tool}, recorded ${expected.tool}`);
      if (!sameArgs(args, expected.args)) throw new Mismatch(`call ${c}: ${tool} arguments differ from the recording`);
      c += 1;
      return expected.result;
    });
    if (c !== occ.calls.length) return `made ${c} calls, recorded ${occ.calls.length}`;
    const last = occ.calls.at(-1)!.result;
    const values = Object.values(output);
    for (const [k, v] of Object.entries(last)) if (!values.includes(v)) return `output lacks the recorded final ${k}`;
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function runHeldOut(spec: LearnedToolSpec, heldOut: readonly Occurrence[]): Promise<HeldOutReport> {
  const failures: HeldOutReport['failures'] = [];
  for (const occ of heldOut) {
    const reason = await runCase(spec, occ);
    if (reason !== undefined) failures.push({ runId: occ.runId, reason });
  }
  return { cases: heldOut.length, passed: heldOut.length - failures.length, failures };
}
