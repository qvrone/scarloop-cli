// The site rule, site_rule@3 — the PRODUCTION entry (built to dist/site-rule.mjs by scripts/build-site-rule.mjs). The
// logic lives in site-rule-core.ts; this entry exposes only the pinned rule, its tables and the D12 slice wrapper. No
// engine seam and no loader here: `siteRule` loads SITE_RULE_TEXT, compares its sha-256 with the SITE_RULE_SHA256
// literal and always decides with the real engine. `siteRule` is deep-frozen. Tests reach the loader through
// site-rule-testing.ts, which never ships. S2b is shadow: nothing acts on a decision.
import {
  SITE_RULE_ID, SITE_RULE_TEXT, SITE_RULE_VERSION, deepFreeze, loadRule,
  type SiteDecision, type SiteInput,
} from './site-rule-core.js';
import type { Tuple } from '../../../libs/agent-runtime/src/logic/datalog.js';

export {
  SITE_RULE_ID, SITE_RULE_VERSION, SITE_RULE_TEXT, SITE_RULE_SHA256,
  wrapSiteSlice, markThirdParty, taintClearAfterSiteRead,
} from './site-rule-core.js';
export type {
  Outcome, Rung, SourceClass, ProofNode, SiteInput, SiteDecision, SliceText, WrapOptions, WrappedSlice,
} from './site-rule-core.js';

export interface SiteRule {
  readonly available: boolean;
  readonly reason?: string;
  readonly ruleId: typeof SITE_RULE_ID;
  readonly ruleVersion: typeof SITE_RULE_VERSION;
  readonly ruleSha256: string;
  readonly decide: (input: SiteInput) => SiteDecision;
  readonly hopOk: (edge: Tuple, liveEdges: Tuple[]) => boolean;
}

// The one load path, with the pin compare against the literal; the real engine always.
const loaded = loadRule(SITE_RULE_TEXT, { pin: true });
const decideLoaded = loaded.decide;
const hopLoaded = loaded.hopOk;

export const siteRule: SiteRule = deepFreeze({
  available: loaded.available,
  ...(loaded.reason ? { reason: loaded.reason } : {}),
  ruleId: SITE_RULE_ID,
  ruleVersion: SITE_RULE_VERSION,
  ruleSha256: loaded.ruleSha256,
  decide: (input: SiteInput): SiteDecision => decideLoaded(input),
  hopOk: (edge: Tuple, liveEdges: Tuple[]): boolean => hopLoaded(edge, liveEdges),
});
