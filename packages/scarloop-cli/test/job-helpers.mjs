// Shared plumbing for the job tests. Tests are written BEFORE the code.
//
// THE CONTRACT THESE TESTS PIN. The doc names most seams but not every spelling; where it did not, the tests chose one,
// stated here, so the builder meets it (or changes the test AND this table in the same commit, with a reason).
//   routes (harness, over harness.sock)
//     POST /v1/jobs {spec, approvedHash}         create (C2). 200 {job: {id, ...}} (or {id}); 400 lint, 409 hash/planner/limit, 503 audit
//     GET  /v1/jobs                              {jobs: [...], health: [string, ...]}: the `job list` data (E9); also on `scarloop job list`
//     POST /v1/jobs/stop {id} | {all: true}      X1.  200 {runs: [...]}; never refused while a planner session is open
//     POST /v1/jobs/start {id} | {all: true}     X2.  refused (409) while a planner session is open
//     `ROUTES`, exported by src/harness.mjs: an array of {method, path, planner: 'safe'|'refuse', ...} (C3, M4)
//   modules (all under src/)
//     job-fold.mjs    STOP_REASONS (array), fold(journalLines, recoveredLines = []) -> {state, plan, steps:{[i]:{state, reason}}, turns, held,
//                     stop, settled, ...}, validateLine(line) throws on a stop reason outside STOP_REASONS
//     job-lint.mjs    lintSpec(spec, {projectDirOf, insideProject}) -> {ok, errors:[{code, ...}]}; LINT(plan, spec, {insideProject}) -> [{code, ...}];
//                     GUARDS
//     safe-text.mjs   safeText(string)
//     job-verify.mjs  verifyJobRun({runDir, auditFile, publicKey}) -> {ok, failures:[{check, detail}]}   (imports no BUILD, LINT or executor)
//     job-verify.mjs also exports deriveDigests({tool, args, workspaceId}) -> {executed, unwidened} (sha256 of canonical({tool, args}) with workspaceId and workspace_id added, and not) and
//                     lineKind(line) -> 'executed' | 'denied' | 'outbound' | 'other' (by state and rule id)
//     job-receipt.mjs BUILD(spec, plan, journalLines) -> receipt
//     jobs.mjs        the executor; also exports GUARDS (array). Imports neither harness.mjs nor providers.mjs.
//   lock: <home>/run/harness.lock = JSON {pid, lstart, nonce}; boot answers ALREADY_RUNNING (error code) when it is live; points lock:judged:after (a lock was judged stale, before the rename) and lock:taken:after (after the rename)
//   more points: step.admitted (inside serialized, after the queue wait, before before() runs), x1:claimed, stop:before/after
//   deps seams: deps.plannerTimeoutMs, deps.sleep(ms, signal) (the only timer), deps.jobHooks.at(point, info) (a point
//   is named <what>:before / <what>:after),
//     deps.acpAgents.claude
//   journal line (L1, one JSON object per line): {k: <kind>, ...fields of doc 4.2, t: ms, ran: ms}; kinds fired inputs turn plan begin end hold
//     recover interrupted stop settle repaired. Example: {k:'end', i:0, state:'verified', readback, lines:[...], t, ran}
//   run folder: <home>/data/jobs/<id>/runs/<slotAt, 15 digits>/{journal.jsonl, journal.recovered.jsonl, plan.json, receipt.json}
//     spec at <home>/data/jobs/<id>/spec.json; STOP files at <home>/data/jobs/<id>/STOP and <home>/data/jobs/STOP-ALL
//   point names (jobHooks.at): fire:mkdir, fire:cas, journal.<kind> for each journal line (journal.fired, journal.inputs, journal.turn,
//     journal.plan, journal.begin, journal.end, journal.settle, journal.stop, journal.recover), file.plan, file.receipt,
//     signed.<tool> for each signedChange (signed.local.job.spec, .plan, .settle, .stop, .start, signed.schedule.fire), step.invoke
//     (between before() and the tool), x1:claimed, and the sink points audit:afterIntent (the PENDING is durable, the tool has not run), audit:beforeOutcome and audit:afterOutcome (info.tool names the tool).
//     Each journal/file/signed point has:before and:after; signed.<tool> also has:pending (after the PENDING line is
//     durable, before apply). at(point, info): info = {runDir, job, slotAt, i?} for run-scoped points, {tool, state}
//     for the audit points.
//     A hook may throw to simulate a failed write at that point. world({hooks}) and world({onSleep}) set them.
import './temp-root.mjs';
import { after } from 'node:test';
import { MIN, T0, sha } from './need.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login, loadSignIn } from '../src/device-login.mjs';
import { createPublicKey } from 'node:crypto';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest } from '../src/harness-client.mjs';
import { canonical, verifyAudit } from '../src/audit.mjs';
import { fakeKeychain, makeDeps, scriptedFetch, tempHome } from './helpers.mjs';

// Whatever a failed test left running (a harness, a child process) is stopped when the file ends, so a red test never hangs the run.
const leftOpen = new Set();
after(async () => { for (const x of leftOpen) { try { await x.cleanup(); } catch { /* best effort */ } } });

export const WS = '11111111-1111-4111-8111-111111111111';
export const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
export const CHILD = fileURLToPath(new URL('./fixtures/job-child.mjs', import.meta.url));
export { canonical };
export { MIN, DAY, T0, SRC, sha, need, waitFor } from './need.mjs';
import { waitFor } from './need.mjs';

/** The one spec every test starts from. `over` replaces top-level keys; `caps` merges. */
export function baseSpec(project, over = {}) {
  const { caps, ...rest } = over;
  return {
    v: 1, name: 'daily brief', task: 'Read the notes and write one short brief.',
    schedule: { kind: 'once', when: '2026-11-16 12:00 Asia/Kolkata', zone: 'Asia/Kolkata' }, // 06:30 UTC: 30 min after T0
    project, inputs: [{ path: 'notes/a.md' }], writeScope: ['reports/'], overwrite: false,
    caps: { maxSteps: 4, maxFileChars: 32000, maxBytes: 65536, maxTurns: 3, maxTurnsPerDay: 6, maxWallMs: 10 * MIN, ...caps },
    model: 'acp:claude', ...rest,
  };
}
export const SLOT = T0 + 30 * MIN; // the slot of baseSpec's `once`
export const hashOf = (spec) => sha(canonical(spec));
/** The planner's answer: ONE JSON object {v:1, summary, steps:[{tool:'file.write', args:{path, content}}]}. */
export const planText = (steps, summary = 'write the brief') => JSON.stringify({ v: 1, summary, steps: steps.map(([path, content]) => ({ tool: 'file.write', args: { path, content } })) });
export const slotDir = (slotAt) => String(slotAt).padStart(15, '0');

/** A keychain that survives a process restart (the secret-tool protocol, in a JSON file), for the child-process tests. */
export function fileKeychain(file) {
  const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  const exec = async (_file, args, { input }) => {
    const get = (flag) => args[args.indexOf(flag) + 1];
    const items = read();
    if (args[0] === 'store') { items[get('account')] = input; writeFileSync(file, JSON.stringify(items)); return { code: 0, stdout: '' }; }
    if (args[0] === 'lookup') return items[get('account')] === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: items[get('account')] + '\n' };
    if (args[0] === 'clear') { delete items[get('account')]; writeFileSync(file, JSON.stringify(items)); return { code: 0, stdout: '' }; }
    return { code: 9, stdout: '' };
  };
  return { exec, items: { get size() { return Object.keys(read()).length; } } };
}

export const heartbeatFetch = () => scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);

/** Test-side reading of a journal. Independent of job-fold.mjs on purpose: it must work when that is not built. */
export function readLines(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const l of readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { out.push({ garbage: l }); } }
  return out;
}
export const journalOf = (runDir) => [...readLines(join(runDir, 'journal.jsonl')), ...readLines(join(runDir, 'journal.recovered.jsonl'))];
export function viewOf(runDir) {
  const j = journalOf(runDir);
  const of = (k) => j.filter((l) => l.k === k);
  const ends = {};
  for (const e of of('end')) if (!(e.i in ends)) ends[e.i] = e; // the first `end` per step wins
  return {
    lines: j, kinds: j.map((l) => l.k), fired: of('fired')[0] ?? null, turns: of('turn'), plan: of('plan')[0] ?? null, begins: of('begin'), ends,
    stop: of('stop')[0] ?? null, settle: of('settle')[0] ?? null, recovers: of('recover'), interrupted: of('interrupted'), holds: of('hold'),
    settled: of('settle').length > 0, held: Object.values(ends).some((e) => e.state === 'held') || of('hold').length > 0,
    inDoubt: of('begin').filter((b) => !(b.i in ends)).map((b) => b.i),
  };
}

/**
 * A signed-in harness on a fake clock with a scripted fake planner (the fixture standing in for `claude-agent-acp`) and a real
 * temp project. opts: {t0, planner: {reply, replySeq, args:[extra fixture args], modes}, files: {path: text}, hooks (jobHooks), deps: {...}, env}
 */
export async function world(opts = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-job-')));
  const project = join(userHome, 'proj');
  mkdirSync(join(project, 'notes'), { recursive: true });
  writeFileSync(join(project, 'notes', 'a.md'), 'Alpha note: ship the beta on Friday.\n');
  writeFileSync(join(project, 'notes', 'b.md'), 'Beta note: call the vendor.\n');
  for (const [p, text] of Object.entries(opts.files ?? {})) { mkdirSync(join(project, p, '..'), { recursive: true }); writeFileSync(join(project, p), text); }
  const scratch = mkdtempSync(join(tmpdir(), 'scarloop-jobfx-'));
  const af = { count: join(scratch, 'count'), prompt: join(scratch, 'prompts'), meta: join(scratch, 'meta.json'), env: join(scratch, 'env.json'), events: join(scratch, 'events'), pid: join(scratch, 'pid'), post: join(scratch, 'post.json') };
  let clock = opts.t0 ?? T0;
  const sleeps = [];
  let wRef = null;
  let down = false;
  const sleep = async (ms) => { sleeps.push(ms); clock += ms; if (opts.onSleep) await opts.onSleep(ms, wRef); };
  const { fetch, calls } = heartbeatFetch();
  const base = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: project, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(base));
  const pl = opts.planner ?? {};
  const agentArgs = (extra = []) => [FAKE, '--modes', pl.modes ?? 'default,plan,acceptEdits,auto', '--count-file', af.count, '--prompt-file', af.prompt, '--meta-file', af.meta,
    '--dump-env', af.env, '--events-file', af.events, '--pid-file', af.pid,
    ...(pl.replySeq !== undefined ? ['--reply-seq', pl.replySeq] : ['--reply', pl.reply ?? planText([['reports/brief.md', 'The brief.\n']])]), ...(pl.args ?? []), ...extra];
  const env = { ...process.env, ...(opts.env ?? {}) };
  for (const k of ['SARVAM_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) if (!(opts.env && k in opts.env)) delete env[k];
  const hookLog = [];
  const hooks = opts.hooks ?? { at: async (point, info) => { hookLog.push([point, info?.tool ?? null]); } };
  const deps = {
    ...makeDeps({ ...base, makeProvider: () => { throw new Error('a job called a Scarloop model (providers.mjs)'); } }),
    acpAgents: { claude: { command: process.execPath, args: agentArgs(), label: 'fake Claude' }, ...(opts.agents ?? {}) },
    env, sleep, jobHooks: hooks, ...(opts.deps ?? {}),
  };
  let h = await startHarness(deps);
  const req = (method, path, body) => harnessRequest(h.socketPath, method, path, body, 30_000);
  const beat = () => h.beatNow();
  const at = async (ms, { beat: b = true } = {}) => { clock = ms; if (b) await beat(); };
  const jobsDir = join(home, 'data', 'jobs');
  const w = {
    get h() { return h; }, home, userHome, project, scratch, af, base, req, beat, at, sleeps, hookLog, hooks, deps, fetchCalls: calls, jobsDir, agentArgs,
    now: () => clock, set: (ms) => { clock = ms; },
    cliDeps: (extra = {}) => ({ ...makeDeps(base), localZone: 'Asia/Kolkata', ...extra }),
    jobDir: (id) => join(jobsDir, id),
    runDir: (id, slotAt) => join(jobsDir, id, 'runs', slotDir(slotAt)),
    runFolders: (id) => (existsSync(join(jobsDir, id, 'runs')) ? readdirSync(join(jobsDir, id, 'runs')).sort() : []),
    chain: () => (existsSync(h.paths.audit) ? readFileSync(h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    chainOk: () => verifyAudit(readFileSync(h.paths.audit, 'utf8'), h.publicKey),
    agentCalls: () => (existsSync(af.count) ? readFileSync(af.count, 'utf8').split('\n').filter(Boolean).length : 0),
    prompts: () => readLines(af.prompt),
    events: () => readLines(af.events),
    stop: async () => { if (!down) { down = true; await h.stop(); await h.done; } },
    /** Stops this harness and boots another on the same home and the same deps (the boot recovery B1 runs). */
    async restart(extraDeps = {}) { if (!down) { down = true; await h.stop(); await h.done; } h = await startHarness({ ...deps, ...extraDeps }); down = false; return h; },
    /** Creates a job through the harness route and returns {id, spec, hash, res}. Fails with the route's answer when it is not 200. */
    async create(over = {}, { expect = 200 } = {}) {
      const spec = baseSpec(project, over);
      const hash = hashOf(spec);
      const res = await req('POST', '/v1/jobs', { spec, approvedHash: hash });
      if (expect !== null && res.status !== expect) throw new Error(`POST /v1/jobs answered ${res.status} (wanted ${expect}): ${JSON.stringify(res.body).slice(0, 300)}`);
      return { id: res.body?.job?.id ?? res.body?.id ?? null, spec, hash, res };
    },
    /** One tick of the schedule clock at `ms` (a fresh sign-in first), then waits until every run folder is settled, held or stuck. */
    async fireAt(ms) { await at(ms); return h.tickSchedules(); },
    async settled(id, slotAt = null, { until = 'settled', ms = 20_000 } = {}) {
      const dir = () => (slotAt === null ? (w.runFolders(id).length ? join(jobsDir, id, 'runs', w.runFolders(id).at(-1)) : null) : w.runDir(id, slotAt));
      return waitFor(() => { const d = dir(); if (!d) return false; const v = viewOf(d); return (v.settled || (until === 'held' && v.held) || (until === 'any' && v.lines.length > 0)) ? { dir: d, view: v } : false; },
        { ms, what: `run of ${id} to reach ${until}` });
    },
    auditText: () => readFileSync(h.paths.audit, 'utf8'),
    /** Creates a job (a `once` at SLOT by default) and ticks the clock at its slot. Returns what create returns plus {slotAt, fired}. */
    async fireJob(over = {}, { at: slot = SLOT } = {}) {
      const j = await w.create(over);
      const fired = await w.fireAt(slot);
      return { ...j, slotAt: slot, fired };
    },
    /** Waits until the fake planner has received its first prompt. */
    plannerOpen: () => waitFor(() => w.agentCalls() >= 1 && existsSync(af.pid), { what: 'the planner to receive its prompt' }),
    chainOf: (tool) => w.chain().filter((l) => l.tool === tool),
  };
  wRef = w;
  leftOpen.add({ cleanup: () => w.stop() });
  return w;
}

/** The target's bytes, or null. */
export const textOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

// ---------------------------------------------------------------- child-process harness ----
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { main } from '../src/cli.mjs';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';

/** A project, a home and a signed-in device on real files, plus a clock file the parent moves. Returns what `startChild` needs. */
export async function childWorld({ planner = {} } = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-jobc-')));
  const project = join(userHome, 'proj');
  mkdirSync(join(project, 'notes'), { recursive: true });
  writeFileSync(join(project, 'notes', 'a.md'), 'Alpha note: ship the beta on Friday.\n');
  const scratch = mkdtempSync(join(tmpdir(), 'scarloop-jobcfx-'));
  const keychainFile = join(scratch, 'keychain.json');
  const clockFile = join(scratch, 'clock');
  writeFileSync(clockFile, String(T0));
  const { fetch } = heartbeatFetch();
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps({ home, keychain: fileKeychain(keychainFile), fetch, lines: ['C'.repeat(43)], now: () => T0, cwd: project, homeDir: userHome }));
  const af = { count: join(scratch, 'count'), prompt: join(scratch, 'prompts'), hooks: join(scratch, 'hooks.log') };
  const agentArgs = ['--modes', 'default,plan,acceptEdits,auto', '--count-file', af.count, '--prompt-file', af.prompt,
    ...(planner.replySeq !== undefined ? ['--reply-seq', planner.replySeq] : ['--reply', planner.reply ?? planText([['reports/brief.md', 'The brief.\n']])]), ...(planner.args ?? [])];
  const c = {
    home, userHome, project, scratch, keychainFile, clockFile, af, agentArgs, jobsDir: join(home, 'data', 'jobs'),
    setClock: (ms) => writeFileSync(clockFile, String(ms)),
    agentCalls: () => (existsSync(af.count) ? readFileSync(af.count, 'utf8').split('\n').filter(Boolean).length : 0),
    runDir: (id, slotAt) => join(home, 'data', 'jobs', id, 'runs', slotDir(slotAt)),
    chain: () => { const f = join(home, 'data', 'audit.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; },
    target: (rel) => join(project, rel),
    privateKey: async () => (await loadSignIn(makeDeps({ home, keychain: fileKeychain(keychainFile), fetch, lines: [], now: () => T0 }))).privateKey,
    publicKey: async () => createPublicKey((await c.privateKey())),
    auditFile: join(home, 'data', 'audit.jsonl'),
    children: [],
    /** Starts a harness process. opts.kill = "point[#n][@tool]", opts.cloud = 'down'. Resolves when it has booted (or failed to). */
    async start({ kill = null, cloud = null, hookLog = false, hooks = null } = {}) {
      const env = { ...process.env, JOB_HOME: home, JOB_USERHOME: userHome, JOB_PROJECT: project, JOB_KEYCHAIN: keychainFile, JOB_CLOCK: clockFile, JOB_AGENT_ARGS: JSON.stringify(agentArgs),
        ...(kill ? { JOB_KILL: kill } : {}), ...(cloud ? { JOB_CLOUD: cloud } : {}), ...(hookLog ? { JOB_HOOK_LOG: af.hooks } : {}), ...(hooks ? { JOB_HOOKS_JSON: JSON.stringify(hooks) } : {}) };
      for (const k of Object.keys(env)) if (/^(SARVAM|ANTHROPIC|OPENAI)_/.test(k)) delete env[k];
      const child = spawn(process.execPath, [CHILD], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      const waiting = new Map();
      let boot = null;
      let bootWaiter = null;
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (l) => { let o; try { o = JSON.parse(l); } catch { return; } if (o.boot) { boot = o; bootWaiter?.(o); } else if (o.id !== undefined) { waiting.get(o.id)?.(o); waiting.delete(o.id); } });
      const exited = new Promise((r) => child.once('exit', (code, signal) => { for (const w of waiting.values()) w({ ok: false, error: 'the process ended (' + (signal ?? code) + ')' }); r({ code, signal }); }));
      const bootOk = await Promise.race([new Promise((r) => { if (boot) r(boot); else bootWaiter = r; }), exited.then(() => boot ?? { boot: 'died', stderr })]);
      let nextId = 1;
      const p = {
        child, exited, boot: bootOk, stderr: () => stderr,
        send: (cmd) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); try { child.stdin.write(JSON.stringify({ id, ...cmd }) + '\n'); } catch { resolve({ ok: false, error: 'stdin closed' }); } }),
        kill9: () => { try { child.kill('SIGKILL'); } catch { /* gone */ } return exited; },
        async stopClean() { await Promise.race([p.send({ cmd: 'stop' }), exited]); return exited; },
        req: async (method, path, body) => { const r = await p.send({ cmd: 'req', method, path, body }); return { status: r.status ?? 0, body: r.body ?? {}, error: r.error }; },
      };
      c.children.push(p);
      return p;
    },
    async cleanup() { for (const p of c.children) { try { p.child.kill('SIGKILL'); } catch { /* gone */ } } },
  };
  leftOpen.add({ cleanup: () => c.cleanup() });
  return c;
}

/** The independent write counter of doc 8.2: samples a file's (inode, mtime ns) every 2 ms in THIS process and counts the distinct states it saw. */
export function pollWrites(file) {
  const seen = [];
  const sample = () => { try { const s = statSync(file, { bigint: true }); const k = s.ino + ':' + s.mtimeNs; if (seen.at(-1) !== k) seen.push(k); } catch { if (seen.at(-1) !== 'absent') seen.push('absent'); } };
  sample();
  const t = setInterval(sample, 2);
  t.unref(); // a poller a test never stops (the crash-loop test does not call recover()) must not keep the test process alive
  return { stop: () => { clearInterval(t); sample(); return seen.filter((k) => k !== 'absent'); }, seen };
}

export const jobArgs = (c, over = {}) => {
  const spec = baseSpec(c.project, over);
  return { spec, approvedHash: hashOf(spec) };
};

/** A terminal for the CLI: input the test types into, output the CLI prints to. */
export function fakeTerminal() {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (d) => { text += d; });
  return { input, output, text: () => text, type: (s) => input.write(s) };
}
/**
 * Runs `scarloop <argv>` in-process against the world's harness. opts.tty false: no terminal at all (a pipe); opts.typed: a line typed once the
 * output holds opts.when (a string; default the code of opts.spec); the result carries everything printed to the terminal as `terminal`.
 */
export async function runCli(w, argv, { tty = true, typed = null, when = null, extra = {} } = {}) {
  const term = tty ? fakeTerminal() : null;
  const deps = w.cliDeps({ terminal: term, ...extra });
  const done = main(argv, deps);
  if (term && typed !== null) {
    waitFor(() => (when ? term.text().includes(when) : /code|type/i.test(term.text())), { ms: 20_000, every: 10, what: 'the card' }).then(() => term.type(typed + '\n')).catch(() => term.type('\n'));
  }
  const r = await done;
  return { ...r, terminal: term?.text() ?? '' };
}

/** A refusal that comes from the `job` command itself, not from an unknown command printing usage (a refusal test must not pass on a missing command). */
export function assertJobRefusal(assert, r, reason) {
  const text = r.stdout + r.stderr + (r.terminal ?? '');
  assert.doesNotMatch(text, /usage: scarloop <command>/, '`scarloop job` is not a known command yet: ' + text.slice(0, 120));
  assert.notEqual(r.code, 0, 'a refusal exits non-zero');
  if (reason) assert.match(text, reason);
}

/** jobHooks from a table {point: async (info, point) => void}. A point not in the table does nothing. */
export const hooksOf = (table) => ({ at: async (point, info) => { if (Object.hasOwn(table, point)) await table[point](info ?? {}, point); } });
/** Every raw chain line (text) after the first line for which `from` is true, for line-digest comparisons. */
export const rawChain = (w) => w.auditText().split('\n').filter(Boolean);
