// `scarloop steps`: the step runner. After a PLAN READY plan and only after the person types `go`, it carries the plan out:
//
//   for the one startable step, ONE normal gated run on the person's own Claude (acp:claude) with a brief of that step;
//   the run goes through the harness like any task: the gate (ZEN rules) decides every call, every call is signed in the audit chain,
//   every write is read back. Nothing in the brief allows anything. Then CODE (not the AI) observes what happened, from the run's own
//   step lines, the signed read-back exit codes and the folder, computes the check world, evaluates the step's checks, and gives the
//   result to the ledger; the plan is derived again from scratch and the next startable step starts.
//
// This file owns the run, the folder, the files and the screen. The reasoning and the observed world are in the bundled reasoner
// (dist/steps.mjs, libs/agent-runtime/src/project-reasoner/step-runner.ts). Scarloop's own models (Sarvam, DeepSeek) are never called here:
// the run model must be an acp:* id.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { harnessRequest, harnessStream } from './harness-client.mjs';
import { harnessPaths } from './harness.mjs';
import { settingsStore } from './compact.mjs';
import { safe } from './ui.mjs';
import { diffSnapshots, observedEvents, readTextBounded, shaOfSig, snapshotFolder } from './steps-observe.mjs';
import { episodeOf, factsOf, knowsBlock, memoryDir, projectKey, readJsonl } from './memory-store.mjs';

export const KNOWS_HEADING = 'What Scarloop already knows here (found by code at these file versions; stale facts are dropped):';
/**
 * The brief with the project's knows-block in front, when `steps memory` is on and the block is not empty. The facts
 * file is read again on EVERY call (a fact can go stale mid-job: freshFacts re-hashes the folder each time). Only
 * knowsBlock text goes in: never episode text, answers or notes. Never throws (no memory, the brief as it is). §8.3
 * item 4: deps.assignedLearned (a learnedBlock rendered by code) goes right before the brief, whether or not steps
 * memory is on.
 */
export function withKnows(deps, folder, brief) {
  const learned = typeof deps.assignedLearned === 'string' && deps.assignedLearned ? deps.assignedLearned + '\n\n' : ''; // §8.3 item 4
  if (!stepsMemoryOn(deps)) return learned + brief;
  try {
    const facts = readJsonl(join(memoryDir(deps.scarloopHome, projectKey(folder)), 'facts.jsonl'));
    const block = knowsBlock(facts, folder, 2048);
    return block ? KNOWS_HEADING + '\n' + block + '\n\n' + learned + brief : learned + brief;
  } catch { return learned + brief; }
}

export const STEPS_RUN_OFF = 'running steps is off. Turn it on with /settings steps run on (or scarloop settings steps run on).\n';
export const STEP_RUN_TIMEOUT_MS = 20 * 60_000;
/** The harness's coding tools for a project folder (a run opened in a folder registers them); `deps.stepsTools` overrides it. */
export const DEFAULT_TOOLS = Object.freeze(['shell.run', 'file.read', 'file.list', 'file.search', 'file.write', 'file.edit', 'file.patch', 'code.search']);
/** How many of a failed test command's last lines the step block shows (the ledger keeps up to 40). */
export const FAILED_TAIL_LINES = 12;
const MARK = { VERIFIED: '✓', READ: '·', DENIED: '✗', UNCERTAIN: '?', FAILED: '✗' };

/** The switch for RUNNING a plan (planning is `steps`): `/settings steps run on|off`, then SCARLOOP_STEPS_RUN. Allowed unless turned off; `go` is still needed. */
export function stepsRunOn(deps) {
  const e = (deps.env ?? process.env).SCARLOOP_STEPS_RUN;
  if (e === 'on' || e === 'off') return e === 'on';
  try { return settingsStore(deps.scarloopHome).load().stepsRun !== 'off'; } catch { return true; }
}

/** The memory switch: `/settings steps memory on|off`, then SCARLOOP_STEPS_MEMORY (read the way stepsRunOn reads `steps run`). On unless turned off. */
export function stepsMemoryOn(deps) {
  const e = (deps.env ?? process.env).SCARLOOP_STEPS_MEMORY;
  if (e === 'on' || e === 'off') return e === 'on';
  try { return settingsStore(deps.scarloopHome).load().stepsMemory !== 'off'; } catch { return true; }
}

/**
 * After each step the HOST saves what code observed: one episode (episodeOf) and each new fact derived from it
 * (factsOf; an id already in the project's facts.jsonl is skipped), through the harness's signed memory.append.
 * Claude never writes memory. Seam: `deps.memoryAppend(args) => Promise<{status, body}>`, else POST /v1/runs on the
 * socket. A failed append prints one dim line and never stops the run. `record` never throws; `done()` waits for
 * every write.
 */
export function makeMemoryWriter({ deps, folder, s, emit }) {
  if (!stepsMemoryOn(deps)) return { record: () => {}, done: async () => {} };
  const socket = harnessPaths(deps.scarloopHome).socket;
  const append = deps.memoryAppend ?? ((args) => harnessRequest(socket, 'POST', '/v1/memory', { args }));
  let project = null;
  let known = null;
  let chain = Promise.resolve();
  const one = async (kind, line) => {
    let r;
    try { r = await append({ project, kind, line }); } catch (e) { return String(e?.message ?? e); }
    if (r?.status === 200 && r.body?.state === 'VERIFIED') return null;
    return r?.status === 0 ? 'the harness did not answer' : 'status ' + r?.status + ' ' + (r?.body?.state ?? r?.body?.error ?? '') + (r?.body?.reason ? ': ' + String(r.body.reason).slice(0, 120) : '');
  };
  const write = async (input) => {
    if (project === null) project = projectKey(folder);
    if (known === null) known = new Set(readJsonl(join(memoryDir(deps.scarloopHome, project), 'facts.jsonl')).map((f) => f?.id).filter(Boolean));
    const episode = episodeOf({ ...input, folder });
    let why = await one('episodes', episode);
    if (!why) {
      for (const f of factsOf(episode)) {
        if (known.has(f.id)) continue;
        why = await one('facts', f);
        if (why) break;
        known.add(f.id);
      }
    }
    if (why) emit([s.dim('  memory: not saved (' + safe(why).slice(0, 200) + ')')]);
  };
  return {
    record(input) { chain = chain.then(() => write(input)).catch((e) => { try { emit([s.dim('  memory: not saved (' + safe(String(e?.message ?? e)).slice(0, 200) + ')')]); } catch { /* never stops the run */ } }); },
    done: () => chain,
  };
}

/** The model a step runs on. Only the person's own agent (acp:*): never Sarvam, never DeepSeek, never an API key. */
export const runModelOf = (deps) => (deps.env ?? process.env).SCARLOOP_STEPS_RUN_MODEL ?? 'acp:claude';

/**
 * Which harness a step runs on: `/settings steps harness claude|scarloop`, then SCARLOOP_STEPS_HARNESS (read the way
 * stepsRunOn reads `steps run`). `scarloop` (today's: one gated run per step) unless set to `claude` (one held Claude
 * session for the whole job; commands still run through Scarloop's scarloop_run / scarloop_scratch_test tools).
 */
export function stepsHarnessOf(deps) {
  const e = (deps.env ?? process.env).SCARLOOP_STEPS_HARNESS;
  if (e === 'claude' || e === 'scarloop') return e;
  try { return settingsStore(deps.scarloopHome).load().stepsHarness === 'claude' ? 'claude' : 'scarloop'; } catch { return 'scarloop'; }
}
export const HARNESS_NEEDS_ACP_CLAUDE = '  steps harness claude needs the acp:claude run model; using the scarloop harness';
export const HARNESS_CLAUDE_HEADER = '  harness: Claude\'s own (one session for the whole job; commands run through Scarloop)';
/** The harness a run really uses: `claude` only on the acp:claude run model (otherwise it says so and uses `scarloop`). */
export function resolveHarness(deps, model, emit) {
  if (stepsHarnessOf(deps) !== 'claude') return 'scarloop';
  if (model === 'acp:claude') return 'claude';
  emit([HARNESS_NEEDS_ACP_CLAUDE]);
  return 'scarloop';
}
/** The preface's scarloop_reason sentence (left out when the reasoner is off). */
export const JOB_PREFACE_REASON = ' Ask the rules with scarloop_reason (next, missing, why, what_if, repair) when unsure '
  + 'what follows; its answers are derived, not guessed.';
/** The words before every step's brief in a held Claude job (its own shell is off; only Scarloop's two tools prove a run). */
export const JOB_PREFACE = 'Tools here: your shell (Bash) is off. Run every command with the scarloop_run tool and every database test with the '
  + 'scarloop_scratch_test tool (it is the db.scratch_test the step names). Only runs made with those two tools count as proof; your '
  + 'own file edits are seen by Scarloop from the folder.' + JOB_PREFACE_REASON;
/** The "reasoner off" arm of the measurement: SCARLOOP_STEPS_REASONER=off (env only, no setting). On unless exactly `off`. */
export const stepsReasonerOn = (deps) => (deps.env ?? process.env).SCARLOOP_STEPS_REASONER !== 'off';
/** The preface a job prompt gets: without the scarloop_reason sentence when the reasoner is off. */
export const jobPrefaceOf = (deps) => (stepsReasonerOn(deps) ? JOB_PREFACE : JOB_PREFACE.slice(0, -JOB_PREFACE_REASON.length));
/** What a step with no sourced procedure answers to scarloop_reason (there is no runner to derive from). */
export const NO_PROCEDURE_REASON = Object.freeze({ ok: false, lines: Object.freeze(['this step has no sourced procedure, so the rules have nothing to derive here yet']) });
export const NOT_ACP = (m) => 'steps run only on your own agent over ACP (acp:claude): the run model is "' + m + '", so nothing ran. Scarloop\'s own models are never used to run steps.\n';

/** `SCARLOOP_STEPS_MAX_CALLS`: stop between steps once this many model calls were used (a budget for the person's own Claude). */
export function maxCallsOf(deps) {
  const n = Number(deps.stepsMaxCalls ?? (deps.env ?? process.env).SCARLOOP_STEPS_MAX_CALLS);
  return Number.isInteger(n) && n > 0 ? n : null;
}
export const runDirOf = (deps, runId) => join(deps.scarloopHome, 'data', 'steps', runId);

export function privateDir(dir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); try { chmodSync(dir, 0o700); } catch { /* not ours to change */ } }
export function writeJson(file, value) {
  writeText(file, JSON.stringify(value, null, 1) + '\n');
}
/** A private text file (0600), written whole through a temporary file. */
export function writeText(file, text) {
  const tmp = file + '.tmp';
  writeFileSync(tmp, text, { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* not ours to change */ }
  renameSync(tmp, file);
}
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** The body of `scripts.test` when the folder has one (another spelling of the test command). */
export function scriptBodyOf(folder) {
  try { const t = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))?.scripts?.test; return typeof t === 'string' && !/no test specified/i.test(t) ? t : null; } catch { return null; }
}

const stepLine = (e, s) => '     ' + (MARK[e.state] ?? '•') + ' ' + s.bold(safe(e.tool).padEnd(11)) + ' ' + safe(e.label ?? '').slice(0, 100)
  + (e.state === 'DENIED' && e.reason ? s.dim('  refused: ' + safe(e.reason).slice(0, 90)) : '');

/** The reason a step that needs the person's yes did not start (the runner stops as `denied`; no check counts it as failed). */
export const PERSON_DENIED = 'denied by the person (or no terminal)';

/** Does this knowledge hold an `action` row whose tool is db.scratch_test? (action(step, n, tool, template, slots)) */
export const usesScratchDb = (ks) => (ks?.kinds ?? []).some((k) => (k.facts ?? []).some((r) => r.rel === 'action' && String(r.args?.[2]) === 'db.scratch_test'));

/**
 * The weights of the one "weighted" token figure, in input-token units, by the published relative prices (cache read
 * 0.1x input, cache write 1.25x input, output 5x input). This is the only place they live.
 */
export const TOKEN_WEIGHTS = Object.freeze({ input: 1, cachedRead: 0.1, cachedWrite: 1.25, output: 5 });
const COUNT_KEYS = ['input', 'cachedRead', 'cachedWrite', 'output'];
/** The run's real token count from its answer body (`usage`, else `acp.tokens`): {input, cachedRead, cachedWrite, output, source}, or null. */
export function tokenCountOfRun(body) {
  for (const u of [body?.usage, body?.acp?.tokens]) {
    if (!u || typeof u !== 'object' || u.source === 'not_reported' || typeof u.source !== 'string') continue;
    if (!COUNT_KEYS.every((k) => typeof u[k] === 'number' && Number.isFinite(u[k]) && u[k] >= 0)) continue;
    return { input: u.input, cachedRead: u.cachedRead, cachedWrite: u.cachedWrite, output: u.output, source: u.source };
  }
  return null;
}
/** X = I*1 + R*0.1 + W*1.25 + O*5 (TOKEN_WEIGHTS). */
export const weightedTokens = (t) => COUNT_KEYS.reduce((x, k) => x + (t[k] ?? 0) * TOKEN_WEIGHTS[k], 0);
/**
 * The run's closing token words: `tokens (Claude's own count): input I · cache read R · cache write W · output O · weighted ≈ X`,
 * then `(N steps: not reported)` when N step runs sent no count. Null when no step run was made.
 */
export function tokensLine(total, unreported) {
  if (!total.reported && !unreported) return null;
  const n = (v) => Math.round(v).toLocaleString('en-US');
  if (!total.reported) return 'tokens (Claude\'s own count): none was sent (' + unreported + ' step' + (unreported === 1 ? '' : 's') + ': not reported)';
  return 'tokens (Claude\'s own count): input ' + n(total.input) + ' · cache read ' + n(total.cachedRead) + ' · cache write ' + n(total.cachedWrite) + ' · output ' + n(total.output)
    + ' · weighted ≈ ' + n(weightedTokens(total)) + (unreported ? ' (' + unreported + ' step' + (unreported === 1 ? '' : 's') + ': not reported)' : '');
}

/**
 * A step with a person_yes row starts only on the person's typed yes. No terminal, or anything but exactly true, and
 * the run is never started: the same outcome as a step whose one call the rules refused. Null when the step may
 * start.
 */
async function personYesRefusal({ deps, steps, s, emit, ks = null }, step) {
  const yesText = ks && typeof steps.personYesOf === 'function' ? steps.personYesOf(ks, step) : null;
  if (!yesText) return null;
  let yes = false;
  try { yes = await (deps.stepConfirm ?? (async () => false))({ step, text: yesText }); } catch { yes = false; }
  if (yes === true) return null;
  emit(['     ' + s.bold('✗') + ' ' + safe(step) + ' did not start: ' + safe(yesText) + s.dim('  (' + PERSON_DENIED + ')')]);
  return { events: [], denied: PERSON_DENIED, error: null, answer: null, calls: 0 };
}

/** A failed command says why: its last lines (redacted, read-back proved), under the step lines, so the cause is on the screen and in the ledger. */
function emitFailedTails(events, s, emit) {
  const failed = events.filter((e) => e.kind === 'command' && e.test && Number.isInteger(e.exit) && e.exit !== 0 && e.tail);
  if (failed.length) emit(failed.flatMap((e) => ['     ' + s.bold('✗ ' + safe(e.line).slice(0, 80)) + s.dim(' exited ' + e.exit + '; its last lines:'), ...e.tail.split('\n').slice(-FAILED_TAIL_LINES).map((l) => s.dim('       │ ' + safe(l).slice(0, 160)))]));
}

/** The refusal words of a run's first DENIED step line, or null. */
function deniedOfSeen(seen) {
  const refused = seen.find((x) => x.state === 'DENIED');
  return refused ? 'the rules refused ' + safe(refused.tool) + (refused.label ? ' ' + safe(refused.label).slice(0, 80) : '') + (refused.reason ? ': ' + safe(refused.reason).slice(0, 120) : '') : null;
}

/** The two tools whose step lines in a held job carry an exit code the harness proved by read-back (U10b commandSeen). */
const JOB_PROVEN_TOOLS = new Set(['shell.run', 'db.scratch_test']);
export const JOB_OPEN_TIMEOUT_MS = 120_000;

/**
 * The step executor on Claude's own harness. The same shape as makeExecutor (`async ({ step, brief, attempt }) =>
 * outcome`) plus `open()` (one held Claude session for the job: POST /v1/acp-jobs open), `close()` (never throws) and
 * `with(over)` (the same held job with another ctx: another procedure run's cfg/ks/emit). Each step is ONE prompt on
 * that session. Seam: `deps.stepJob(op, body, onEvent?) => Promise<{status, body}>` (tests), else the harness socket.
 * `ctx.reasoner(args) => Promise<{ok, lines}>` answers a `reason` event (Claude's scarloop_reason, relayed by the
 * harness); the answer goes back as op `reply` with this prompt's cancelToken. `ctx.traceReason({step, ask, ok})`
 * records each one (optional).
 */
export function makeJobExecutor(ctx) {
  const { deps, folder, steps, cfg, s, emit, hold } = ctx;
  const job = ctx.job ?? { id: null, error: null };
  const socket = harnessPaths(deps.scarloopHome).socket;
  const call = deps.stepJob ?? ((op, body, onEvent) => (op === 'prompt'
    ? harnessStream(socket, '/v1/acp-jobs', { op, ...body }, onEvent ?? (() => {}), STEP_RUN_TIMEOUT_MS)
    : harnessRequest(socket, 'POST', '/v1/acp-jobs', { op, ...body }, JOB_OPEN_TIMEOUT_MS)));
  const answer = deps.stepAnswer ?? ((reply) => harnessRequest(socket, 'POST', '/v1/agent-runs/answer', reply));
  const exec = async ({ step, brief }) => {
    const notYes = await personYesRefusal(ctx, step);
    if (notYes) return notYes;
    const bad = (error) => ({ events: [], denied: null, error, answer: null, calls: 0 });
    if (!job.id) return bad(job.error ?? 'the Claude job is not open, so nothing ran; nothing was counted against the plan');
    let before = snapshotFolder(folder);
    const seen = [];
    /** This prompt's cancelToken (from its own `run` event): the only token the harness accepts on a `reply`. */
    let promptToken = null;
    const reasonOne = async (e) => {
      const args = e.args && typeof e.args === 'object' ? e.args : {};
      let ans;
      try {
        ans = typeof ctx.reasoner === 'function' ? await ctx.reasoner(args) : NO_PROCEDURE_REASON;
      } catch (err) { ans = { ok: false, lines: ['the reasoner failed: ' + String(err?.message ?? err)] }; }
      const lines = Array.isArray(ans?.lines) ? ans.lines.map((l) => String(l)) : [];
      try { ctx.traceReason?.({ step, ask: typeof args.ask === 'string' ? args.ask : null, ok: ans?.ok === true }); } catch { /* the trace is best effort */ }
      try { await call('reply', { jobId: job.id, id: e.id, token: promptToken, lines }); } catch { /* the harness answers Claude on its own timeout */ }
    };
    const look = () => {
      const now = snapshotFolder(folder);
      const changed = diffSnapshots(before, now);
      // §8.3/§9.5: each changed path's sha256 before and after (null for a missing or unhashed file).
      const shas = Object.fromEntries(changed.map((p) => [p, [shaOfSig(before.get(p)), shaOfSig(now.get(p))]]));
      before = now;
      return { changed, shas };
    };
    const onEvent = (e) => {
      if (e?.type === 'run') { promptToken = typeof e.cancelToken === 'string' ? e.cancelToken : null; hold.token = promptToken; return; }
      // Claude asked the rules (scarloop_reason). Answered here, where the reasoner's live state is; never a `seen`
      // entry.
      if (e?.type === 'reason') { reasonOne(e).catch(() => {}); return; }
      if (e?.type === 'ask') {
        // The rules asked the person; nothing here approves on their behalf. With no one to ask the call is refused.
        Promise.resolve((deps.stepAsk ?? (async () => false))(e)).then((allow) => answer({ cancelToken: hold.token, id: e.id, allow: allow === true })).catch(() => {});
        return;
      }
      // U10b: a tick comes before and after each scarloop_* call. A file Claude wrote itself is recorded HERE, before the run that follows it.
      if (e?.type === 'tick') {
        const { changed, shas } = look();
        if (changed.length) seen.push({ tool: 'scarloop.tick', state: 'VERIFIED', label: null, changed, shas });
        return;
      }
      if (e?.type !== 'step' || !e.state || e.state === 'PENDING') return;
      const { changed, shas } = look();
      const proof = JOB_PROVEN_TOOLS.has(e.tool) ? { exitCode: e.exitCode, scratch: e.scratch, tail: e.tail, summary: e.summary } : null;
      seen.push({ tool: e.tool, state: e.state, label: e.label ?? (e.tool === 'acp.read' && typeof e.path === 'string' ? e.path : null), reason: e.reason ?? null, changed, shas, ...(proof ? { proof } : {}) });
    };
    const r = await call('prompt', { jobId: job.id, text: jobPrefaceOf(deps) + '\n\n' + withKnows(deps, folder, brief) }, onEvent);
    const shown = seen.filter((x) => x.tool !== 'scarloop.tick');
    if (shown.length) emit(shown.map((x) => stepLine(x, s)));
    const after = snapshotFolder(folder);
    const tail = diffSnapshots(before, after);
    const tailShas = Object.fromEntries(tail.map((p) => [p, [shaOfSig(before.get(p)), shaOfSig(after.get(p))]]));
    const body = r?.body ?? {};
    if (!r || r.status === 0) return bad('the Claude job\'s stream ended without a result (the harness is not running or stopped answering: start it with scarloop start); nothing was counted against the plan');
    if (r.status !== 200) return bad('the harness refused the job\'s prompt (' + r.status + '): ' + safe(body.error ?? '').slice(0, 200));
    if (body.error) return bad('the job reported an error: ' + safe(body.error).slice(0, 200));
    // In job mode the cross-check with a separate result list (makeExecutor's `toolCalls`, aligned line by line) is replaced by the
    // harness's own read-back proof on each scarloop_* step line (U10b): its exit code is already proven server-side. Claude's own tool
    // lines (acp.edit and the rest) carry no exit code here, so they can never prove a command.
    const calls = seen.map((x) => (x.proof ? { tool: x.tool, state: x.state, ...x.proof } : { tool: x.tool, state: x.state }));
    const { events } = observedEvents({ seen, calls, tail, tailShas, folder, steps, cfg });
    emitFailedTails(events, s, emit);
    return {
      events,
      denied: deniedOfSeen(seen),
      error: null,
      answer: typeof body.answer === 'string' ? body.answer.slice(0, 1500) : null,
      calls: 1,
      tokens: Number(body.tokens?.totalTokens ?? 0) || 0,
      // Claude's own count for this prompt (the result's `tokens`, the usageOf shape), or null when it sent none.
      tokenCount: tokenCountOfRun({ usage: body.tokens }),
    };
  };
  /** Opens the held session once (a second call keeps the one open). Never throws: a failure is kept and every step reports it. */
  exec.open = async () => {
    if (job.id) return true;
    let r;
    try { r = await call('open', { agent: 'claude', cwd: folder, ...(stepsReasonerOn(deps) ? {} : { reasoner: 'off' }) }); } catch (e) { r = { status: 0, body: { error: String(e?.message ?? e) } }; }
    if (r?.status === 200 && typeof r.body?.jobId === 'string' && r.body.jobId) { job.id = r.body.jobId; job.error = null; return true; }
    job.error = 'the Claude job did not open (' + (r?.status === 0 ? 'the harness did not answer: start it with scarloop start' : 'status ' + r?.status + (r?.body?.error ? ': ' + safe(r.body.error).slice(0, 160) : '')) + '); nothing ran';
    return false;
  };
  /** Closes the held session. Never throws. */
  exec.close = async () => {
    const id = job.id;
    if (!id) return;
    job.id = null;
    try { await call('close', { jobId: id }); } catch { /* closing is best effort; the harness ends an idle job itself */ }
  };
  exec.with = (over) => makeJobExecutor({ ...ctx, ...over, job });
  return exec;
}

/**
 * ONE step's run, over the harness's normal agent route. Returns what code observed (the reasoner's StepOutcome).
 * `ctx`: { deps, folder, steps (the bundle), cfg (world config), s, emit, model, hold: { token, cancelled }, ks (knowledge.proc), scratchDb }.
 */
export function makeExecutor(ctx) {
  const { deps, folder, steps, cfg, s, emit, model, hold, scratchDb = false } = ctx;
  const socket = harnessPaths(deps.scarloopHome).socket;
  const stream = deps.stepStream ?? ((prompt, onEvent, opts) => harnessStream(socket, '/v1/agent-runs', { prompt, cwd: folder, ...opts }, onEvent, STEP_RUN_TIMEOUT_MS));
  const answer = deps.stepAnswer ?? ((reply) => harnessRequest(socket, 'POST', '/v1/agent-runs/answer', reply));
  return async ({ step, brief, attempt }) => {
    const notYes = await personYesRefusal(ctx, step);
    if (notYes) return notYes;
    let before = snapshotFolder(folder);
    const seen = [];
    const onEvent = (e) => {
      if (e?.type === 'run') { hold.token = typeof e.cancelToken === 'string' ? e.cancelToken : null; return; }
      if (e?.type === 'ask') {
        // The rules asked the person; nothing here approves on their behalf. With no one to ask the call is refused (and counted as a refusal).
        Promise.resolve((deps.stepAsk ?? (async () => false))(e)).then((allow) => answer({ cancelToken: hold.token, id: e.id, allow: allow === true })).catch(() => {});
        return;
      }
      if (e?.type !== 'step' || !e.state || e.state === 'PENDING') return;
      const now = snapshotFolder(folder);
      const changed = diffSnapshots(before, now);
      // §8.3/§9.5: each changed path's sha256 before and after (null for a missing or unhashed file).
      const shas = Object.fromEntries(changed.map((p) => [p, [shaOfSig(before.get(p)), shaOfSig(now.get(p))]]));
      seen.push({ tool: e.tool, state: e.state, label: e.label ?? null, reason: e.reason ?? null, changed, shas });
      before = now;
    };
    const r = await stream(withKnows(deps, folder, brief), onEvent, { model, front: (deps.env ?? process.env).SCARLOOP_STEPS_FRONT === 'on' ? undefined : 'off', task: 'steps: ' + step + ' (attempt ' + attempt + ')', ...(scratchDb ? { scratchDb: true } : {}) });
    // The step lines print together when the run ends (a line written while the session's input box is up is drawn over by it).
    if (seen.length) emit(seen.map((x) => stepLine(x, s)));
    const after = snapshotFolder(folder);
    const tail = diffSnapshots(before, after);
    const tailShas = Object.fromEntries(tail.map((p) => [p, [shaOfSig(before.get(p)), shaOfSig(after.get(p))]]));
    const bad = (error) => ({ events: [], denied: null, error, answer: null, calls: Number(r?.body?.acp?.prompts ?? 0) || 0 });
    if (r.status === 0) return bad('the harness is not running or stopped answering: start it with scarloop start; nothing was counted against the plan');
    if (r.status !== 200) return bad('the harness refused the run (' + r.status + '): ' + safe(r.body?.error ?? '').slice(0, 200));
    if (r.body?.error) return bad('the run reported an error: ' + safe(r.body.error).slice(0, 200));
    if (!r.body?.acp) return bad('the run did not go through your own Claude (acp:claude), so its result is not used');
    const { events, aligned } = observedEvents({ seen, calls: r.body.toolCalls, tail, tailShas, folder, steps, cfg });
    if (!aligned && seen.some((x) => x.tool === 'shell.run')) emit([s.dim('     the run\'s result did not line up with its steps: no command is counted as evidence this time')]);
    emitFailedTails(events, s, emit);
    return {
      events,
      denied: deniedOfSeen(seen),
      error: null,
      answer: typeof r.body.answer === 'string' ? r.body.answer.slice(0, 1500) : null,
      calls: Number(r.body.acp.prompts ?? r.body.acp.chats ?? 0) || 0,
      tokens: Number(r.body.usage?.totalTokens ?? 0) || 0,
      // Claude's own count for this step's run (the four raw numbers and where they came from), or null when it sent
      // none.
      tokenCount: tokenCountOfRun(r.body),
    };
  };
}

/** The check world config the way `StepRunner.create` builds it from the host's test command (testCmdAliases from the bundle). */
export function worldCfgOf(steps, host, folder) {
  const testCmd = host?.testCmd ?? null;
  const aliases = typeof steps.testCmdAliases === 'function' ? steps.testCmdAliases(testCmd, scriptBodyOf(folder)) : (testCmd ? [testCmd] : []);
  return { testCmd, aliases, preexistingTests: Number(host?.testFiles ?? 0) > 0 };
}

const listMore = (xs, n) => xs.slice(0, n).map((x) => safe(x)).join(', ') + (xs.length > n ? ' … and ' + (xs.length - n) + ' more' : '');

/**
 * One plan step with no sourced procedure: one normal run on the run model, with the step's words and the checks the person will
 *  confirm. No check is proven by code here. Returns { kind: 'ran' | 'error' | 'denied' | 'refused', changed: [paths], commands: [lines], lines }.
 */
export async function runPlainStep({ deps, steps, folder, step, brief, s, emit, hold = { token: null, cancelled: false }, cfg, exec: shared = null, job = null }) {
  const lines = [];
  const say = (l) => { lines.push(...l); emit(l); };
  const model = runModelOf(deps);
  if (!/^acp:[a-z0-9._-]+$/i.test(model)) { say([NOT_ACP(model).trimEnd()]); return { kind: 'refused', changed: [], commands: [], lines }; }
  // A held Claude job passed in (goProject: one job for every step of the go) is used as it is: opened and closed by
  // its owner. With none, `steps harness claude` opens one for this step alone and closes it here.
  const ownJob = !shared && resolveHarness(deps, model, say) === 'claude';
  if (ownJob) say([s.dim(HARNESS_CLAUDE_HEADER)]);
  // No runner here, so scarloop_reason gets the plain "nothing to derive" answer.
  const reasoner = async () => NO_PROCEDURE_REASON;
  const ectx = { deps, folder, steps, cfg, s, emit: say, model, hold, reasoner };
  const exec = shared ? shared.with({ cfg, s, emit: say, ks: null, reasoner, traceReason: null }) : ownJob ? makeJobExecutor(ectx) : makeExecutor(ectx);
  let o;
  try {
    if (ownJob) await exec.open();
    o = await exec({ step, brief, attempt: 1 });
  } catch (e) { o = { events: [], denied: null, error: 'the step\'s run failed inside the host: ' + String(e?.message ?? e) }; } finally { if (ownJob) await exec.close(); }
  const events = o.events ?? [];
  // The host saves what code observed of this step (no check is proven here, so no verdicts).
  const mem = makeMemoryWriter({ deps, folder, s, emit });
  mem.record({ job: job ?? 'plain-' + new Date().toISOString(), step, at: new Date().toISOString(), events, verdicts: [], tokens: o.tokenCount ?? null, slots: {} });
  await mem.done();
  const changed = [...new Set(events.filter((e) => e.kind === 'change' && e.path).map((e) => e.path))];
  const commands = events.filter((e) => e.kind === 'command' && e.line).map((e) => e.line);
  if (changed.length) say(['     changed: ' + listMore(changed, 10)]);
  if (commands.length) say(['     ran: ' + listMore(commands, 5)]);
  // The same token line runPlan prints, from this run's own count (U9).
  const t = o.tokenCount ?? null;
  say([s.dim('  ' + (t ? tokensLine({ input: t.input, cachedRead: t.cachedRead, cachedWrite: t.cachedWrite, output: t.output, reported: 1 }, 0) : 'tokens: not reported'))]);
  if (o.error) { say(['  ' + s.bold('✗') + ' ' + safe(o.error)]); return { kind: 'error', changed, commands, lines }; }
  if (o.denied) { say(['  ' + s.bold('!') + ' ' + safe(o.denied)]); return { kind: 'denied', changed, commands, lines }; }
  say([s.dim('     not proven by code: this step has no sourced how-to yet; its checks stay yours to confirm')]);
  return { kind: 'ran', changed, commands, lines };
}

const proofLine = (v, s) => '     ' + (v.proven ? '✓' : '✗') + ' ' + s.bold(v.check.padEnd(13)) + ' ' + safe(v.detail);

/**
 * Carry out a plan (or resume one). `input` is the session's runInput (null when resuming: `plan` is the saved plan.json).
 * Returns { stop, runId, dir, lines } where stop is the runner's stop ({kind, step, verdict, why, lines}).
 */
export async function runPlan({ deps, steps, knowledge, input, plan, runId, folder, s, emit, resumeState = null, hold = { token: null, cancelled: false }, jobExec = null }) {
  const model = runModelOf(deps);
  if (!/^acp:[a-z0-9._-]+$/i.test(model)) { emit([NOT_ACP(model).trimEnd()]); return { stop: { kind: 'refused', step: null, verdict: 'refused', why: 'model is not acp', lines: [] }, runId, dir: null }; }
  // `jobExec` is a held Claude job its owner (goProject) opened and will close; without one, `steps harness claude`
  // opens one job for this whole run (before its first step) and closes it when the run ends, however it ends.
  const ownJob = !jobExec && resolveHarness(deps, model, emit) === 'claude';
  if (ownJob) emit([s.dim(HARNESS_CLAUDE_HEADER)]);
  const dir = runDirOf(deps, runId);
  privateDir(dir);
  const stopFile = join(dir, 'STOP');
  if (existsSync(stopFile)) { try { writeFileSync(stopFile, ''); } catch { /* ignore */ } }
  const ks = knowledge.proc;
  // A step procedure that runs db.scratch_test gets it offered (the harness offers it only to a run that asks).
  const scratchDb = usesScratchDb(ks);
  const host = { folder, tools: [...(deps.stepsTools ?? DEFAULT_TOOLS), ...(scratchDb ? ['db.scratch_test'] : [])], testCmd: (input ?? plan).host.testCmd, testFiles: (input ?? plan).host.testFiles,
    slots: (input ?? plan).host.slots ?? undefined };
  const words = input?.words ?? plan.words;
  // On Claude's own harness one prompt covers a procedure's steps up to a person-yes step; SCARLOOP_STEPS_BATCH=off
  // turns it off (for measuring). Under the scarloop harness, unchanged. A resumed run keeps its saved choice.
  const batch = (ownJob || !!jobExec) && (deps.env ?? process.env).SCARLOOP_STEPS_BATCH !== 'off';
  let runner;
  if (resumeState) runner = steps.StepRunner.restore(ks, resumeState, host);
  else runner = steps.StepRunner.create(ks, input.base, { task: words, host, scriptBody: scriptBodyOf(folder), ...(deps.stepsMaxReopens ? { maxReopens: deps.stepsMaxReopens } : {}), ...(deps.stepsMaxStarts ? { maxStarts: deps.stepsMaxStarts } : {}), maxCalls: maxCallsOf(deps), ...(batch ? { batch: true } : {}) });
  if (!resumeState) {
    // The plan as it stood when you typed go, sealed: its sha256 is signed into the audit chain by a gated, read-back note write.
    const d0 = await steps.deriveProcedure(ks, input.base);
    const json = steps.planSealJson(d0, ks, words);
    const sha = createHash('sha256').update(json).digest('hex');
    let sealed = { signed: false, reason: 'not tried' };
    const call = deps.stepSeal ?? ((body) => harnessRequest(harnessPaths(deps.scarloopHome).socket, 'POST', '/v1/runs', body));
    try {
      const r = await call({ tool: 'note.write', args: { name: (runId + '-plan-seal').toLowerCase(), text: json + '\nsha256 ' + sha + '\n' } });
      sealed = r.status === 200 && r.body?.state === 'VERIFIED' ? { signed: true, auditRun: r.body.runId ?? null, auditDigest: r.body.auditDigest ?? null, rule: r.body.ruleId ?? null } : { signed: false, reason: r.status === 0 ? 'the harness did not answer' : 'status ' + r.status + ' ' + (r.body?.state ?? r.body?.error ?? '') + (r.body?.reason ? ': ' + String(r.body.reason).slice(0, 160) : '') };
    } catch (e) { sealed = { signed: false, reason: String(e?.message ?? e) }; }
    writeJson(join(dir, 'plan.json'), { v: 1, runId, words, folder, createdAt: new Date().toISOString(), base: input.base, host: { testCmd: input.host.testCmd, testCmdFrom: input.host.testCmdFrom ?? null, testFiles: input.host.testFiles, ...(input.host.slots ? { slots: input.host.slots } : {}) }, ...(steps.isStepProcedure(ks) ? { stepProcedure: true } : {}), seal: { sha256: sha, json, ...sealed } });
    emit([s.dim('  plan sealed: sha256 ' + sha.slice(0, 16) + '…' + (sealed.signed ? ' (signed into the audit chain: ' + String(sealed.auditDigest ?? '').slice(0, 12) + ')' : ' (NOT signed into the chain: ' + safe(sealed.reason) + ')'))]);
  }
  // Claude's scarloop_reason is answered by this run's own runner (its live plan); each call is a `reason` trace line
  // (R7).
  const reasoner = (a) => runner.reason(a);
  const traceReason = (r) => trace({ type: 'reason', step: r.step, ask: r.ask, ok: r.ok });
  const ectx = { deps, folder, steps, cfg: runner.world.cfg, s, emit, model, hold, ks, scratchDb, reasoner, traceReason };
  const exec0 = jobExec ? jobExec.with({ cfg: runner.world.cfg, s, emit, ks, reasoner, traceReason }) : ownJob ? makeJobExecutor(ectx) : makeExecutor(ectx);
  // Claude's own token counts, added up per step from each run's result (a step run that sent none is counted apart).
  const tokTotal = { input: 0, cachedRead: 0, cachedWrite: 0, output: 0, reported: 0 };
  let tokUnreported = 0;
  /** The last run's count of each step ({input, cachedRead, cachedWrite, output, source}, or null), for its `result` trace line. */
  const tokOf = {};
  /** Each step's last observed events, for its episode. */
  const eventsOf = {};
  const mem = makeMemoryWriter({ deps, folder, s, emit });
  const exec = async (a) => {
    const o = await exec0(a);
    eventsOf[a.step] = Array.isArray(o?.events) ? o.events : [];
    if (o && Object.hasOwn(o, 'tokenCount')) {
      const t = o.tokenCount;
      tokOf[a.step] = t;
      if (t) { for (const k of COUNT_KEYS) tokTotal[k] += t[k]; tokTotal.reported += 1; } else tokUnreported += 1;
    }
    return o;
  };
  const trace = (o) => { try { appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n', { mode: 0o600 }); } catch { /* the trace is best effort */ } };
  /** The refusal words of each step's last result (PERSON_DENIED when only the person's yes was missing). */
  const deniedOf = {};
  const hooks = {
    io: { readText: (p) => readTextBounded(folder, p) },
    stopRequested: () => hold.cancelled || (existsSync(stopFile) && readFileSync(stopFile, 'utf8').trim() !== ''),
    execute: exec,
    save: (st) => { try { writeJson(join(dir, 'ledger.json'), st); } catch { /* reported at the end */ } },
    on: (e) => {
      if (e.type === 'start') {
        if (e.batched) emit(['', s.bold('  ── step ' + e.step) + s.dim('  judged from the batch prompt (no new run)')]);
        else emit(['', s.bold('  ── step ' + e.step) + s.dim('  (turn ' + e.turn + (e.attempt > 1 ? ', attempt ' + e.attempt : '') + ') the rules say it is startable now; one normal run on ' + model)]);
        trace({ type: 'start', step: e.step, attempt: e.attempt, turn: e.turn, ...(e.batched ? { batched: true } : {}) });
      } else if (e.type === 'result') {
        deniedOf[e.step] = e.denied ?? null;
        // A step the person did not say yes to never started, so its checks were not measured: never shown as failed
        // (✗). A step where the rules refused ONE call did run: its checks were measured and are shown as they are
        // (live pilot 2).
        const shown = e.denied === PERSON_DENIED ? e.verdicts.map((v) => '     – ' + safe(v.check) + s.dim('  not measured: the step was refused, so it did not run')) : e.verdicts.map((v) => proofLine(v, s));
        emit(['  checks, measured by code from what the run did (not from what the AI said):', ...shown, ...(e.verdicts.length ? [] : ['     (this step owns no check that is due)']),
          ...(e.denied ? ['  ' + s.bold('!') + ' ' + safe(e.denied)] : []),
          s.bold('  what moved (derived again from scratch, no AI):'), ...(e.moved.length ? e.moved : ['  nothing moved']),
          ...e.repair.map((l) => '  ' + s.bold(l.trimStart().startsWith('REPAIR') ? l.trim() : l)),
          s.dim('  plan now: ' + e.plan)]);
        trace({ type: 'result', step: e.step, verdicts: e.verdicts.map((v) => ({ check: v.check, proven: v.proven, kind: v.kind, detail: v.detail })), denied: e.denied, calls: e.calls, verdict: e.verdict, plan: e.plan,
          tokens: Object.hasOwn(tokOf, e.step) ? tokOf[e.step] ?? { source: 'not_reported' } : null });
        // The host saves this step's episode and its code-derived facts (signed; a failure prints one dim line).
        mem.record({ job: runId, step: e.step, at: new Date().toISOString(), events: eventsOf[e.step] ?? [], verdicts: e.verdicts, tokens: tokOf[e.step] ?? null, slots: host.slots ?? {} });
      } else if (e.type === 'verify') {
        emit(['', s.bold('  the plan says done: reading every check again over what code observed now'), ...e.verdicts.map((v) => proofLine(v, s))]);
        trace({ type: 'verify', verdicts: e.verdicts.map((v) => ({ check: v.check, proven: v.proven })) });
      }
    },
  };
  let stop;
  try {
    if (ownJob) await exec0.open();
    stop = await runner.run(hooks);
  } finally { if (ownJob) await exec0.close(); await mem.done(); }
  const st = runner.state();
  writeJson(join(dir, 'ledger.json'), st);
  const tokLine = tokensLine(tokTotal, tokUnreported);
  trace({ type: 'stop', kind: stop.kind, step: stop.step, verdict: stop.verdict, why: stop.why, calls: runner.calls, starts: runner.starts,
    tokens: { input: tokTotal.input, cachedRead: tokTotal.cachedRead, cachedWrite: tokTotal.cachedWrite, output: tokTotal.output, source: tokTotal.reported ? 'claude' : 'not_reported', reportedSteps: tokTotal.reported, unreportedSteps: tokUnreported } });
  const heading = { done: 'DONE', needs_input: 'STOPPED: NEEDS INPUT', escalate: 'STOPPED: ESCALATE', cap: 'STOPPED: CAP REACHED', denied: 'STOPPED: A STEP WAS REFUSED', stopped: 'STOPPED BY YOU', error: 'STOPPED: THE RUN DID NOT COMPLETE', blocked: 'STOPPED: CANNOT RUN HERE', could_not_run: 'STOPPED: THE TEST COULD NOT RUN HERE' }[stop.kind] ?? 'STOPPED';
  const card = runner.card(words.slice(0, 70));
  const out = ['', s.bold(heading) + s.dim('  (' + stop.verdict + ' ' + safe(stop.why) + ')'), ...stop.lines];
  if (stop.kind === 'denied' && deniedOf[stop.step] === PERSON_DENIED) out.push('  ' + stop.step + ' waits for your yes: run  scarloop steps resume ' + runId + '  in a terminal and type yes when it asks (nothing was refused by the rules)');
  else if (stop.kind === 'denied') out.push('  the rules refused a call of ' + stop.step + '; nothing was routed around them, nothing was reopened. Decide: fix the cause (or the rule), then  scarloop steps resume ' + runId + '  to try ' + stop.step + ' again.');
  if (stop.kind === 'error') out.push('  nothing was counted against the plan. Start the harness / fix the cause, then  scarloop steps resume ' + runId);
  if (stop.kind === 'could_not_run') out.push('  Fix what stopped the test from running (the lines above say what), then  scarloop steps resume ' + runId + '  runs ' + stop.step + ' again. Nothing was called red or green.');
  if (stop.kind === 'stopped' || stop.kind === 'cap' || stop.kind === 'escalate') out.push('  scarloop steps resume ' + runId + '  continues from here (the ledger is saved).');
  out.push(s.dim('  ' + runner.starts + ' step run' + (runner.starts === 1 ? '' : 's') + ', ' + runner.calls + ' call' + (runner.calls === 1 ? '' : 's') + ' on ' + model + ' · saved in ' + dir));
  if (tokLine) out.push(s.dim('  ' + tokLine));
  if (card) out.push('', ...card.split('\n'));
  emit(out);
  return { stop, runId, dir, runner };
}

/** The saved run (plan.json and ledger.json), or null. */
export function loadRun(deps, runId) {
  const dir = runDirOf(deps, runId);
  if (!/^steps-[0-9TZ-]+-[0-9a-f]{4}$/.test(runId) || !existsSync(join(dir, 'plan.json')) || !existsSync(join(dir, 'ledger.json'))) return null;
  try { return { dir, plan: readJson(join(dir, 'plan.json')), state: readJson(join(dir, 'ledger.json')) }; } catch { return null; }
}
