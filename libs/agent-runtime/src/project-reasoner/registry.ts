/**
 * The kind registry. wrote five constants for three project kinds; turns each into a per-kind parameter so a
 * procedure, and later a person's own procedure, is another row here and not a fork of the engine:
 *   - the phase-id prefix a kind owns (`ml.`, `bf.`, `rc.`, `tr.`); lint refuses a prefix used by two kinds;
 *   - the readiness floor and ceiling per `scale` (a project kind ships with 4 to 8 phases, a shipped procedure with 3 to 6,
 *     a person's own procedure with 1 to 10);
 *   - the tie-break rank of the total order (the kind's rank, then the id; an unknown kind gets 99, never NaN);
 *   - the fact-key prefix a procedure owns for the facts its steps make (`bf_`, `rc_`, `tr_`): procedures are alternative
 *     ways to a goal, so each owns its own keys; only `external` facts are shared;
 *   - `basis` values for a knowledge row and `evidence_kind` for a check (see schema.ts). The constants in schema.ts
 * (`KNOWN_KINDS`, `KIND_RANK`, `KIND_PREFIX`) are the PROJECT kinds the model may name in its one turn; they have
 * grown since. This registry is a superset (project kinds plus procedure kinds and the answer-checked handbook
 * kinds).
 */
import type { KnowledgeSet } from './schema.js';

export type KindScale = 'project' | 'procedure' | 'person' | 'scheme' | 'step-procedure';

export interface KindInfo {
  kind: string;
  /** Phase ids of the kind start with this. */
  prefix: string;
  /** Fact keys the kind's steps MAKE start with this. */
  factPrefix: string | null;
  rank: number;
  scale: KindScale;
  /**
   * `answer` means every check of this kind is confirmed by the person (`{behaviour, evidence_kind: 'answer',
   * predicate: 'answered'}`), never a shell assertion. Absent: the kind's checks follow its scale, as before.
   */
  checks?: 'answer';
  /**
   * §12.1 E1 (a): the kind's last phase may stand without a check when one admitted `open_end` row says its work
   * continues. Set only on `govuk-service`; every other kind, a person's candidate kind and a kind only a file
   * declares have none.
   */
  openFinalPhase?: true;
}

export const STATIC_KINDS: readonly KindInfo[] = Object.freeze([
  { kind: 'ml-model', prefix: 'ml.', factPrefix: null, rank: 1, scale: 'project' },
  { kind: 'llm-app', prefix: 'llm.', factPrefix: null, rank: 2, scale: 'project' },
  { kind: 'fde-deploy', prefix: 'fde.', factPrefix: null, rank: 3, scale: 'project' },
  { kind: 'bugfix', prefix: 'bf.', factPrefix: 'bf_', rank: 4, scale: 'procedure' },
  { kind: 'rootcause', prefix: 'rc.', factPrefix: 'rc_', rank: 5, scale: 'procedure' },
  { kind: 'triage', prefix: 'tr.', factPrefix: 'tr_', rank: 6, scale: 'procedure' },
  // §3.3 and §10 NB1: the GOV.UK Service Manual phases. The label is hand-chosen and reviewed, not "from the source".
  { kind: 'govuk-service', prefix: 'gsm.', factPrefix: 'gsm_', rank: 7, scale: 'project', checks: 'answer', openFinalPhase: true },
  // §3 (D1): the PM² Guide 3.1 phases (chapters 5-8). Hand-chosen, reviewed label; no openFinalPhase. Not in
  // KNOWN_KINDS.
  { kind: 'pm2-project', prefix: 'pm2.', factPrefix: 'pm2_', rank: 9, scale: 'project', checks: 'answer' },
  // §3: the software-service rule set (eight permissive reference pages, checks only). Hand-chosen, reviewed label; no
  // openFinalPhase. In KNOWN_KINDS since the ship commit. Code review B1: fact prefix `sws_`, not `ss_` (`ss_` is the
  // scheme cq-slope's, critical-questions/pack.ts).
  { kind: 'software-service', prefix: 'ss.', factPrefix: 'sws_', rank: 10, scale: 'project', checks: 'answer' },
  // §10 P17: a step procedure (selected only by proc_for)
  { kind: 'ssp-isolation', prefix: 'ssp.isolation.', factPrefix: 'sspi_', rank: 11, scale: 'step-procedure' },
] as const);

/** Does this kind's registry entry say its checks are the person's answer? Read by admit, card and contract. */
export const answerChecked = (kind: string, extra?: readonly KindInfo[]): boolean => kindInfo(null, kind, extra)?.checks === 'answer';

/** Readiness per scale. */
export const SCALE_LIMITS: Readonly<Record<KindScale, { min: number; max: number }>> = Object.freeze({
  project: { min: 4, max: 8 },
  procedure: { min: 3, max: 6 },
  person: { min: 1, max: 10 },
  // E2: an argument scheme (critical-questions pack): 3 to 6 questions plus one conclusion
  scheme: { min: 4, max: 7 },
  // §10 P17: a step procedure has 1 to 8 phases
  'step-procedure': { min: 1, max: 8 },
});

/** §10 P17: a step-procedure file has 1 to 12 checks in `check_def`. */
export const STEP_PROCEDURE_CHECKS = Object.freeze({ min: 1, max: 12 });

const STATIC = new Map(STATIC_KINDS.map((k) => [k.kind, k]));

export const PROCEDURE_KINDS: readonly string[] = STATIC_KINDS.filter((k) => k.scale === 'procedure').map((k) => k.kind);

/**
 * E1: the registry entry of a person's own procedure, held PER CALL (never added to `STATIC_KINDS`): kind `u_<id>`,
 * phase and check ids start with `u_<id>.`, the facts its steps make start with `u_<id>_`, scale `person` (1 to 10
 * steps). `id` is lower-case letters, digits and `_` (the formalizer makes it so from the draft's id).
 */
export function personKindInfo(id: string, rank = 99): KindInfo {
  return { kind: `u_${id}`, prefix: `u_${id}.`, factPrefix: `u_${id}_`, rank, scale: 'person' };
}

/**
 * The registry entry of a kind: the shipped list first, then the per-call candidate entries; a kind only a test
 * knowledge set declares (rows `phase_of`) is `person` scale with rank 99. With `extra` absent the answer is
 * unchanged.
 */
export function kindInfo(ks: KnowledgeSet | null, kind: string, extra?: readonly KindInfo[]): KindInfo | undefined {
  const s = STATIC.get(kind);
  if (s) return s;
  const c = extra?.find((k) => k.kind === kind);
  if (c) return c;
  const file = ks?.kinds.find((k) => k.kind === kind);
  const declared = (ks ? [...ks.kinds.flatMap((k) => k.facts), ...ks.bridge.facts] : []).some((r) => r.rel === 'phase_of' && r.args[1] === kind);
  if (!file && !declared) return undefined;
  return { kind, prefix: file?.prefix ?? '', factPrefix: null, rank: file?.kindRank ?? 99, scale: file?.scale ?? 'person' };
}

/** The tie-break rank; a kind that is not registered gets 99, never NaN. */
export const rankOf = (ks: KnowledgeSet | null, kind: string): number => kindInfo(ks, kind)?.rank ?? 99;

/** Is this kind a word the knowledge in hand knows (registered, shipped as a file, or declared by a phase row)? */
export const isKnownKind = (ks: KnowledgeSet | null, kind: string): boolean => kindInfo(ks, kind) !== undefined;

/** Two kinds may not share a phase prefix. Returns the clashing pairs. */
export function prefixClashes(infos: readonly KindInfo[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < infos.length; i++) for (let j = i + 1; j < infos.length; j++) {
    const a = infos[i]!; const b = infos[j]!;
    if (a.prefix && b.prefix && (a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix))) out.push([a.kind, b.kind]);
  }
  return out;
}
