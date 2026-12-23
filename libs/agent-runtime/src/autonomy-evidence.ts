import { AUTONOMY_APPROVAL_REQUIRED, AUTONOMY_GUARDRAILED, type AutonomyLevel } from './autonomy.js';

/**
 * Earned autonomy: a tool acts alone (level 3) only while measured evidence for its workflow supports it.
 *
 * A configured level is a request, not a grant. "Levels of Autonomy for AI
 * Agents" (arXiv 2506.12469) ties each level to an autonomy certificate; here
 * the certificate is the eval harness's own measurement, pass^k: every one of
 * k repeats of every transcript passed. A 90% single-run rate is ~57% at k=8,
 * so the bar is reliability, not the best run.
 *
 * Levels 0-2 need no evidence: at level 2 a person approves each action.
 */

/**
 * Risk rubric, ours. Each dimension scores 0, 1 or 2. Shaped after the tiered
 * governance of TrustX ARC (arXiv 2607.09586), cut to what Scarloop's tools can
 * actually do; the dimensions are not that paper's twelve.
 */
export interface RiskProfile {
  /** 0 reversible, 1 compensatable (can be undone, but someone noticed), 2 terminal. */
  reversibility: 0 | 1 | 2;
  /** 0 none, 1 quotes or records an amount, 2 moves money. */
  money: 0 | 1 | 2;
  /** 0 none, 1 contact details, 2 health, identity or financial data. */
  personalData: 0 | 1 | 2;
  /** 0 internal only, 1 the customer is told, 2 a third party or outside system acts. */
  reach: 0 | 1 | 2;
  /** 0 one record per call, 1 several, 2 bulk. */
  blastRadius: 0 | 1 | 2;
  /** 0 no, 2 a regulated domain (health, finance, legal). */
  regulated: 0 | 2;
}

export type RiskTier = 1 | 2 | 3;

/**
 * Tier 3 when anything irreversible, money-moving or regulated is involved;
 * else tier 2 from a total of 3 upward; else tier 1. Returns the reasons, so
 * a tier can be argued with.
 */
export function riskTier(profile: RiskProfile): { tier: RiskTier; score: number; reasons: string[] } {
  const score = Object.values(profile).reduce((a, b) => a + b, 0);
  const reasons: string[] = [];
  if (profile.reversibility === 2) reasons.push('terminal: no programmatic undo');
  if (profile.money === 2) reasons.push('moves money');
  if (profile.regulated === 2) reasons.push('regulated domain');
  if (reasons.length) return { tier: 3, score, reasons };
  if (score >= 3) return { tier: 2, score, reasons: [`rubric total ${score} (3 or more)`] };
  return { tier: 1, score, reasons: [`rubric total ${score} (under 3)`] };
}

/** What a workflow must show, measured, before its tools may act alone. */
export interface EvidenceRequirement {
  /** Repeats per transcript: pass^k with this k. */
  repeats: number;
  /** Transcripts with every repeat judged (judge INVALID runs do not count). */
  minTranscripts: number;
  /** Share of those transcripts with all repeats passing. */
  minPassHatK: number;
  /** Evidence older than this no longer describes the agent that is running. */
  maxAgeDays: number;
}

/** Null for tier 3: level 3 is never available, whatever the evidence. */
export function requirementFor(tier: RiskTier): EvidenceRequirement | null {
  if (tier === 1) return { repeats: 3, minTranscripts: 2, minPassHatK: 0.9, maxAgeDays: 30 };
  if (tier === 2) return { repeats: 5, minTranscripts: 3, minPassHatK: 0.95, maxAgeDays: 14 };
  return null;
}

/** One workflow in the registry. `id` is its eval folder (`evals/<id>/`). */
export interface WorkflowSpec {
  id: string;
  /** The tools that ACT in this workflow. A tool belongs to at most one workflow. */
  tools: string[];
  risk: RiskProfile;
}

/** One eval measurement of a workflow, as the harness recorded it. */
export interface AutonomyEvidence {
  workflow: string;
  memoryMode: 'on' | 'off';
  repeats: number;
  /** Transcripts with all `repeats` runs judged. */
  transcripts: number;
  /** Of those, how many passed every repeat. */
  allPassed: number;
  measuredAt: number;
  commit: string | null;
  /** True when measured on uncommitted code, which no deployment runs. */
  dirty: boolean;
}

export interface Ceiling {
  maxLevel: AutonomyLevel;
  reason: string;
}

const DAY_MS = 86_400_000;

/**
 * The highest level the evidence supports for a workflow. Fails closed: every
 * way the evidence can be missing, stale or short lands on approval-required.
 */
export function supportedCeiling(spec: WorkflowSpec, evidence: AutonomyEvidence | undefined, now: number): Ceiling {
  const { tier } = riskTier(spec.risk);
  const need = requirementFor(tier);
  const deny = (why: string): Ceiling => ({ maxLevel: AUTONOMY_APPROVAL_REQUIRED, reason: `${spec.id} (tier ${tier}): ${why}` });
  if (!need) return deny('tier 3 never acts alone; a person approves each action');
  if (!evidence) return deny('no eval evidence recorded');
  if (evidence.dirty) return deny('evidence was measured on uncommitted code');
  const ageDays = (now - evidence.measuredAt) / DAY_MS;
  if (ageDays > need.maxAgeDays) return deny(`evidence is ${Math.floor(ageDays)} days old (limit ${need.maxAgeDays})`);
  if (evidence.repeats < need.repeats) return deny(`measured at k=${evidence.repeats}, needs k=${need.repeats}`);
  if (evidence.transcripts < need.minTranscripts) {
    return deny(`${evidence.transcripts} complete transcript(s), needs ${need.minTranscripts}`);
  }
  const rate = evidence.allPassed / evidence.transcripts;
  if (rate < need.minPassHatK) {
    return deny(`pass^${evidence.repeats} ${Math.round(rate * 100)}% (${evidence.allPassed}/${evidence.transcripts}), needs ${Math.round(need.minPassHatK * 100)}%`);
  }
  return {
    maxLevel: AUTONOMY_GUARDRAILED,
    reason: `${spec.id} (tier ${tier}): pass^${evidence.repeats} ${evidence.allPassed}/${evidence.transcripts} measured ${new Date(evidence.measuredAt).toISOString().slice(0, 10)}`,
  };
}

/** Reads the latest measurement for a workflow in one memory mode. */
export interface AutonomyEvidenceStore {
  latest(workflow: string, memoryMode: 'on' | 'off'): Promise<AutonomyEvidence | undefined>;
}

/** What the gateway asks before letting a tool act alone. */
export interface AutonomyCeiling {
  ceilingFor(toolName: string): Promise<Ceiling>;
}

/**
 * The registry plus the evidence store. A tool in no workflow has nothing
 * that could support acting alone, so it gets approval-required too.
 */
export class EvidenceBackedCeiling implements AutonomyCeiling {
  private readonly byTool = new Map<string, WorkflowSpec>();

  constructor(
    workflows: readonly WorkflowSpec[],
    private readonly store: AutonomyEvidenceStore,
    /** The memory mode the agent runs in, so the evidence matches it. */
    private readonly memoryMode: 'on' | 'off',
    private readonly now: () => number = Date.now,
  ) {
    for (const spec of workflows) {
      for (const tool of spec.tools) {
        const other = this.byTool.get(tool);
        if (other) throw new Error(`${tool} is in two workflows (${other.id}, ${spec.id}); evidence would be ambiguous`);
        this.byTool.set(tool, spec);
      }
    }
  }

  async ceilingFor(toolName: string): Promise<Ceiling> {
    const spec = this.byTool.get(toolName);
    if (!spec) {
      return { maxLevel: AUTONOMY_APPROVAL_REQUIRED, reason: `${toolName} is in no workflow, so no evidence can support acting alone` };
    }
    return supportedCeiling(spec, await this.store.latest(spec.id, this.memoryMode), this.now());
  }
}
