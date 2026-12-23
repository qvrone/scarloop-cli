// Run with `node --import ./acp-serve-no-side-effects.mjs <this file> <homeDir> [bite]`. homeDir was made by the
// parent test (homeAndProject); <homeDir>/proj exists. This script never writes a file.
//   bite: shows the preload works: starting a child process and writing a file both throw.
//   else: the T5 scenario (stdio MCP servers named, never their env) and the T17 scenario (a client offering fs and
//         terminal gets no fs/* or terminal/* method and no request at all, across a write and a command) on the real
//         serveAcp, with every child process and file write blocked. Prints one JSON line { ok, t5, t17, error? }.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const homeDir = process.argv[2];
const proj = join(homeDir, 'proj');

function finish(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n', () => process.exit(code));
}

if (process.argv[3] === 'bite') {
  let spawnThrew = false;
  let writeThrew = false;
  try { spawnSync('true'); } catch (e) { spawnThrew = /A47 T21: a child process was started/.test(String(e?.message)); }
  try { writeFileSync(join(homeDir, 'x'), 'x'); } catch (e) { writeThrew = /A47 T21: a file was written/.test(String(e?.message)); }
  finish({ bite: true, spawnThrew, writeThrew }, 0);
} else {
  const errors = [];
  let t5 = false;
  let t17 = false;

  async function until(cond, ms = 3000) {
    const started = Date.now();
    while (!cond()) {
      if (Date.now() - started > ms) throw new Error('condition not met in ' + ms + ' ms');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async function within(p, ms) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('not done in ' + ms + ' ms')), ms); });
    try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
  }

  try {
    const { startServer, fakeHarness, init, open, runOf, stepOf, fixture } = await import('../acp-serve-helpers.mjs');

    // The names travel, the command, args and env never do.
    try {
      const f = fakeHarness();
      const c = startServer({ harness: f.harness, homeDir });
      try {
        await init(c);
        const r = await open(c, { cwd: proj, mcpServers: [{ name: 'files', command: '/bin/secret-cmd', args: ['--x'], env: [{ name: 'K', value: 's3cret' }] }] });
        assert.equal(r.error, undefined, JSON.stringify(r));
        assert.deepEqual(r.result._meta.scarloop.mcpServersIgnored, ['files']);
        const idx = c.out.indexOf(r);
        await until(() => c.out.length > idx + 1);
        const next = c.out[idx + 1];
        assert.equal(next.method, 'session/update');
        assert.equal(next.params.sessionId, r.result.sessionId);
        assert.equal(next.params.update.sessionUpdate, 'agent_message_chunk');
        assert.match(next.params.update.content.text, /files/);
        for (const secret of ['s3cret', '--x', 'secret-cmd']) assert.ok(!c.raw.some((l) => l.includes(secret)), secret);
      } finally {
        c.end();
        await within(c.done, 5000);
      }
      t5 = true;
    } catch (e) {
      errors.push('T5: ' + (e?.stack ?? String(e)));
    }

    // A write and a command; the client offers fs and terminal; the server asks the client nothing.
    try {
      const steps = fixture('verified').events.filter((e) => e.type === 'step');
      assert.ok(steps.length >= 1, 'the verified fixture has a step');
      assert.equal(typeof stepOf('verified', 0).callId, 'string');
      const command = fixture('verified').events.map((e) => (e.type === 'step'
        ? { ...e, tool: 'shell.run', path: undefined, label: 'npm test', callId: 'call-npm-test' }
        : e));
      const commandRun = runOf('verified');
      commandRun.events = command;
      const f = fakeHarness({ runs: [runOf('verified'), commandRun] });
      const c = startServer({ harness: f.harness, homeDir });
      try {
        c.send({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true }, clientInfo: { name: 'test-editor' } } });
        const ir = await c.reply('i');
        assert.equal(ir.error, undefined, JSON.stringify(ir));
        const opened = await open(c, { cwd: proj, mcpServers: [] });
        assert.equal(opened.error, undefined, JSON.stringify(opened));
        const sessionId = opened.result.sessionId;
        for (const [id, text] of [['p1', 'write a'], ['p2', 'run npm test']]) {
          c.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
          const r = await c.reply(id);
          assert.equal(r.error, undefined, JSON.stringify(r));
        }
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(f.bodies.length, 2);
        const cmdCards = c.updates(sessionId).filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'q-call-npm-test');
        assert.equal(cmdCards.length, 1, JSON.stringify(c.updates(sessionId)));
        for (const m of c.out) {
          if (typeof m.method === 'string') {
            assert.ok(!m.method.startsWith('fs/') && !m.method.startsWith('terminal/'), JSON.stringify(m));
          }
          assert.ok(!(Object.hasOwn(m, 'method') && Object.hasOwn(m, 'id')), 'the server sent a request: ' + JSON.stringify(m));
        }
      } finally {
        c.end();
        await within(c.done, 5000);
      }
      t17 = true;
    } catch (e) {
      errors.push('T17: ' + (e?.stack ?? String(e)));
    }
  } catch (e) {
    errors.push('load: ' + (e?.stack ?? String(e)));
  }

  // A blocked call the server caught and carried on past still counts.
  const hits = globalThis.__A47_T21_HITS;
  if (!Array.isArray(hits)) errors.push('the preload did not run (no globalThis.__A47_T21_HITS)');
  else if (hits.length) errors.push('blocked calls were made: ' + hits.join(', '));

  const ok = t5 && t17 && errors.length === 0;
  finish(ok ? { ok, t5, t17 } : { ok, t5, t17, error: errors.join('\n---\n') }, ok ? 0 : 1);
}
