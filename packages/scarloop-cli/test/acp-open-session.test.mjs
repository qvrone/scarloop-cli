// One ACP session per Code run: openAcpSession keeps ONE agent process up and takes several prompts. The scripted fake
// agent (fixtures/fake-acp-agent.mjs) is the agent: no model. Sabotage: make prompt() close the process after the
// first turn, or call spawn per prompt -> the counts below go red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAcpSession, runAcpSession } from '../src/acp-client.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const countingSpawn = () => { const c = { n: 0 }; c.spawn = (...a) => { c.n += 1; return nodeSpawn(...a); }; return c; };
const gateOf = (log) => ({
  read: async (rel) => { log.push('read ' + rel); throw Object.assign(new Error('no files here'), { code: -32602 }); },
  write: async () => { throw Object.assign(new Error('no'), { code: -32602 }); },
  permission: async () => false,
});

test('openAcpSession: three prompts go into ONE process and ONE session; each is answered; the same gate serves each', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-open-'));
  const spawned = countingSpawn();
  const said = [];
  const log = [];
  const session = await openAcpSession({ command: process.execPath, args: [FAKE], cwd: dir, env: process.env, gate: gateOf(log), onUpdate: (u) => { if (u?.sessionUpdate === 'agent_message_chunk') said.push(u.content.text); }, timeoutMs: 20_000, spawn: spawned.spawn });
  try {
    for (const word of ['one', 'two', 'three']) {
      const r = await session.prompt(JSON.stringify([{ do: 'say', text: word }, { do: 'read', path: 'a.txt' }]), { timeoutMs: 20_000 });
      assert.equal(r.stopReason, 'end_turn');
    }
    assert.equal(spawned.n, 1);
    assert.deepEqual(said.filter((t) => ['one', 'two', 'three'].includes(t)), ['one', 'two', 'three']);
    assert.equal(log.length, 3, 'every prompt of the session was served by the same gate');
  } finally {
    session.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openAcpSession: close() ends the process; a prompt after it is refused, and runAcpSession still spawns once per call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-open-'));
  const spawned = countingSpawn();
  const session = await openAcpSession({ command: process.execPath, args: [FAKE], cwd: dir, env: process.env, gate: gateOf([]), timeoutMs: 20_000, spawn: spawned.spawn });
  session.close();
  await new Promise((r) => setTimeout(r, 400));
  await assert.rejects(() => session.prompt('[]'), /exited|closed|EPIPE|ended/i);
  for (let i = 0; i < 2; i += 1) await runAcpSession({ command: process.execPath, args: [FAKE], cwd: dir, env: process.env, gate: gateOf([]), prompt: '[]', timeoutMs: 20_000, spawn: spawned.spawn });
  assert.equal(spawned.n, 3);
  rmSync(dir, { recursive: true, force: true });
});

test('openAcpSession: the dead-man clock does not run through the gap between rounds (prompt, wait past the timeout, prompt again)', async () => {
  // Sabotage: drop the clearTimeout in prompt()'s finally -> the second prompt is rejected "did not finish within 2 s".
  const dir = mkdtempSync(join(tmpdir(), 'acp-open-'));
  const spawned = countingSpawn();
  const session = await openAcpSession({ command: process.execPath, args: [FAKE], cwd: dir, env: process.env, gate: gateOf([]), timeoutMs: 1500, spawn: spawned.spawn });
  try {
    const first = await session.prompt(JSON.stringify([{ do: 'say', text: 'one' }]), { timeoutMs: 1500 });
    assert.equal(first.stopReason, 'end_turn');
    await new Promise((r) => setTimeout(r, 2500)); // the program applies edits or runs tests between rounds
    assert.equal(session.closed, false);
    const second = await session.prompt(JSON.stringify([{ do: 'say', text: 'two' }]), { timeoutMs: 1500 });
    assert.equal(second.stopReason, 'end_turn');
    assert.equal(spawned.n, 1);
    // A prompt that is itself slower than its timeout still fails: the clock still runs while a prompt is in flight.
    await assert.rejects(() => session.prompt(JSON.stringify([{ do: 'wait', ms: 3000 }]), { timeoutMs: 400 }), /did not finish within/);
    assert.equal(session.closed, true);
  } finally {
    session.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
