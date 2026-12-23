// The live role driver. It makes the role card for a brief by running the model turns the library asks for, ONCE per
// brief text, on the person's own Claude over ACP, and keeps the folder as a cache:
//
//   <scarloop home>/data/roles/<sha256 of the brief>/   (0700; every file 0600)
//     brief.txt, formalizer.part-<i>.pointers.json, [formalizer.part-<i>.repair-1{,.failures}.json],
//     reader-<k>[.read-<j>].answers.json, [choose*.pointers.json], logs/<answer file>.log, MANIFEST.json, role-data.txt
//
// Each log starts with `task-sha256: <hex>` (B1), so the folder passes `checkManifest` and `checkLogs` by itself; no
// EXPECTED.json is written. The role-capability library (dist/roles.mjs) is used as it is: this file only sends its
// exact task texts, writes the answers where its replay reader expects them, and reads the card back with `pipeline`.
// Any refusal means no role line at all (B2). What the cache can and cannot see (M3): it detects corruption and
// mismatches (a changed answer, a log of another task, a missing turn); it cannot detect a deliberate edit that changes
// an answer AND its log together, because nothing outside the folder pins the logs.
// The only model is acp:claude (m11): every turn is one fresh ACP session in mode `read`, in an empty scratch folder
// under ~/acp-scratch/, refused if the run made any tool call (M5, W9). Scarloop's own models are never used.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acpRunOnce } from './acp-command.mjs';
import { harnessRequest, harnessStream } from './harness-client.mjs';
import { harnessPaths } from './harness.mjs';
import { privateDir, runModelOf, writeJson, writeText } from './steps-runner.mjs';

export const ROLE_MODEL = 'acp:claude';
export const NOT_ACP_ROLES = 'refused: the role card runs only on your own agent over ACP';
export const RERUN_LINE = 'role card refused: run scarloop roles --rerun';
export const DATA_CHANGED = 'the role data changed since this card (rerun)';
export const UNAVAILABLE = 'role card unavailable: ';
export const DATA_FILE = 'role-data.txt';
const DATA_HEADER = 'role-data-sha256: ';
const LOGS = 'logs';
/** The fixed cap after the formalizer (W3b): repairs (one per part), reads (3 per batch, at most this many batches), choose turns. */
export const MAX_READER_BATCHES = 4;
const ANSWER_FILE = /^(formalizer\.part-[1-9][0-9]*\.(pointers|repair-1|repair-1\.failures)|reader-[1-9][0-9]*(\.read-[23])?\.answers|choose(\.[^.]+)?\.pointers)\.json$/;

const fmt = (n) => Number(n).toLocaleString('en-US');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const msgOf = (e) => plain(e?.message ?? e).slice(0, 300);

export const rolesRoot = (deps) => join(deps.scarloopHome, 'data', 'roles');
export const roleDirOf = (deps, sha) => join(rolesRoot(deps), sha);

// ------------------------------------------------------------------ the library and the data (W10)

const dataByRoot = new Map();

/**
 * The role code (dist/roles.mjs) and the real role data, or why not. `deps.loadRoles` is the test seam for the bundle;
 * the seed root is $SEED_SOURCES_DIR of deps.env, else <scarloop home>/seed-sources (the library's own default when no
 * scarloop home is given).
 */
export async function loadRoleLib(deps) {
  let L;
  try { L = await (deps.loadRoles ?? (() => import('../dist/roles.mjs')))(); } catch (e) {
    return { ok: false, why: 'the role code is not built here (dist/roles.mjs: ' + msgOf(e) + ')' };
  }
  if (!L || typeof L.pipeline !== 'function' || typeof L.formalizerParts !== 'function') return { ok: false, why: 'the role code is not built here (dist/roles.mjs has no role card)' };
  const env = deps.env ?? process.env;
  const root = env.SEED_SOURCES_DIR || !deps.scarloopHome ? L.defaultSeedRoot(env) : join(deps.scarloopHome, 'seed-sources');
  if (!existsSync(root)) return { ok: false, why: 'the seed sources are not on this machine (' + plain(root) + ')' };
  let got = dataByRoot.get(root);
  if (!got) {
    try {
      const d = L.buildRoleData(L.loadRealInputs(root));
      got = { d, stamp: L.roleDataStamp(d) };
      dataByRoot.set(root, got);
    } catch (e) { return { ok: false, why: 'the seed sources could not be read (' + msgOf(e) + ')' }; }
  }
  return { ok: true, L, d: got.d, stamp: got.stamp, root };
}

// ------------------------------------------------------------------ the cache check (W12, B2, W6a/b/c)

function readManifest(dir) {
  try { const m = JSON.parse(readFileSync(join(dir, 'MANIFEST.json'), 'utf8')); return isObj(m) ? m : {}; } catch { return {}; }
}

/**
 * Check a folder as a cache: the data stamp, the complete-folder rule (W12: every key of `taskShas` has its file and
 * its manifest entry), then `pipeline` (its own checkManifest and checkLogs). Every refusal is a line; a throw of the
 * library (invalid JSON in an answer, W6c) is a refusal line too, never a crash. `result` is set only with no refusal.
 */
export function checkFolder(lib, dir) {
  const { L, d, stamp } = lib;
  const refusals = [];
  let have = null;
  try { const t = readFileSync(join(dir, DATA_FILE), 'utf8'); have = t.startsWith(DATA_HEADER) ? t.slice(DATA_HEADER.length).trim() : null; } catch { have = null; }
  if (have !== stamp) refusals.push('REFUSED role.data_changed ' + DATA_FILE + ': ' + DATA_CHANGED);
  let s;
  try { s = L.readReplay(dir); } catch (e) { return { refusals: [...refusals, 'REFUSED rc.answer_invalid ' + plain(dir) + ': ' + msgOf(e)], result: null }; }
  try {
    const shas = L.taskShas(d, s);
    const m = isObj(s.manifest) ? s.manifest : {};
    // A partial folder is not a cache hit, even when every file it does hold passes the checks.
    for (const f of Object.keys(shas)) {
      if (!existsSync(join(dir, f))) refusals.push('REFUSED role.incomplete ' + f + ': the folder has no answer for this turn; a partial folder is not a card');
      else if (!(f in m)) refusals.push('REFUSED role.incomplete ' + f + ': ' + f + ' has no entry in MANIFEST.json; a partial folder is not a card');
    }
  } catch (e) { return { refusals: [...refusals, 'REFUSED rc.answer_invalid ' + plain(dir) + ': ' + msgOf(e)], result: null }; }
  let r;
  try { r = L.pipeline(dir, { data: d }); } catch (e) { return { refusals: [...refusals, 'REFUSED rc.answer_invalid ' + plain(dir) + ': ' + msgOf(e)], result: null }; }
  refusals.push(...r.refusals.map((x) => 'REFUSED ' + x.id + ' ' + x.where + ': ' + plain(x.detail)), ...r.planFaults.map((x) => 'PLAN FAULT ' + plain(x)));
  // B2: any refusal means no roles.
  return { refusals, result: refusals.length ? null : r };
}

/** Does this turn's file already hold a checked answer to exactly this task? (m9: --rerun keeps every file that passes.) */
function keptAnswer(lib, dir, manifest, file, task) {
  const e = manifest[file];
  if (!isObj(e) || e.taskSha256 !== lib.L.sha256Hex(task) || e.logFile !== LOGS + '/' + logName(file) || !existsSync(join(dir, file))) return undefined;
  try {
    if (lib.L.checkLogs(dir, { [file]: e }, undefined).length) return undefined;
    return JSON.parse(readFileSync(join(dir, file), 'utf8'));
  } catch { return undefined; }
}
const logName = (file) => file.replace(/\.json$/, '.log');

// ------------------------------------------------------------------ one turn (M5, W9)

/**
 * One model turn: a fresh ACP session of the person's own Claude, mode `read`, in an empty folder under ~/acp-scratch/
 * (never the cache or the project; the harness refuses the temp folder and the scarloop home), removed afterwards.
 * A run that made any tool call, put any question, reported any step or wrote anything is refused (W9).
 */
async function oneTurn(ctx, { task, scratch, onInterrupt }) {
  rmSync(scratch, { recursive: true, force: true });
  privateDir(scratch);
  let used = null;
  let r;
  try {
    r = await acpRunOnce(ctx, {
      agent: 'claude', mode: 'read', folder: scratch, prompt: task, askYesNo: async () => false, ...(onInterrupt ? { onInterrupt } : {}),
      onEvent: (e) => {
        if (used === null && ((e?.type === 'acp' && e.kind === 'tool') || e?.type === 'step' || e?.type === 'ask')) used = e.type === 'acp' ? 'a tool call' : 'a ' + e.type + ' event';
      },
    });
  } catch (e) { return { ok: false, why: 'the turn did not complete: ' + msgOf(e) }; } finally { rmSync(scratch, { recursive: true, force: true }); }
  if (r.status === 0) return { ok: false, why: 'the harness did not answer (start it with scarloop start)' };
  if (r.status !== 200) return { ok: false, why: 'the run was refused (' + r.status + (r.code ? ' ' + plain(r.code) : '') + '): ' + plain(r.body?.error).slice(0, 160) };
  if (used !== null) return { ok: false, why: 'the turn made ' + used + ', so it was not a blind read; its answer is not used' };
  if (Number(r.body?.writes ?? 0) > 0) return { ok: false, why: 'the turn wrote ' + Number(r.body.writes) + ' file(s), so its answer is not used' };
  if (r.body?.stopReason !== undefined && r.body.stopReason !== 'end_turn') return { ok: false, why: 'the turn ended: ' + plain(r.body.stopReason) };
  return { ok: true, text: String(r.text ?? '') };
}

// ------------------------------------------------------------------ the driver

/** The cost of what will be sent, before any call (M4, W3b): the exact formalizer cost and the fixed cap after it. */
export function costOf(lib, brief, { cap } = {}) {
  const { L, d } = lib;
  const pb = L.pinBrief(brief);
  const parts = L.formalizerParts(d, pb);
  const turns = parts.length + L.READS * MAX_READER_BATCHES + pb.units.length;
  const after = { turns: cap?.turns ?? turns, chars: cap?.chars ?? turns * L.PART_MAX };
  return { pb, parts, after };
}

/**
 * Make (or, with resume, complete) the role card folder. Turns run in order and stop at the first that fails (m9): 1
 *   formalizer parts; 2 one repair per refused part (only when its task fits); 3 reads 1..3 per reader batch; 4 the
 *   choose turn(s), only when the §16.1 rule makes them. Every answer file already holding a checked answer to its
 *   exact task is kept, not sent again. Returns { calls, gaps, lines }.
 */
async function drive(lib, { dir, brief, pb, parts, after, ctx, scratchRoot, sha, say, onInterrupt, keepFormalizer }) {
  const { L, d } = lib;
  const old = readManifest(dir);
  const manifest = {};
  const gaps = [];
  let calls = 0;
  let n = 0;
  let afterTurns = 0;
  let afterChars = 0;
  privateDir(join(dir, LOGS));
  const STOP = Symbol('stop');
  const save = () => writeJson(join(dir, 'MANIFEST.json'), manifest);
  const drop = (file) => { for (const p of [join(dir, file), join(dir, LOGS, logName(file))]) { try { unlinkSync(p); } catch { /* not there */ } } };
  const turn = async (file, task, phase) => {
    const kept = phase === 'formalizer' && keepFormalizer.has(file) ? keepFormalizer.get(file) : keptAnswer(lib, dir, old, file, task);
    if (kept !== undefined) { manifest[file] = old[file]; save(); return kept; }
    drop(file);
    if (phase !== 'formalizer') {
      // The cap is enforced, not only printed: no turn N+1, no characters past M.
      if (afterTurns + 1 > after.turns || afterChars + task.length > after.chars) {
        gaps.push('GAP role_card_incomplete ' + file + ': the cap after the formalizer (' + fmt(after.turns) + ' turns, ' + fmt(after.chars) + ' characters) was reached; nothing more was sent');
        return STOP;
      }
      afterTurns += 1;
      afterChars += task.length;
    }
    n += 1;
    calls += 1;
    const r = await oneTurn(ctx, { task, scratch: join(scratchRoot, 'roles-' + sha + '-' + n), onInterrupt });
    const block = r.ok ? L.lastJsonBlock(r.text) : null;
    if (!r.ok || block.status !== 'ok') {
      // m9 / §2: a failed turn writes nothing for its file, and the turns after it are not run.
      gaps.push('GAP role_card_incomplete ' + file + ': ' + (r.ok ? 'the answer has no JSON block (' + plain(block.refusal?.detail) + ')' : r.why));
      save();
      return STOP;
    }
    const sha256 = L.sha256Hex(task);
    writeText(join(dir, LOGS, logName(file)), L.LOG_TASK_HEADER + sha256 + '\n' + r.text);
    writeJson(join(dir, file), block.value);
    manifest[file] = { taskSha256: sha256, logFile: LOGS + '/' + logName(file) };
    save();
    return block.value;
  };

  // 1 the formalizer parts
  const first = new Map();
  for (const p of parts) {
    const v = await turn(L.partFile(p.i), p.task, 'formalizer');
    if (v === STOP) return { calls, gaps };
    first.set(p.i, v);
  }
  // 2 the repairs: one per part whose first answer code refuses, only when its task fits (S4)
  const merged = new Map();
  for (const p of parts) {
    const a = first.get(p.i);
    const failures = L.repairFailuresOf(d, pb, a, L.scopeOf(p));
    const task = failures.length ? L.repairTaskText(d, pb, failures, L.scopeOf(p)) : null;
    if (task === null || task.length > L.PART_MAX) {
      drop(L.partRepairFile(p.i));
      try { unlinkSync(join(dir, L.partRepairFailuresFile(p.i))); } catch { /* not there */ }
      merged.set(p.i, a);
      continue;
    }
    writeJson(join(dir, L.partRepairFailuresFile(p.i)), failures);
    const v = await turn(L.partRepairFile(p.i), task, 'after');
    if (v === STOP) return { calls, gaps };
    merged.set(p.i, L.mergedAnswer({ first: a, repair: { failures, answer: v } }));
  }
  // 3 the reader: reads 1..3 of each batch, on the merged candidates of all parts
  const pc = L.compileParts(d, pb, merged, parts);
  const plan = L.readerPlan(d, pb, pc.merged);
  const faults = L.planFaults(plan);
  if (faults.length) { gaps.push('GAP role_card_incomplete reader: reader plan fault: ' + faults.map(plain).join('; ')); return { calls, gaps }; }
  say('reader: ' + plan.batches.length + ' batch(es) x ' + L.READS + ' reads = ' + plan.batches.length * L.READS + ' turns, '
    + fmt(L.READS * plan.batches.reduce((c, b) => c + b.task.length, 0)) + ' chars (inside the cap)');
  const reads = Array.from({ length: L.READS }, () => new Map());
  for (const b of plan.batches) {
    for (let j = 1; j <= L.READS; j++) {
      const v = await turn(L.readerFile(b.k, j), b.task, 'after');
      if (v === STOP) return { calls, gaps };
      reads[j - 1].set(b.k, v);
    }
  }
  // 4 the choose turn(s), only when the §16.1 rule makes them
  const reader = L.applyReader(plan, reads);
  const cp = L.choosePlan(d, pb, pc.merged, reader.kept);
  for (const t of cp.turns) {
    const v = await turn(t.file, t.task, 'after');
    if (v === STOP) return { calls, gaps };
  }
  // Complete: answer files and logs no turn of this plan owns are removed (an old choose file, an old repair).
  const owned = new Set([...Object.keys(manifest), ...parts.map((p) => L.partRepairFailuresFile(p.i)).filter((f) => existsSync(join(dir, f)))]);
  for (const f of readdirSync(dir)) if (ANSWER_FILE.test(f) && !owned.has(f)) drop(f);
  const logsOwned = new Set(Object.values(manifest).map((e) => e.logFile));
  for (const f of readdirSync(join(dir, LOGS))) if (!logsOwned.has(LOGS + '/' + f)) { try { unlinkSync(join(dir, LOGS, f)); } catch { /* gone */ } }
  return { calls, gaps };
}

/** The Enter of the terminal (one line; empty means yes). With no terminal the answer is no (as defaultAsk in acp-command.mjs). */
export function enterAsk(terminal) {
  return (question) => new Promise((done) => {
    if (!terminal || !terminal.input || !terminal.output) return done(false);
    const rl = createInterface({ input: terminal.input, output: terminal.output });
    rl.question('  ' + question, (a) => { done(String(a ?? '').trim() === ''); rl.close(); });
    rl.once('close', () => done(false));
  });
}

/**
 * The role card for one brief. opts:
 *   consent  'yes' (--yes-roles) | 'no-ask' (--no-ask: the cost line, then skipped) | 'here' (not asked here: the REPL)
 *            | a function(question) -> Promise<boolean> (the terminal's Enter; no terminal = no)
 *   rerun    true: resume only the missing (or no longer matching) turns of the folder
 *   harness  {socket, harnessStream, harnessRequest} (default: the person's own harness)
 *   cap      {turns, chars}: the cap after the formalizer (default: the fixed cap, W3b)
 *   onLine   each driver line as it is said (the cost line is said before any call)
 * Returns { status: 'card' | 'refused' | 'unavailable' | 'skipped', lines, refusals, result, calls, dir }.
 */
export async function roleCard(deps, brief, opts = {}) {
  const out = { status: null, lines: [], refusals: [], result: null, calls: 0, dir: null };
  const say = (l) => { out.lines.push(l); opts.onLine?.(l); };
  const lib = await loadRoleLib(deps);
  if (!lib.ok) { out.status = 'unavailable'; say(UNAVAILABLE + lib.why); return out; }
  const { L } = lib;
  const sha = L.sha256Hex(brief);
  const dir = roleDirOf(deps, sha);
  out.dir = dir;
  const have = existsSync(join(dir, L.BRIEF_FILE));
  const finish = (gaps = []) => {
    const c = checkFolder(lib, dir);
    out.refusals = [...gaps, ...c.refusals];
    out.result = gaps.length ? null : c.result;
    out.status = out.result ? 'card' : 'refused';
    return out;
  };
  // A cache hit makes zero model turns (W2). A refused cache is never run again silently: --rerun does that.
  if (have && !opts.rerun) return finish();
  const model = runModelOf(deps);
  if (model !== ROLE_MODEL) { out.status = 'skipped'; say(NOT_ACP_ROLES + ' (acp:claude); the run model is "' + plain(model) + '", so nothing ran'); return out; }
  const { pb, parts, after } = costOf(lib, brief, opts);
  if (have && readFileSync(join(dir, L.BRIEF_FILE), 'utf8') !== brief) { out.status = 'refused'; out.refusals = ['REFUSED rc.task_stale ' + L.BRIEF_FILE + ': the folder holds another brief']; return out; }
  // --rerun: the formalizer parts already answered are kept (and not counted in the cost).
  const old = have ? readManifest(dir) : {};
  const keepFormalizer = new Map();
  if (have) for (const p of parts) { const v = keptAnswer(lib, dir, old, L.partFile(p.i), p.task); if (v !== undefined) keepFormalizer.set(L.partFile(p.i), v); }
  const send = parts.filter((p) => !keepFormalizer.has(L.partFile(p.i)));
  // W3 / M4: the cost line comes before any call.
  say('the role card needs model turns on your Claude (acp:claude): formalizer: ' + send.length + ' turns, '
    + fmt(send.reduce((c, p) => c + p.task.length, 0)) + ' chars; then at most ' + fmt(after.turns) + ' more turns, at most ' + fmt(after.chars) + ' chars'
    + (keepFormalizer.size ? ' (' + keepFormalizer.size + ' formalizer answer(s) kept from the folder)' : ''));
  const c = opts.consent;
  let yes = false;
  if (c === 'yes') yes = true;
  else if (c === 'no-ask') { out.status = 'skipped'; say('role card skipped (--no-ask): no model turn was made'); return out; }
  else if (c === 'here') { out.status = 'skipped'; say('role card not made here: run scarloop roles "<brief>" in a terminal once; after that it is shown here at no cost'); return out; }
  else if (typeof c === 'function') yes = (await c('press Enter to make it now, or type no to skip: ').catch(() => false)) === true;
  if (!yes) { out.status = 'skipped'; say('role card not made: nobody said yes at a terminal (give --yes-roles to make it without asking)'); return out; }
  privateDir(rolesRoot(deps));
  privateDir(dir);
  if (!have) writeText(join(dir, L.BRIEF_FILE), brief);
  writeText(join(dir, DATA_FILE), DATA_HEADER + lib.stamp + '\n');
  const ctx = opts.harness ?? deps.acpHarness ?? { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, harnessStream };
  const scratchRoot = join(deps.homeDir ?? homedir(), 'acp-scratch');
  mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  if (lstatSync(scratchRoot).isSymbolicLink()) { out.status = 'refused'; out.refusals = ['REFUSED role.scratch ' + plain(scratchRoot) + ': the scratch folder is a link']; return out; }
  const r = await drive(lib, { dir, brief, pb, parts, after, ctx, scratchRoot, sha, say, onInterrupt: deps.onInterrupt, keepFormalizer });
  out.calls = r.calls;
  return finish(r.gaps);
}

// ------------------------------------------------------------------ what is printed

/** The lines of a refused card (B2): only the refusals, then the rerun line. Zero role lines. */
export const refusedLines = (r) => [...r.refusals, RERUN_LINE];

/** `scarloop roles`: the whole card, or the refusals. */
export function fullCardLines(r) {
  if (r.status === 'card') {
    const p = r.result;
    return [
      'brief: "' + plain(p.brief.text.trim()) + '" (sha256 ' + p.brief.sha256 + ')',
      'units: ' + p.brief.units.map((u) => u.id + ' "' + plain(u.text) + '"').join('; '),
      ...p.report, ...p.card.lines.map(plain),
      (r.calls ? 'made now by ' + r.calls + ' model turn(s) on acp:claude' : 'from the cache, no model turn') + '; kept in ' + r.dir,
    ];
  }
  return r.status === 'refused' ? refusedLines(r) : [];
}

/** The plan block's short form of a card: per part, the roles; where no single role holds all; the gaps. */
export function whoLines(p) {
  const out = [];
  const gaps = p.card.gaps;
  for (const t of p.card.tasks) {
    const head = '  ' + t.task + ' "' + plain(t.text) + '": ';
    if (t.answer === 'one_role') out.push(head + t.roles.map((x) => plain(x.role)).join(', '));
    else if (t.answer === 'split') {
      out.push(head + 'no single role holds all of this');
      const by = new Map();
      for (const c of t.covers) { const k = c.roles.map(plain).join(', '); by.set(k, [...(by.get(k) ?? []), plain(c.skill)]); }
      // "· " first, so a skill name that starts with a number never reads as a plan step line (" 3 ...").
      for (const [roles, skills] of by) out.push('     · ' + skills.join(', ') + ' → ' + roles);
    } else if (t.answer === 'unknown') out.push(head + plain(t.unknown));
    else out.push(head + 'no needed skill was kept');
  }
  for (const g of gaps.filter((x) => x.kind === 'no_need_no_mention')) out.push('  ' + g.task + ' "' + plain(g.subject) + '": the data says nothing for this part');
  for (const g of gaps.filter((x) => x.kind === 'skill_gap')) out.push('  GAP skill ' + g.task + ' ' + plain(g.subject) + ' (no sourced role level holds it)');
  const tech = [...new Set(gaps.filter((x) => x.kind === 'tech_gap').map((x) => plain(x.subject)))];
  if (tech.length) out.push('  GAP tech ' + tech.join(', ') + ' (no source lists them)');
  const more = gaps.filter((x) => !['no_need_no_mention', 'skill_gap', 'tech_gap'].includes(x.kind)).length;
  // "· " first, so " 3 more gap(s)" never reads as a plan step line (the W7 plan order shape).
  out.push('  · ' + (more ? more + ' more gap(s) and the source of every line: ' : 'the source of every line: ') + 'scarloop roles "<your brief>"');
  return out;
}

// ------------------------------------------------------------------ `scarloop roles "<brief>" [--yes-roles] [--rerun]`

export const ROLES_USAGE = 'usage: scarloop roles "<brief>" [--yes-roles] [--rerun]   the role card: who can do each part (made once per brief on your Claude, then cached)\n';

export async function rolesCommand(argv, deps, EXIT) {
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg });
  const words = [];
  let yesRoles = false;
  let rerun = false;
  for (const a of argv) {
    if (a === '--yes-roles') yesRoles = true;
    else if (a === '--rerun') rerun = true;
    else if (a.startsWith('--')) return fail(EXIT.USAGE, 'unknown option ' + a + '\n' + ROLES_USAGE);
    else words.push(a);
  }
  const brief = words.join(' ');
  if (!brief.trim()) return fail(EXIT.USAGE, ROLES_USAGE);
  if (brief.length > 2000) return fail(EXIT.USAGE, 'the brief is over 2000 characters; say it shorter\n');
  const live = Boolean(deps.terminal);
  const out = [];
  const print = (l) => { if (live) deps.terminal.output.write(l + '\n'); else out.push(l); };
  const r = await roleCard(deps, brief, {
    rerun, consent: yesRoles ? 'yes' : (deps.askRoles ?? enterAsk(deps.terminal)), onLine: print,
    ...(deps.rolesCap ? { cap: deps.rolesCap } : {}),
  });
  for (const l of fullCardLines(r)) print(l);
  const code = r.status === 'card' ? EXIT.OK : r.status === 'unavailable' ? EXIT.USAGE : EXIT.RUN_NOT_VERIFIED;
  return { code, stdout: live ? '' : out.join('\n') + '\n', stderr: '' };
}
