// `acp-command.mjs` `defaultAsk` closed its readline BEFORE answering, so on a real terminal every typed `y` read as
// no (found 2026-11-16, fixed on the homepage branch by 9045f91fc, NOT on this branch). `job create` types a code
// through the same kind of read, so the terminal answer is tested here with a real stream, through the real
// `acpCommand`, with the harness stubbed (nothing is run, no model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { acpCommand } from '../src/acp-command.mjs';
import { waitFor } from './need.mjs';

const EXIT = { OK: 0, USAGE: 2, NOT_RUNNING: 3, RUN_NOT_VERIFIED: 4 };

/** Runs `acp run fake "task"` with one outside-agent question; `type` is what the person types at the terminal. Resolves with the allow flag the CLI sent back. */
async function askedOnce({ type, terminal = true }) {
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-ask-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (d) => { shown += d; });
  const answers = [];
  let answered;
  const gotAnswer = new Promise((r) => { answered = r; });
  const harnessRequest = async (_socket, _method, path, body) => { if (path === '/v1/agent-runs/answer') { answers.push(body); answered(); } return { status: 200, body: {} }; };
  const harnessStream = async (_socket, _path, _body, onEvent) => {
    onEvent({ type: 'run', cancelToken: 'tok' });
    onEvent({ type: 'ask', id: 'ask-1', summary: 'edit a.txt' });
    await gotAnswer;
    return { status: 200, body: { stopReason: 'end_turn', agent: 'fake', permissions: { allowed: 0, refused: 0 }, restorePoint: { files: [] } } };
  };
  const deps = { cwd: proj, homeDir: userHome, terminal: terminal ? { input, output } : null, print: () => {}, onInterrupt: () => () => {} };
  const done = acpCommand(['run', 'fake', 'edit a.txt'], deps, { socket: 'unused', harnessRequest, harnessStream, exit: EXIT });
  if (terminal) {
    await waitFor(() => /allow/i.test(shown), { ms: 5000, what: 'the question on the terminal' });
    if (type !== null) input.write(type);
    else input.end();
  }
  await done;
  return { allow: answers[0]?.allow, shown };
}

test('E10 ask: a typed `y` on a real terminal is YES (closing the reader before answering made every y a no)', async () => {
  const r = await askedOnce({ type: 'y\n' });
  assert.equal(r.allow, true, 'the terminal answer y must be sent as allow:true');
});

test('E10 ask: `yes`, `Y` and `  y  ` are yes; `n`, `no`, an empty line, anything else, no terminal and a closed input are no', async () => {
  for (const [typed, want] of [['yes\n', true], ['Y\n', true], ['  y  \n', true], ['n\n', false], ['no\n', false], ['\n', false], ['maybe\n', false], ['yy\n', false]]) {
    const r = await askedOnce({ type: typed });
    assert.equal(r.allow, want, JSON.stringify(typed));
  }
  // and an unanswered question never allows anything: no terminal at all, or an input that ends before an answer
  assert.equal((await askedOnce({ terminal: false })).allow, false);
  assert.equal((await askedOnce({ type: null })).allow, false);
});
