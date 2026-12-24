// Nothing is connected or used before the person says yes: /acp, /model, /agent and /steps on a fake terminal with a fake
// connect object (no agent is started, no model, no network).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRepl } from '../src/repl.mjs';
import { settingsStore } from '../src/compact.mjs';
import { agentConnectedLines, saveAgent } from '../src/connect.mjs';

const MODELS = ['opus', 'claude-fable-5-2[1m]', 'sonnet', 'haiku'];
const ROWS = [{ id: 'default', name: 'Default', about: 'the usual one' }, { id: 'opus', name: 'Opus', about: 'for hard work' }, { id: 'claude-fable-5-2[1m]', name: 'Fable', about: 'long reads' }];
const ALL = ['claude', 'claude-agent-acp', 'codex', 'codex-acp'];
const DOWN = '\x1b[B';

function open({ router = null, team = null, saved = {}, found = ALL, model = 'Sarvam', settings = settingsStore(mkdtempSync(join(tmpdir(), 'qv-agent-'))) } = {}) {
  settings.save({ agentOffersSeen: ['claude', 'codex', 'opencode', 'gemini', 'antigravity'], ...saved });
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(output, { isTTY: true, columns: 120, rows: 40 });
  let text = '';
  output.on('data', (c) => { text += c; });
  const checks = [], tasks = [], plans = [], opened = [];
  const done = startRepl({
    input, output, mode: { color: false }, info: { version: 'v', workspace: 'w', model, project: '/tmp/scarloop-agent-connect' },
    runTask: async (p, onEvent, o) => { tasks.push(o?.model ?? null); return { status: 200, body: { runId: 'r', model: o?.model ?? 'sarvam-m', state: 'VERIFIED', answer: 'ok', toolCalls: [] } }; },
    audit: async () => ({ stdout: '', stderr: '' }),
    acpRun: async (plan) => { plans.push(plan); return { status: 200, body: { agent: plan.agent, model: plan.model ?? 'opus', stopReason: 'end_turn', permissions: { allowed: 0, refused: 0 }, writes: [], unasked: [] }, code: null, started: [], text: '', interrupted: false }; },
    acpAgents: async () => ({ status: 200, body: { agents: [{ name: 'claude', label: 'Claude Code', installed: true }, { name: 'codex', label: 'Codex', installed: true }] } }),
    models: async () => ({ status: 200, body: { default: 'sarvam-m', models: ['sarvam-m', 'acp:claude'], acp: { 'acp:claude': { agent: 'claude', installed: true } } } }),
    ...(router ? { router } : {}), ...(team ? { team } : {}),
    steps: { on: () => true, open: async (w) => { opened.push(w); return { ok: false, lines: ['  opened'] }; } },
    connect: {
      isAgent: (n) => ['claude', 'codex', 'opencode', 'gemini', 'antigravity'].includes(n), canBeModel: (n) => n === 'claude', agentProblem: () => null,
      checkAgent: async (name) => { checks.push(name); return { name, label: 'Claude Code', installed: true, started: true, models: MODELS, rows: ROWS, current: 'opus' }; },
      agentConnectedLines, saveAgent: (n, m, o) => saveAgent(n, m, settings, o),
    },
    settings, findCommand: (c) => (found.includes(c) ? '/fake/' + c : null), env: { SCARLOOP_PLAIN: '1' },
  });
  const wait = () => new Promise((r) => setTimeout(r, 120));
  const key = async (...ks) => { const at = text.length; for (const k of ks) { input.write(k); await wait(); } return text.slice(at); };
  return { key, type: (l) => key(l + '\r'), checks, tasks, plans, opened, settings, text: () => text, end: async () => { input.end(); await done; } };
}

test('AC-1: /acp lists the agents found here as "not connected"; choosing Claude is the yes, then its own live models with their names, Fable too', async () => {
  const s = open();
  const list = await s.type('/acp');
  assert.match(list, /connect which agent to Scarloop\?/);
  assert.match(list, /Claude Code.* not connected/);
  assert.match(list, /Codex.* not connected · whole tasks only; it cannot be Scarloop's model yet/);
  assert.match(list, /not on this computer/);
  assert.deepEqual(s.checks, [], 'looking at the list asks no agent anything');
  const how = await s.key('\r');
  assert.match(how, /as Scarloop's model +Scarloop does the work with its own tools; Claude's own tools are off/);
  assert.match(how, /the full Claude Code +it does your whole tasks itself, with its own tools/);
  assert.deepEqual(s.checks, [], 'still nothing asked');
  const models = await s.key('\r');
  assert.match(models, /its own default \(opus\)/);
  assert.match(models, /claude-fable-5-2\[1m\] +Fable · long reads/);
  const after = await s.key(DOWN, DOWN, '\r');
  assert.match(after, /connected to Claude Code · model claude-fable-5-2\[1m\]/);
  const st = s.settings.load();
  assert.deepEqual([st.agentsConnected, st.acpModel, st.defaultModel], [['claude'], 'claude-fable-5-2[1m]', 'acp:claude']);
  assert.match(await s.type('/acp'), /Claude Code.*connected · model: claude-fable-5-2\[1m\], choose it to switch/);
  await s.key('\x1b');
  await s.end();
});

test('AC-2: acp:claude from /model asks first; "not now" and Esc change nothing and ask Claude nothing; yes opens its list', async () => {
  const s = open();
  const list = await s.type('/model');
  assert.match(list, /Claude Code.*not connected: choosing it asks you first/);
  const q = await s.key(DOWN, '\r');
  assert.match(q, /connect Claude Code to Scarloop\? It is not connected yet\./);
  assert.match(await s.key(DOWN, '\r'), /Claude Code is not connected: nothing was sent to it/);
  await s.type('/model acp:claude');
  await s.key('\x1b');
  await new Promise((r) => setTimeout(r, 600)); // a lone Esc is held for a moment by the key reader
  await s.type('hello');
  assert.deepEqual([s.checks, s.settings.load().agentsConnected], [[], undefined]);
  assert.equal(s.tasks.length, 1);
  assert.doesNotMatch(JSON.stringify(s.tasks), /acp:claude/);
  await s.type('/model');
  await s.key(DOWN, '\r');
  assert.match(await s.key('\r'), /choose Claude Code's model/);
  assert.deepEqual(s.checks, ['claude']);
  await s.key(DOWN, '\r');
  await s.type('again');
  assert.match(JSON.stringify(s.tasks.at(-1)), /acp:claude/);
  assert.equal(s.settings.load().defaultModel, undefined, '/model is for this session: the default stays');
  // Said once: not asked again.
  assert.doesNotMatch(await s.type('/model acp:claude'), /not connected yet/);
  await s.end();
});

test('AC-3: Codex in /acp: said plainly that it cannot be the model; whole tasks only on a second yes', async () => {
  const s = open();
  const q = await s.type('/acp codex');
  assert.match(q, /Codex cannot be the model for Scarloop's own tasks yet/);
  assert.match(q, /let Codex take your whole tasks instead\?/);
  assert.match(await s.key(DOWN, '\r'), /nothing changed/);
  assert.equal(s.settings.load().agentsConnected, undefined);
  await s.type('/acp codex');
  assert.match(await s.key('\r'), /tasks now go to Codex/);
  await s.type('hello');
  assert.deepEqual(s.plans.map((p) => p.agent), ['codex']);
  assert.deepEqual(s.settings.load().agentsConnected, ['codex']);
  await s.end();
});

test('AC-4: /steps asks before its one turn on Claude; an agent chosen before this list existed counts as connected', async () => {
  const s = open();
  assert.match(await s.type('/steps fix the test'), /connect Claude Code to Scarloop\?/);
  await s.key(DOWN, '\r');
  assert.deepEqual(s.opened, []);
  await s.end();
  for (const saved of [{ defaultModel: 'acp:claude' }, { acpModel: 'opus' }, { agentsConnected: ['claude'] }]) {
    const o = open({ saved });
    await o.type('/steps fix the test');
    assert.deepEqual(o.opened, ['fix the test'], JSON.stringify(saved));
    await o.end();
  }
});

test('AC-5: a hand-edited agentsConnected keeps only agents Scarloop knows', () => {
  const st = settingsStore(mkdtempSync(join(tmpdir(), 'qv-agent-')));
  st.save({ agentsConnected: ['claude', 'constructor', 7, 'claude', 'rm -rf'] });
  assert.deepEqual(st.load().agentsConnected, ['claude']);
});

test('AC-6: /acp claude, the full Claude Code: whole tasks go to it, its model comes from the live list, and /details names the model and why', async () => {
  const s = open();
  await s.type('/acp claude');
  const on = await s.key(DOWN, '\r');
  assert.match(on, /tasks now go to Claude Code/);
  assert.match(on, /this is the full Claude Code, with its own tools; to use Claude as Scarloop's model instead: \/acp/);
  assert.match(on, /choose Claude Code's model/);
  assert.match(await s.key(DOWN, DOWN, DOWN, '\r'), /your tasks run on Claude Code · sonnet/);
  await s.type('hello');
  assert.match(await s.type('/details'), /Claude Code · sonnet, the agent you chose with \/agent/);
  assert.deepEqual([s.plans[0].agent, s.plans[0].model], ['claude', 'sonnet']);
  assert.equal(s.settings.load().defaultModel, undefined, 'Scarloop\'s own model is not changed');
  // Named on the line: checked against the live list.
  assert.match(await s.type('/agent claude nosuch'), /does not offer nosuch/);
  assert.match(await s.type('/agent claude claude-fable-5-2[1m]'), /your tasks run on Claude Code · claude-fable-5-2\[1m\]/);
  await s.type('again');
  assert.equal(s.plans[1].model, 'claude-fable-5-2[1m]');
  // Back to Claude as Scarloop's model: Scarloop's own agent does the work again.
  await s.type('/acp claude');
  await s.key('\x1b[A', '\r', '\r');
  await s.type('third');
  assert.equal(s.plans.length, 2);
  assert.equal(s.tasks.length, 1);
  await s.end();
});

test('AC-7: a task on Scarloop\'s own agent names its model and why that one', async () => {
  const s = open();
  assert.match(await s.type('hello'), /by sarvam-m, the default model/);
  await s.end();
});

test('AC-8: /agent auto: only connected agents are offered to the router; each task shows who got it and why, before it starts and when another takes over', async () => {
  const seen = [];
  const router = async (x) => {
    seen.push({ families: x.families, mode: x.mode, task: x.task });
    x.onPick({ size: 'small', family: 'claude', model: 'haiku', row: 's.r6', facts: { risk_cues: [] }, last: null });
    await x.acpRun({ agent: 'claude', model: 'haiku', prompt: x.task });
    x.onPick({ size: 'medium', family: 'claude', model: 'sonnet', row: 's.r6', facts: null, last: { agent: 'claude', asked: 'haiku', outcome: 'not_finished' } });
    await x.acpRun({ agent: 'claude', model: 'sonnet', prompt: x.task });
    return { code: 0, stdout: '', stderr: '', result: { lines: [] } };
  };
  const s = open({ router });
  assert.match(await s.type('/agent'), /auto +the router picks the agent and its model for each task/);
  assert.match(await s.key(DOWN, '\r'), /connect Claude Code to Scarloop\? It is not connected yet/);
  assert.match(await s.key(DOWN, '\r'), /neither is connected: \/acp connects one/);
  await s.type('/agent auto');
  assert.match(await s.key('\r'), /It can pick: Claude Code/);
  assert.equal(s.checks.length, 0);
  const out = await s.type('fix the typo in README.md');
  assert.match(out, /Claude Code · haiku  a small change in one file, so the quick model/);
  assert.match(out, /Claude Code · sonnet  Claude Code · haiku did not finish it, so a stronger model tries/);
  assert.match(out, /✓ finished, without saying anything/);
  assert.deepEqual(seen, [{ families: ['claude'], mode: 'auto', task: 'fix the typo in README.md' }], 'Codex is here but not connected, so the router never sees it');
  await s.end();
});

test('AC-9: /team: asks before the planner runs, passes only connected agents, asks each check, and runs only on a chosen yes', async () => {
  const calls = [];
  const team = async (x) => {
    calls.push({ args: x.args, families: x.families });
    if (x.args.includes('--dry')) return { code: 0, stdout: 'nothing was run (a dry run)\n', stderr: '' };
    x.print('p1: Claude Code · sonnet, because it is a medium piece\n');
    const check = await x.askTyped('check for p1 (a command; blank = none): ');
    const yes = await x.askTyped('type yes to run: ');
    return { code: 0, stdout: 'check ' + check + ' answer ' + (yes || 'none') + '\n', stderr: '' };
  };
  const s = open({ team });
  assert.match(await s.type('/team build it'), /connect Claude Code to Scarloop\?/);
  await s.key(DOWN, '\r');
  assert.deepEqual(calls, []);
  await s.type('/team --dry build it');
  assert.match(await s.key('\r'), /nothing was run/);
  assert.deepEqual(calls, [{ args: ['--dry', '--folder', '/tmp/scarloop-agent-connect', 'build it'], families: ['claude'] }]);
  assert.match(await s.type('/team build it'), /p1: Claude Code · sonnet, because it is a medium piece/);
  assert.match(await s.type('npm test'), /run the pieces now\?/);
  assert.match(await s.key('\r'), /check npm test answer none/, 'Enter alone runs nothing');
  await s.type('/team build it');
  await s.type('npm test');
  assert.match(await s.key(DOWN, '\r'), /answer yes/);
  await s.end();
});
