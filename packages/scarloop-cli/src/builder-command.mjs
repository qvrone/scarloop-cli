// One builder command, from the tool call to the answer.
//
// The harness hands this module what it owns (its queue, its audit writer, the sign-in, the rule, the runtime) and gets back one
// function per builder run: command({command, args?}) -> {refused} | {exitCode, shown}. The order of D8, always:
//   (1) ONE short queued step: count the attempt (or the look), run the early rule on the facts that need no wait, write the one
//       DENIED line when it refuses;
//   (2) the builder lock (one command at a time per harness; a wait over the bound is B7 and is not counted);
//   (3) the run's gate (its edit and read permissions wait from here to the end) and the wait for open file calls (B7a at the bound);
//   (4) UNDER THE LOCK, OFF THE QUEUE: every fact that can have gone stale is rebuilt (sign-in, budget, the pin, siblings through the
//       request, the secret and host-run walks, the folder overlap) and the WHOLE rule runs again;
//   (5) ONE short queued step writes the signed start line, before anything runs;
//   (6) the command runs through the builder profile (runtime runBuilderCommand) with the run's abort signal;
//   (7) ONE short queued step writes the intent and its outcome;
//   (8) the gate, then the lock, are released.
// A look (a command the judge itself calls read-only) takes none of (2)-(5), (7): no lock, no gate, no write grant, ONE READ line.
// Nothing in here runs while a queued harness step is open (T19): the lock and the gate are never waited for inside `serialized`.
import { existsSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { BUILDER_CMD_RULE, CHANGE_STAMP, SANDBOX_ROUTE_RULE, cmdActionDigest } from './audit.mjs';
import { createRunGate } from './builder-lock.mjs';
import { firstLines, shownText } from './builder-shown.mjs';

/** B7: a wait for the builder lock longer than this is refused. The rule's own number is 240 s (the test seam shortens the real wait). */
export const LOCK_WAIT_MS = 240_000;
/** D8 (3): how long a command waits for the run's open edit, read or search calls to complete (B7a at the bound). */
export const OPEN_CALL_WAIT_MS = 20_000;
/** D8: a permission waits for a command in flight for its wall time plus this. */
export const PERMISSION_EXTRA_MS = 20_000;
/** The wall cap of one command (D4 limits). */
export const COMMAND_WALL_MS = 180_000;
/** Review fix: at most this many looks run at once (each is a runner process); the next ones are refused in words, not counted. */
export const LOOK_MAX_CONCURRENT = 4;
export const LOOK_BUSY_WORDS = `too many looks are running at once (${LOOK_MAX_CONCURRENT} at a time); try again`;
/** The words of a refusal when a walk of the project hit its bound (the fence cannot be known). */
export const FENCE_OVER_WORDS = 'too many files to fence; run in a smaller folder';
/** The kinds whose permission waits for a command in flight (they touch files the command may be changing). */
export const GATED_KINDS = Object.freeze(['edit', 'delete', 'move', 'read', 'search']);
const FILE_KINDS = new Set(GATED_KINDS);
const RULE_ID = 'local.acp-builder-command';
const RULE_VERSION = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `h`: { lock, serialized, record, ensureAudit, sha256Hex, canonical, randomUUID, freshNow, notFreshWords, runtime, pinnedRule,
 *        runnerBin, sandboxOn, flagOn, folderFacts, hostRunEntryOf, hostRunPaths, summaryLines, seams }.
 * Returns forRun(r), r = { rk, pin, scratch, signal, emit?(written, args) }.
 */
export function createBuilderCommander(h) {
  const seams = h.seams ?? (() => ({}));
  return function forRun(r) {
    const s = seams();
    const wallMs = s.limits?.wall_ms ?? COMMAND_WALL_MS;
    const lockWaitMs = s.lockWaitMs ?? LOCK_WAIT_MS;
    const openCallWaitMs = s.openCallWaitMs ?? OPEN_CALL_WAIT_MS;
    const counters = { attempts: 0, ran: 0, seconds: 0, looks: 0, ...(s.start ?? {}) };
    const gate = createRunGate();
    const open = new Map(); // tool call id -> kind: an edit, read or search call that has not completed
    const waiting = new Set(); // ids of calls whose permission waits at the run's gate (they cannot be writing yet)
    const idleWaiters = new Set();
    const inflight = new Set();
    // The secret files to fence: the UNION of every walk so far, never a later partial one replacing it (review fix). A walk that
    // hit its bound (`fenceOver`) closes the fence for the rest of the run: a look and a command are refused, since what was not
    // walked cannot be fenced (the pin's `secretsOver` is kept true in the view the runner request is built from).
    let secrets = r.pin.secrets;
    let fenceOver = r.pin.secretsOver === true;
    let looksRunning = 0;
    // What the signed lines add up to (acp.builder_end repeats it): starts, refusals, looks, the sum of the outcomes'
    // ms.
    const tally = { ran: 0, refused: 0, looks: 0, ms: 0 };
    const touched = new Set(); // D15 (d): the host-run-relevant files COMMANDS changed (the run result's hostRunTouched joins them)
    // The runner lists at most 500 changed files (and stops walking at 20,000 entries). When a command's list was cut,
    // what else it changed is UNKNOWN for the rest of the run; the run result carries this sentinel, never a
    // clean-looking [].
    let unknown = null;
    let ended = false;
    let noIdSeq = 0;
    let closed = false;
    const progOf = (line) => String(line.programs[0] ?? '').replace(/[^A-Za-z0-9._+ -]/g, '?').slice(0, 40);
    // `cmd` names the command by its facts (row, folder, a digest of the command and its arguments), and the line's
    // action digest is the digest of those facts (audit.cmdActionDigest, the one definition the verifier also uses).
    const cmdOf = (kind, a, row, more = {}) => ({ v: 1, rk: r.rk, kind, builder: true, rule: BUILDER_CMD_RULE, row, cwd: '.',
      cmdDigest: h.sha256Hex(h.canonical({ command: a.command, args: a.args ?? null })), ...more });
    const lineOf = (kind, a, row, more = {}) => { const cmd = cmdOf(kind, a, row, more); return { cmd, actionDigest: cmdActionDigest(cmd) }; };
    // The sandbox verdict of a line is what the RUNNER reported (no network granted); a line with no runner result
    // (the run failed before an answer) says what was asked for.
    const sandboxOf = (res) => ({ rule: SANDBOX_ROUTE_RULE, version: 1, network: res?.value?.sandbox?.network_granted === true, write: 'folder' });
    const wake = () => { for (const w of [...idleWaiters]) w(); };
    const openCount = () => [...open.keys()].filter((id) => !waiting.has(id)).length;
    const waitNoOpenCalls = (ms) => new Promise((resolve) => {
      if (openCount() === 0) return resolve(true);
      const check = () => { if (openCount() === 0) { clearTimeout(timer); idleWaiters.delete(check); resolve(true); } };
      const timer = setTimeout(() => { idleWaiters.delete(check); resolve(false); }, ms);
      idleWaiters.add(check);
    });

    // ---- the facts and the rule ----
    async function common() {
      const fresh = await h.freshNow();
      const bin = h.runnerBin();
      return {
        run: { mode: 'auto', agent: 'claude', flag: h.flagOn(), builder: true, runner: typeof bin === 'string' && bin !== '' && existsSync(bin) ? bin : null, sandboxOn: h.sandboxOn() },
        signin: { fresh, notFreshWords: fresh ? '' : h.notFreshWords() },
        pinned: { same: h.runtime.builderPinSame(r.pin) },
        folder: h.folderFacts(r.pin.folder),
      };
    }
    const assemble = (c, { line, budget, waitedMs, openFileCalls, hostRunLink }) => ({
      run: { ...c.run, openFileCalls }, folder: { ...c.folder, hostRunLink }, signin: c.signin, pinned: c.pinned,
      line: { readOnly: line.readOnly, hasGit: line.hasGit, judgeIrreversible: line.judgeIrreversible, judgeRun: line.judgeRun, judgeWhy: line.judgeWhy,
        serverScript: line.serverScript, exec: line.exec, programs: line.programs },
      budget, lock: { waitedMs },
    });

    // ---- the signed lines (each is called inside ONE queued step) ----
    async function deniedNow(a, line, row, words) {
      h.ensureAudit();
      const w = await h.record({ runId: h.randomUUID(), tool: 'shell.run', ruleId: RULE_ID, ruleVersion: RULE_VERSION, decision: 'deny', ...lineOf('refused', a, row),
        reason: `scarloop_run ${progOf(line)} refused by row ${row}`, state: 'DENIED', readbackDigest: null }, false);
      tally.refused += 1;
      r.emit?.(w, a);
      return w;
    }
    const denied = (a, line, row, words) => h.serialized(() => deniedNow(a, line, row, words));
    const startLine = (a, line) => h.serialized(async () => {
      h.ensureAudit();
      const w = await h.record({ runId: h.randomUUID(), tool: 'acp.builder_start', ruleId: RULE_ID, ruleVersion: RULE_VERSION, decision: 'allow', ...lineOf('start', a, 'B12'),
        reason: `builder command start: ${progOf(line)} by row B12`, state: 'READ', readbackDigest: null }, false);
      tally.ran += 1;
      return w;
    });
    // The pair: the intent (PENDING) and the outcome, written together after the run; both carry the same facts and the sandbox the runner reported.
    // `facts` are the outcome's own (exit, signal, timedOut, ms, shownDigest, outBytes, outTruncated, filesChanged, memEnforced).
    const pairLines = (a, line, outcome, res, facts) => h.serialized(async () => {
      h.ensureAudit();
      const runId = h.randomUUID();
      const base = { runId, tool: 'shell.run', ruleId: RULE_ID, ruleVersion: RULE_VERSION, decision: 'allow', sandbox: sandboxOf(res) };
      await h.record({ ...base, ...lineOf('intent', a, 'B12'), reason: `builder command: ${progOf(line)}, row B12`, state: 'PENDING', readbackDigest: null }, false);
      const w = await h.record({ ...base, ...lineOf('outcome', a, 'B12', facts), reason: outcome.reason, state: outcome.state, readbackDigest: outcome.readbackDigest ?? null }, true);
      tally.ms += facts.ms;
      r.emit?.(w, a);
      return w;
    });
    const lookLine = (a, line, why, res) => h.serialized(async () => {
      h.ensureAudit();
      const w = await h.record({ runId: h.randomUUID(), tool: 'shell.run', ruleId: RULE_ID, ruleVersion: RULE_VERSION, decision: 'allow', ...lineOf('look', a, 'B12'),
        reason: `builder look: ${progOf(line)}: ${why}`, state: 'READ', readbackDigest: null, sandbox: sandboxOf(res) }, false);
      tally.looks += 1;
      r.emit?.(w, a);
      return w;
    });
    // D9: the run's closing line, written once when the run ends (after every command in flight ended): the counts the lines must add up to.
    const endLine = () => h.serialized(async () => {
      h.ensureAudit();
      return h.record({ runId: h.randomUUID(), tool: 'acp.builder_end', ruleId: RULE_ID, ruleVersion: RULE_VERSION, decision: 'allow',
        actionDigest: h.sha256Hex(h.canonical({ kind: 'builder_end', rk: r.rk })), reason: 'a builder run ended', state: 'READ', readbackDigest: null,
        cmd: { v: 1, rk: r.rk, kind: 'end', builder: true, rule: BUILDER_CMD_RULE, ran: tally.ran, refused: tally.refused, looks: tally.looks, ms: tally.ms } }, false);
    });

    // ---- the answer ----
    function answer(res, look) {
      const v = res.value;
      // D10 (T17): redacted PER LINE, first, on the whole kept output, so the head and tail are cut from redacted text
      // and the summary lines come from it too; nothing below this line sees the raw output.
      const safe = h.runtime.redactShownLines(String(v.output ?? ''));
      const text = look ? firstLines(safe) : shownText(safe, h.summaryLines(safe));
      const notes = [];
      if (v.timedOut) notes.push(`[timed out at ${Math.round(wallMs / 1000)} s: the command and everything it started were killed]`);
      else if (res.signal) notes.push(`[killed by signal ${res.signal}]`);
      if (res.truncated) notes.push('[output over the cap was dropped]');
      const f = v.filesChanged;
      const changed = [...f.created, ...f.modified, ...f.deleted].map((p) => relative(r.pin.folder, p));
      if (changed.length || f.truncated) notes.push(`[changed ${f.truncated ? 'more than ' : ''}${changed.length} file(s): ${changed.slice(0, 20).join(', ')}${changed.length > 20 ? ', ...' : ''}]`);
      return { exitCode: v.exitCode, shown: [text, ...h.runtime.redactShownLines(notes.join('\n')).split('\n')].filter((x) => x !== '').join('\n') };
    }
    /** D15 (d): the files this command changed that this computer runs later (package.json, scripts/, *.config.*, lock files, any depth). */
    function noteTouched(f) {
      const rels = [...f.created, ...f.modified, ...f.deleted].map((p) => relative(r.pin.folder, p).split(sep).join('/'));
      for (const p of h.runtime.hostRunTouched(rels)) touched.add(p);
      if (f.truncated === true) unknown = Object.freeze({ touched: 'unknown', reason: 'truncated' });
    }
    /** The outcome line's own facts (D9): all counts and flags; the shown text only by its digest, signed AFTER it was redacted. */
    function factsOf(res, ans) {
      const v = res.value;
      const f = v.filesChanged;
      return { exit: Number.isInteger(v.exitCode) ? v.exitCode : null, signal: res.signal === null || res.signal === undefined ? null : String(res.signal), timedOut: v.timedOut === true,
        ms: Math.round(res.durationMs), shownDigest: h.sha256Hex(ans.shown), outBytes: res.stdoutBytes + res.stderrBytes, outTruncated: res.truncated === true,
        filesChanged: f.created.length + f.modified.length + f.deleted.length, filesTruncated: f.truncated === true, stamp: CHANGE_STAMP, memEnforced: v.sandbox?.memory_limit_enforced === true };
    }
    const NO_FACTS = Object.freeze({ exit: null, signal: null, timedOut: false, ms: 0, shownDigest: null, outBytes: 0, outTruncated: false, filesChanged: 0, filesTruncated: false, stamp: CHANGE_STAMP, memEnforced: false });
    // A command that failed AFTER the runner answered (a protected path changed) still has what the runner saw: its files and its time.
    const failedFacts = (ran) => (ran ? { ...NO_FACTS, ms: Number.isFinite(ran.durationMs) ? Math.round(ran.durationMs) : 0,
      filesChanged: ran.filesChanged.created.length + ran.filesChanged.modified.length + ran.filesChanged.deleted.length, filesTruncated: ran.filesChanged.truncated === true } : NO_FACTS);
    const outcomeOf = (res) => {
      const v = res.value;
      const seconds = `${(res.durationMs / 1000).toFixed(1)} s`;
      if (v.verification?.status === 'confirmed') {
        return { state: 'VERIFIED', readbackDigest: String(v.verification.proof).replace(/^sha256:/, ''),
          reason: `exit ${v.exitCode}, ${seconds}, ${res.stdoutBytes + res.stderrBytes} bytes${res.truncated ? ' (output cut at the cap)' : ''}` };
      }
      return { state: 'UNCERTAIN', readbackDigest: null, reason: `no exit was observed (${v.timedOut ? 'timed out' : 'killed'}), ${seconds}` };
    };
    const runView = () => ({ ...r.pin, secrets, secretsOver: fenceOver });
    const runIt = (line, a, look) => h.runtime.runBuilderCommand(runView(), line.exec, { scratch: r.scratch, hostRunPaths: h.hostRunPaths, binary: h.runnerBin(),
      command: a.command, args: a.args ?? [], why: line.judgeWhy, look, signal: r.signal, ...(s.limits ? { limits: s.limits } : {}) });

    // ---- one call ----
    // A command the judge cannot even look at (the folder is gone, say) is a refusal by its own row, never a crash.
    const NOT_JUDGED = Object.freeze({ readOnly: false, hasGit: false, judgeIrreversible: false, judgeRun: false, judgeWhy: 'the command could not be judged', serverScript: false, exec: [], programs: [] });
    const factsOfLine = (a) => { try { return h.runtime.builderLineFacts(r.pin, a); } catch { return { ...NOT_JUDGED }; } };
    async function one(a) {
      const line = factsOfLine(a);
      if (line.readOnly !== true) return oneInner(a, line, false);
      // Review fix: looks take no lock, so a cap here is the only bound on runners started at once. The cap is taken in the same
      // tick as the check; the refusal is one DENIED line and does not spend a look.
      if (looksRunning >= LOOK_MAX_CONCURRENT) { await denied(a, line, 'looks', LOOK_BUSY_WORDS); return { refused: LOOK_BUSY_WORDS }; }
      looksRunning += 1;
      try { return await oneInner(a, line, true); } finally { looksRunning -= 1; }
    }
    async function oneInner(a, line, look) {
      const c = await common();
      // (1) one short queued step
      let mine = null;
      let early = null;
      await h.serialized(async () => {
        h.ensureAudit();
        mine = { attempts: counters.attempts, looks: counters.looks };
        const budget = { attempts: counters.attempts, ran: counters.ran, seconds: counters.seconds, looks: counters.looks };
        early = h.pinnedRule(assemble(c, { line, budget, waitedMs: 0, openFileCalls: 0, hostRunLink: r.pin.hostRunLink }));
        if (look) counters.looks += 1; else counters.attempts += 1;
        if (early.decision === 'deny') await deniedNow(a, line, early.row, early.words);
      });
      if (early.decision === 'deny') return { refused: early.words };

      if (look) {
        if (fenceOver) { await denied(a, line, 'walk', FENCE_OVER_WORDS); return { refused: FENCE_OVER_WORDS }; }
        let res;
        try {
          if (s.lookDelayMs) await sleep(s.lookDelayMs); // a test seam: holds a look open so parallel looks overlap
          res = await runIt(line, a, true);
        } catch (e) { return failed(a, line, e); }
        await lookLine(a, line, `exit ${res.value.exitCode}, ${(res.durationMs / 1000).toFixed(1)} s`, res);
        return answer(res, true);
      }

      // (2) the builder lock, off the queue; a wait over the bound is B7 and the attempt is not counted
      const got = await h.lock.acquire(lockWaitMs, { signal: r.signal });
      if (!got) {
        counters.attempts -= 1;
        if (r.signal.aborted) return { refused: 'this builder run has ended' };
        const c0 = await common();
        const d = h.pinnedRule(assemble(c0, { line, budget: { attempts: mine.attempts, ran: counters.ran, seconds: counters.seconds, looks: counters.looks },
          waitedMs: Math.max(lockWaitMs, 240_001), openFileCalls: 0, hostRunLink: r.pin.hostRunLink }));
        await denied(a, line, d.row, d.words);
        return { refused: d.words };
      }
      try {
        // (3) the run's gate: from here its edit and read permissions wait; then the open file calls complete (B7a at the bound)
        gate.hold();
        try {
          await waitNoOpenCalls(openCallWaitMs);
          // (4) under the lock, off the queue: rebuild every fact that can have gone stale, and run the whole rule again
          const c2 = await common();
          const walk = h.runtime.rewalkBuilder(r.pin, h.hostRunEntryOf, h.pinBounds());
          if (s.walkDelayMs) await sleep(s.walkDelayMs); // a test seam: the walk's place, so a walk inside a queued step is seen
          secrets = [...new Set([...secrets, ...walk.secrets])];
          if (walk.over) fenceOver = true;
          if (fenceOver) {
            await denied(a, line, 'walk', 'too many files to fence');
            return { refused: FENCE_OVER_WORDS };
          }
          const line2 = factsOfLine(a);
          const d2 = h.pinnedRule(assemble(c2, { line: line2, budget: { attempts: mine.attempts, ran: counters.ran, seconds: counters.seconds, looks: counters.looks },
            waitedMs: got.waitedMs, openFileCalls: openCount(), hostRunLink: walk.hostRunLink }));
          if (d2.decision === 'deny') {
            await denied(a, line2, d2.row, d2.words);
            return { refused: d2.words };
          }
          counters.ran += 1;
          await startLine(a, line2); // (5) written before anything runs
          let res;
          try {
            res = await runIt(line2, a, false);
          } catch (e) {
            const why = String(e?.message ?? e).slice(0, 300);
            const ran = e?.code === 'PROTECTED_PATH' && e.ran?.filesChanged ? e.ran : null; // the runner answered; keep what it saw
            if (ran) noteTouched(ran.filesChanged);
            await pairLines(a, line2, { state: 'FAILED', readbackDigest: null, reason: why }, null, failedFacts(ran));
            return { refused: why };
          }
          counters.seconds += res.durationMs / 1000;
          // (7) the answer is made (and redacted) BEFORE the pair is signed: the outcome carries the digest of what the builder is shown.
          const ans = answer(res, false);
          noteTouched(res.value.filesChanged);
          await pairLines(a, line2, outcomeOf(res), res, factsOf(res, ans));
          return ans;
        } finally {
          gate.release();
          wake();
        }
      } finally {
        got.release();
      }
    }
    async function failed(a, line, e) {
      const why = String(e?.message ?? e).slice(0, 300);
      await denied(a, line, 'fault', why); // A fault is not a row of the rule, so the signed line does not claim row `run` of @2
      return { refused: why };
    }
    function command(a) {
      if (closed || r.signal.aborted) return Promise.resolve({ refused: 'this builder run has ended' });
      const p = one(a);
      inflight.add(p);
      p.then(() => inflight.delete(p), () => inflight.delete(p));
      return p;
    }
    return {
      command,
      /** The ACP session's tool_call and tool_call_update, to know which edit, read and search calls are still open (by id). */
      noteUpdate(u) {
        if (!u || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return;
        // Review fix: a call with no id (undefined or null) cannot be matched to its completion, so it counts as OPEN (the command
        // waits, then B7a at the bound) instead of being forgotten: fail closed. Each gets its own key, is never "waiting" (nothing
        // names it) and is never closed by a later update (nothing matches it).
        const noId = u.toolCallId === undefined || u.toolCallId === null;
        if (noId) { if (u.sessionUpdate === 'tool_call' && FILE_KINDS.has(u.kind)) open.set(`no-id-${(noIdSeq += 1)}`, u.kind); return; }
        const id = String(u.toolCallId);
        if (u.status === 'completed' || u.status === 'failed') { open.delete(id); wake(); return; }
        if (u.sessionUpdate === 'tool_call' && FILE_KINDS.has(u.kind)) open.set(id, u.kind);
      },
      /** A permission of an edit, read or search waits here while a command of the run is in flight; false at the bound. */
      waitIdle: () => gate.waitIdle(wallMs + PERMISSION_EXTRA_MS),
      /** The call `id` has its permission waiting at the gate (it cannot be writing), or no longer. */
      waiting(id, on) { if (on) waiting.add(String(id)); else waiting.delete(String(id)); wake(); },
      counts: () => ({ ...counters }),
      /** The run ended: no new command; resolves when every command in flight has ended (the caller then removes the scratch). */
      async close() {
        closed = true; wake();
        await Promise.allSettled([...inflight]);
        if (ended) return;
        ended = true;
        try { await endLine(); } catch { /* the audit is down: the run has no end, and the verifier reports it incomplete (never matched) */ }
      },
      /** D15 (d): the host-run-relevant files commands of this run changed, sorted. */
      hostRunTouched: () => [...touched].sort(),
      /** `{touched: 'unknown', reason: 'truncated'}` once any command's changed-file list was cut off, else null. Never read `hostRunTouched` without it. */
      hostRunUnknown: () => unknown,
    };
  };
}
