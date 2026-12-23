// The site memory, so the AI reasons correctly about a site and finds missing facts itself.
export { sitesSwitch } from './switch.mjs';
export { loadOrCreateDeviceKey } from './device-key.mjs';
export { siteSubkey, hashText, PURPOSES } from './subkey.mjs';
export { FACT_KINDS, makeFact, factKey } from './facts.mjs';
export { openSiteMemory, SiteStoreError, MAX_SITE_FILE_BYTES } from './store.mjs';
// The tally (the invariance rule's memory), the page reader, the text classes and the site policy.
export { createTally, loadTally, saveTally } from './tally.mjs';
export { createPageReader, READER_BUILDER, ROUTE_WORDS } from './page-reader.mjs';
export { contentClass, jsonKeyVariance } from './text-class.mjs';
export { decidePolicy } from './policy.mjs';
// m7: the fetch of robots.txt as the robotsText decidePolicy reads (body, '' or null = not read).
export { robotsFromResponse, MAX_ROBOTS_BODY } from './policy.mjs';
// The crash rule's ledger (intent + committed per write), wired into openSiteMemory.
export { createSiteLedger } from './site-ledger.mjs';
// The one builder of each kind, the link classifier, the edge recorder, the fact loader and the planner's BFS.
export { BUILDER_OF } from './facts.mjs';
export { LEGACY_FACT_KINDS, isLegacyFact } from './facts.mjs';
export { linkSafe, LINK_VERBS, LINK_CLASS_BUILDER, IRREVERSIBLE_NAME } from './link-class.mjs';
export { edgeFacts, reconcileEdges, recordEdge, liveEdges, EDGE_BUILDER } from './edges.mjs';
export { loadFacts } from './fact-loader.mjs';
// link_reach per run and link_ok derived from it; navEdges are the edges a stored path may follow.
export { recordReach, linkOk, okLinks, navEdges, LINK_OK_RUNS } from './link-ok.mjs';
export { planPath, DEFAULT_MAX_HOPS } from './plan.mjs';
// m-f: the site ledger through real audit lines; m21: the shadow caller of the site rule (it never acts).
export { createSiteAuditWriter, rebuildLedgerFromAudit, siteOfRuleId, SITE_AUDIT_TOOL, SITE_RULE_PREFIX } from './site-audit.mjs';
export { createSiteShadow, stepSlice } from './shadow.mjs';
// The step facts a stored path rests on, each built by code from this run's reads.
export { readOnlyOf, navPlan, navOnlyOf, locatedOf, freshOf } from './step-facts.mjs';
export { isLiveHandle } from './step-facts.mjs';
// Filling a link pattern from live option values and the person's text, where a navigation target came from, the URL
// parameter-name rule of link_param and the schemes a ref never carries.
export { fillLink } from './link-fill.mjs';
export { groundNavigation } from './link-ground.mjs';
export { PARAM_NAME_RE, KNOWN_SCHEMES } from './facts.mjs';
// Own hosts by the pinned Public Suffix List, and the facts of the runner's observe op (call, call_shape, call_seen,
// feeds; read_class@1). keyedRecords is not exported: its result holds a visit's salted tags and stays inside the
// shadow.
export { PSL_SHA256, loadPsl, registrableDomain, isOwnHost } from './psl.mjs';
export { skeletonOf, callKey, readClass1, callFacts, feedsOf, READ_CLASS_1, OBSERVE_HOST_BUILDER } from './observe-host.mjs';
export { SITE_OBSERVE_TOOL, SITE_OBSERVE_PREFIX, OBSERVE_COUNT_NAMES } from './site-audit.mjs';
// The deep-link pattern, the equivalence count that makes call_proven, the audits and the rule's page_call inputs.
// call_proven is a boolean made from these counts in the run and is never stored.
export { deepLinkId, linkPatternOf, linkPatternFacts, LINK_PATTERN_BUILDER } from './link-pattern.mjs';
export {
  compareRows, callProven, auditDue, recordEquivalence, recordAudit, recordUse, recordLink, pageCallInputs, deepLinkUrl,
  PAGE_CALL_BUILDER, EQUIVALENCES_NEEDED, AUDIT_EVERY, SHAPE_VISITS_NEEDED,
} from './page-call.mjs';
