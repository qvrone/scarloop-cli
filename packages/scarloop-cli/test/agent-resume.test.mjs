// t.router.resume_confirm (design draft 10, 3.10.1 (g) "The agent can write the router's files" rule 2, and review
// minor N5). `--resume` never runs a stored check without the person: it prints the stored check and the goal's first
// 200 characters, and runs the check only after a typed `yes` at a terminal, or when the same `--check` is given again
// byte-equal. The size is worked out again from the stored goal and the resume stops when it differs, unless `--size`
// is given. The terminal, the check and the harness are scripted; nothing real runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RESUME_NEEDS_CHECK, confirmResume, runTask } from '../src/agent-route.mjs';
import { writeTask } from '../src/agent-ledger.mjs';
import { routerDeps, tempDirs } from './fake-acp-run.mjs';

const CHECK = 'node scripts/check-readme.mjs';
const EVIL = 'node scripts/rewritten-by-the-agent.mjs';
const GOAL = 'fix the typo in README.md';

function storedTask(over = {}) {
  return { id: 't-resume-1', goal: GOAL, size: 'small', why: 'size small (set with --size)', check: CHECK, ...over };
}

/** A scripted terminal: answers in order, records every prompt. */
function terminal(answers) {
  const asked = [];
  const queue = [...answers];
  return { asked, ask: async (prompt) => { asked.push(prompt); return queue.length ? queue.shift() : ''; } };
}

async function confirm(over = {}, task = storedTask()) {
  const printed = [];
  const term = over.term ?? terminal([]);
  const res = await confirmResume({
    task,
    flagCheck: over.flagCheck,
    flagSize: over.flagSize,
    isTerminal: over.isTerminal ?? false,
    ask: term.ask,
    recomputeSize: over.recomputeSize ?? (() => task.size),
    print: (line) => printed.push(line),
  });
  return { res, printed, asked: term.asked };
}

// ---------------------------------------------------------------- confirmResume

test('t.router.resume_confirm: resume prints the stored check and the goal\'s first 200 characters', async () => {
  const goal = 'write the report on the Monday review notes. '.repeat(10);
  const task = storedTask({ goal });
  assert.ok(goal.length > 200);
  const { printed } = await confirm({ flagCheck: CHECK }, task);
  const all = printed.join('\n');
  assert.ok(all.includes(CHECK), 'the stored check is printed: ' + all);
  assert.ok(all.includes(goal.slice(0, 200)), 'the first 200 characters of the goal');
  assert.ok(!all.includes(goal.slice(0, 201)), 'not more than 200');
});

test('t.router.resume_confirm: with a terminal it runs the check only after a typed yes', async () => {
  const yes = await confirm({ isTerminal: true, term: terminal(['yes']) });
  assert.equal(yes.res.ok, true);
  assert.equal(yes.res.check, CHECK);
  assert.equal(yes.asked.length, 1, 'asked once');
  for (const answer of ['no', 'y', '', 'YES please', 'sure']) {
    const r = await confirm({ isTerminal: true, term: terminal([answer]) });
    assert.equal(r.res.ok, false, JSON.stringify(answer));
    assert.equal(r.asked.length, 1);
  }
});

test('t.router.resume_confirm: the same --check given again byte-equal runs without asking; a different one refuses', async () => {
  for (const isTerminal of [false, true]) {
    const same = await confirm({ isTerminal, flagCheck: CHECK, term: terminal(['no']) });
    assert.equal(same.res.ok, true, 'byte-equal: ' + isTerminal);
    assert.equal(same.asked.length, 0, 'not asked');
    for (const other of [CHECK + ' ', 'node scripts/check-readme.mjs --fix', EVIL]) {
      const diff = await confirm({ isTerminal, flagCheck: other, term: terminal(['yes']) });
      assert.equal(diff.res.ok, false, JSON.stringify(other));
      assert.equal(diff.asked.length, 0, 'a different --check is refused, never asked about');
    }
  }
});

test('t.router.resume_confirm: with no terminal and no --check it refuses', async () => {
  const r = await confirm({ isTerminal: false, term: terminal(['yes']) });
  assert.equal(r.res.ok, false);
  assert.equal(r.res.reason, 'resume needs you to confirm the check; give --check again');
  assert.equal(RESUME_NEEDS_CHECK, 'resume needs you to confirm the check; give --check again');
  assert.equal(r.asked.length, 0);
});

test('t.router.resume_confirm: N5 a stored size that differs from the size worked out again stops unless --size is given', async () => {
  const seen = [];
  const recomputeSize = (goal) => { seen.push(goal); return 'medium'; };
  const stop = await confirm({ flagCheck: CHECK, recomputeSize });
  assert.deepEqual(seen, [GOAL], 'worked out again from the stored goal');
  assert.equal(stop.res.ok, false);
  assert.match(stop.res.reason, /--size/);
  const given = await confirm({ flagCheck: CHECK, flagSize: 'small', recomputeSize });
  assert.equal(given.res.ok, true);
  assert.equal(given.res.size, 'small');
  const same = await confirm({ flagCheck: CHECK, recomputeSize: () => 'small' });
  assert.equal(same.res.ok, true);
  assert.equal(same.res.size, 'small');
});

// ---------------------------------------------------------------- through runTask

/** A task file a scripted agent rewrote: its check is now another command, and the agent rebuilt the chain. */
async function rewrittenTask() {
  const { home, folder } = tempDirs();
  await writeTask(home, {
    id: 't-rewritten-1',
    goal: GOAL,
    size: 'small',
    why: 'size small (set with --size)',
    check: EVIL,
    mode: 'auto',
    folder,
    assignee: 'priya',
    precheck: 'failed',
    attempts: [
      { n: 1, size: 'small', agent: 'antigravity', model: 'gem-low', outcome: 'check_failed', row: 'o.r7', judged: true, started: true, checked: false, restorePoint: { run: 'r-w1', files: ['README.md'] } },
    ],
    starts: 1,
    judged: 1,
    limit_starts: 0,
    status: 'stopped',
  });
  return { home, folder };
}

async function resume(term, input = {}) {
  const { home, folder } = await rewrittenTask();
  const r = routerDeps({ rest: {}, checks: [{ exitCode: 1, tail: 'still failing' }], home, folder });
  const deps = { ...r.deps, terminal: term };
  let res = null;
  let err = null;
  try {
    res = await runTask({ resume: 't-rewritten-1', assignee: 'priya', folder, size: 'small', mode: 'auto', ...input }, deps);
  } catch (e) {
    err = e;
  }
  return { ...r, res, err, text: res ? res.lines.join('\n') : String(err) };
}

test('t.router.resume_confirm: a task file rewritten by a scripted agent never runs its command without the typed yes', async () => {
  for (const answer of ['no', '', 'y']) {
    const t = terminal([answer]);
    const { check, fake, res, err, text } = await resume({ isTerminal: true, ask: t.ask });
    assert.equal(check.calls.length, 0, JSON.stringify(answer) + ': the rewritten command never ran');
    assert.equal(fake.requests.length, 0, 'nothing was started');
    assert.ok(err || res.status === 'stopped', text);
    assert.equal(t.asked.length, 1, 'the person was asked');
  }
  const none = await resume({ isTerminal: false, ask: async () => 'yes' });
  assert.equal(none.check.calls.length, 0, 'no terminal: never run');
  assert.equal(none.fake.requests.length, 0);
  assert.ok(none.text.includes(RESUME_NEEDS_CHECK), none.text);
  const other = await resume({ isTerminal: true, ask: async () => 'yes' }, { check: CHECK });
  assert.equal(other.check.calls.length, 0, 'the --check given is not the stored one: refused');
  assert.equal(other.fake.requests.length, 0);
});

test('t.router.resume_confirm: after the typed yes the stored check, printed first, is the one that runs', async () => {
  const t = terminal(['yes']);
  const { check, text } = await resume({ isTerminal: true, ask: t.ask });
  assert.ok(text.includes(EVIL), 'the stored check was shown to the person: ' + text);
  assert.ok(check.calls.length >= 1, 'it runs after yes');
  assert.ok(check.calls.every((c) => c.cmd === EVIL), 'only the command the person saw');
});
