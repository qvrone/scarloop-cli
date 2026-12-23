// §3.1: the act rule, act_rule@3 — the PRODUCTION entry (built to dist/act-rule.mjs). The logic and the tables live in
// act-rule-core.ts; this entry exposes only the pinned rule and its tables. There is no engine seam, no shape checker
// and no loader here: `actRule` loads ACT_RULE_TEXT, compares its sha-256 with the ACT_RULE_SHA256 literal, checks the
// shape, and always decides with the real engine. Any failure makes it unavailable (every decision is GUIDE
// rule_unavailable). `actRule` is deep-frozen. Tests reach the loaders through act-rule-testing.ts, which never ships.
import {
  ACT_RULE_ID, ACT_RULE_TEXT, ACT_RULE_VERSION, deepFreeze, loadRule, type ActClauses, type ActInput, type Decision,
} from './act-rule-core.js';

export {
  ACT_RULE_ID, ACT_RULE_VERSION, ACT_RULE_TEXT, ACT_RULE_SHA256, KINDS, CLAUSELESS_KINDS, FACTS, FACT_CLASS,
  SOURCE_CLASSES, PERSON_KINDS, GUIDE_ROWS, FIXED_ROWS, FACT_GUIDE, PERSON_TEXT, isPinnedDecision,
} from './act-rule-core.js';
export type {
  Kind, Fact, SourceClass, PersonKind, GuideRow, ProofNode, ActInput, Decision, Stamp, MissingBy, ActClauses,
} from './act-rule-core.js';

export interface ActRule {
  readonly available: boolean;
  readonly reason?: string;
  readonly ruleId: typeof ACT_RULE_ID;
  readonly ruleVersion: typeof ACT_RULE_VERSION;
  readonly ruleSha256: string;
  readonly actClauses: ActClauses;
  readonly decide: (input: ActInput) => Decision;
}

// The one load path, with the pin compare against the literal; no engine option (the real engine always).
const loaded = loadRule(ACT_RULE_TEXT, { pin: true });
const decideLoaded = loaded.decide;

export const actRule: ActRule = deepFreeze({
  available: loaded.available,
  ...(loaded.reason ? { reason: loaded.reason } : {}),
  ruleId: ACT_RULE_ID,
  ruleVersion: ACT_RULE_VERSION,
  ruleSha256: loaded.ruleSha256,
  actClauses: loaded.actClauses,
  decide: (input: ActInput): Decision => decideLoaded(input),
});

export function decide(input: ActInput): Decision {
  return actRule.decide(input);
}
