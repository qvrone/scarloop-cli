// A real run for the pseudo-terminal captures (test/live-tui-pty.test.mjs): the real CLI entry (main) against the real
// harness, in a temporary home and project, with a scripted model that answers slowly (no real model is called, nothing
// leaves this computer). Usage: node test/fixtures/tui-demo.mjs repl | run
//   repl  the interactive session on this terminal (type a task; the script below answers it)
//   run   `scarloop run "<task>"` with this terminal as both output streams
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../../src/device-login.mjs';
import { startHarness } from '../../src/harness.mjs';
import { main } from '../../src/cli.mjs';
import { prettyMode } from '../../src/ui.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from '../helpers.mjs';

const kind = process.argv[2] === 'run' ? 'run' : 'repl';
// Only this computer's basic tools on the path: the session then offers no outside agent, so the capture is the same
// on every computer.
process.env.PATH = '/usr/bin:/bin';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const reply = (calls, text = null) => ({ content: text, toolCalls: calls.map(([name, args], n) => ({ id: 'c' + n + '-' + name + '-' + Math.random().toString(36).slice(2, 8), name, args })),
  wantsTools: calls.length > 0, finishReason: calls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 900, completionTokens: 120, totalTokens: 1020 }, model: 'scripted' });
const plan = (...st) => ['plan.update', { steps: ['write the greeting module', 'write its test', 'read the old notes'].map((content, i) => ({ content, status: st[i] })) }];
const GREET = ['// A greeting for one person.', 'export function greet(name) {', "  if (typeof name !== 'string' || name === '') {", "    throw new TypeError('name must be text');", '  }',
  "  const clean = name.trim();", "  if (clean === '') throw new TypeError('name must be text');", '  return `Hello, ${clean}.`;', '}', '', 'export const GREETING_VERSION = 1;', ''].join('\n');
const TEST = ["import test from 'node:test';", "import assert from 'node:assert/strict';", "import { greet } from '../src/greet.js';", '', "test('greets by name', () => {", "  assert.equal(greet('Asha'), 'Hello, Asha.');", '});', ''].join('\n');
// One reply per model round. The last step of the plan is left unfinished on purpose, and one read fails: the view has
// to say both as they are.
const SCRIPT = [
  reply([plan('in_progress', 'pending', 'pending')]),
  reply([['file.write', { path: 'src/greet.js', content: GREET }]]),
  reply([plan('completed', 'in_progress', 'pending'), ['file.write', { path: 'test/greet.test.js', content: TEST }]]),
  reply([plan('completed', 'completed', 'in_progress'), ['file.read', { path: 'docs/old-notes.md' }]]),
  reply([], 'I wrote src/greet.js and test/greet.test.js. I could not read docs/old-notes.md: it does not exist.'),
];

const home = tempHome();
const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
const project = join(userHome, 'greeter');
mkdirSync(project);
const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => Date.now(), cwd: project, homeDir: userHome, sandboxBinary: null };
await login({ api: 'https://api.example.test', workspace: '11111111-1111-4111-8111-111111111111' }, makeDeps(opts));
let round = 0;
const provider = { name: 'scripted', async chat() { await wait(2000); const r = SCRIPT[Math.min(round, SCRIPT.length - 1)]; round += 1; return r; } };
const h = await startHarness(makeDeps({ ...opts, makeProvider: () => provider }));
const base = makeDeps(opts);
let code = 0;
try {
  if (kind === 'run') {
    const deps = { ...base, env: process.env, version: '0.2.0', pretty: prettyMode(process.env, Boolean(process.stdout.isTTY)), print: (t) => process.stderr.write(t),
      stderrTTY: process.stderr.isTTY ? { columns: () => process.stderr.columns || 80, rows: () => process.stderr.rows || 24 } : null };
    const r = await main(['run', 'add a greeting module with a test'], deps);
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    code = r.code;
  } else {
    const deps = { ...base, env: process.env, version: '0.2.0', pretty: prettyMode(process.env, true), terminal: { input: process.stdin, output: process.stdout } };
    await main([], deps);
  }
} finally {
  await h.stop();
}
process.stdout.write('', () => process.exit(code));
