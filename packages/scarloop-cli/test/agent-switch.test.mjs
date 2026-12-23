// `/agent` in the interactive session (src/repl.mjs): who does the plain tasks, Scarloop or an outside agent, driven
// through in-memory streams (a pipe: no input box, so no y/n can be typed and no Esc can be pressed here).
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentModeOf, agentLabelOf, startRepl, statusLine } from '../src/repl.mjs';
import { sessionStore } from '../src/sessions.mjs';

const PROJECT = '/tmp/scarloop-agent-switch-project';

const RESULT = (answer) => ({
  status: 200,
  body: { runId: 'r', state: 'VERIFIED', writable: true, answer, error: null,
    runOutcome: { state: 'verified', effects: 1, verified: 1, unverified: 0, notDone: 0 }, readCheck: null,
    toolCalls: [{ tool: 'note.write', state: 'VERIFIED', ruleId: 'local_files.allow_note_write', ruleVersion: 1 }] },
});

const AGENTS = {
  status: 200,
  body: { agents: [
    { name: 'claude', label: 'Claude Code', installed: true },
    { name: 'codex', label: 'Codex', installed: false },
  ] },
};

const ACP_OK = { status: 200, body: { agent: 'claude', stopReason: 'end_turn', permissions: { allowed: 1, refused: 0 }, writes: [], unasked: [], restorePoint: { run: 'rp-1', files: ['a.txt'] } }, code: null, started: [], text: '', interrupted: false };

function repl({ acpRun = async () => ACP_OK, acpAgents = async () => AGENTS, session = null, models = null } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (c) => { text += c; });
  const prompts = [];
  const plans = [];
  const done = startRepl({
    input, output, mode: { color: false }, info: { version: '0.2.0', workspace: 'ws-1', model: 'Sarvam', project: PROJECT },
    runTask: async (p) => { prompts.push(p); return RESULT('Wrote it.'); },
    audit: async () => ({ stdout: '', stderr: '' }),
    acpRun: acpRun ? async (plan) => { plans.push(plan); return acpRun(plan); } : null,
    acpAgents, session, models, env: {},
  });
  const type = async (line) => { input.write(line + '\n'); await new Promise((r) => setTimeout(r, 40)); };
  return { type, end: async () => { input.end(); await done; }, text: () => text, prompts, plans };
}

test('AS-a: /agent lists scarloop (current), an installed agent with its mark and label, a not-installed one, and auto', async () => {
  const s = repl();
  await s.type('/agent');
  await s.end();
  const out = s.text();
  assert.match(out, /● scarloop +Scarloop's own agent/);
  assert.match(out, / {4}\[claude\] claude {2}Claude Code\n/, 'installed: its name and label, not current');
  assert.match(out, / {4}codex {2}Codex {2}not installed/);
  assert.match(out, / {4}auto .*soon/);
});

test('AS-b: /agent claude switches and says so; /status names it; an unknown or not-installed name changes nothing; /agent scarloop goes back', async () => {
  const s = repl();
  await s.type('/agent CLAUDE');
  const switched = s.text();
  assert.match(switched, /tasks now go to Claude Code; each task starts a fresh session with it: earlier messages of this terminal session are not sent/);
  await s.type('/status');
  assert.match(s.text(), /agent {7}Claude Code \(outside agent\)/);
  let at = s.text().length;
  await s.type('/agent nosuch');
  const refused = s.text().slice(at);
  assert.match(refused, /✗ not an outside agent: nosuch {2}\(nothing changed\)/);
  assert.match(refused, /● \[claude\] claude {2}Claude Code/, 'the list again, claude still current');
  at = s.text().length;
  await s.type('/agent codex');
  assert.match(s.text().slice(at), /codex is not installed/);
  at = s.text().length;
  await s.type('/status');
  assert.match(s.text().slice(at), /agent {7}Claude Code/);
  await s.type('/agent scarloop');
  at = s.text().length;
  await s.type('/status');
  assert.match(s.text().slice(at), /agent {7}scarloop \(Scarloop's own\)/);
  await s.end();
});

test('AS-b2: auto is listed but cannot be chosen yet; with no harness /agent changes nothing', async () => {
  const s = repl({ acpAgents: async () => ({ status: 0, body: null }) });
  await s.type('/agent auto');
  await s.type('/agent claude');
  await s.type('/status');
  await s.end();
  const out = s.text();
  assert.match(out, /auto \(the router picks an agent for each task\) is not available yet: nothing changed/);
  assert.match(out, /the harness is not running \(scarloop start\)/);
  assert.match(out, /agent {7}scarloop/);
  const none = repl({ acpAgents: null });
  await none.type('/agent');
  await none.end();
  assert.match(none.text(), /the harness is not running/);
});

test('AS-c: after /agent claude a task goes to acpRun (never runTask); after /agent scarloop it goes to runTask again', async () => {
  const s = repl();
  await s.type('/agent claude');
  await s.type('fix the failing test');
  assert.equal(s.prompts.length, 0, 'runTask is never called for an outside agent');
  assert.equal(s.plans.length, 1);
  const p = s.plans[0];
  assert.equal(p.agent, 'claude');
  assert.equal(p.mode, 'auto');
  assert.equal(p.prompt, 'fix the failing test');
  assert.equal(p.folder, PROJECT);
  for (const k of ['print', 'askYesNo', 'onInterrupt', 'badge', 'onEvent']) assert.equal(typeof p[k], 'function', k);
  assert.equal(p.badge('claude'), '[claude]', 'its name in words');
  assert.match(s.text(), /✓ finished \(claude, mode auto; 1 allowed, 0 refused\) · restore point rp-1\n {2}undo: scarloop undo rp-1 {2}\(1 file changed\)/);
  await s.type('/agent scarloop');
  await s.type('now another');
  await s.end();
  assert.equal(s.plans.length, 1, 'acpRun is not called again');
  assert.equal(s.prompts.length, 1);
  // The earlier message to the outside agent travels as the person's own context with the next Scarloop task.
  assert.match(s.prompts[0], /Earlier in this session I asked:\n- fix the failing test\n\nNow: now another/);
});

test('m8 an outside agent run shows how instructions reached it', async () => {
  const OUTSIDE = 'instructions not applied by Scarloop: the outside agent reads its own files';
  let n = 0;
  const s = repl({ acpRun: async () => {
    n += 1;
    return n === 1 ? { ...ACP_OK, body: { ...ACP_OK.body, instructions: OUTSIDE } } : ACP_OK;
  } });
  await s.type('/agent claude');
  await s.type('first task');
  assert.equal(s.plans.length, 1, 'control: the task went to the outside agent');
  const out = s.text();
  assert.ok(out.includes(OUTSIDE), 'the outside run did not say how instructions reached it: ' + out.slice(-600));
  const at = s.text().length;
  await s.type('second task');
  await s.end();
  assert.equal(s.plans.length, 2, 'control: the second task went to the outside agent');
  const after = s.text().slice(at);
  assert.match(after, /finished/, 'control: the second run was shown');
  assert.ok(!after.includes(OUTSIDE), 'a run with no instructions field printed the line: ' + after);
  // The timing line (timingLine: 'done <secs>' after a two-space indent) is there, and no whitespace-only line sits
  // directly before it: a run with no instructions field must print no instructions line at all, not an empty one.
  assert.match(after, /\n[ \t]*done /, 'control: the second run printed its timing line: ' + after);
  assert.ok(!/\n[ \t]*\n[ \t]*done /.test(after), 'a run with no instructions field printed a blank line before the timing line: ' + JSON.stringify(after));
});

test('AS-c2: a refusal from the harness is shown with its code; a throwing acpRun does not break the session', async () => {
  let n = 0;
  const s = repl({ acpRun: async () => { n += 1; if (n === 1) return { status: 409, body: { error: 'agent not installed' }, code: 'NOT_INSTALLED', started: [], text: '', interrupted: false }; throw Object.assign(new Error('the task is over 20000 characters'), { acpCode: 'TASK_TOO_LONG' }); } });
  await s.type('/agent claude');
  await s.type('one');
  await s.type('two');
  await s.type('/status');
  await s.end();
  const out = s.text();
  assert.match(out, /✗ refused \(409\): agent not installed {2}\(NOT_INSTALLED\)/);
  assert.match(out, /✗ refused \(-1\): the task is over 20000 characters {2}\(TASK_TOO_LONG\)/);
  assert.match(out, /agent {7}Claude Code/, 'the session goes on');
});

test('AS-d: Scarloop\'s /model choice is never sent to an outside agent', async () => {
  const s = repl({ models: async () => ({ status: 200, body: { models: ['something', 'other'], default: 'other' } }) });
  await s.type('/model something');
  await s.type('/agent claude');
  await s.type('do it');
  await s.end();
  assert.match(s.text(), /model something/);
  assert.equal(s.plans.length, 1);
  assert.equal('model' in s.plans[0], false);
});

test('AS-e: plan mode is Scarloop\'s own: a task is not sent to the outside agent; agentModeOf maps the run modes', async () => {
  const s = repl();
  await s.type('/agent claude');
  await s.type('/plan');
  await s.type('look around');
  assert.equal(s.plans.length, 0);
  assert.equal(s.prompts.length, 0);
  assert.match(s.text(), /plan mode is Scarloop's own; switch with shift\+tab \(or \/agent scarloop\)/);
  await s.type('/plan off');
  await s.type('look around');
  await s.end();
  assert.equal(s.plans.length, 1);
  assert.equal(s.plans[0].mode, 'auto');
  // Shift+Tab needs a terminal; the mapping it relies on, directly.
  assert.equal(agentModeOf('auto'), 'auto');
  assert.equal(agentModeOf('ask'), 'ask');
  assert.equal(agentModeOf('read'), null);
  assert.equal(agentLabelOf('claude'), 'Claude Code');
  assert.equal(agentLabelOf('scarloop'), 'Scarloop');
});

test('AS-f: onInterrupt is always passed and registers acpRunOnce\'s cancel (returning its off)', async () => {
  let off = null;
  const s = repl({ acpRun: async (plan) => { off = plan.onInterrupt(() => {}); return ACP_OK; } });
  await s.type('/agent claude');
  await s.type('go');
  await s.end();
  assert.equal(typeof off, 'function');
  off();
});

test('AS-g: with no terminal nobody can answer an outside agent\'s question: it resolves false and says refused', async () => {
  let answer = 'unset';
  const s = repl({ acpRun: async (plan) => { answer = await plan.askYesNo('[claude] edit a.txt. Allow?'); return ACP_OK; } });
  await s.type('/agent claude');
  await s.type('go');
  await s.end();
  assert.equal(answer, false);
  assert.match(s.text(), /\? \[claude\] edit a\.txt\. Allow\?\n {4}✗ refused: nobody can answer here/);
});

test('AS-h: the choice is saved in the session\'s meta, and a session that saved it starts with it', async () => {
  let saved = null;
  const meta = () => ({ parent: null, compactedThrough: 0, compactions: [], agent: saved?.agent ?? null });
  const fake = { id: null, turns: [], meta, setMeta: (m) => { saved = m; return true; }, save: () => {}, goal: () => null };
  const s = repl({ session: fake });
  await s.type('/agent claude');
  await s.end();
  assert.equal(saved?.agent, 'claude');
  assert.deepEqual(saved.compactions, [], 'the rest of the meta is kept');
  const again = repl({ session: { ...fake, meta } });
  await again.type('hello');
  await again.end();
  assert.equal(again.plans.length, 1, 'no /agent typed: the saved choice holds');
  assert.equal(again.prompts.length, 0);
  // A choice that cannot be saved still holds, and says so.
  const broken = repl({ session: { ...fake, setMeta: () => { throw new Error('disk full'); } } });
  await broken.type('/agent claude');
  await broken.type('x');
  await broken.end();
  assert.match(broken.text(), /the choice could not be saved to the session; it holds until you leave/);
  assert.ok(broken.plans.length >= 1);
});

test('AS-i: sessions.mjs keeps the agent in meta: round trip, absent, damaged, and a branch copies it', () => {
  const home = mkdtempSync(join(tmpdir(), 'qv-agent-meta-'));
  const store = sessionStore(home);
  const id = store.create();
  store.append(id, { at: '2026-11-26T00:00:00Z', project: null, task: 'one' });
  assert.equal(store.meta(id).agent, null, 'no meta file: null');
  assert.equal(store.setMeta(id, { ...store.meta(id), agent: 'claude' }), true);
  assert.equal(store.meta(id).agent, 'claude');
  const child = store.fork(id, 1);
  assert.equal(store.meta(child).agent, 'claude', 'a branch keeps who does its tasks');
  assert.equal(store.setMeta(id, { ...store.meta(id), agent: undefined }), true);
  assert.equal(store.meta(id).agent, null);
  // A damaged value (not a lowercase name) reads as null and is not written back.
  assert.equal(store.setMeta(id, { ...store.meta(id), agent: 'Claude Code!' }), true);
  assert.equal(store.meta(id).agent, null);
  // A hand-edited file with a damaged agent reads as null; the rest of it still reads.
  writeFileSync(join(home, 'sessions', id + '.meta.json'), JSON.stringify({ parent: null, compactedThrough: 0, compactions: [], agent: '../x' }) + '\n');
  assert.equal(store.meta(id).agent, null);
  writeFileSync(join(home, 'sessions', id + '.meta.json'), JSON.stringify({ parent: null, compactedThrough: 0, compactions: [], agent: 42 }) + '\n');
  assert.equal(store.meta(id).agent, null);
});

test('AS-j: statusLine names an outside agent beside the run mode; absent by default', () => {
  assert.doesNotMatch(statusLine(), /agent:/);
  assert.match(statusLine({ agent: 'Claude Code' }), /^⏵⏵ full auto \(shift\+tab\) · agent: Claude Code · /);
  assert.match(statusLine({ busy: true, agent: 'Codex' }), /⏵⏵ full auto · agent: Codex/);
});
