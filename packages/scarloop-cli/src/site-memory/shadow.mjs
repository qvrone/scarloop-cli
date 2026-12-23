// m21: the shadow caller, the first real caller of the site rule. It learns pages into the signed site memory and
// records what the rule worked out for a step (the fastest checked way, or why no way is ready yet), so the decisions
// can be compared with what today's path does before anything acts on them. It NEVER performs a step: stepSpec.act is
// never called, and nothing reads the shadow log to act.
//
// Switch (D14): with `sites` off (the default) every method is a no-op returning {mode:'off'} and nothing is created
// under home. In shadow or on:
//   start      the site ledger is rebuilt from the signed run audit (site-audit.mjs). A chain that does not verify gives
//              an empty ledger: every site file is then unsigned and named by the store, never trusted half-way
//              (`audit` on the shadow object says which). The store is opened signed (auditKey + the ledger's digests),
//              its intent / committed hooks writing sealed audit lines through createSiteAuditWriter.
//   learn      page reader read + commit, ALWAYS with `persist` (the tally saved before the facts are appended and
//              Returns the commit result.
//   shadowStep the step's slice of facts to rule.decide, one line appended to
//              <workspace folder>/<site>.shadow.jsonl, and the Decision returned. A rule that throws or is not available
//              is recorded as outcome 'rule_error'; shadowStep itself does not throw on it.
//
// The slice holds only what code knows now, every value a step name, rung, page ref or action id (no page text):
//   step(S); page_live(S) from the caller's live check; never(S) and allowed(S, R) from the site policy (policy.mjs
//   decidePolicy over the person's mark, robots.txt and the AI preference: the screen and stored_path follow the screen,
//   page_call its own per-path answer, D13); above(Q, R), the 3 fixed ladder pairs; and live_edge(P1, A, P2) from the
//   stored facts through the fact loader (each kind from its one builder) and liveEdges (not retired, link_safe), the
//   first MAX_PLAN_EDGES (480) in (P1, A, P2) order, as the planner uses. The stored-path facts come from builders
// (step-facts.mjs), never from the caller's
//   word: read_only(S) from the step's `actions` (readOnlyOf); a plan over link_ok links only (navPlan) from `from` (or
//   the live handle's page) to `to`, giving nav_only(S) and fresh(S, "stored_path"); located(S) from the `live` handle
//   m-e: the handle is minted by readLive and bound to that generation); and the plan's own edges first in live_edge, so the cap never cuts the
//   path the step rests on. The old booleans stay for callers that give none of this: readOnly is taken only when no
//   `actions` are given, located only when neither `live` nor `actions` is. call_proven and the other counted facts
//   have no builder yet, so page_call is never worked out.
// A step that uses the S3b fields gets two more fields on its shadow line: plan {hops, replan, why} (how many links the
//   stored path follows, and whether it has to be worked out again from a fresh read, naming the check that failed) and
//   guide, one plain sentence of what the rule worked out and why. A step with only the old booleans keeps the S2b line.
//
//   readLive   a read of the live page in this run, for locating only: made with a COPY of the site's tally and never
//              committed, so a look at the page right before a step changes nothing the site memory knows.
//   followed   what a run leaves after it followed link `action` on page `from` and read the page it led to: that page
//              learned (committed), the edge from -> that page, and one link_reach for the run (three distinct runs make
//              the link link_ok, link-ok.mjs).
//   observeVisit: the call facts of one observed visit (observe-host.mjs) committed through
//              the signed store, and one sealed observe READ line with counts only. It never makes call_proven and
//              nothing acts on its candidates.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ensurePrivateDir, ensureSitesDir, sitesDirOf } from './device-key.mjs';
import { liveEdges, recordEdge } from './edges.mjs';
import { loadFacts } from './fact-loader.mjs';
import { factKey, makeFact } from './facts.mjs';
import { LINK_OK_RUNS, recordReach } from './link-ok.mjs';
import { callFacts, canonicalShape, feedsOf, keyedRecords, OBSERVE_HOST_BUILDER } from './observe-host.mjs';
import { createPageReader, ROUTE_WORDS } from './page-reader.mjs';
import { capLiveEdges, MAX_PLAN_EDGES } from './plan.mjs';
import { decidePolicy } from './policy.mjs';
import { createSiteAuditWriter, rebuildLedgerFromAudit } from './site-audit.mjs';
import { createSiteLedger } from './site-ledger.mjs';
import { freshOf, liveEdgeRows, locatedOf, mintLiveHandle, navOnlyOf, navPlan, planTuples, readOnlyOf } from './step-facts.mjs';
import { deepLinkId } from './link-pattern.mjs';
import {
  auditDue as auditDueOf, deepLinkUrl as deepLinkUrlOf, pageCallInputs, recordAudit as recordAuditFact,
  recordEquivalence as recordEquivalenceFact, recordLink as recordLinkFacts, recordUse as recordUseFact,
} from './page-call.mjs';
import { MAX_APPEND_FACTS, MAX_LOAD_LIMIT, openSiteMemory } from './store.mjs';
import { hashText, siteKeyProblem } from './subkey.mjs';
import { sitesSwitch } from './switch.mjs';
import { createTally, loadTally, saveTally } from './tally.mjs';

/** The fixed ladder order. */
const ABOVE = Object.freeze([['page_call', 'stored_path'], ['page_call', 'screen'], ['stored_path', 'screen']]);
const MAX_STEP_CHARS = 256;
const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '';
const orNull = (v) => (v === undefined ? null : v);
const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * site_rule@3's own hop clause, hop_ok(P1, A, P2):- live_edge(P1, A, P2), for a rule object that has only `decide`
 * (an older rule or a test double): the hop is one of the edges offered. A rule with hopOk is always asked itself.
 */
const HOP_OK_CLAUSE = Object.freeze({
  hopOk: (t, tuples) => Array.isArray(tuples) && tuples.some((u) => u[0] === t[0] && u[1] === t[1] && u[2] === t[2]),
});
const hopRuleOf = (rule) => (isObj(rule) && typeof rule.hopOk === 'function' ? rule : HOP_OK_CLAUSE);

/** Whether the step uses the S3b fields (actions, a live handle, a start or a target page). */
const usesStepFacts = (spec) => spec.actions !== undefined || spec.live !== undefined || spec.from !== undefined || spec.to !== undefined
  || spec.pageCall !== undefined;

/**
 * The slice and what it was built from: {input: {step, facts}, plan, loc, ro}. plan/loc/ro are null for a step that
 * uses only the old booleans.
 */
function buildStep(stepSpec, storedFacts, rule) {
  const S = stepSpec.step;
  const facts = { step: [[S]], above: ABOVE.map((p) => [...p]) };
  const put = (pred, tuple) => { (facts[pred] ??= []).push(tuple); };
  const accepted = loadFacts(storedFacts).accepted;
  const s3 = usesStepFacts(stepSpec);
  if (stepSpec.pageLive === true) put('page_live', [S]);

  // read_only: from the actions when they are given (a malformed list gives none: no guess), else the old boolean.
  let ro = null;
  if (stepSpec.actions !== undefined) {
    ro = readOnlyOf(stepSpec.actions);
    if (ro.readOnly === true) put('read_only', [S]);
  } else if (stepSpec.readOnly === true) put('read_only', [S]);

  let plan = null;
  let loc = null;
  if (s3) {
    const from = isStr(stepSpec.from) ? stepSpec.from : (isObj(stepSpec.live) && isStr(stepSpec.live.page) ? stepSpec.live.page : null);
    plan = isStr(stepSpec.to)
      ? navPlan(accepted, from, stepSpec.to, hopRuleOf(rule))
      : { path: null, why: 'the step names no page to reach, so there is no stored path', hops: 0 };
    if (navOnlyOf(plan, accepted)) put('nav_only', [S]);
    if (freshOf({ plan, facts: accepted })) put('fresh', [S, 'stored_path']);
  }
  // located: from the live handle of this run once the step gives a live handle or actions; the old boolean otherwise.
  if (stepSpec.live !== undefined || stepSpec.actions !== undefined) {
    // The handle is passed as the very object the caller holds (never copied), since locatedOf knows a live read by
    // identity (m-e); the step's pageGeneration is what the read must match (m-d).
    loc = locatedOf({ plan, live: stepSpec.live, runId: stepSpec.runId, generation: stepSpec.pageGeneration, facts: accepted });
    if (loc.located) put('located', [S]);
  } else if (stepSpec.located === true) put('located', [S]);

  // page_call's inputs, each from its builder (page-call.mjs): a call proven from counts in the site memory, a deep
  // link seen working by >= 3 runs and filled from the step's inputs in memory. The filled URL is never part of the
  // slice or the shadow line.
  let pc = null;
  if (isObj(stepSpec.pageCall)) {
    pc = pageCallInputs(storedFacts, { ...stepSpec.pageCall, step: S });
    for (const [pred, tuples] of Object.entries(pc.facts)) for (const t of tuples) put(pred, t);
  }

  const policy = decidePolicy(isObj(stepSpec.policy) ? stepSpec.policy : { robotsText: null, aiDisallow: null, path: '/' });
  if (policy.never) put('never', [S]);
  if (policy.allowed.screen) { put('allowed', [S, 'screen']); put('allowed', [S, 'stored_path']); }
  if (policy.allowed.page_call) put('allowed', [S, 'page_call']);
  // The same cap and order as the planner: the first MAX_PLAN_EDGES in (P1, A, P2) order, with the plan's own edges
  // moved to the front so the rule always sees the edges the stored path rests on.
  const others = capLiveEdges(liveEdges(accepted)).kept;
  const edges = liveEdgeRows(planTuples(plan) ?? [], others, MAX_PLAN_EDGES);
  if (edges.length > 0) facts.live_edge = edges;
  return { input: { step: S, facts }, plan, loc, ro, pc };
}

/**
 * The step's slice for site_rule@3 (see the file header). Never reads page text. `opts.rule` is asked about each hop of
 * the stored path (its hopOk); without one, the rule's own hop clause is applied.
 * @returns {{step: string, facts: Record<string, string[][]>}}
 */
export function stepSlice(stepSpec, storedFacts, opts = {}) {
  return buildStep(stepSpec, storedFacts, isObj(opts) ? opts.rule : undefined).input;
}

/** The shadow line's plan: how many links the stored path follows, whether it must be worked out again, and why. */
function planLine(built) {
  if (!built || !built.plan) return { hops: 0, replan: false, why: 'the site rule was not run, so no stored path was worked out' };
  const { plan, loc } = built;
  if (!planTuples(plan)) return { hops: 0, replan: false, why: plan.why };
  if (loc && loc.replan) return { hops: plan.hops, replan: true, why: loc.why };
  return { hops: plan.hops, replan: false, why: loc ? loc.why : plan.why };
}

/** One plain sentence of what the rule worked out for the step and why. Never holds page text. */
function guideOf(decision, built) {
  const plan = built?.plan ?? null;
  const loc = built?.loc ?? null;
  const ro = built?.ro ?? null;
  const pathNote = () => {
    if (!plan) return '';
    if (!planTuples(plan)) return ` No stored path: ${plan.why}.`;
    if (loc && loc.replan) return ` The stored path is not used: ${loc.why}.`;
    return '';
  };
  const o = decision.outcome;
  if (o === 'writes_wait') {
    let reason = 'the step was not shown to only read';
    if (ro && typeof ro.failed === 'string') reason = `the step's actions could not be read: ${ro.failed}`;
    else if (ro && ro.readOnly === false) reason = `the step is not read-only: ${ro.why}`;
    return `This step may write, so it waits and no way is planned for it: ${reason}.`;
  }
  if (o === 'choose' && decision.rung === 'stored_path') {
    return `Follow the ${plan?.hops ?? 0} remembered link(s) to the page: each was seen working by at least ${LINK_OK_RUNS} `
      + 'distinct runs, the first was found once on the page read live in this run with the stored structure, and every edge is still true.';
  }
  if (o === 'choose' && decision.rung === 'screen') return 'Read the page on the screen.' + pathNote();
  if (o === 'choose' && decision.rung === 'page_call') return 'Open the remembered link and read the data the page itself loads.';
  if (o === 'look') return 'No way is ready yet: open and read the page first, then work the step out again.' + pathNote();
  if (o === 'policy_wait') return "Waiting for the site's policy: it was not read whole, or it keeps the screen out for this step.";
  if (o === 'refused') return 'The site is marked never, so no way is planned for this step.';
  if (o === 'rule_error') return 'The site rule could not work this step out, so nothing acts on it.';
  return 'The site rule worked out an outcome the shadow has no sentence for; it is recorded as it came.';
}

/**
 * The texts the site memory already holds in clear (component texts, options, clear column headers), so a path tag
 * can become one of them in a call's skeleton. A hashed slot (64 hex) is never a word.
 */
function clearTextsOf(facts) {
  const out = new Set();
  const HEX64 = /^[0-9a-f]{64}$/;
  for (const f of facts) {
    const a = Array.isArray(f?.args) ? f.args : [];
    let t;
    if (f.kind === 'component_text' || f.kind === 'option') t = a[1];
    else if (f.kind === 'column') t = a[2];
    if (typeof t === 'string' && t !== '' && !HEX64.test(t)) out.add(t);
  }
  return out;
}

/** The fixed count names of the observe audit line (site-audit.mjs OBSERVE_COUNT_NAMES), from the reply and the facts. */
function observeCounts(reply, keyed, facts) {
  const c = isObj(reply.counts) ? reply.counts : {};
  const n = (k) => nonNegInt(c[k]) ?? 0;
  const records = Array.isArray(reply.records) ? reply.records : [];
  const out = {
    seen: nonNegInt(c.responses) ?? nonNegInt(c.seen) ?? records.length,
    parsed: n('parsed'),
    kept: facts.filter((f) => f.kind === 'call_shape').length,
    capped: nonNegInt(c.over_cap) ?? (reply.capped === true ? 1 : 0),
    cut: keyed.filter((r) => r.cut === true).length,
    failed: nonNegInt(c.failed) ?? (n('observe_failed') + n('read_failed')),
  };
  for (const k of ['no_length', 'third_party', 'not_json', 'too_big', 'timeout', 'not_get_200', 'declare_no_commit']) out[k] = n(k);
  return out;
}

/** The sha256 of the visit's canonical shape list: the sorted distinct canonical shapes of its own, uncut records. */
function shapesDigestOf(keyed) {
  const shapes = new Set();
  for (const r of keyed) {
    if (r.cut === true) continue;
    const s = canonicalShape(r);
    if (s !== null) shapes.add(s);
  }
  return createHash('sha256').update(JSON.stringify([...shapes].sort())).digest('hex');
}

/** The DER bytes of the audit signing key, which the store only uses to make sure it is not reused as the device key. */
function auditKeyBytes(privateKey, given) {
  if (Buffer.isBuffer(given) && given.length > 0) return given;
  if (privateKey && typeof privateKey.export === 'function') return privateKey.export({ type: 'pkcs8', format: 'der' });
  return undefined;
}

/**
 * @param {object} o
 * @param {string} o.home
 * @param {string} o.workspaceId
 * @param {string} o.auditFile  the signed run audit the site lines join
 * @param {import('node:crypto').KeyObject} o.privateKey  the audit signing key
 * @param {import('node:crypto').KeyObject} o.publicKey
 * @param {{available?: boolean, ruleSha256?: string, decide: Function}} [o.rule]  site_rule@3 (dist/site-rule.mjs siteRule)
 * @param {() => number} [o.now]
 * @param {Record<string, string | undefined>} [o.env]
 * @param {Function} [o.exec]
 * @param {string} [o.deviceId]
 * @param {Buffer} [o.auditKey]  the audit key's bytes; derived from privateKey when not given
 */
export function createSiteShadow({ home, workspaceId, auditFile, privateKey, publicKey, rule, now = Date.now, env = process.env, exec, deviceId = null, auditKey } = {}) {
  const mode = sitesSwitch(env);
  if (mode === 'off') {
    const off = () => ({ mode: 'off' });
    return {
      mode, store: null, audit: null, learn: off, shadowStep: off, readLive: off, followed: off, observeVisit: off,
      recordLink: off, recordEquivalence: off, recordAudit: off, recordUse: off, auditDue: off, deepLinkUrl: off, close() {},
    };
  }

  const rebuilt = rebuildLedgerFromAudit(auditFile, publicKey, { workspaceId });
  const ledger = rebuilt.ok ? rebuilt.ledger : createSiteLedger();
  const writer = createSiteAuditWriter({ file: auditFile, privateKey, deviceId, workspaceId, now });
  const store = openSiteMemory({
    home, workspaceId, env, now, auditKey: auditKeyBytes(privateKey, auditKey), ...(exec ? { exec } : {}),
    ...ledger.wire({ hooks: { intent: (s, d) => writer.writeIntent(s, d), committed: (s, d) => writer.writeCommitted(s, d) } }),
  });
  const wsDir = join(sitesDirOf(home), workspaceId);

  /** One tally per site, loaded once from <workspace folder>/<site>.tally.json and saved by commit's persist. */
  const tallies = new Map();
  const tallyFile = (site) => join(wsDir, site + '.tally.json');
  const tallyOf = (site) => {
    let t = tallies.get(site);
    if (!t) { t = loadTally(tallyFile(site)).tally; tallies.set(site, t); }
    return t;
  };
  const reader = createPageReader({ subkeyFor: (s) => store.subkeyFor(s), keyId: store.keyId, tallyFor: tallyOf, now });

  const checkSite = (site) => {
    const p = siteKeyProblem(site);
    if (p) throw new TypeError(`the shadow needs a site key: ${p}`);
  };

  /** Appends one line to the site's shadow log, 0600, in the 0700 workspace folder (made the store's way if missing). */
  const logLine = (site, rec) => {
    if (!fs.existsSync(wsDir)) { ensureSitesDir(home); ensurePrivateDir(wsDir); }
    const st = fs.lstatSync(wsDir);
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o077) !== 0) throw new Error(`${wsDir} is not a private folder; the shadow line is not written`);
    const fd = fs.openSync(join(wsDir, site + '.shadow.jsonl'), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, JSON.stringify(rec) + '\n');
    } finally { fs.closeSync(fd); }
  };

  const storedLive = (site) => {
    try {
      const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
      return Array.isArray(loaded?.facts) ? loaded.facts : [];
    } catch { return []; }
  };
  /** The common base of an S4b fact: its source, audit sequence and an evidence digest of the run and the moment. */
  const withBase = (site, input, what) => {
    const i = isObj(input) ? input : {};
    const at = nonNegInt(i.at) ?? now();
    const runId = isStr(i.runId) ? i.runId : '';
    const evidence = hashText(store.subkeyFor(site), 'evidence', `pagecall|${what}|${runId}|${at}`);
    return { ...i, at, base: { src: 'run', auditSeq: nonNegInt(i.auditSeq) ?? 0, evidence } };
  };

  const ruleError = (why) => Object.freeze({ outcome: 'rule_error', rung: null, clause: null, source: 'none', why });

  const shadow = {
    mode,
    store,
    /** Whether the ledger came from a verified audit chain: {ok, error}. */
    audit: Object.freeze({ ok: rebuilt.ok, error: rebuilt.error }),
    /** The last shadow line that could not be written, or null. */
    lastLogError: null,

    learn(site, snapshot, ctx) {
      checkSite(site);
      const result = reader.read(snapshot, { ...(isObj(ctx) ? ctx : {}), site });
      const committed = reader.commit(store, site, result, { persist: () => saveTally(tallyFile(site), tallyOf(site)) });
      return result.failed ? { ...committed, failed: result.failed } : committed;
    },

    shadowStep(site, stepSpec) {
      checkSite(site);
      const spec = isObj(stepSpec) ? stepSpec : {};
      const step = typeof spec.step === 'string' && spec.step !== '' ? spec.step.slice(0, MAX_STEP_CHARS) : 'step';
      let decision;
      let built = null;
      const t0 = performance.now();
      if (!rule || typeof rule.decide !== 'function') decision = ruleError('no site rule was given to the shadow');
      else if (rule.available === false) decision = ruleError(`the site rule is not available: ${String(rule.reason ?? 'unknown').slice(0, 200)}`);
      else {
        try {
          let stored = [];
          try {
            const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
            stored = Array.isArray(loaded?.facts) ? loaded.facts : [];
          } catch { stored = []; } // a site file the store does not use gives the rule no stored facts, never a guess
          built = buildStep({ ...spec, step }, stored, rule);
          decision = rule.decide(built.input);
          if (!isObj(decision) || typeof decision.outcome !== 'string') decision = ruleError('the site rule gave no outcome');
        } catch (e) {
          decision = ruleError(`the site rule failed: ${String(e?.message ?? 'error').slice(0, 200)}`);
        }
      }
      const ms = Math.max(0, performance.now() - t0);
      try {
        const rec = {
          at: now(), site, step, outcome: decision.outcome, rung: orNull(decision.rung), clause: orNull(decision.clause),
          source: orNull(decision.source), ruleSha256: orNull(rule?.ruleSha256), ms,
        };
        // Only a step that uses the S3b fields gets plan and guide: a step with the old booleans keeps the S2b line.
        if (usesStepFacts(spec)) {
          rec.plan = planLine(built);
          rec.guide = guideOf(decision, built);
        }
        // Whether page_call was ready and why in plain words (a slot name or a count, never a value or a URL).
        if (built?.pc) rec.pageCall = { ready: built.pc.ready, why: built.pc.why };
        logLine(site, rec);
        shadow.lastLogError = null;
      } catch (e) {
        shadow.lastLogError = String(e?.message ?? 'the shadow line could not be written');
      }
      // Shadow: the decision is returned and recorded; spec.act is never called.
      return decision;
    },

    /**
     * A read of the live page in run ctx.runId at page generation ctx.generation, for locating a step's first link
     * (D11). The read uses a COPY of the site's tally, so it gives the same page refs as the stored reads while changing
     * nothing the site memory counts, and its facts are never committed. The handle is minted (m-e): this is the one
     * place that makes live handles, so locatedOf can tell a read of the page from an object of the same shape. It holds
     * the generation it was read at (m-d; null when ctx gives none that is a non-negative integer, which then locates
     * nothing), so a step at a later generation of the page does not use it.
     * @returns {{runId: string|null, page: string|null, structFp: string|null, facts: object[], ok: boolean, generation: number|null, failed?: string}}
     */
    readLive(site, snapshot, ctx) {
      checkSite(site);
      const c = isObj(ctx) ? ctx : {};
      const runId = isStr(c.runId) ? c.runId : null;
      const generation = nonNegInt(c.generation);
      const notRead = (failed) => mintLiveHandle({ runId, page: null, structFp: null, facts: [], ok: false, generation, failed });
      if (!runId) return notRead('a live read needs the run it belongs to');
      let tally;
      try {
        tally = createTally.fromJSON(JSON.parse(JSON.stringify(tallyOf(site))));
      } catch {
        return notRead('the tally could not be copied for a live read, so the page was not read');
      }
      const liveReader = createPageReader({ subkeyFor: (s) => store.subkeyFor(s), keyId: store.keyId, tally, now });
      const result = liveReader.read(snapshot, { site, runId, auditSeq: nonNegInt(c.auditSeq) ?? 0, at: nonNegInt(c.at) ?? now() });
      const facts = Array.isArray(result?.facts) ? result.facts : [];
      const pages = new Set(facts.filter((f) => f?.kind === 'page' && isStr(f.args?.[1])).map((f) => f.args[1]));
      // Two pages in one read cannot say which page the step starts from: no page, so nothing is located on it.
      const page = pages.size === 1 ? [...pages][0] : null;
      const structFp = page === null ? null
        : facts.find((f) => f?.kind === 'struct_fp' && f.args?.[0] === page && isStr(f.args?.[1]))?.args[1] ?? null;
      let failed;
      if (typeof result?.failed === 'string') failed = result.failed;
      else if (result?.skipped !== undefined) failed = 'the site is marked so that its pages are not read';
      else if (page === null) failed = pages.size > 1 ? 'the read holds more than one page' : 'the read holds no page';
      else if (structFp === null) failed = 'the read holds no struct_fp for the page';
      return mintLiveHandle({ runId, page, structFp, facts, ok: failed === undefined, generation, ...(failed !== undefined ? { failed } : {}) });
    },

    /**
     * What a run leaves after it followed link `action` (a component id) on page `from` and read the page it led to:
     * that page learned and committed, edge(from, action, after) and one link_reach(from, action, runId). Nothing is
     * followed here; the run already did it.
     * @returns {{edge: object|null, reach: object|null, committed: object|null, failed?: string}}
     */
    followed(site, input) {
      checkSite(site);
      const i = isObj(input) ? input : {};
      const none = (failed, committed = null) => ({ edge: null, reach: null, committed, failed });
      if (!isStr(i.from) || !isStr(i.action)) return none('followed takes the page the link was on and the link\'s component id');
      if (!isStr(i.runId)) return none('followed needs the run that followed the link');
      const at = nonNegInt(i.at) ?? now();
      const auditSeq = nonNegInt(i.auditSeq) ?? 0;
      // The edge starts from a page the site memory already knows; a page it never read is no evidence of where it led.
      let stored = [];
      try {
        const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
        stored = Array.isArray(loaded?.facts) ? loaded.facts : [];
      } catch { stored = []; }
      const before = stored.filter((f) => isObj(f) && f.validTo === undefined && f.kind === 'page' && f.args?.[1] === i.from);
      if (before.length === 0) return none('the page the link was followed from is not in the site memory');

      const result = reader.read(i.snapshotAfter, { site, runId: i.runId, auditSeq, at });
      const committed = reader.commit(store, site, result, { persist: () => saveTally(tallyFile(site), tallyOf(site)) });
      const evidence = hashText(store.subkeyFor(site), 'evidence', `followed|${i.from}|${i.action}|${i.runId}|${at}`);
      const edge = recordEdge(store, site, {
        before, after: Array.isArray(result?.facts) ? result.facts : [], actionId: i.action,
        base: { src: 'run', runId: i.runId, auditSeq, validFrom: at, evidence, keyId: store.keyId },
      });
      // A reach counts only a page that was read back: without its edge the run did not show where the link leads.
      if (typeof edge.failed === 'string') return { edge, reach: null, committed, failed: edge.failed };
      const reach = recordReach(store, site, {
        page: i.from, id: i.action, runId: i.runId, at, base: { src: 'run', auditSeq, evidence },
      });
      return { edge, reach, committed, ...(typeof reach.failed === 'string' ? { failed: reach.failed } : {}) };
    },

    /**
     * What one observed visit leaves. `reply` is the runner's observe collect reply, `salt` the visit's salt the host
     * made for `start`, `tables` the visible tables of the page read in this visit ({id, columns: cell texts}, host
     * memory only). The call facts (observe-host.mjs callFacts) are committed through the signed store, feeds(K, T)
     * with them; then ONE sealed observe READ line with the counts and the digest of the canonical shape list. The
     * route words held clear are ROUTE_WORDS plus the clear texts the site memory already holds, so a skeleton never
     * holds a word the memory did not already show in clear. Shadow: the candidates are returned and nothing acts on
     * them; call_proven is never made here (S4b).
     * @returns {{mode: string, facts: object[], candidates: string[], feeds: {K: string, T: string}[], committed: object}}
     */
    observeVisit(site, input) {
      checkSite(site);
      const i = isObj(input) ? input : {};
      const reply = isObj(i.reply) ? i.reply : {};
      const records = Array.isArray(reply.records) ? reply.records : [];
      if (!isStr(i.runId)) throw new TypeError('observeVisit needs the run the visit belongs to');
      const at = nonNegInt(i.at) ?? now();
      const auditSeq = nonNegInt(i.auditSeq) ?? 0;
      let stored = [];
      try {
        const loaded = store.load(site, { limit: MAX_LOAD_LIMIT });
        stored = Array.isArray(loaded?.facts) ? loaded.facts : [];
      } catch { stored = []; } // a site file the store does not use gives no history, so nothing counts as seen before
      const history = loadFacts(stored).accepted.filter((f) => isObj(f) && f.validTo === undefined);
      const routeWordsClear = new Set([...ROUTE_WORDS, ...clearTextsOf(history)]);
      const subkey = store.subkeyFor(site);
      const evidence = hashText(subkey, 'evidence', `observe|${i.runId}|${at}`);
      const base = { src: 'run', auditSeq, evidence, keyId: store.keyId };
      // The deep link the run followed (page + component), so a record stamped 'link' gives page_made(K, U).
      const link = isObj(i.link) ? deepLinkId(i.link.page, i.link.id) : '';
      const made = callFacts({ records, site, subkey, salt: i.salt, routeWordsClear, runId: i.runId, at, base, history, ...(link !== '' ? { link } : {}) });
      const keyed = keyedRecords({ records, subkey, salt: i.salt, routeWordsClear });
      const feeds = feedsOf({ records: keyed, tables: Array.isArray(i.tables) ? i.tables : [], salt: i.salt });
      const feedFacts = [];
      for (const { K, T } of feeds) {
        try {
          feedFacts.push(makeFact({
            kind: 'feeds', args: [K, T], src: 'run', builder: OBSERVE_HOST_BUILDER, runId: i.runId, auditSeq, validFrom: at, evidence,
          }));
        } catch { /* a table id that is not a reader id is no fact; the shadow result still names the feed */ }
      }
      // Only facts the store does not already hold live: call and call_shape repeat on every visit of the page.
      const held = new Set(history.map((f) => factKey(f)));
      const fresh = [...made.facts, ...feedFacts].filter((f) => !held.has(factKey(f)));
      let appended = 0;
      for (let k = 0; k < fresh.length; k += MAX_APPEND_FACTS) {
        const r = store.append(site, fresh.slice(k, k + MAX_APPEND_FACTS));
        appended += Number.isSafeInteger(r?.appended) ? r.appended : 0;
      }
      writer.writeObserve(site, observeCounts(reply, keyed, made.facts), shapesDigestOf(keyed));
      return { mode, facts: made.facts, candidates: made.candidates, feeds, committed: { appended } };
    },

    /**
     * The deep link's pattern and slot names, one equivalence, audit or use of a call, each as a fact made by its one
     * builder. Rows are compared in memory and only the verdict is kept. Nothing here sends a request, and no URL,
     * row or value is returned or written.
     */
    recordLink(site, input) {
      checkSite(site);
      // The path words the pattern may hold are the ones the site memory already shows in clear (M2), never a tenant.
      const history = loadFacts(storedLive(site)).accepted.filter((f) => isObj(f) && f.validTo === undefined);
      return recordLinkFacts(store, site, { ...withBase(site, input, 'link'), routeWords: new Set([...ROUTE_WORDS, ...clearTextsOf(history)]) });
    },
    recordEquivalence(site, input) { checkSite(site); return recordEquivalenceFact(store, site, withBase(site, input, 'equiv')); },
    recordAudit(site, input) { checkSite(site); return recordAuditFact(store, site, withBase(site, input, 'audit')); },
    recordUse(site, input) { checkSite(site); return recordUseFact(store, site, withBase(site, input, 'use')); },
    /** Whether the next use of K must also read the screen (every 10th use, or after an asset change). */
    auditDue(site, K, opts) { checkSite(site); return auditDueOf(storedLive(site), K, opts); },
    /** The filled deep-link URL for the run that executes the step: in memory with the caller, never written. */
    deepLinkUrl(site, spec) { checkSite(site); return deepLinkUrlOf(storedLive(site), spec); },

    close() { writer.close(); },
  };
  return shadow;
}
