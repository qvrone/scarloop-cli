// The first-run question ("found on this computer: Claude Code, Codex. Connect one to Scarloop?") and the default agent for
// new sessions (src/repl.mjs, src/acp-client.mjs agentReadiness, src/compact.mjs settingsStore). No model, no network:
// a fake findCommand (the terminal's PATH), a temp settings file, and a fake terminal (output.isTTY, so the input box
// is used).
//
// Sabotages (each turns its row red):
//   OF2  drop the agentOffersSeen check in maybeOffer        → the second start asks again.
//   OF3  run detection before the box guard in maybeOffer    → findCommand is called on a pipe.
//   OF4  drop the `!settings` guard                           → an offer with no settings (positive control asks).
//   OF5  treat 'absent' as offerable                          → an offer with nothing installed (positive control asks).
//   OF8  skip the readiness check in applyDefaultAgent        → a needs_adapter default sends the task to the outside agent.
//   OF12 drop `yields` (or its arming time)                   → typed words are swallowed; an early Enter connects.
//   OF14 apply the default without the turns check            → a resumed session with turns goes to Claude.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRepl } from '../src/repl.mjs';
import { saveAgent } from '../src/connect.mjs';
import { settingsStore } from '../src/compact.mjs';
import { agentReadiness } from '../src/acp-client.mjs';

const PROJECT = '/tmp/scarloop-agent-offer-project';
// The list is drawn again at every key, so "asked" is 'the question is on the screen', never a count.
const QUESTION = /found on this computer: Claude Code\. Connect one to Scarloop\?/;
const asked = (s) => QUESTION.test(s.text());
const RESULT = { status: 200, body: { runId: 'r', state: 'VERIFIED', writable: true, answer: 'ok', error: null,
  runOutcome: { state: 'verified', effects: 0, verified: 0, unverified: 0, notDone: 0 }, readCheck: null, toolCalls: [] } };
const ACP_OK = { status: 200, body: { agent: 'claude', stopReason: 'end_turn', permissions: { allowed: 0, refused: 0 }, writes: [], unasked: [], restorePoint: null }, code: null, started: [], text: '', interrupted: false };
const AGENTS = { status: 200, body: { agents: [{ name: 'claude', label: 'Claude Code', installed: true }, { name: 'codex', label: 'Codex', installed: true }] } };

const CLAUDE_READY = ['claude', 'claude-agent-acp'];
const CODEX_READY = ['codex', 'codex-acp'];

/** A fake PATH: the commands in `installed` are found; every lookup is counted. */
function finder(installed = []) {
  const calls = [];
  const find = (cmd) => { calls.push(cmd); return installed.includes(cmd) ? '/fake/bin/' + cmd : null; };
  return { find, calls };
}
const tempSettings = () => settingsStore(mkdtempSync(join(tmpdir(), 'qv-offer-')));
const rawOf = (st) => (existsSync(st.file) ? readFileSync(st.file, 'utf8') : null);

/** A fake saved session: its turns, and a meta whose agent is what was last written (setMeta calls are kept). */
function fakeSession({ turns = [], agent = null } = {}) {
  const writes = [];
  let cur = agent;
  return {
    id: null, turns, writes,
    meta: () => ({ parent: null, compactedThrough: 0, compactions: [], agent: cur }),
    setMeta: (m) => { writes.push(m); cur = m.agent ?? null; return true; },
    save: () => {}, goal: () => null,
  };
}

/** An input stream that, once the box listens, delivers a paste before the box is first drawn (text typed before the offer). */
class EarlyPaste extends PassThrough {
  constructor(text) { super(); this.early = text; }
  resume() {
    if (this.early !== null && this.listenerCount('keypress') > 0) {
      const t = this.early;
      this.early = null;
      this.emit('keypress', undefined, { name: 'paste-start' });
      for (const ch of t) this.emit('keypress', ch, { name: ch });
      this.emit('keypress', undefined, { name: 'paste-end' });
    }
    return super.resume();
  }
}

/** startRepl on a fake terminal (tty: true → the input box) or a pipe (tty: false), the way agent-switch.test.mjs drives it. */
function repl({ tty = true, settings = null, find = finder().find, session = null, reattach = null, input = new PassThrough(), acpAgents = async () => AGENTS } = {}) {
  // The connect object of a session (connect.mjs): what the agent's own sign-in offers, with no agent started.
  const checks = [];
  const connect = {
    isAgent: (n) => ['claude', 'codex'].includes(n), canBeModel: (n) => n === 'claude', agentProblem: () => null,
    checkAgent: async (name) => { checks.push(name); return { name, label: 'Claude Code', installed: true, started: true, models: ['opus', 'haiku'], rows: [{ id: 'opus', name: 'Opus', about: '' }], current: 'opus' }; },
    agentConnectedLines: () => ['connected to Claude Code'],
    saveAgent: (name, m, o) => saveAgent(name, m, settings, o),
  };
  const output = new PassThrough();
  if (tty) { output.isTTY = true; output.columns = 100; }
  let text = '';
  output.on('data', (c) => { text += c; });
  const prompts = [];
  const plans = [];
  const done = startRepl({
    input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam', project: PROJECT },
    runTask: async (p) => { prompts.push(p); return RESULT; },
    audit: async () => ({ stdout: '', stderr: '' }),
    acpRun: async (plan) => { plans.push(plan); return ACP_OK; },
    acpAgents, session, settings, reattach, connect, findCommand: find, env: { SCARLOOP_PLAIN: '1' },
  });
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const key = async (k) => { input.write(k); await settle(); };
  const type = async (line) => { input.write(line + (tty ? '\r' : '\n')); await settle(); };
  return { type, key, checks, settle, end: async () => { input.end(); await done; }, text: () => text, prompts, plans };
}

test('OF1: ready + unseen + box + empty session → asked before anything is sent; Enter on Claude is the yes: its models are listed, and the choice is kept', async () => {
  const st = tempSettings();
  const s = repl({ settings: st, find: finder(CLAUDE_READY).find, session: fakeSession() });
  await s.settle();
  assert.equal(asked(s), true);
  assert.deepEqual(s.checks, [], 'nothing asked of Claude before the yes');
  assert.equal(rawOf(st), null, 'nothing saved before the yes');
  await s.key('\r');
  assert.match(s.text(), /\/acp claude/, 'the choice is shown as the command it is');
  assert.match(s.text(), /how should Claude Code work here\?/);
  await s.key('\r');
  assert.deepEqual(s.checks, ['claude']);
  assert.match(s.text(), /choose Claude Code's model/);
  await s.key('\x1b[B');
  await s.key('\r');
  await s.end();
  const file = JSON.parse(readFileSync(st.file, 'utf8'));
  assert.deepEqual(file.agentsConnected, ['claude']);
  assert.deepEqual(file.agentOffersSeen, ['claude']);
  assert.equal(file.defaultModel, 'acp:claude');
  assert.equal(file.acpModel, 'opus');
  assert.equal(s.prompts.length + s.plans.length, 0, 'the answer is not a task');
});

test('OF2: "not now" → nothing connected, only agentOffersSeen is saved; a second start does not ask', async () => {
  const st = tempSettings();
  const sess = fakeSession();
  const s = repl({ settings: st, find: finder(CLAUDE_READY).find, session: sess });
  await s.settle();
  await s.key('\x1b[B');
  await s.key('\r');
  await s.end();
  assert.match(s.text(), /nothing was connected: \/acp shows them any time/);
  const file = JSON.parse(readFileSync(st.file, 'utf8'));
  assert.deepEqual(file.agentOffersSeen, ['claude']);
  assert.equal(file.defaultAgent, undefined);
  assert.equal(file.agentsConnected, undefined);
  assert.deepEqual(s.checks, []);
  assert.equal(sess.writes.length, 0, 'no meta written');
  const again = repl({ settings: st, find: finder(CLAUDE_READY).find, session: fakeSession() });
  await again.settle();
  await again.end();
  assert.equal(asked(again), false);
});

test('OF3: no box (a pipe) → findCommand is never called and the settings file is unchanged', async () => {
  const st = tempSettings();
  const f = finder(CLAUDE_READY);
  const s = repl({ tty: false, settings: st, find: f.find, session: fakeSession() });
  await s.type('/status');
  await s.end();
  assert.deepEqual(f.calls, []);
  assert.equal(rawOf(st), null);
  assert.equal(asked(s), false);
});

test('OF4: positive control asks; the same start with no settings → no offer', async () => {
  const ok = repl({ settings: tempSettings(), find: finder(CLAUDE_READY).find, session: fakeSession() });
  await ok.settle();
  await ok.end();
  assert.equal(asked(ok), true, 'positive control');
  const f = finder(CLAUDE_READY);
  const none = repl({ settings: null, find: f.find, session: fakeSession() });
  await none.settle();
  await none.end();
  assert.equal(asked(none), false);
  assert.deepEqual(f.calls, [], 'no settings: the guard returns before detection');
});

test('OF5: positive control asks; nothing installed → no offer', async () => {
  const ok = repl({ settings: tempSettings(), find: finder(CLAUDE_READY).find, session: fakeSession() });
  await ok.settle();
  await ok.end();
  assert.equal(asked(ok), true, 'positive control');
  const st = tempSettings();
  const none = repl({ settings: st, find: finder([]).find, session: fakeSession() });
  await none.settle();
  await none.end();
  assert.doesNotMatch(none.text(), /is installed/);
  assert.doesNotMatch(none.text(), /Connect one to Scarloop/);
  assert.equal(rawOf(st), null);
});

test('OF6: the session meta already names scarloop (an explicit choice) → no offer', async () => {
  const f = finder(CLAUDE_READY);
  const st = tempSettings();
  const s = repl({ settings: st, find: f.find, session: fakeSession({ agent: 'scarloop' }) });
  await s.settle();
  await s.end();
  assert.equal(asked(s), false);
  assert.deepEqual(f.calls, []);
  assert.equal(rawOf(st), null);
});

test('OF7: claude seen, codex newly ready → only codex is asked about, said to take whole tasks only, and choosing it is /agent codex; default claude → no question', async () => {
  const st = tempSettings();
  assert.equal(st.save({ agentOffersSeen: ['claude'], defaultAgent: 'scarloop' }), true);
  const s = repl({ settings: st, find: finder([...CLAUDE_READY, ...CODEX_READY]).find, session: fakeSession() });
  await s.settle();
  assert.match(s.text(), /found on this computer: Codex\. Connect one to Scarloop\?/);
  assert.match(s.text(), /takes whole tasks only/);
  await s.key('\r');
  await s.end();
  assert.match(s.text(), /tasks now go to Codex/);
  const file = JSON.parse(readFileSync(st.file, 'utf8'));
  assert.deepEqual([file.defaultAgent, file.agentsConnected], ['codex', ['codex']]);
  const st2 = tempSettings();
  assert.equal(st2.save({ agentOffersSeen: ['claude'], defaultAgent: 'claude' }), true);
  const before = rawOf(st2);
  const none = repl({ settings: st2, find: finder([...CLAUDE_READY, ...CODEX_READY]).find, session: fakeSession() });
  await none.settle();
  await none.end();
  assert.doesNotMatch(none.text(), /found on this computer/);
  assert.equal(rawOf(st2), before);
});

test('OF7b: both found → one list with both; Claude already connected as the model → only codex', async () => {
  const s = repl({ settings: tempSettings(), find: finder([...CLAUDE_READY, ...CODEX_READY]).find, session: fakeSession() });
  await s.settle();
  await s.end();
  assert.match(s.text(), /found on this computer: Claude Code, Codex\. Connect one/);
  const st = tempSettings();
  assert.equal(st.save({ defaultModel: 'acp:claude' }), true);
  const c = repl({ settings: st, find: finder([...CLAUDE_READY, ...CODEX_READY]).find, session: fakeSession() });
  await c.settle();
  await c.end();
  assert.match(c.text(), /found on this computer: Codex\. Connect one/);
});

test('OF8: an empty session starts with a ready defaultAgent, written to the meta at the first task (none before); needs_adapter or unknown → scarloop', async () => {
  const st = tempSettings();
  assert.equal(st.save({ defaultAgent: 'claude' }), true);
  const sess = fakeSession();
  const s = repl({ tty: false, settings: st, find: finder(CLAUDE_READY).find, session: sess });
  await s.type('/status');
  assert.equal(sess.writes.length, 0, 'no meta before the first task');
  await s.type('fix the test');
  await s.end();
  assert.equal(s.plans.length, 1, 'the task went to the default agent');
  assert.equal(s.plans[0].agent, 'claude');
  assert.equal(s.prompts.length, 0);
  assert.equal(sess.writes.length, 1);
  assert.equal(sess.writes[0].agent, 'claude');
  // needs_adapter: the app only, no adapter → scarloop, nothing written.
  const sess2 = fakeSession();
  const na = repl({ tty: false, settings: st, find: finder(['claude']).find, session: sess2 });
  await na.type('fix the test');
  await na.end();
  assert.equal(na.plans.length, 0);
  assert.equal(na.prompts.length, 1);
  assert.equal(sess2.writes.length, 0);
  // An unknown default (dropped by load) → scarloop.
  const st3 = tempSettings();
  writeFileSync(st3.file, JSON.stringify({ defaultAgent: 'nosuch' }) + '\n');
  const sess3 = fakeSession();
  const un = repl({ tty: false, settings: st3, find: finder(CLAUDE_READY).find, session: sess3 });
  await un.type('fix the test');
  await un.end();
  assert.equal(un.plans.length, 0);
  assert.equal(un.prompts.length, 1);
  assert.equal(sess3.writes.length, 0);
});

test('OF9: /agent codex saves defaultAgent codex and marks it seen; with null settings it does not crash', async () => {
  const st = tempSettings();
  const s = repl({ tty: false, settings: st, session: fakeSession() });
  await s.type('/agent codex');
  await s.end();
  assert.match(s.text(), /tasks now go to Codex/);
  const file = JSON.parse(readFileSync(st.file, 'utf8'));
  assert.equal(file.defaultAgent, 'codex');
  assert.deepEqual(file.agentOffersSeen, ['codex']);
  // /agent scarloop saves the default too, but scarloop is not an offer.
  const q = repl({ tty: false, settings: st, session: fakeSession() });
  await q.type('/agent scarloop');
  await q.end();
  const back = JSON.parse(readFileSync(st.file, 'utf8'));
  assert.equal(back.defaultAgent, 'scarloop');
  assert.deepEqual(back.agentOffersSeen, ['codex']);
  const none = repl({ tty: false, settings: null, session: fakeSession() });
  await none.type('/agent codex');
  await none.type('/status');
  await none.end();
  assert.match(none.text(), /tasks now go to Codex/);
  assert.doesNotMatch(none.text(), /could not be saved; it holds/);
});

test('OF10: a hand-edited file with bad defaultAgent values and bad agentOffersSeen members loads them as absent; the next save rewrites them away', () => {
  for (const bad of ['rm -rf', 'constructor', '__proto__', 'auto']) {
    const st = tempSettings();
    writeFileSync(st.file, JSON.stringify({ compactAt: 50, defaultAgent: bad, agentOffersSeen: ['x', 3, 'constructor'] }) + '\n');
    const before = JSON.parse(readFileSync(st.file, 'utf8'));
    assert.equal(before.defaultAgent, bad, 'the raw file holds it');
    assert.deepEqual(before.agentOffersSeen, ['x', 3, 'constructor']);
    const v = st.load();
    assert.equal(v.defaultAgent, undefined, bad);
    assert.deepEqual(v.agentOffersSeen ?? [], []);
    assert.equal(Object.hasOwn(v, 'defaultAgent'), false);
    assert.equal(st.save({ compactAt: 60 }), true);
    const after = JSON.parse(readFileSync(st.file, 'utf8'));
    assert.equal(Object.hasOwn(after, 'defaultAgent'), false, bad + ' rewritten away');
    assert.deepEqual(after.agentOffersSeen ?? [], []);
    assert.equal(after.compactAt, 60);
  }
  // Valid values are kept: deduplicated, at most 10.
  const st = tempSettings();
  writeFileSync(st.file, JSON.stringify({ defaultAgent: 'codex', agentOffersSeen: ['claude', 'claude', 'codex'] }) + '\n');
  assert.equal(st.load().defaultAgent, 'codex');
  assert.deepEqual(st.load().agentOffersSeen, ['claude', 'codex']);
  // agentReadiness never treats an inherited name as an agent.
  assert.equal(agentReadiness('constructor', {}, () => '/x'), 'absent');
});

test('OF11: needs_adapter → the install line, no y/n, the settings file unchanged', async () => {
  const st = tempSettings();
  const s = repl({ settings: st, find: finder(['claude']).find, session: fakeSession() });
  await s.settle();
  assert.match(s.text(), /Claude Code is installed\. To run it in Scarloop, install its ACP adapter once:\n {4}npm install -g @agentclientprotocol\/claude-agent-acp/);
  assert.doesNotMatch(s.text(), /Connect one to Scarloop/);
  await s.type('y');
  await s.end();
  assert.equal(s.prompts.length, 1, 'no question is open: y is a task');
  assert.equal(rawOf(st), null);
});

test('OF12: text typed before the question → no question; while open, typing closes it (nothing saved) and the words are the task; an Enter pressed too early answers nothing', async () => {
  const st0 = tempSettings();
  const f0 = finder(CLAUDE_READY);
  const early = repl({ settings: st0, find: f0.find, session: fakeSession(), input: new EarlyPaste('hi') });
  await early.settle();
  await early.end();
  assert.equal(asked(early), false);
  assert.deepEqual(f0.calls, []);
  assert.equal(rawOf(st0), null);
  const st = tempSettings();
  for (const words of ['new note', 'yes, fix it']) {
    const a = repl({ settings: st, find: finder(CLAUDE_READY).find, session: fakeSession() });
    await a.settle();
    assert.equal(asked(a), true, 'asked again: typing saved nothing');
    await a.type(words);
    await a.end();
    assert.equal(a.prompts.length, 1);
    assert.ok(a.prompts[0].endsWith(words), 'no letter is lost: ' + a.prompts[0]);
    assert.equal(rawOf(st), null, 'nothing saved');
    assert.deepEqual([a.checks, a.plans], [[], []]);
  }
  // Enter already pressed when the session opens.
  const e = repl({ settings: st, find: finder(CLAUDE_READY).find, session: fakeSession() });
  await e.key('\r');
  await e.settle();
  assert.equal(asked(e), true);
  assert.deepEqual(e.checks, []);
  await e.key('\x1b');
  await e.settle();
  await e.end();
  assert.equal(rawOf(st), null, 'Esc: not now, nothing saved');
});

test('OF13: a reattach never asks', async () => {
  const st = tempSettings();
  const f = finder(CLAUDE_READY);
  const s = repl({ settings: st, find: f.find, session: fakeSession(), reattach: { task: 'the old task', start: async () => null } });
  await s.settle();
  await s.end();
  assert.equal(asked(s), false);
  assert.deepEqual(f.calls, []);
  assert.equal(rawOf(st), null);
});

test('OF14: resuming a session with turns and no meta agent while defaultAgent is claude → stays scarloop, meta unchanged', async () => {
  const st = tempSettings();
  assert.equal(st.save({ defaultAgent: 'claude' }), true);
  const sess = fakeSession({ turns: [{ at: '2026-11-27T00:00:00Z', project: PROJECT, task: 'old task', state: 'VERIFIED', runId: 'r0', steps: [] }] });
  const s = repl({ tty: false, settings: st, find: finder(CLAUDE_READY).find, session: sess });
  await s.type('next task');
  await s.end();
  assert.equal(s.plans.length, 0, 'not sent to the outside agent');
  assert.equal(s.prompts.length, 1);
  assert.equal(sess.writes.length, 0, 'meta unchanged');
});
