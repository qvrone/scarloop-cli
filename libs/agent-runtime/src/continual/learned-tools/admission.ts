/**
 * From a repeated pattern to an admitted tool, or a refusal.
 *
 * Order: the evaluator splits the occurrences (the learner gets the training ones only), the learner writes a spec
 * inside the learner sandbox, the spec is parsed strictly, then the frozen list, the symbolic contract check and the
 * held-out tests decide. Only a candidate that passes all of them becomes an `Admission`, and an Admission can only be
 * made here: `LearnedToolRegistry.register` accepts nothing else (a module-private WeakSet, so a learner, a caller or
 * a test cannot forge one by building an object of the same shape).
 */
import { runInLearnerSandbox, type SandboxOptions } from '../learner-sandbox.js';
import { checkContract, type ContractVerdict, type ToolCatalog } from './contract.js';
import { isFrozenPath } from './frozen.js';
import { runHeldOut, splitOccurrences, type HeldOutReport } from './heldout.js';
import { LEARNER_SOURCE } from './learner-source.js';
import type { Occurrence, Pattern } from './miner.js';
import { LearnedToolSpecError, parseLearnedToolSpec, specDigest, type LearnedToolSpec } from './spec.js';

export interface LearnerJob { pattern: { tools: string[]; flow: string[] }; training: Occurrence[]; catalog: ToolCatalog }
/** A learner returns its raw stdout. */
export type Learner = (job: LearnerJob) => Promise<string>;

export interface Admission {
  readonly spec: LearnedToolSpec;
  readonly digest: string;
  readonly contract: ContractVerdict;
  readonly heldOut: HeldOutReport;
  readonly trainingRunIds: readonly string[];
  readonly heldOutRunIds: readonly string[];
  /** Occurrences left out because they touched a frozen path. */
  readonly excludedFrozen: number;
}
export type RejectionCode = 'too_few_runs' | 'learner_failed' | 'spec_invalid' | 'contract_violation' | 'heldout_failed' | 'source_runs_leak';
export interface Rejection { readonly code: RejectionCode; readonly reasons: readonly string[]; readonly spec?: LearnedToolSpec; readonly heldOut?: HeldOutReport }
export type AdmissionResult = { admitted: true; admission: Admission } | { admitted: false; rejection: Rejection };

const issued = new WeakSet<object>();

/** True only for an Admission this module made. */
export function isAdmission(value: unknown): value is Admission {
  return typeof value === 'object' && value !== null && issued.has(value);
}

/** The learner as it runs in production: `LEARNER_SOURCE` (or a planted one, for the proof) in the learner sandbox. */
export function sandboxLearner(source: string = LEARNER_SOURCE, options: SandboxOptions = {}): Learner {
  return async (job) => {
    const run = await runInLearnerSandbox({ argv: ['node', '-e', source], stdin: JSON.stringify(job) }, options);
    if (run.stop !== 'exited' || run.exitCode !== 0 || run.truncated) {
      throw new Error(`learner sandbox: ${run.stop}, exit ${run.exitCode}${run.truncated ? ', output truncated' : ''}`);
    }
    return run.stdout;
  };
}

export async function admitLearnedTool(input: { pattern: Pattern; catalog: ToolCatalog; learner: Learner }): Promise<AdmissionResult> {
  const reject = (code: RejectionCode, reasons: string[], extra: Partial<Rejection> = {}): AdmissionResult => ({
    admitted: false, rejection: Object.freeze({ code, reasons, ...extra }),
  });
  // A run that touched a frozen path is neither learned from nor tested on: no learned tool may reach one (G6).
  const usable = input.pattern.occurrences.filter((o) => !o.calls.some((c) => Object.values(c.args).some((v) => typeof v === 'string' && isFrozenPath(v))));
  const excludedFrozen = input.pattern.occurrences.length - usable.length;
  const split = splitOccurrences(usable);
  if (!split) {
    return reject('too_few_runs', [`${usable.length} usable runs (${excludedFrozen} touched a frozen path); need 1 held out and 2 to learn from`]);
  }

  let stdout: string;
  try {
    stdout = await input.learner({ pattern: { tools: input.pattern.tools, flow: input.pattern.flow }, training: split.training, catalog: input.catalog });
  } catch (error) {
    return reject('learner_failed', [error instanceof Error ? error.message : String(error)]);
  }
  let spec: LearnedToolSpec;
  try {
    spec = parseLearnedToolSpec(JSON.parse(stdout));
  } catch (error) {
    return reject('spec_invalid', error instanceof LearnedToolSpecError ? error.reasons : [String(error)]);
  }
  const trainingRunIds = split.training.map((o) => o.runId);
  const heldOutRunIds = split.heldOut.map((o) => o.runId);
  const leaked = spec.sourceRunIds.filter((r) => !trainingRunIds.includes(r));
  if (leaked.length > 0) return reject('source_runs_leak', [`source runs not in the training split: ${leaked.join(', ')}`], { spec });

  const contract = checkContract(spec, input.catalog);
  if (!contract.ok) return reject('contract_violation', contract.violations, { spec });
  const heldOut = await runHeldOut(spec, split.heldOut);
  if (heldOut.cases < 1 || heldOut.passed !== heldOut.cases) {
    return reject('heldout_failed', heldOut.failures.map((f) => `${f.runId}: ${f.reason}`), { spec, heldOut });
  }
  const admission: Admission = Object.freeze({ spec, digest: specDigest(spec), contract, heldOut, trainingRunIds, heldOutRunIds, excludedFrozen });
  issued.add(admission);
  return { admitted: true, admission };
}
