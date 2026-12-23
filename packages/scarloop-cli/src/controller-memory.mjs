// The NeSy controller's device memory (design section 3.4, D5, D6). What a desktop run learned stays on this computer,
// per-site store (site-memory/store.mjs) with the APP as the site key: one file per app, keyed by the device key,
// every write signed through its own audit chain, retired facts kept with validTo, never deleted.
//
//   openControllerMemory null while `sites` switch is off (SCARLOOP_SITES unset): the run is S2's, nothing is read or
//   written.
//                          'shadow': runs are recorded (candidates, uses, edges) and no learned path is ever used. 'on': a learned path
//                          replaces the plan call (C2), every 5th attempt of a promoted one is a yardstick.
//   forApp(app).load       the path for these words (or the yardstick hold-back) and the verified edges, as the shell's ShellMemory.
//   forApp(app).record     the writes one run asks for (runtime.learningOps): a candidate, one use, a retirement, edges.
//   forget                 retire everything learned for one app, or for every app of this workspace, and read back that none is live.
//
// The pure parts (what a path is, which path to hold, what a run writes) are TypeScript in libs/agent-runtime (controller/learning.ts),
// reached through the runtime bundle; this file only maps them to store facts. Nothing here stores a screen text: the store refuses
// any slot that is not a hash, a closed word, a number or a goal skeleton of fixed words and hashes (site-memory/facts.mjs).
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { openSiteMemory } from './site-memory/store.mjs';
import { createSiteAuditWriter, rebuildLedgerFromAudit } from './site-memory/site-audit.mjs';
import { factKey, makeFact } from './site-memory/facts.mjs';
import { hashText } from './site-memory/subkey.mjs';
import { sitesSwitch } from './site-memory/switch.mjs';
import { sitesDirOf } from './site-memory/device-key.mjs';

export const CU_BUILDER = Object.freeze({ name: 'cu_learner', version: '1' });
/** An app's site key ends in `.app.invalid` (RFC 2606 reserves .invalid), so it can never be a real site's key in the same folder. */
export const APP_SITE_SUFFIX = '.app.invalid';
/** The audit chain of the memory's writes, beside the harness's own audit (data/audit.jsonl is never written here). */
export const MEMORY_AUDIT_FILE = 'controller-memory-audit.jsonl';
const CU_KINDS = new Set(['cu_path', 'cu_step', 'cu_goal_text', 'cu_goal_dl', 'cu_use', 'cu_edge']);
const LOAD_LIMIT = 20_000;

/** The site key of a desktop app: its name as a lower-case label, plus a short hash when the name had other characters. */
export function appSiteKey(app) {
  const n = String(app ?? '').normalize('NFKC').toLowerCase().trim();
  const slug = n.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const exact = slug !== '' && slug === n.replace(/ /g, '-');
  const h = createHash('sha256').update(n).digest('hex').slice(0, 10);
  return `${slug === '' ? 'h' + h : exact ? slug : `${slug}-${h}`}${APP_SITE_SUFFIX}`;
}

const isCu = (f) => f !== null && typeof f === 'object' && CU_KINDS.has(f.kind) && f.builder?.name === CU_BUILDER.name;

/**
 * Opens the memory, or returns null while the `sites` switch is off. `privateKey`/`publicKey` are the device's audit
 * keys (the harness's own), `auditKey` the bytes the device key must differ from. A memory whose files do not match
 * their signed digests is refused by the store on load, by name, and the run goes on without it (the harness reports
 * why).
 */
export function openControllerMemory({ home, workspaceId, env = process.env, privateKey, publicKey, auditKey, now = Date.now, exec, platform }) {
  const mode = sitesSwitch(env);
  if (mode === 'off') return null;
  const dataDir = join(home, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const auditFile = join(dataDir, MEMORY_AUDIT_FILE);
  const rebuilt = rebuildLedgerFromAudit(auditFile, publicKey, { workspaceId });
  const writer = createSiteAuditWriter({ file: auditFile, privateKey, workspaceId, now });
  const wired = rebuilt.ledger.wire({ hooks: { intent: (s, d) => writer.writeIntent(s, d), committed: (s, d) => writer.writeCommitted(s, d) } });
  const store = openSiteMemory({ home, workspaceId, env, auditKey, now, ...(exec ? { exec } : {}), ...(platform ? { platform } : {}), ...wired });
  const runIdOf = () => 'r' + randomBytes(8).toString('hex');

  const liveCu = (site) => store.load(site, { limit: LOAD_LIMIT }).facts.filter(isCu);
  const base = (runId, evidence) => ({ src: 'run', builder: CU_BUILDER, runId, auditSeq: 0, validFrom: now(), evidence, keyId: store.keyId });
  const fact = (kind, args, b) => makeFact({ kind, args, ...b });

  function forApp(app) {
    const site = appSiteKey(app);
    const sub = store.subkeyFor(site);
    /** The app's keyed hash of a text (learning.ts Keyer): the same text gives the same hash on this computer, for this app only. */
    const key = (text) => hashText(sub, 'text', String(text));
    /** The hands' state key, from the same subkey, so an edge learned in one run is met again in the next (a run key would not be). */
    const keyOf = (rows) => key('state|' + rows);

    /** The stored paths of one shape, in the order they were learned, and the verified edges. */
    function read(shape) {
      const facts = liveCu(site);
      const by = (kind) => facts.filter((f) => f.kind === kind);
      const paths = [];
      for (const p of by('cu_path')) {
        const [id, pShape, fp, n, goalKind] = p.args;
        if (shape !== null && pShape !== shape) continue;
        const steps = by('cu_step').filter((f) => f.args[0] === id).sort((a, b) => a.args[1] - b.args[1]);
        if (steps.length !== n || steps.some((f, i) => f.args[1] !== i)) continue; // a broken path is never used
        let goal = null;
        if (goalKind === 'text') { const g = by('cu_goal_text').find((f) => f.args[0] === id); if (g) goal = { kind: 'text', textH: g.args[1], exceptButtons: g.args[2] }; }
        else { const g = by('cu_goal_dl').find((f) => f.args[0] === id); if (g) goal = { kind: 'dl', skeleton: g.args[1] }; }
        if (goal === null) continue;
        const uses = by('cu_use').filter((f) => f.args[0] === id).length;
        paths.push({
          id, shape: pShape, fp, goal, status: uses >= 1 ? 'promoted' : 'candidate', uses,
          steps: steps.map((f) => ({ verb: f.args[2], role: f.args[3], nameH: f.args[4], slotRef: f.args[5] === 0 ? null : f.args[5] - 1, untilClean: f.args[6] === 0 ? null : f.args[6] })),
        });
      }
      const edges = new Map(by('cu_edge').map((f) => [f.args[0], f.args[1]]));
      return { facts, paths, edges };
    }

    return {
      site, key, keyOf,
      /**
       * The ShellMemory for a run of these words, and the path held for it (`held`, given back to `record`). In shadow mode no path is
       * handed to the run (it is recorded, never used).
       */
      load(words, runtime) {
        const { paths, edges } = read(runtime.shapeOf(words, key));
        const pick = runtime.pickPath(paths);
        const usable = mode === 'on';
        // Shadow records without using, and a yardstick is the slow way on purpose (section 3.4 step 4): neither may let a stored edge
        // choose between two candidates (rung C5), so both get no edges. What the run learns is still recorded (`record`).
        const useEdges = usable && !pick.yardstick;
        return {
          held: usable ? pick.path : null,
          memory: { key, path: usable && !pick.yardstick ? pick.path : null, yardstick: usable && pick.yardstick, edges: useEdges ? edges : new Map() },
        };
      },
      /** The writes of one run. Returns what was written, in counts (no hash leaves this function). */
      record(held, learning, runtime) {
        const ops = runtime.learningOps(held, learning);
        const runId = runIdOf();
        const evidence = createHash('sha256').update(JSON.stringify(ops)).digest('hex');
        const b = base(runId, evidence);
        const out = { retired: 0, used: null, learned: false, edges: 0 };
        if (ops.retire !== null) {
          for (const f of liveCu(site)) if (f.kind !== 'cu_edge' && f.args[0] === ops.retire) { store.retire(site, factKey(f), now()); out.retired += 1; }
        }
        const add = [];
        if (ops.use !== null) { add.push(fact('cu_use', [ops.use.pathId, runId, ops.use.outcome], b)); out.used = ops.use.outcome; }
        if (ops.candidate !== null) {
          const c = ops.candidate;
          add.push(fact('cu_path', [c.id, c.shape, c.fp, c.steps.length, c.goal.kind], b));
          c.steps.forEach((s, i) => add.push(fact('cu_step', [c.id, i, s.verb, s.role, s.nameH, s.slotRef === null ? 0 : s.slotRef + 1, s.untilClean ?? 0], b)));
          add.push(c.goal.kind === 'text' ? fact('cu_goal_text', [c.id, c.goal.textH, c.goal.exceptButtons], b) : fact('cu_goal_dl', [c.id, c.goal.skeleton], b));
          out.learned = true;
        }
        if (ops.edges.length > 0) {
          // An action on a state leads to one state at a time: an edge seen leading elsewhere now retires the old one.
          const live = new Map(liveCu(site).filter((f) => f.kind === 'cu_edge').map((f) => [f.args[0], f]));
          for (const e of ops.edges) {
            const old = live.get(e.edge);
            if (old && old.args[1] === e.to) continue;
            if (old) store.retire(site, factKey(old), now());
            const f = fact('cu_edge', [e.edge, e.to], b);
            add.push(f); live.set(e.edge, f); out.edges += 1;
          }
        }
        if (add.length > 0) store.append(site, add);
        return out;
      },
      /** Every live learned fact of this app (for a check and for `forget`). */
      liveCount() { return liveCu(site).length; },
    };
  }

  /**
   * Retire what was learned (section 3.4 step 7): for one app, or for every app of this workspace. Retired facts keep their history with
   * validTo and are never read again. Returns the count retired and the count still live after a fresh read (0 means proven forgotten).
   */
  function forget({ app = null, all = false } = {}) {
    let sites = [];
    if (all) {
      let names = [];
      try { names = fs.readdirSync(join(sitesDirOf(home), workspaceId)); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
      sites = names.filter((n) => n.endsWith(APP_SITE_SUFFIX + '.jsonl')).map((n) => n.slice(0, -'.jsonl'.length));
    } else if (typeof app === 'string' && app.trim() !== '') sites = [appSiteKey(app)];
    else throw new TypeError('forget needs an app or all');
    let retired = 0;
    for (const site of sites) for (const f of liveCu(site)) { store.retire(site, factKey(f), now()); retired += 1; }
    const live = sites.reduce((n, site) => n + liveCu(site).length, 0);
    return { apps: sites.length, retired, live };
  }

  return { mode, signed: store.signedMode, ledgerOk: rebuilt.ok, forApp, forget };
}
