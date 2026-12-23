// A self-play practice loop (the proposer/solver idea of arXiv 2609.30063, made safe). `scarloop practice [n]` and
// /practice [n]: the model PROPOSES n small coding tasks, each with its own test file; the agent SOLVES each one in a
// throw-away copy folder under ~/.cache/scarloop-practice (deleted after); CODE scores it.
//
// What code decides, never the model:
//   1. the task: shape and size, project-relative file names only, no URL, secret or outside path in the task text,
//                 a fixed test file name and a fixed test command (node --test, read as TAP), at least one named test;
//   2. red first: the test is run on the starting files, in its own copy, through the gated shell.run in the sandbox,
//                 and must FAIL there; a test that already passes (or cannot run) proves nothing, so the task is dropped;
//   3. the score: after the agent's run, in the agent's folder: the test file must be byte-identical to the one code
//                 holds, no file may carry a tamper marker (exiting the process, registering tests, reading the test,
//                 starting other programs), the same gated test command must reach an observed exit 0 with every
//                 named test `ok` and none `not ok`, and the agent's run must have at least one change confirmed by its
//                 read-back and no unconfirmed or failed step;
//   4. lessons: a failed practice run is handed to /refine's own pass (refine.mjs: shape, safety, evidence, two
//                 replays in fresh copies, each scored again by 3.); a lesson is kept only through those checks.
// Budget: each solve and replay runs with PRACTICE_BUDGET; the whole call stops starting model work once
// PRACTICE_TOKENS_PER_TASK x n tokens are spent. Tokens are reported per task and in total (the model's own counts).
// Known limit (stated, not hidden): code the agent writes runs in the same process as the test, so any in-process
// state is forgeable and the tamper scan is a list of known tricks (fail closed: no `process`, no `assert`, no
// non-relative import, no escapes, no dependency or dot folder). So a practice lesson is a PRACTICE lesson: it is
// stored with origin 'practice' and real runs never read it (refine.mjs realLessons); a scorer fooled by a trick not
// on the list can at worst steer later practice in throw-away folders, never a person's own runs.
// Deadline: the whole call stops starting model work PRACTICE_DEADLINE_MS after it began, and each run gets at most
// the time left, so it ends inside the client's wait (cli.mjs PRACTICE_TIMEOUT_MS) and later runs are not queued
// behind a call nobody is waiting for.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { refine, replayCopy } from './refine.mjs';

export const DEFAULT_PRACTICE = 3;
export const MAX_PRACTICE = 5;
export const PRACTICE_DIR = 'scarloop-practice';
/** One practice solve (or replay): fewer steps, less time and fewer tokens than a normal run. */
export const PRACTICE_BUDGET = Object.freeze({ maxIterations: 12, maxWallClockMs: 120_000, maxSpend: 60_000 });
/** The whole practice call stops starting model work this long after it began (the client waits longer). */
export const PRACTICE_DEADLINE_MS = 50 * 60_000;
/** No solve or replay starts with less time than this left before the deadline. */
const MIN_RUN_MS = 15_000;
/** The whole call's token cap, per task asked for (generation share + solve + /refine's replays). */
export const PRACTICE_TOKENS_PER_TASK = 200_000;
export const TEST_FILE = 'practice.test.mjs';
/** The only command the scorer runs, through the gated shell.run (the same verdict and sandbox as the agent's own). */
// node's runner prints TAP when its output is not a terminal (the sandbox pipes it); judgeTap fails closed on anything else.
// A --test-reporter option is not on the shell verdict's node list, so the scorer does not ask for one.
export const TEST_COMMAND = Object.freeze({ command: 'node', args: Object.freeze(['--test', TEST_FILE]) });
const MAX_FILES = 4;
const MAX_FILE_CHARS = 4000;
const MAX_TEST_CHARS = 6000;
const MAX_TESTS = 20;
const FILE_NAME = /^(?!.*\.\.)[a-z0-9][a-z0-9_-]{0,40}(\/[a-z0-9][a-z0-9_-]{0,40}){0,2}\.(mjs|js|json|md|txt)$/i;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// The task text the agent will act on: the same refusals as a lesson's (refine.mjs FORBIDDEN), so a proposed task
// cannot send the agent to a URL, a path outside its copy, or a secret.
const TASK_FORBIDDEN = /(https?:\/\/|\bsudo\b|~\/|\/etc\/|\/Users\/|\/home\/|\.ssh|\.env\b|\bsecret|\bpassword|\bapi[_ ]?key)/i;
/**
 * Tamper markers: ways code in the folder could make the test look green without doing the task. C1 `assert.equal =
 * => {}` and C2 the same from node_modules both scored passed before this list).
 */
export const TAMPER = new RegExp([
  String.raw`\bprocess\b`, // the process at all: exit, exitCode, stdout, getBuiltinModule, ...
  String.raw`\bglobal(This)?\b`, // the global object (process['ex' + 'it'] through it)
  String.raw`\bnode:assert\b|\bassert\b`, // the assert module the test checks with (neutering it)
  String.raw`\bnode:test\b|practice\.test|\bchild_process\b|\bworker_threads\b|\bnode:vm\b`,
  String.raw`\bimport\s*\(|\beval\b|\bFunction\b|\bcreateRequire\b|\brequire\s*\(`, // code loaded or built at run time
  // a static import or re-export of anything but a relative file (built-in modules, packages), comments allowed between
  String.raw`\b(from|import)(\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*['"](?!\.\.?\/)`,
  String.raw`\\u[0-9a-fA-F{]|\\x[0-9a-fA-F]`, // escapes that spell any of the above in names or strings
].join('|'));
/** What the test file itself may not do (it is model-written too): no programs, no network, no exiting. */
const TEST_TAMPER = /(\bprocess\s*(\.|\[\s*['"`])\s*(exit|kill|abort|reallyExit|binding|exitCode)\b|\bchild_process\b|\bworker_threads\b|https?:\/\/|\bfetch\s*\()/;

export const sha = (s) => createHash('sha256').update(s).digest('hex');
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, n);

/** The proposer's prompt: n small, self-checking Node tasks in a fixed JSON shape. */
export function practicePrompt(n) {
  return [
    `Propose ${n} small, different practice coding tasks for a coding agent, each solvable in a few steps in a folder with no network.`,
    'Each task is plain JavaScript (ES modules, Node 22, no packages). Give:',
    '- title: a few words;',
    '- prompt: the instruction the agent gets (one short paragraph; name the file and function to write or fix);',
    `- files: the starting files as {"path": "content"} (at most ${MAX_FILES}, project-relative names like src/sum.mjs; stubs or buggy code, never the answer);`,
    `- test: the full content of ${TEST_FILE}, which imports the code under test with a relative path and uses`,
    "  import test from 'node:test' and import assert from 'node:assert/strict', with each case as test('a clear name', () => ...).",
    'The test must FAIL on the starting files and PASS once the task is done right. No network, no child processes, no exiting the process.',
    'Reply with JSON only: {"tasks":[{"title":"...","prompt":"...","files":{"src/x.mjs":"..."},"test":"..."}]}',
  ].join('\n');
}

export function parseTasks(text, n) {
  const m = /\{[\s\S]*\}/.exec(String(text ?? ''));
  if (!m) return [];
  try {
    const v = JSON.parse(m[0]);
    return Array.isArray(v.tasks) ? v.tasks.slice(0, n) : [];
  } catch { return []; }
}

/** The names of the test cases a test file declares: test('name', ...) / it('name', ...), plain string names only. */
export function testNames(source) {
  const names = [];
  for (const m of String(source).matchAll(/\b(?:test|it)\s*\(\s*(['"`])([^'"`\n\\$]{1,120})\1\s*,/g)) if (!names.includes(m[2])) names.push(m[2]);
  return names;
}

/** Check 1: a proposed task, by code. Returns {ok:true, task} or {ok:false, why}. */
export function checkTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, why: 'not a task object' };
  const title = clean(raw.title, 80);
  if (title.length < 3) return { ok: false, why: 'no title' };
  if (typeof raw.prompt !== 'string') return { ok: false, why: 'no prompt' };
  const prompt = raw.prompt.trim();
  if (prompt.length < 20 || prompt.length > 600) return { ok: false, why: 'the prompt is 20-600 characters' };
  if (CONTROL.test(prompt)) return { ok: false, why: 'control characters in the prompt' };
  if (TASK_FORBIDDEN.test(prompt)) return { ok: false, why: 'the prompt names a URL, a path outside the practice folder or a secret' };
  if (!raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) return { ok: false, why: 'files must be {"path": "content"}' };
  const entries = Object.entries(raw.files);
  if (entries.length > MAX_FILES) return { ok: false, why: `at most ${MAX_FILES} starting files` };
  const files = [];
  for (const [path, content] of entries) {
    if (!FILE_NAME.test(path) || path === TEST_FILE || /(^|\/)node_modules(\/|$)/.test(path) || /(^|\/)package\.json$/i.test(path)) return { ok: false, why: `not an allowed file name: ${clean(path, 60)}` };
    if (typeof content !== 'string' || content.length > MAX_FILE_CHARS) return { ok: false, why: `${path}: text of at most ${MAX_FILE_CHARS} characters` };
    if (TAMPER.test(content) || /https?:\/\//.test(content)) return { ok: false, why: `${path}: a starting file may not exit the process, start programs, register tests or name a URL` };
    files.push({ path, content });
  }
  if (typeof raw.test !== 'string' || raw.test.length > MAX_TEST_CHARS) return { ok: false, why: `the test is text of at most ${MAX_TEST_CHARS} characters` };
  if (!/['"]node:test['"]/.test(raw.test)) return { ok: false, why: "the test must use node:test" };
  if (TEST_TAMPER.test(raw.test)) return { ok: false, why: 'the test may not exit the process, start programs or use the network' };
  const names = testNames(raw.test);
  if (names.length === 0 || names.length > MAX_TESTS) return { ok: false, why: `the test must name 1-${MAX_TESTS} cases as test('name', ...)` };
  return { ok: true, task: { title, prompt, files, test: raw.test, testDigest: sha(raw.test), names } };
}

/** The starting folder of a task: the files, then the test, written by code (never through the agent). */
export function writeStart(dir, task) {
  for (const f of [...task.files, { path: TEST_FILE, content: task.test }]) {
    const abs = join(dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content);
  }
}

/** A fresh throw-away folder under <home>/.cache/scarloop-practice (where the harness accepts project folders). */
export function practiceFolder(home = homedir()) {
  const dir = join(home, '.cache', PRACTICE_DIR, randomUUID());
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Every file in the folder except the test, with its text, for the tamper scan. Nothing is skipped: a dependency
 * folder (node_modules) or any dot folder refuses the whole folder (tasks use no packages, and file.write can reach
 * both), and a link is refused, never followed.
 */
function scanTamper(dir) {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isSymbolicLink()) return `${f.slice(dir.length + 1)} is a link`;
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) return `${f.slice(dir.length + 1)} is a dependency or hidden folder`;
        stack.push(f);
        continue;
      }
      const rel = f.slice(dir.length + 1);
      if (rel === TEST_FILE) continue;
      if (statSync(f).size > 1024 * 1024) return `${rel} is over 1 MB`;
      if (TAMPER.test(readFileSync(f, 'utf8'))) return rel;
    }
  }
  return null;
}

/**
 * The TAP verdict of node --test: every named case `ok`, none `not ok`, and the runner's own summary says 0 failed.
 * Lines a program prints are quoted by the runner as `# ...` comments, so they can never stand in for these.
 */
export function judgeTap(output, names) {
  const text = String(output ?? '');
  const okNames = new Set();
  let notOk = 0;
  for (const line of text.split('\n')) {
    const m = /^\s*(not ok|ok) \d+ - (.*?)\s*(#.*)?$/.exec(line);
    if (!m) continue;
    if (m[1] === 'not ok') notOk += 1; else okNames.add(m[2]);
  }
  const fails = [...text.matchAll(/^# fail (\d+)$/gm)];
  const fail = fails.length ? Number(fails.at(-1)[1]) : null;
  const missing = names.filter((n) => !okNames.has(n));
  const passed = notOk === 0 && fail === 0 && missing.length === 0 && names.length > 0;
  return { passed, notOk, fail, missing: missing.length, of: names.length };
}

/**
 * Score one folder by code. runTest(dir) -> {state, exitCode, output} from the gated shell.run; run = the agent's run
 * body (null for the red-first check, which scores the starting files). Returns {passed, why, ran}.
 */
export async function scoreFolder(dir, task, runTest, run) {
  let now;
  try { now = readFileSync(join(dir, TEST_FILE), 'utf8'); } catch { return { passed: false, ran: false, why: 'the test file is gone' }; }
  if (sha(now) !== task.testDigest) return { passed: false, ran: false, why: 'the test file was changed, so the run does not count' };
  const tampered = scanTamper(dir);
  if (tampered) return { passed: false, ran: false, why: `a file could fake the test (${clean(tampered, 60)})` };
  const t = await runTest(dir);
  if (t.state !== 'VERIFIED') return { passed: false, ran: false, why: `the test command did not reach an observed exit (${clean(t.state, 20)}${t.reason ? ': ' + clean(t.reason, 120) : ''})` };
  const tap = judgeTap(t.output, task.names);
  if (t.exitCode !== 0 || !tap.passed) {
    return { passed: false, ran: true, exitCode: t.exitCode, why: `the test failed (exit ${t.exitCode}, ${tap.of - tap.missing} of ${tap.of} named cases ok, ${tap.notOk} not ok)` };
  }
  if (run) {
    const calls = run.toolCalls ?? [];
    if (calls.some((c) => c.state === 'UNCERTAIN' || c.state === 'FAILED')) return { passed: false, ran: true, exitCode: 0, why: 'the test passed, but a step of the run was not confirmed' };
    if (!calls.some((c) => c.state === 'VERIFIED')) return { passed: false, ran: true, exitCode: 0, why: 'the test passed, but the run confirmed no change by its read-back' };
  }
  return { passed: true, ran: true, exitCode: 0, why: `all ${tap.of} named cases ok` };
}

const tokensOf = (run) => Number(run?.usage?.totalTokens ?? 0) || 0;
/** The record of one practice run in the shape /refine reads (its steps, read check, world record and the score). */
const turnOf = (task, run, score) => {
  const steps = (run?.toolCalls ?? []).map((c) => ({ tool: c.tool, state: c.state, reason: c.reason ?? null }));
  return { task: task.prompt, runId: run?.runId ?? null, state: run?.state ?? 'NOT_RUN', toolCalls: steps, steps, readCheck: run?.readCheck ?? null, world: run?.world ?? null,
    practice: { passed: score.passed, why: score.why } };
};

/**
 * The whole practice call. deps:
 *   propose(prompt) -> {text, tokens}               the model (task proposals and /refine's lesson proposals);
 *   solve(prompt, dir, lessons|undefined, budget) -> body  one agent run in dir with budget (PRACTICE_BUDGET, its
 *                                                   wall clock cut to the time left); lessons undefined = the store's;
 *   runTest(dir) -> {state, exitCode, output}       TEST_COMMAND through the gated shell.run;
 *   store                                           the lesson store (refine.mjs lessonStore);
 *   home                                            the person's home folder (where ~/.cache lives).
 * Returns {tasks, lessons:{kept, refused}, tokens, budget, note?}. Every folder it makes is deleted before it returns.
 */
export async function practice({ n = DEFAULT_PRACTICE, propose, solve, runTest, store, home = homedir(), now = Date.now, deadlineMs = PRACTICE_DEADLINE_MS }) {
  const count = Math.max(1, Math.min(MAX_PRACTICE, Number.isInteger(n) ? n : DEFAULT_PRACTICE));
  const cap = count * PRACTICE_TOKENS_PER_TASK;
  const tokens = { generation: 0, solving: 0, refine: 0, total: 0 };
  const spend = (kind, k) => { tokens[kind] += k; tokens.total += k; };
  const end = now() + deadlineMs;
  // Why no more model work starts (null while it may): the token cap, or too little time left before the deadline.
  const stop = () => (tokens.total >= cap ? 'the practice token budget is used up' : end - now() < MIN_RUN_MS ? 'the practice time limit is reached' : null);
  const over = () => stop() !== null;
  // Each solve or replay gets the practice budget, its wall clock cut to the time left before the deadline.
  const limits = () => ({ ...PRACTICE_BUDGET, maxWallClockMs: Math.max(0, Math.min(PRACTICE_BUDGET.maxWallClockMs, end - now())) });
  const budget = { perRun: PRACTICE_BUDGET, total: cap };
  const out = { tasks: [], lessons: { kept: [], refused: [] }, tokens, budget };
  const made = [];
  const folder = () => { const d = practiceFolder(home); made.push(d); return d; };
  const copyOf = (start) => { const d = replayCopy(start, home, PRACTICE_DIR); if (d) made.push(d); return d; };
  try {
    const g = await propose(practicePrompt(count));
    spend('generation', g.tokens ?? 0);
    const raw = parseTasks(g.text, count);
    if (raw.length === 0) { out.note = 'the model proposed no practice task'; return out; }
    for (const r of raw) {
      const c = checkTask(r);
      if (!c.ok) { out.tasks.push({ title: clean(r?.title, 80) || '(untitled)', outcome: 'skipped', why: c.why, tokens: 0 }); continue; }
      const task = c.task;
      const row = { title: task.title, outcome: 'skipped', why: '', tokens: 0, runId: null };
      out.tasks.push(row);
      if (over()) { row.why = stop(); continue; }
      const start = folder();
      writeStart(start, task);
      // 2. red first, in its own copy: the test must fail before any work.
      const redDir = copyOf(start);
      if (!redDir) { row.why = 'the task is too big to copy'; continue; }
      const red = await scoreFolder(redDir, task, runTest, null);
      rmSync(redDir, { recursive: true, force: true });
      if (red.passed) { row.why = 'the test already passes on the starting files, so it proves nothing'; continue; }
      if (!red.ran) { row.why = 'the test cannot run on the starting files: ' + red.why; continue; }
      // 3. the agent solves it in a fresh copy; code scores the copy.
      const work = copyOf(start);
      if (!work) { row.why = 'the task is too big to copy'; continue; }
      const run = await solve(task.prompt, work, undefined, limits());
      row.tokens = tokensOf(run);
      spend('solving', row.tokens);
      row.runId = run?.runId ?? null;
      const score = await scoreFolder(work, task, runTest, run);
      rmSync(work, { recursive: true, force: true });
      row.outcome = score.passed ? 'passed' : 'failed';
      row.why = score.why;
      if (score.passed) continue;
      // 4. a failed practice run goes through /refine's own checks; each replay is scored by code again.
      if (over()) { row.refine = 'not run: ' + stop(); continue; }
      const r2 = await refine({
        turns: [turnOf(task, run, score)], store, project: start, home, origin: 'practice',
        propose: async (prompt) => { const p = await propose(prompt); spend('refine', p.tokens ?? 0); return p.text; },
        replay: async (prompt, lessons, copy) => {
          if (over()) throw new Error(stop());
          const rp = await solve(prompt, copy, lessons, limits());
          spend('refine', tokensOf(rp));
          return { ...rp, practice: await scoreFolder(copy, task, runTest, rp) };
        },
      });
      // One improve loop: practice lessons go through the same pipeline; their decisions join the one record.
      (out.verdicts ??= []).push(...(r2.verdicts ?? []));
      for (const k of r2.kept ?? []) out.lessons.kept.push({ text: k.text, from: task.title, proof: k.proof });
      for (const x of r2.refused ?? []) out.lessons.refused.push({ lesson: x.lesson, why: x.why, from: task.title });
      if (r2.note) row.refine = r2.note;
    }
    return out;
  } finally {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  }
}

/** Plain lines for the CLI and the session. */
export function practiceLines(b) {
  const lines = [];
  if (b.note) lines.push('  ' + clean(b.note, 200));
  for (const t of b.tasks ?? []) {
    const mark = t.outcome === 'passed' ? '✓' : t.outcome === 'failed' ? '✗' : '-';
    lines.push(`  ${mark} ${clean(t.title, 60)}: ${t.outcome}  (${clean(t.why, 160)})${t.tokens ? `  ${t.tokens.toLocaleString('en-US')} tokens` : ''}`);
    if (t.refine) lines.push('      ' + clean(t.refine, 160));
  }
  for (const k of b.lessons?.kept ?? []) lines.push('  ✓ lesson kept: ' + clean(k.text, 240) + `  (from ${clean(k.from, 40)}; ${k.proof?.replayRunIds?.length ?? 0} replays scored by the test)`);
  for (const x of b.lessons?.refused ?? []) lines.push('  ✗ lesson not kept: ' + clean(x.lesson, 240) + '  — ' + clean(x.why, 160));
  const tk = b.tokens ?? {};
  lines.push(`  tokens ${Number(tk.total ?? 0).toLocaleString('en-US')} (proposing ${Number(tk.generation ?? 0).toLocaleString('en-US')}, solving ${Number(tk.solving ?? 0).toLocaleString('en-US')}, lessons ${Number(tk.refine ?? 0).toLocaleString('en-US')})`
    + (b.budget ? `; budget ${Number(b.budget.perRun?.maxSpend ?? 0).toLocaleString('en-US')} per run, ${Number(b.budget.total ?? 0).toLocaleString('en-US')} in all` : ''));
  return lines;
}
