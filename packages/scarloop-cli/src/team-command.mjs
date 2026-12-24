// `scarloop team [--dry] [--folder <path>] [--check "<cmd>"] "<goal>"`. The plan: the person's own harness asks the
// person's Claude (no tools) for pieces (POST /v1/team-plan), this command checks the plan again here, picks an agent
// per piece the way the router does (`scarloop agents route`) and prints the table. --dry stops there. Without it (S3a)
// the person gives the checks, types yes, and the pieces run one after another in the main folder (team-run.mjs), each
// snapshotted before and after (team-git.mjs) and put back when it fails. By default the pieces of one wave run at the
// same time, each in its own git worktree (team-parallel.mjs), and are merged back through POST /v1/team-merge;
// --serial (or a failed preflight, said with its reason) keeps S3a.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { acpFolder, acpRunOnce } from './acp-command.mjs';
import { ACP_AGENTS } from './acp-client.mjs';
import { agentBadge } from './agent-logos.mjs';
import { chooseModel, loadAgentList, loadModelTable, loadOutcomeTable, onlyFamilies, probeFamily } from './agent-route.mjs';
import { routerHomeOf } from './agent-ledger.mjs';
import { readMarks } from './agent-usage.mjs';
import { projectFiles } from './repl.mjs';
import { assignPieces, checkPlan, renderPlanTable } from './team-plan.mjs';
import { defaultTeamGit, gitSnapshot, snapshotDiff } from './team-git.mjs';
import { renderTeamTable, runTeam } from './team-run.mjs';
import { DEFAULT_MAX_RUNS, NO_WIDE_WAVE_TEXT, hasWideWave, runTeamParallel } from './team-parallel.mjs';
import { createTeamReporter } from './team-report.mjs';
import {
  NO_EDIT_MEMBER_TEXT, NO_NAMED_RETRY_TEXT, assignMembers, checkNamedMember, memberCapability, memberLabel, memberName, namedRepick, parseMembers,
} from './team-members.mjs';
import { REVIEW_CLOSED_TEXT, REVIEW_LOCAL_LINE, REVIEW_SENT_LINE, appendReviewPieces, reviewOpen } from './team-review.mjs';
import { teamSettingsCommand } from './team-settings-command.mjs';
import { checkServerSourced, DEFAULT_NESY_MODEL, parseNesyModel, SIZES } from './team-settings.mjs';
import { hostLines } from './team-host.mjs';
import { checkOf, loadSettingsView, notesOf, renderSettings, resolveFromView, sourceWord } from './team-settings-use.mjs';

/** The home folder the worktrees go under: the CLI's own deps carry none, so the real one (found by the live R1 run: without it every team ran one at a time). */
export const homeOf = (deps) => (typeof deps?.homeDir === 'string' && deps.homeDir !== '' ? deps.homeDir : homedir());

export const TEAM_EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
export const TEAM_USAGE = 'usage: scarloop team [--dry] [--serial] [--folder <path>] [--check "<command>"] [--members <family:model[:review],...>] [--no-review-text] "<goal>"\n'
  + '  --dry only plans: it shows the pieces, the agent for each and the files each may change, and runs nothing\n'
  + '  --members names the team (at most 6), e.g. claude:opus,claude:sonnet: each piece runs on its named agent and model, never\n'
  + '  swapped, and a retry goes only to another named member; without it the router picks the agent for each piece\n'
  + '  --no-review-text keeps a review member\'s answer on this computer (by default it goes to your panel, checked for secrets, for 7 days)\n'
  + '  without --dry: after the plan you give each piece\'s check (or one --check for every piece and the whole goal), type yes,\n'
  + '  and the pieces of each wave run at the same time, each in its own git worktree, and are merged back one by one\n'
  + '  (the folder must be a git repository with nothing uncommitted; else they run one at a time and it says why).\n'
  + '  --serial runs the pieces one after another in the folder; a piece that fails is put back. There is no --yes.\n'
  + '  scarloop team settings show|set|unset: your own saved team settings (members, check, mode, width, review); flags always win';
export const NEEDS_CHECKS_TEXT = 'team mode needs your checks: give --check "<command>" or run it in a terminal';
export const YES_QUESTION = 'type yes to run: ';
export const NOTHING_RUN = 'nothing was run';
/** The review line when the SETTINGS (not the flag) keep review text on this computer. */
export const REVIEW_SETTINGS_LOCAL_LINE = 'review: your settings do not share review text, so the review answer stays on this computer; the panel gets only that the piece was reviewed';
const TEAM_PLAN_TIMEOUT_MS = 6 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
export const CHECK_TIMEOUT_MS = 10 * 60_000;
const CHECK_TAIL_CHARS = 4000;
/** After a check exits, how long its output still in the pipes is read before it is answered (B-C12). */
const CHECK_DRAIN_MS = 500;
/** After SIGTERM on a check over its time, how long before SIGKILL. */
const CHECK_KILL_GRACE_MS = 2000;
const MAX_FILES = 400;
const MAX_GOAL_CHARS = 20_000;
/** The harness's refusals this command prints as they are (its text), exit FAILED. */
const KNOWN_REFUSALS = Object.freeze(['NOT_INSTALLED', 'PLANNER_OPEN', 'AGENTS_BUSY', 'SIGNIN_STALE', 'OUTBOUND_SECRET', 'AUDIT_UNAVAILABLE', 'BAD_REQUEST', 'PLAN_FAILED']);

const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

function parseTeam(args) {
  let dry = false; let serial = false; let folder = null; let check = null; let members = null; let noReviewText = false; const words = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--dry') dry = true;
    else if (a === '--serial') serial = true;
    else if (a === '--no-review-text') { if (noReviewText) return { error: 'give --no-review-text once' }; noReviewText = true; }
    else if (a === '--members') { // The team, named; exclusive with the router's own choice
      const v = args[i + 1];
      if (members !== null || typeof v !== 'string' || v.startsWith('--')) return { error: '--members takes one list (family:model[:review],...), once' };
      const r = parseMembers(v);
      if (!r.ok) return { error: r.error };
      members = r.members;
      i += 1;
    } else if (a === '--folder' || a === '--check') {
      const v = args[i + 1];
      const had = a === '--folder' ? folder : check;
      if (had !== null || typeof v !== 'string' || v.startsWith('--')) return { error: a === '--folder' ? '--folder takes one folder path, once' : '--check takes one command, once' };
      if (a === '--folder') folder = v; else check = v;
      i += 1;
    } else if (a.startsWith('--')) return { error: 'unknown option ' + plain(a).slice(0, 40) };
    else words.push(a);
  }
  if (check !== null && check.trim() === '') return { error: '--check takes a command' };
  return { dry, serial, folder, check, members, noReviewText, words };
}

/** The person's agent list (<router home>/agents.json, else the default list). */
function agentListOf(home) {
  let raw = null;
  try { raw = readFileSync(join(home, 'agents.json'), 'utf8'); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  return loadAgentList(raw);
}

/** A typed answer at the terminal (the whole line), or '' when there is none (the pattern of acp-command.mjs typedAsk). */
function typedAsk(terminal) {
  return (question) => new Promise((done) => {
    if (!terminal || !terminal.input || !terminal.output) return done('');
    const rl = createInterface({ input: terminal.input, output: terminal.output });
    rl.question(question, (a) => { done(String(a ?? '')); rl.close(); });
    rl.once('close', () => done(''));
  });
}

// The person's environment without SCARLOOP_ settings, for the check (the router's rule, acp-command.mjs checkEnv).
function checkEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('SCARLOOP_')) env[k] = v;
  return env;
}

/**
 * The host's check: the person's own command in the folder, never the agent's (acp-command.mjs defaultRunCheck).
 * `spawn` plus a promise, so the CLI's event loop stays free while a check runs and the team reporter's re-post timer
 * fires during it (the old spawnSync blocked the loop for up to the 10 minutes, so a long check read "no news since"
 * in the panel). The same timeout, environment (checkEnv) and output tail as before.
 *   - timedOut is worked out here: spawn's own `timeout` sets no ETIMEDOUT. Past the time the check is sent SIGTERM (what
 *     spawnSync sent), then SIGKILL after CHECK_KILL_GRACE_MS, and it reads exit 1, timed out.
 *   - It answers on `exit` (plus CHECK_DRAIN_MS for the output still in the pipes), never only on `close`: a grandchild that
 *     holds the pipe open cannot keep the check waiting, past the timeout or after the check itself exited. A hard bound
 *     answers even if no `exit` ever comes.
 * Returns a promise of {exitCode, tail, timedOut}; never rejects.
 */
export function runCheckAsync(cmd, folder, timeoutMs = CHECK_TIMEOUT_MS, { drainMs = CHECK_DRAIN_MS, killGraceMs = CHECK_KILL_GRACE_MS } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let exited = false;
    let exitCode = null;
    let settled = false;
    const timers = [];
    let child = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      try { child?.stdout?.destroy(); child?.stderr?.destroy(); } catch { /* already closed */ }
      resolve({ exitCode: typeof exitCode === 'number' ? exitCode : 1, tail: out.slice(-CHECK_TAIL_CHARS), timedOut });
    };
    try {
      child = spawn('sh', ['-c', cmd], { cwd: folder, env: checkEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      finish();
      return;
    }
    const keep = (c) => { out += c; if (out.length > CHECK_TAIL_CHARS * 4) out = out.slice(-CHECK_TAIL_CHARS); };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.once('error', () => { exited = true; finish(); }); // e.g. the folder is gone: no exit status, so exit 1 (as spawnSync)
    child.once('close', () => finish());
    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      timers.push(setTimeout(finish, drainMs));
    });
    timers.push(setTimeout(() => {
      if (exited || settled) return;
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      timers.push(setTimeout(() => { try { if (!exited) child.kill('SIGKILL'); } catch { /* gone */ } }, killGraceMs));
      timers.push(setTimeout(finish, killGraceMs + drainMs + 1000)); // the hard bound
    }, timeoutMs));
  });
}

/**
 * A single-slot promise queue. Each job starts when the one before it settled (a failure does not stop the next). The
 * checks of a parallel wave go through one, so they still run ONE AT A TIME (the old spawnSync serialized them for
 * free): checks that share a database or ports would fail falsely side by side, the retry would blame the agent, and
 * parallel suites would press an 8 GB Mac.
 */
export function oneAtATime() {
  let last = Promise.resolve();
  return (job) => {
    const run = last.then(() => job());
    last = run.then(() => undefined, () => undefined);
    return run;
  };
}

/**
 * The S2 plan flow: ask the planner, check the plan here, pick an agent per piece. Returns {fail: text, lines} on a refusal,
 * else {local, rows, lines (the table and its notes), choose (the router's pick for a retry)}.
 */
/**
 * The NeSy member's model for this run: the resolved nesyModel (checked by checkServerSourced when a server row gave
 * it), else the built-in one; {pin, model, source (in words)}.
 */
function hostOf(st) {
  const pin = st?.resolved?.effective?.nesyModel;
  const p = parseNesyModel(pin);
  if (p) return { pin, model: p.model, source: sourceWord(st.resolved.sources?.nesyModel ?? 'built-in') };
  return { pin: DEFAULT_NESY_MODEL, model: parseNesyModel(DEFAULT_NESY_MODEL).model, source: sourceWord('built-in') };
}

async function makePlan({ goal, folder, deps, ctx, env, now, members = null, settings = null, host = hostOf(null) }) {
  const files = projectFiles(folder, MAX_FILES);
  const home = routerHomeOf({ env, scarloopHome: deps.home });
  const request = (method, path, body) => ctx.harnessRequest(ctx.socket, method, path, body, PROBE_TIMEOUT_MS);
  // A named team is checked against each agent's OWN list before the planner is asked, so a team that cannot run stops
  // before anything runs; the planner is then asked for at least one piece per edit member (minPieces)
  let named = null;
  if (members !== null) {
    named = await checkMembers({ members, folder, home, request, now, reviewFenced: reviewOpen(deps), facts: settings?.facts ?? null });
    if (named.fail) return named;
  }
  // The planning call is the NeSy member's T7, on its own model
  const plannerAsk = { model: host.model };
  const r = await ctx.harnessRequest(ctx.socket, 'POST', '/v1/team-plan', { cwd: folder, goal, files, ...(named ? { minPieces: named.minPieces } : {}), ...plannerAsk }, TEAM_PLAN_TIMEOUT_MS);
  if (!r || r.status === 0) return { fail: 'the harness is not running, or stopped answering: run scarloop start' };
  if (r.status !== 200) {
    const code = typeof r.body?.code === 'string' ? r.body.code : null;
    const text = plain(r.body?.error ?? ('the harness answered ' + r.status)).slice(0, 500);
    return { fail: KNOWN_REFUSALS.includes(code) ? text : 'the plan was refused (' + r.status + (code ? ' ' + plain(code).slice(0, 40) : '') + '): ' + text };
  }
  const b = r.body ?? {};
  // Defence in depth: the plan the harness sent must pass the same check here, against the same folder.
  const local = checkPlan({ v: 1, pieces: b.pieces, ...(b.fallback === true ? { fallback: true } : {}) }, { folder });
  if (!local.ok) return { fail: 'the harness sent a plan that does not pass the local check', lines: (local.errors ?? []).slice(0, 6).map((e) => '  ' + plain(e)) };
  const waves = Array.isArray(b.waves) ? b.waves : local.waves;
  // The host's lines under the plan table: its duties, its model, and its T7 calls as the harness counted them
  const planner = { turns: Number.isInteger(b.plannerTurns) ? b.plannerTurns : null, model: typeof b.plannerModel === 'string' ? plain(b.plannerModel).slice(0, 100) : null };
  const hl = hostLines({ model: plain(host.pin), source: host.source, planner });
  const waveOf = new Map();
  waves.forEach((w, i) => { for (const id of Array.isArray(w) ? w : []) waveOf.set(id, i + 1); });
  if (named) {
    // team_member_assign@1 instead of the router; a retry goes only to another named edit member (B-C1)
    const np = namedPlan({ b, local, waves, waveOf, members, env, maxRuns: Number.isInteger(deps.maxRuns) && deps.maxRuns > 0 ? deps.maxRuns : (settings?.maxAtOnce ?? DEFAULT_MAX_RUNS), reviewOn: settings ? settings.reviewOn : true });
    if (np.fail) return np;
    return { ...np, lines: [...np.lines, ...hl], choose: namedRepick(members), noRetryText: NO_NAMED_RETRY_TEXT };
  }
  // Who does each piece: the router's own choice (the person's list, the model table, the probes, the limit marks).
  const { list } = onlyFamilies(agentListOf(home), deps.families);
  const probes = {};
  for (const f of list.families) {
    try { probes[f] = await probeFamily({ family: f, folder, harnessRequest: request, now }); } catch { /* no probe: the piece gets its stop */ }
  }
  const notInstalled = await notInstalledOf(request);
  const limited = limitedOf(home, now);
  const table = loadModelTable();
  const assignee = env.USER ?? 'you';
  const assigned = assignPieces(local.pieces, { list, table, probes, limited, notInstalled, now, assignee });
  const byId = new Map(assigned.map((x) => [x.id, x]));
  const rows = local.pieces.map((piece) => {
    const a = byId.get(piece.id);
    // TS3 (D7): a per-size model from the settings (checked by checkServerSourced before this point when a server row gave it) replaces the table's pick for that size
    const o = settings?.sizeOverride?.(piece.size ?? 'medium') ?? null;
    if (o) return { id: piece.id, do: piece.do, writes: piece.writes, wave: waveOf.get(piece.id) ?? '?', agent: o.family, model: o.model, stop: null };
    return { id: piece.id, do: piece.do, writes: piece.writes, wave: waveOf.get(piece.id) ?? '?', agent: a?.choice?.family ?? null, model: a?.choice?.model ?? null, stop: a?.stop ?? null };
  });
  const view = { env, isTTY: false };
  const lines = [renderPlanTable(rows, { badge: (name) => agentBadge(name, view) })];
  if (b.fallback === true) lines.push('the planner did not give a usable plan, so the goal is one piece: ' + plain(b.reason ?? 'no reason given').slice(0, 300));
  for (const n of Array.isArray(local.notes) ? local.notes : []) lines.push('note: ' + plain(n));
  lines.push(...hl);
  // A retry: the router's pick at the SAME size on a family not yet tried (null when none).
  const choose = (piece, { exclude = [] } = {}) => {
    const size = piece.size ?? 'medium';
    const p = chooseModel({ size, assignee, list, table, probes, limited, notInstalled: [...notInstalled, ...exclude], refused: [], now });
    if (!p.choice || p.choice.size !== size || exclude.includes(p.choice.family)) return null;
    return { family: p.choice.family, model: p.choice.model };
  };
  return { local, waves, rows, lines, choose };
}

/** The agents the harness says are not installed (GET /v1/acp-agents); none when it does not answer (the probes say it). */
async function notInstalledOf(request) {
  const out = [];
  try {
    const a = await request('GET', '/v1/acp-agents');
    if (a?.status === 200 && Array.isArray(a.body?.agents)) for (const x of a.body.agents) if (x && x.installed === false && typeof x.name === 'string') out.push(x.name);
  } catch { /* the probes already say what is missing */ }
  return out;
}

/** The limit marks of the router home: {family: untilIso}. */
function limitedOf(home, now) {
  const limited = {};
  for (const [f, m] of Object.entries(readMarks(home, now) ?? {})) limited[f] = m.until;
  return limited;
}

/**
 * Every named member, checked before the planner. The probe goes to each named agent (never the router's own list:
 * --members and the router's choice are exclusive), every time, so the list is the agent's own and fresh. Returns
 * {minPieces} or {fail, lines}: a list with no edit member, or every member that cannot run, with why.
 */
async function checkMembers({ members, folder, home, request, now, reviewFenced = false, facts: given = null }) {
  const edit = members.filter((m) => m.role === 'edit');
  if (edit.length === 0) return { fail: `${NO_EDIT_MEMBER_TEXT}; ${NOTHING_RUN}` };
  // TS3: facts the settings step already gathered (a server member's agent was probed once there) are used as they are; any other agent is probed here.
  const probes = { ...(given?.probes ?? {}) };
  for (const f of [...new Set(members.map((m) => m.family))]) {
    if (probes[f] !== undefined) continue;
    try { probes[f] = await probeFamily({ family: f, folder, harnessRequest: request, now }); } catch { /* no probe: the member is refused */ }
  }
  const facts = { probes, notInstalled: given?.notInstalled ?? await notInstalledOf(request), limited: given?.limited ?? limitedOf(home, now), now };
  const refusals = [];
  for (const m of members) {
    const c = checkNamedMember(m, facts);
    if (!c.ok) refusals.push(`${memberName(m)} cannot run: ${c.text}`);
  }
  if (refusals.length > 0) return { fail: `${refusals[0]}; ${NOTHING_RUN}`, lines: refusals.slice(1).map((t) => '  ' + plain(t)) }; // the first is the stop line
  // THE GATE. The review piece runs only when its fence exists (team-review.mjs REVIEW_FENCED, opened in S5b-2b)
  const closed = reviewFenced === true ? [] : members.filter((m) => m.role === 'review');
  if (closed.length > 0) return { fail: `${memberName(closed[0])} cannot run: ${REVIEW_CLOSED_TEXT}; ${NOTHING_RUN}`, lines: closed.slice(1).map((m) => `  ${plain(memberName(m))} cannot run: ${REVIEW_CLOSED_TEXT}`) };
  return { minPieces: edit.length };
}

/** The words of a member's capability for the members table. */
function capabilityWords(m, cap) {
  if (m.role === 'review') return 'reviews only';
  return cap.reason === 'claude_confined' ? 'can edit (Claude\'s confined piece)' : 'cannot edit yet';
}

/**
 * The plan of a named team, by team_member_assign@1. Returns {local, waves, rows, lines, named, members}, or {fail,
 * lines} when a member got no piece (the table still shows what the plan was).
 */
function namedPlan({ b, local: planned, waves: plannedWaves, waveOf, members, env, maxRuns, reviewOn = true }) {
  const a = assignMembers(planned.pieces, members);
  // checkPlan has run already (TP:198 is not changed); the review pieces are appended to wave 1 now TS3 (D10): with
  // review switched off no review piece is appended; the review members stay named, with a line saying why (no member
  // vanishes, I13)
  const ap = appendReviewPieces({ pieces: planned.pieces, waves: plannedWaves }, reviewOn ? members : members.filter((m) => m.role !== 'review'));
  const local = { ...planned, pieces: ap.pieces };
  const waves = ap.waves;
  for (const [id, x] of ap.assigned) { a.assigned.set(id, x); waveOf.set(id, 1); a.piecesOf.get(x.member)?.push(id); }
  const rows = local.pieces.map((piece) => {
    const x = a.assigned.get(piece.id) ?? null;
    return { id: piece.id, do: piece.do, writes: piece.writes, wave: waveOf.get(piece.id) ?? '?', agent: x?.family ?? null, model: x?.model ?? null, member: x?.member ?? null, named: true, stop: null, ...(piece.kind === 'review' ? { review: true } : {}) };
  });
  const view = { env, isTTY: false };
  const lines = [renderPlanTable(rows, { badge: (name) => agentBadge(name, view) })];
  if (b.fallback === true) lines.push('the planner did not give a usable plan, so the goal is one piece: ' + plain(b.reason ?? 'no reason given').slice(0, 300));
  for (const n of Array.isArray(local.notes) ? local.notes : []) lines.push('note: ' + plain(n));
  lines.push('members (named with --members: each piece runs on its named agent and model, never swapped):');
  for (const m of members) {
    const ids = a.piecesOf.get(m.index) ?? [];
    const none = m.role === 'review' && !reviewOn ? 'none (no piece: review is switched off)' : 'none';
    lines.push(`  ${m.index + 1} ${plain(memberLabel(m))}  ${m.role}  ${capabilityWords(m, memberCapability(m))}  pieces: ${ids.length ? ids.map(plain).join(', ') : none}`);
  }
  lines.push(`pieces run at most ${maxRuns} at once (waves); a retry goes only to another named edit member, never to another agent or model`);
  if (!a.ok) return { fail: `${plain(a.text)}; ${NOTHING_RUN}`, lines };
  return { local, waves, rows, lines, named: true, members };
}

const isServerSource = (x) => x === 'personal' || x === 'workspace';

/**
 * The saved settings, resolved. Asks the harness for the two layers (it never waits long and falls back to its cache,
 * narrowing review, review text and width when the answer is not fresh), runs the pure resolver with the flags and
 * this computer's agents.json, and checks every family and model that came from a server row (members, per-size
 * models, nesyModel) against the agent's own probed list BEFORE anything else runs. Returns {stop: {code, stdout,
 * stderr}} or {resolved, view, check, lines, members, noReviewText, serialWhy, settings}.
 */
async function settleSettings({ p, folder, deps, ctx, env, now, usage, failed }) {
  const home = routerHomeOf({ env, scarloopHome: deps.home });
  const request = (method, path, body) => ctx.harnessRequest(ctx.socket, method, path, body, PROBE_TIMEOUT_MS);
  const view = await loadSettingsView(ctx);
  const notInstalled = await notInstalledOf(request);
  const limited = limitedOf(home, now);
  const flags = { serial: p.serial, noReviewText: p.noReviewText, ...(p.members ? { members: p.members } : {}), ...(p.check !== null ? { check: p.check } : {}) };
  const resolved = resolveFromView({ flags, view, home, notInstalled, limited: Object.keys(limited) });
  // a --members value the closed schema refuses stops the command, whatever the saved layers say
  const bad = resolved.refused.find((r) => r.layer === 'flag');
  if (bad) return { stop: usage(`--members: ${plain(bad.text)}`) };
  const e = resolved.effective;
  const hasReview = e.members.some((m) => m.role === 'review');
  if (p.noReviewText && !hasReview) return { stop: usage('--no-review-text needs a review member in --members') }; // never a silent no-op
  // every agent a server row names is probed once, here, and every server-sourced value is checked against that list
  const need = new Set();
  if (isServerSource(resolved.sources.members)) for (const m of e.members) need.add(m.family);
  for (const size of SIZES) {
    const z = e.sizeModels[size];
    if (z?.family && (isServerSource(resolved.sources[`sizeModels.${size}.family`]) || isServerSource(resolved.sources[`sizeModels.${size}.model`]))) need.add(z.family);
  }
  if (isServerSource(resolved.sources.nesyModel)) { const n = parseNesyModel(e.nesyModel); if (n) need.add(n.family); }
  // In the session: an agent the person did not connect is not even asked for its models.
  const stranger = Array.isArray(deps.families) ? [...need].find((f) => !deps.families.includes(f)) : undefined;
  if (stranger !== undefined) return { stop: failed(`${plain(stranger)} is in your team settings but is not connected: /acp connects it; ${NOTHING_RUN}`) };
  const probes = {};
  for (const f of need) {
    try { probes[f] = await probeFamily({ family: f, folder, harnessRequest: request, now }); } catch { /* no probe: the value is refused with its words */ }
  }
  const facts = { probes, notInstalled, limited, now };
  const server = checkServerSourced(resolved, facts);
  if (!server.ok) return { stop: failed(`${plain(server.failures[0].text)}; ${NOTHING_RUN}`, server.failures.slice(1).map((f) => '  ' + plain(f.text))) };
  const check = checkOf(resolved, folder);
  const lines = [...renderSettings(resolved, check), ...notesOf(resolved, view).map((n) => 'note: ' + plain(n))];
  // D5/D12: review text stays here when the flag OR the settings say so; the width and mode of the run come from the settings too
  const settingsKeepText = hasReview && !p.noReviewText && e.review.shareText === false;
  const serialWhy = p.serial ? 'you asked for --serial'
    : e.mode === 'serial' ? `your settings say serial (${sourceWord(resolved.sources.mode)})`
      : e.maxAtOnce === 1 ? `your settings allow one agent at a time (${sourceWord(resolved.sources.maxAtOnce)})` : null;
  const overrides = {};
  for (const size of SIZES) {
    const src = [resolved.sources[`sizeModels.${size}.family`], resolved.sources[`sizeModels.${size}.model`]];
    if (e.members.length === 0 && e.sizeModels[size]?.family && e.sizeModels[size].model && src.some(isServerSource)) overrides[size] = { family: e.sizeModels[size].family, model: e.sizeModels[size].model };
  }
  const settings = { facts, maxAtOnce: e.maxAtOnce, reviewOn: e.review.on, sizeOverride: (size) => overrides[size] ?? null };
  return {
    resolved, view, check, lines, settings, serialWhy,
    members: e.members.length > 0 ? e.members.map((m, i) => ({ index: i, family: m.family, model: m.model, role: m.role })) : null,
    noReviewText: p.noReviewText || settingsKeepText, settingsKeepText,
  };
}

/**
 * `scarloop team ...`. ctx {socket, harnessRequest, harnessStream, exit}; deps: the CLI deps plus env, home (the scarloop home),
 * now (a function returning a Date), cwd, homeDir, terminal, print, askTyped(question) -> Promise<string> (tests), runCheck,
 * teamGit (tests), sleep (tests), and for S3b: teamEngines {parallel, serial} (tests), uuid, statfs, maxRuns (tests).
 * Returns {code, stdout, stderr}; never throws a stack at the person.
 */
export async function teamCommand(args, deps, ctx) {
  // `scarloop team settings show|set|unset` is the person's own saved settings (a goal that is only the word "settings"
  // is the subcommand's usage)
  if (Array.isArray(args) && args[0] === 'settings' && (args.length === 1 || ['show', 'set', 'unset'].includes(args[1]))) return teamSettingsCommand(args.slice(1), deps, ctx);
  const usage = (extra) => ({ code: TEAM_EXIT.USAGE, stdout: '', stderr: TEAM_USAGE + '\n' + (extra ? 'scarloop: ' + extra + '\n' : '') });
  const failed = (msg, out = []) => ({ code: TEAM_EXIT.FAILED, stdout: out.length ? out.join('\n') + '\n' : '', stderr: 'scarloop: ' + msg + '\n' });
  const p = parseTeam(Array.isArray(args) ? args : []);
  if (p.error) return usage(p.error);
  if (p.words.length !== 1 || !p.words[0].trim()) return usage('give one goal in quotes');
  const goal = p.words[0];
  if (goal.length > MAX_GOAL_CHARS) return usage('the goal is over ' + MAX_GOAL_CHARS + ' characters');
  const folder = acpFolder(p.folder ?? '.', { cwd: deps.cwd, homeDir: deps.homeDir });
  if (!folder) return usage('the folder must be an existing folder inside your home folder (not the home folder itself)');
  const env = deps.env ?? {};
  const now = typeof deps.now === 'function' ? () => { const v = deps.now(); return v instanceof Date ? v : new Date(v); } : () => new Date();
  try {
    const st = await settleSettings({ p, folder, deps, ctx, env, now, usage, failed });
    if (st.stop) return st.stop;
    // The session's team uses only agents the person connected (deps.families), whoever named them.
    const stranger = Array.isArray(deps.families) ? (st.members ?? []).find((m) => !deps.families.includes(m.family)) : null;
    if (stranger) return failed(`${plain(memberLabel(stranger))} is in your team settings but is not connected: /acp connects it; ${NOTHING_RUN}`);
    if (p.dry) {
      const plan = await makePlan({ goal, folder, deps, ctx, env, now, members: st.members, settings: st.settings, host: hostOf(st) });
      if (plan.fail) return failed(plan.fail, plan.lines ?? []);
      return { code: TEAM_EXIT.OK, stdout: [...plan.lines, ...(deps.sayWho === true ? whoLines(plan) : st.lines), 'nothing was run (a dry run)'].join('\n') + '\n', stderr: '' };
    }
    return await runIt({ goal, folder, check: p.check, st, deps, ctx, env, now, failed });
  } catch (err) {
    return failed(plain(err?.message ?? err).slice(0, 400));
  }
}

/** Who does each piece and why, in plain words (the session prints it under the plan). */
function whoLines(plan) {
  const sizeOf = new Map(plan.local.pieces.map((x) => [x.id, x.size ?? 'medium']));
  return plan.rows.filter((r) => r.agent).map((r) => `${plain(r.id)}: ${plain(ACP_AGENTS[r.agent]?.label ?? r.agent)} · ${plain(r.model ?? 'its own default')}, because ${r.named ? 'your team settings name it' : `it is a ${plain(sizeOf.get(r.id))} piece`}`);
}

async function runIt({ goal, folder, check: flagCheck, st, deps, ctx, env, now, failed }) {
  const { members, noReviewText } = st;
  // TS3 (D8): the check the settings give (a closed word, or `detect` worked out from the folder) stands in for typing one; a flag still wins
  const check = flagCheck !== null ? flagCheck : st.check.command;
  const print = typeof deps.print === 'function' ? deps.print : (t) => process.stdout.write(t);
  const say = (line) => print(line + '\n');
  const git = typeof deps.teamGit === 'function' ? deps.teamGit : defaultTeamGit;
  const snapshot = (f) => gitSnapshot(f, { git });
  // the folder must be a git repository with a commit, before the planner or any agent starts
  try { snapshot(folder); } catch (err) { return failed(plain(err?.message ?? err).slice(0, 400) + '; ' + NOTHING_RUN); }
  const canAsk = Boolean(deps.terminal) || typeof deps.askTyped === 'function';
  if (check === null && !canAsk) return failed(NEEDS_CHECKS_TEXT);
  const ask = typeof deps.askTyped === 'function' ? deps.askTyped : typedAsk(deps.terminal);

  const host = hostOf(st);
  const plan = await makePlan({ goal, folder, deps, ctx, env, now, members, settings: st.settings, host });
  if (plan.fail) return failed(plan.fail, plan.lines ?? []);
  for (const l of plan.lines) say(l);
  // The session says who does each piece and why; the settings table stays in `scarloop team settings show`.
  for (const l of deps.sayWho === true ? whoLines(plan) : st.lines) say(l);
  const unasked = Array.isArray(deps.families) ? plan.rows.find((r) => r.agent && !deps.families.includes(r.agent)) : null;
  if (unasked) return failed(`${plain(unasked.agent)} is not connected: /acp connects it; ${NOTHING_RUN}`);
  const noAgent = plan.rows.filter((r) => !r.agent);
  if (noAgent.length > 0) {
    return failed(`${noAgent.map((r) => plain(r.id)).join(', ')} ${noAgent.length === 1 ? 'has' : 'have'} no agent (see above); ${NOTHING_RUN}`);
  }

  // the checks are the person's: one --check for all, or typed per piece and for the whole goal, shown back verbatim
  const checks = {};
  let wholeCheck = null;
  if (check !== null) {
    for (const r of plan.rows) checks[r.id] = r.review === true ? null : check; // a review piece has no check
    wholeCheck = check;
    say('check for every piece and for the whole goal: ' + plain(check) + (flagCheck === null ? ` (from: ${sourceWord(st.check.source)})` : ''));
  } else {
    for (const r of plan.rows) {
      if (r.review === true) { checks[r.id] = null; continue; } // a review piece has no check
      const a = String(await ask(`check for ${r.id} (a command; blank = none): `) ?? '').trim();
      checks[r.id] = a === '' ? null : a;
      say(`  ${plain(r.id)} check: ${a === '' ? 'none (the piece will be unchecked)' : plain(a)}`);
    }
    const w = String(await ask('check for the whole goal (blank = none): ') ?? '').trim();
    wholeCheck = w === '' ? null : w;
    say('  whole goal check: ' + (wholeCheck === null ? 'none (the goal will not be called done)' : plain(wholeCheck)));
  }
  // The one line saying what a review member's answer does (sent for 7 days, or kept here with --no-review-text)
  if ((members ?? []).some((m) => m.role === 'review') && st.settings.reviewOn) say(st.settingsKeepText ? REVIEW_SETTINGS_LOCAL_LINE : noReviewText ? REVIEW_LOCAL_LINE : REVIEW_SENT_LINE);
  const n = plan.rows.length;
  say(`${n} pieces, ${n} sessions on your agents' plans (one more for each piece that is retried)`);
  const answer = String(await ask(YES_QUESTION) ?? '').trim();
  if (answer !== 'yes') return { code: TEAM_EXIT.OK, stdout: NOTHING_RUN + '\n', stderr: '' };

  const view = { env, isTTY: false };
  const badge = (name) => agentBadge(name, view);
  const runCtx = { socket: ctx.socket, harnessStream: ctx.harnessStream, harnessRequest: ctx.harnessRequest };
  const assigned = new Map(plan.rows.map((r) => [r.id, { family: r.agent, model: r.model, ...(Number.isInteger(r.member) ? { member: r.member } : {}) }]));
  const job = { folder, goal, pieces: plan.local.pieces, waves: plan.waves, assigned, checks, wholeCheck };
  const engines = { parallel: runTeamParallel, serial: runTeam, ...(deps.teamEngines ?? {}) };
  // One run id for the run (the panel's and the merge keys'), and the reporter that tells the panel
  const runId = String(typeof deps.uuid === 'function' ? deps.uuid() : randomUUID());
  const reporter = createTeamReporter({
    runId, job, print: say, now: () => now().getTime(),
    ...(plan.named ? { members: plan.members } : {}), // Every named member on the board, by its index
    host: { model: host.pin }, // The NeSy member on the board, on the person's nesyModel
    ...(noReviewText ? { noReviewText: true } : {}),
    post: (body, ms) => ctx.harnessRequest(ctx.socket, 'POST', '/v1/team-report', body, ms),
    ...(Number.isInteger(deps.teamRepostMs) ? { repostMs: deps.teamRepostMs } : {}),
    ...(Number.isInteger(deps.teamSendTimeoutMs) ? { sendTimeoutMs: deps.teamSendTimeoutMs } : {}),
    ...(Number.isInteger(deps.teamFinalTimeoutMs) ? { finalTimeoutMs: deps.teamFinalTimeoutMs } : {}),
  });
  // The checks (the real async runner, or a test's) one at a time, whichever engine and wave asks
  const checkQueue = oneAtATime();
  const baseCheck = typeof deps.runCheck === 'function' ? deps.runCheck : (cmd, f) => runCheckAsync(cmd, f, typeof deps.checkTimeoutMs === 'number' ? deps.checkTimeoutMs : CHECK_TIMEOUT_MS);
  const runDeps = {
    runOne: (pl) => acpRunOnce(runCtx, { ...pl, confine: true, ...(typeof deps.askYesNo === 'function' ? { askYesNo: deps.askYesNo } : {}) }),
    runCheck: (cmd, f) => checkQueue(() => baseCheck(cmd, f)),
    onPiece: reporter.onPiece,
    onWhole: reporter.onWhole,
    snapshot,
    diff: snapshotDiff,
    request: (method, path, body) => ctx.harnessRequest(ctx.socket, method, path, body, PROBE_TIMEOUT_MS * 6),
    repick: plan.choose,
    ...(typeof plan.noRetryText === 'string' ? { noRetryText: plan.noRetryText } : {}),
    sleep: typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((done) => setTimeout(done, ms)),
    now,
    print,
    badge,
    outcomeTable: loadOutcomeTable(),
    ...(typeof deps.onInterrupt === 'function' ? { onInterrupt: deps.onInterrupt } : {}),
  };
  // S3b by default: the pieces of a wave at the same time, each in its own worktree, when the plan has a wave of two and the
  // preflight passes; else (or with --serial) S3a, one at a time in the main folder, with the reason printed
  let result = null;
  let why = st.serialWhy ?? (hasWideWave(job) ? null : NO_WIDE_WAVE_TEXT);
  try {
    if (why === null) {
      const par = await engines.parallel(job, {
        ...runDeps,
        git,
        homeDir: homeOf(deps),
        uuid: () => runId,
        ...(typeof deps.statfs === 'function' ? { statfs: deps.statfs } : {}),
        maxRuns: Number.isInteger(deps.maxRuns) ? deps.maxRuns : st.settings.maxAtOnce,
        mergeRequest: (b) => ctx.harnessRequest(ctx.socket, 'POST', '/v1/team-merge', b, 60_000),
        // the preflight passed: the engine is fixed for the run (the server keeps the first one), so the first post goes now
        onMode: (text) => { say('mode: ' + plain(text)); reporter.start('worktrees'); },
      });
      if (par && par.fallback) why = plain(par.reason ?? 'no reason given');
      else result = par;
    }
    if (result === null) {
      say(`mode: one at a time (${why})`);
      reporter.start('serial');
      result = await engines.serial(job, runDeps);
      result = { ...result, mode: `one at a time (${why})` };
    }
  } catch (err) {
    // the run broke: the panel still gets its end (state failed), then the error goes on as before
    for (const l of await reporter.finish(null)) say(l);
    throw err;
  }
  // D14, CR-7: the final snapshot waits for its answer; the person is told what the panel did not get
  for (const l of await reporter.finish(result)) say(l);
  return { code: result.state === 'done' ? TEAM_EXIT.OK : TEAM_EXIT.FAILED, stdout: renderTeamTable(result, { badge }) + '\n', stderr: '' };
}
