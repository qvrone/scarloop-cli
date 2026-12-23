// -addendum-1 A1b: the harness side of the derived go for ONE controller run. What it holds, and nothing more:
//   - the classes file's audit, mapped onto the signed chain (`classesAudit`): a classes write is a PENDING + VERIFIED pair of tool
//     desktop.classes whose ruleId is `desktop.classes_write:<appKey>` and whose read-back digest is the file's sha-256; a demotion, reset or
//     promotion is one READ line `desktop.class_<op>:<appKey>:<unit>[:<reason>]`. The harness's boot reader rebuilds both from the VERIFIED
//     chain (fail closed: a chain that does not verify gives nothing, so every classes file reads as unreadable).
//   - the derive function the press wrapper calls for a held press (derivePress in libs, pure), fed by facts code read: the OS identity
//     (re-read before every press: the pid can change), the classes file, the run's presence (interactive_session), and the shell's own facts
//     about the press (hasGoal, readBackDeclared), carried by the hands wrapper;
//   - probation: the WHOLE tree before (fresh capture, every ancestor) and after the press, judged against the closed surprise list with the
//     shell's own read-back verdict as the effect of section 3.7; a clean press is counted in the signed classes file, a surprise is a
//     signed demotion line first, then the file, and the run stops (`surprise`). Nothing here presses: every press is
// the wrapper's one `computer_use.act` call.
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appKey } from './desktop-store.mjs';

export const CLASSES_TOOL = 'desktop.classes';
export const CLASSES_WRITE_ID = /^desktop\.classes_write:([0-9a-f]{12})$/;
export const CLASS_OP_ID = /^desktop\.class_(demote|reset|promote):([0-9a-f]{12}):([0-9a-f]{32})(?::([a-z_]{1,64}))?$/;
const WRITE_IN = /^desktop\.classes_write:([0-9a-f]{12})$/;
const OP_IN = /^desktop\.class_(demote|reset|promote):([0-9a-f]{12})$/;
const UNIT = /^[0-9a-f]{32}$/;
const REASON = /^[a-z_]{1,64}$/;

/**
 * Reads one VERIFIED-chain line into the two maps the classes audit needs (the boot reader calls it for every line of a chain that verifies).
 * `digests`: 'classes:<appKey>' -> the latest signed sha-256; `lines`: appKey -> [{op, unit}] in chain order.
 */
export function readClassesLine(r, digests, lines) {
  if (r?.tool !== CLASSES_TOOL || typeof r.ruleId !== 'string') return;
  const w = CLASSES_WRITE_ID.exec(r.ruleId);
  if (w && r.state === 'VERIFIED' && typeof r.readbackDigest === 'string') { digests.set('classes:' + w[1], r.readbackDigest); return; }
  const o = CLASS_OP_ID.exec(r.ruleId);
  if (o && r.state === 'READ') {
    const list = lines.get(o[2]) ?? [];
    list.push({ op: o[1], unit: o[3] });
    lines.set(o[2], list);
  }
}

/**
 * The audit object desktop-classes.mjs takes: { append, signedDigest, classLines } over the harness's signed sink. `append` is synchronous
 * (the classes module is): the maps change at once and the signed lines are queued in order; `flush()` waits for them and throws if one could
 * not be written (the harness's audit is then failed anyway). A record of another shape is refused before anything changes.
 */
export function classesAudit({ sink, workspaceId, digests, lines }) {
  let queue = Promise.resolve();
  let failed = null;
  const enqueue = (fn) => { queue = queue.then(() => (failed ? undefined : fn())).catch((e) => { failed = failed ?? e; }); };
  return {
    signedDigest: (key) => digests.get(key),
    classLines: (key) => [...(lines.get(key) ?? [])],
    append(rec) {
      const id = String(rec?.ruleId ?? '');
      const w = WRITE_IN.exec(id);
      if (w) {
        const digest = String(rec.readbackDigest ?? '').replace(/^sha256:/, '');
        if (!/^[0-9a-f]{64}$/.test(digest) || rec.signKey !== 'classes:' + w[1]) throw new Error('CLASSES_AUDIT_SHAPE: a classes write needs its sign key and digest');
        digests.set('classes:' + w[1], digest);
        const entry = { callId: randomUUID(), toolName: CLASSES_TOOL, args: { op: 'write', key: w[1] }, riskClass: 'reversible_write', workspaceId, latencyMs: 0,
          policy: { decision: 'allowed', rules: [{ table: 'desktop', rule: 'classes_write:' + w[1], version: 1 }] } };
        enqueue(async () => {
          await sink.recordStarted(entry);
          await sink.record({ ...entry, outcome: 'success', policy: { ...entry.policy, verification: { status: 'confirmed', proof: 'sha256:' + digest } } });
        });
        return;
      }
      const o = OP_IN.exec(id);
      if (!o || !UNIT.test(String(rec.unit))) throw new Error('CLASSES_AUDIT_SHAPE: unknown classes line');
      const reason = typeof rec.reason === 'string' && REASON.test(rec.reason) ? ':' + rec.reason : '';
      const list = lines.get(o[2]) ?? [];
      list.push({ op: o[1], unit: rec.unit });
      lines.set(o[2], list);
      enqueue(() => sink.record({
        callId: randomUUID(), toolName: CLASSES_TOOL, args: { op: o[1], key: o[2], unit: rec.unit }, riskClass: 'read', outcome: 'success', workspaceId, latencyMs: 0,
        policy: { decision: 'allowed', rules: [{ table: 'desktop', rule: `class_${o[1]}:${o[2]}:${rec.unit}${reason}`, version: 1 }] },
      }));
    },
    async flush() {
      await queue;
      if (failed) throw failed;
    },
  };
}

/** This install's secret salt for the keyed unit hashes: 32 random bytes in `<scarloop home>/desktop/classes-salt` (0600), outside every project. */
export function installSalt(scarloopHome) {
  const dir = join(scarloopHome, 'desktop');
  const file = join(dir, 'classes-salt');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  }
  chmodSync(file, 0o600);
  const salt = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(salt)) throw new Error('CLASSES_SALT: the install salt is not 32 hex bytes');
  return salt;
}

const appsOfList = (list) => {
  const data = list && typeof list === 'object' && 'data' in list ? list.data : list;
  return Array.isArray(data?.apps) ? data.apps.filter((a) => a && typeof a.name === 'string').map((a) => a.name) : [];
};

/**
 * The derived go of one controller run.
 * @param {object} o
 * @param {object} o.runtime       the runtime bundle (derivePress, wholeTreeOf, finishPress, emptyRun)
 * @param {(input: object) => object} o.decide   act_rule@3's decide (dist/act-rule.mjs)
 * @param {object} o.classes       desktopClasses(...) over classesAudit(...)
 * @param {() => Promise<void>} o.flush   the classes audit's flush
 * @param {string} o.workspaceId
 * @param {(app: string) => Promise<object>} o.readIdentity   the OS identity (bundle id checked by the code signature)
 * @param {() => Promise<unknown>} o.listApps   the OS app list (agent-desktop list-apps)
 * @param {(app: string) => Promise<{app: string, root: object} | null>} o.capture   a fresh raw capture of the app (a read)
 * @param {{ruleId: string, ruleVersion: number, ruleSha256: string}} [o.rule]  the LOADED rule's own id, version and sha (the record names it)
 * @param {() => boolean} o.present   interactive_session, computed now
 * @param {() => boolean} o.aborted
 * @param {(text: string) => void} o.notify   one line to the watch window
 */
export function controllerAutonomy({ runtime, decide, rule = undefined, classes, flush, workspaceId, readIdentity, listApps, capture, present, aborted = () => false, notify = () => undefined }) {
  let pressCtx = null;
  let demoteFailed = false; // a demotion could not be written: this run derives nothing more
  let run = runtime.emptyRun();
  let pending = null;
  const counts = { derived: 0, watched: 0, clean: 0, surprises: 0 };
  const treeOf = async (app) => {
    let list = null;
    try { list = await listApps(); } catch { list = null; }
    return runtime.wholeTreeOf(await capture(app), { apps: appsOfList(list), focusedApp: null });
  };
  const label = (p) => `${p.role} "${String(p.name ?? '').slice(0, 60)}" in ${String(p.app).slice(0, 60)}`;

  /** The controller's hands, with the shell's facts about each press held for the derive function while that press is in the wrapper. */
  const wrapHands = (inner) => ({
    read: (app) => inner.read(app),
    act: async (action, expect, screen, stepId, ctx) => {
      pressCtx = ctx && typeof ctx === 'object' ? { hasGoal: ctx.hasGoal === true, readBackDeclared: ctx.readBackDeclared === true } : null;
      try { return await inner.act(action, expect, screen, stepId, ctx); } finally { pressCtx = null; }
    },
  });

  /** The wrapper's derive function (desktop-wrapper.ts DeriveGo). Any doubt is not a go: the press is asked as today. */
  const derive = async ({ toolName, args }) => {
    if (toolName !== 'computer_use.act' || aborted()) return { go: false, why: 'not_a_press' };
    if (pending !== null) return { go: false, why: 'press_in_flight' };
    if (demoteFailed) return { go: false, why: 'demote_failed' };
    // Nobody present, nothing derived: for EVERY class and every state of the classes file (a graduated key is not watched, not unattended).
    if (!present()) return { go: false, why: 'not_present' };
    const ctx = pressCtx;
    if (ctx === null) return { go: false, why: 'no_press_context' };
    await flush();
    const app = String(args.app ?? '');
    const p = { app, verb: String(args.verb ?? ''), role: String(args.perceivedRole ?? ''), name: typeof args.perceivedName === 'string' ? args.perceivedName : null };
    const identity = await readIdentity(app);
    const read = classes.read({ workspaceId, identity });
    const demoted = classes.auditDemoted({ identity });
    const learned = read.ok ? read.view : { readable: false, isDemoted: (u) => demoted.has(classes.keyOf(u)), isPromoted: () => false };
    const probation = read.ok ? read.state : { units: {}, seedClean: {} };
    const d = runtime.derivePress({ ...p, identity, learned, probation, run, keyOf: classes.keyOf, present: present(), press: ctx, o1Answered: false, decide, ...(rule ? { rule } : {}) });
    if (!d.go) return { go: false, why: d.why };
    let before = null;
    if (d.watch !== 'none') {
      before = await treeOf(app);
      if (before === null) return { go: false, why: 'no_before_tree' };
      counts.watched += 1;
    }
    run = d.run;
    pending = { d, identity, before, state: probation, p };
    counts.derived += 1;
    return {
      go: true, kind: d.kind, ruleId: d.record.ruleId, ruleVersion: d.record.ruleVersion, ruleSha256: d.record.ruleSha256, facts: d.record.facts, record: d.record,
      announce: () => notify(`pressing ${label(p)}: ${d.cls}, ${d.why}${d.watch === 'probation' ? ', on probation (the whole screen is read before and after)' : ''}; rule ${rule ? `${rule.ruleId}@${rule.ruleVersion}` : 'act_rule'}. Type stop to end the run.`),
    };
  };

  /** The shell's own verdict for the press just made (desktop-shell afterPress). A surprise answers a stop. */
  const afterPress = async ({ verdict, delivered }) => {
    const p = pending;
    pending = null;
    if (p === null) return null;
    if (!delivered && verdict !== 'verified') {
      run = { ...run, inFlight: false };
      notify(`not pressed: ${label(p.p)} (${verdict})`);
      return null;
    }
    if (p.d.watch === 'none') { notify(`pressed ${label(p.p)}: read back ${verdict}`); return null; }
    const after = await treeOf(p.p.app);
    const f = runtime.finishPress(p.state, run, {
      unit: p.d.unit, seededApp: p.d.seededApp, watch: p.d.watch, before: p.before, after,
      press: { appName: p.p.app, region: p.d.region ?? { kind: 'none' }, plan: { namedWindows: [] } }, effectHeld: verdict === 'verified', inverse: p.d.inverse,
    });
    run = f.run;
    if (f.verdict === 'clean') {
      classes.saveState({ workspaceId, identity: p.identity, state: f.state });
      await flush();
      counts.clean += 1;
      const n = p.d.seededApp !== null ? f.state.seedClean[p.d.seededApp] : f.state.units[p.d.unit]?.clean;
      notify(`pressed ${label(p.p)}: read back ${verdict}, nothing unexpected (${Math.min(n ?? 0, 5)} of 5 watched presses)`);
      return null;
    }
    counts.surprises += 1;
    // Reason (b) (another app took focus or a new app appeared in the app list) STOPS the run and does not demote:
    // until ships `desktop classes --reset` a demotion has no way back, and a background app opening is not the key's
    // fault. (a), (c) and (d) demote.
    const demotable = f.reasons.filter((r) => r !== 'b_focus_moved');
    if (demotable.length === 0) {
      const words = `after ${label(p.p)} a new app appeared or another app took focus; the run stops. Nothing was marked against this key: check the screen, then run again`;
      notify(words);
      return { stop: 'surprise', words };
    }
    // The demotion: a signed audit line first, then the classes file (desktop-classes.mjs demote). A1b derives no press with an inverse.
    let saved = true;
    try { classes.demote({ workspaceId, identity: p.identity, unit: p.d.unitRow, run: 'controller', reason: demotable[0] }); await flush(); } catch { saved = false; }
    let words = `after ${label(p.p)} something unexpected happened (${f.reasons.join(', ')}); the run stops and this key is no longer pressed by itself`;
    if (!saved) {
      demoteFailed = true;
      words = `after ${label(p.p)} something unexpected happened (${f.reasons.join(', ')}); the run stops. The note that this key must not be pressed by itself could not be saved, so every press in this run now asks you`;
    }
    notify(words);
    return { stop: 'surprise', words };
  };

  return { derive, afterPress, wrapHands, counts, run: () => run };
}
