// RLM in the CLI (runtime/rlm-local.ts): file.read with a question over a large file or folder. The text stays out of
// the agent's context, the model's cells run in the Rust sandbox, helper questions are audited gateway calls.
// Real harness, gateway, ZEN tables, Rust runner and signed chain; the models are scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';
const usage = { promptTokens: 10, completionTokens: 10, totalTokens: 20 };
const reply = (content, toolCalls = []) => ({ content, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage, model: 's' });

/** One scripted provider for all three callers, told apart by their system prompt: the agent, the RLM root, a helper. */
function models({ agent, root, helper = () => 'helper says nothing' }) {
  const seen = { agent: [], root: [], helper: [] };
  let a = 0;
  let r = 0;
  return {
    seen,
    provider: {
      name: 'scripted',
      async chat(req) {
        const system = String(req.messages?.[0]?.content ?? '');
        if (system.startsWith('You answer a question about a large text')) {
          seen.root.push(JSON.stringify(req.messages));
          seen.rootSystems = [...(seen.rootSystems ?? []), system];
          // root may be a list (one reply per turn) or a function of { question, transcript } (children differ).
          if (typeof root === 'function') return reply(root(JSON.parse(String(req.messages[1].content))));
          return reply(root[Math.min(r++, root.length - 1)]);
        }
        if (system.startsWith('Answer the question using only the provided context slice')) { seen.helper.push(String(req.messages[1].content)); return reply(helper(String(req.messages[1].content))); }
        seen.agent.push(JSON.stringify(req.messages ?? []));
        const step = agent[Math.min(a++, agent.length - 1)];
        return reply(step.text ?? null, (step.calls ?? []).map(([name, args], n) => ({ id: `c${a}-${n}`, name, args })));
      },
    },
  };
}

async function project(m) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const h = await startHarness(makeDeps({ ...opts, makeProvider: () => m.provider }));
  return { h, proj, userHome, run: async (p) => JSON.parse((await main(['run', p, '--json'], makeDeps(opts))).stdout) };
}

const noise = (n) => Array.from({ length: n }, (_, i) => `NOISE-LINE-${i} lorem ipsum dolor sit amet`).join('\n');

test('RL-1: a question about a large file is answered by RLM: a code cell searches the text in the sandbox; the text never enters the agent', async (t) => {
  const m = models({
    agent: [{ calls: [['file.read', { path: 'big.txt', question: 'What is the secret code?' }]] }, { text: 'The code is 4417.' }],
    root: [
      "```js\nconst t = RLM.context();\nconst i = t.indexOf('secret code is');\nconsole.log(t.slice(i, i + 25));\n```",
      'FINAL: 4417',
    ],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.txt'), noise(3000) + '\nthe secret code is 4417\n' + noise(2000));
  const out = await c.run('find the code');
  assert.equal(out.toolCalls[0].tool, 'file.read');
  assert.equal(out.toolCalls[0].state, 'READ');
  // The root model saw what its cell printed (the line), not the whole text.
  assert.match(m.seen.root[1], /secret code is 4417/);
  assert.doesNotMatch(m.seen.root[0], /NOISE-LINE-100 /, 'the root model never gets the text itself');
  // The agent got the answer, and never the big text.
  const agentView = m.seen.agent.join('\n');
  assert.match(agentView, /4417/);
  assert.doesNotMatch(agentView, /NOISE-LINE-/, 'none of the 5,000 lines reached the agent');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('RL-2: a cell cannot reach the project, the network or the computer: the sandbox refuses, and nothing lands', async (t) => {
  const m = models({
    agent: [{ calls: [['file.read', { path: 'big.txt', question: 'try to escape' }]] }, { text: 'done' }],
    root: [
      '```js\nconst fs = require("node:fs");\n'
      + 'try { fs.writeFileSync(process.argv0 && "PROJ_ESCAPE", "x"); console.log("write-ok"); } catch (e) { console.log("write-refused"); }\n'
      + 'try { const t = fs.readFileSync("PROJ_READ", "utf8"); console.log("read-ok " + t.length); } catch (e) { console.log("read-refused"); }\n'
      + 'try { const s = require("node:net").connect(80, "1.1.1.1"); s.on("error", () => console.log("net-refused")); s.on("connect", () => { console.log("net-ok"); s.destroy(); }); } catch (e) { console.log("net-refused"); }\n'
      + '```',
      'FINAL: stayed inside',
    ],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.txt'), 'hello\n');
  // The cell tries the real project folder by its absolute path.
  m.provider.chat = ((orig) => async (req) => {
    const r = await orig(req);
    if (typeof r.content === 'string') r.content = r.content.replace('"PROJ_ESCAPE"', JSON.stringify(join(c.proj, 'escaped.txt'))).replace('"PROJ_READ"', JSON.stringify(join(c.proj, 'big.txt')));
    return r;
  })(m.provider.chat.bind(m.provider));
  const out = await c.run('escape');
  assert.equal(out.toolCalls[0].state, 'READ');
  assert.equal(existsSync(join(c.proj, 'escaped.txt')), false, 'the cell could not write into the project');
  const printed = m.seen.root[1];
  assert.match(printed, /write-refused/, 'the write into the project was refused');
  assert.match(printed, /read-refused/, 'the cell could not read the project file by its path (only the text it was given)');
  assert.doesNotMatch(printed, /read-ok|write-ok|net-ok/);
  assert.match(printed, /net-refused/, 'the cell had no network');
});

test('RL-3: a helper question about a slice goes through its own audited gateway; the answer comes back to the root', async (t) => {
  const m = models({
    agent: [{ calls: [['file.read', { path: 'docs', question: 'Which file mentions the port?' }]] }, { text: 'done' }],
    root: [
      "```js\nconst t = RLM.context();\nconst i = t.indexOf('port');\nRLM.sub('p1', 'Which file is this and what port?', t.slice(Math.max(0, i - 60), i + 40));\n```",
      '```js\nconsole.log(JSON.stringify(RLM.results()));\n```',
      'FINAL: config.md, port 8080',
    ],
    helper: (text) => (/port 8080/.test(text) ? 'config.md says port 8080' : 'not found'),
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  mkdirSync(join(c.proj, 'docs'));
  writeFileSync(join(c.proj, 'docs', 'intro.md'), noise(200));
  writeFileSync(join(c.proj, 'docs', 'config.md'), 'the server listens on port 8080\n');
  writeFileSync(join(c.proj, 'docs', '.env'), 'SECRET_TOKEN=never-in-the-rlm\n');
  const out = await c.run('which file');
  assert.equal(out.toolCalls.find((x) => x.tool === 'file.read')?.state, 'READ');
  assert.equal(m.seen.helper.length, 1, 'one helper question');
  assert.match(m.seen.helper[0], /port 8080/);
  assert.match(m.seen.root[2], /config\.md says port 8080/, 'the helper answer reached the root');
  assert.doesNotMatch(m.seen.root.join('\n') + m.seen.helper.join('\n'), /never-in-the-rlm/, 'a secret file is never part of the text');
  const audit = readFileSync(c.h.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(audit.some((r) => r.tool === 'rlm.subcall'), 'the helper call is in the signed chain');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('RL-4: variables persist across cells: what cell 1 defines, cell 2 uses (the old one-process-per-cell build failed this)', async (t) => {
  const m = models({
    agent: [{ calls: [['file.read', { path: 'big.txt', question: 'How many lines, and how many mention gold?' }]] }, { text: 'done' }],
    root: [
      "```js\nconst lines = RLM.context().split('\\n').filter(Boolean);\nfunction count(word) { return lines.filter((l) => l.includes(word)).length; }\nconsole.log('defined');\n```",
      "```js\nconsole.log('total=' + lines.length + ' gold=' + count('gold'));\n```",
      'FINAL: see transcript',
    ],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'big.txt'), noise(400) + '\nthe gold coin\n' + noise(100) + '\na gold ring\n');
  await c.run('count');
  const turn3 = JSON.parse(JSON.parse(m.seen.root[2])[1].content);
  assert.equal(turn3.transcript[1].exitCode, 0, 'cell 2 ran without ReferenceError: lines and count() were still defined');
  assert.match(turn3.transcript[1].modelOutput, /total=502 gold=2/);
});

/** The book test: chapters split in code, one child RLM per chapter (its own REPL and budget), combined in code. */
const book = ['CHAPTER 1', 'Bob walked.', 'item: flask', 'item: rope', 'CHAPTER 2', 'Alice slept.', 'item: ring', 'CHAPTER 3', 'The end came.', 'item: map', 'item: key'].join('\n');
function bookModel({ grandchild = false } = {}) {
  return (input) => {
    const t = input.transcript;
    if (input.question.startsWith('Items in this chapter?')) {
      // A child RLM: it runs its own cell over its chapter, then answers from that cell's output.
      if (t.length === 0) return grandchild
        ? "```js\nRLM.rlm('deeper', 'Items in this chapter? (again)', RLM.context());\n```"
        : "```js\nconsole.log(RLM.context().split('\\n').filter((l) => l.startsWith('item: ')).map((l) => l.slice(6)).join(','));\n```";
      if (grandchild && t.length === 1) return 'FINAL: ' + JSON.stringify(t[0].results);
      return 'FINAL: ' + t[0].modelOutput.trim();
    }
    if (input.question.startsWith('Items in this chapter? (again)')) return 'FINAL: should never run';
    // The root: split by chapter in code and start one child RLM per chapter, then combine in code.
    if (t.length === 0) return "```js\nconst chapters = RLM.context().split(/^(?=CHAPTER )/m);\nchapters.forEach((ch, i) => RLM.rlm('ch' + (i + 1), 'Items in this chapter?', ch));\nconsole.log('started ' + chapters.length);\n```";
    if (t.length === 1) return "```js\nconst all = RLM.results().map((r) => r.id + '=' + (r.answer ?? r.code)).join(' ');\nconsole.log(all);\n```";
    return 'FINAL: ' + t[1].modelOutput.trim();
  };
}

test('RL-5 (the book test): real recursion: the root splits by chapter and starts a child RLM per chapter, each with its own REPL; the root combines them', async (t) => {
  const m = models({ agent: [{ calls: [['file.read', { path: 'book.txt', question: 'List every item in the book, by chapter.' }]] }, { text: 'done' }], root: bookModel() });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'book.txt'), book + '\n');
  await c.run('items by chapter');
  const agentView = m.seen.agent.join('\n');
  assert.match(agentView, /ch1=flask,rope ch2=ring ch3=map,key/, 'each child found its own chapter\'s items with its own cell, and the root combined them');
  assert.ok(m.seen.root.length >= 3 + 3 * 2, 'root turns plus two turns for each of the three children');
  assert.ok(m.seen.rootSystems.some((x) => x.includes('RLM.rlm(id, question, slice) starts a CHILD RLM')), 'the model is told it can recurse');
  assert.equal(verifyAudit(readFileSync(c.h.paths.audit, 'utf8'), c.h.publicKey).ok, true);
});

test('RL-6: recursion stops at the depth limit: a child at the deepest level that asks for another child is refused DEPTH_LIMIT', async (t) => {
  const m = models({ agent: [{ calls: [['file.read', { path: 'book.txt', question: 'Items in this chapter?' }]] }, { text: 'done' }], root: (input) => {
    const t = input.transcript;
    // Every level asks for one more child: depth 1 and 2 are allowed (maxRecursionDepth 2), depth 3 is refused.
    if (t.length === 0) return "```js\nRLM.rlm('d', 'Items in this chapter?', RLM.context());\n```";
    return 'FINAL: ' + JSON.stringify(t[0].results);
  } });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'book.txt'), book + '\n');
  await c.run('go deep');
  assert.match(m.seen.agent.join('\n'), /DEPTH_LIMIT/, 'the third level was refused, and the refusal came back up');
});

test('RL-7: a question with a line range is about those lines only (found by the real model: the range was ignored)', async (t) => {
  const m = models({
    agent: [{ calls: [['file.read', { path: 'book.txt', question: 'Items here?', fromLine: 5, toLine: 7 }]] }, { text: 'done' }],
    root: ['```js\nconsole.log(RLM.context());\n```', 'FINAL: ok'],
  });
  const c = await project(m);
  t.after(() => c.h.stop());
  writeFileSync(join(c.proj, 'book.txt'), book + '\n');
  await c.run('ranged');
  const seen = JSON.parse(JSON.parse(m.seen.root[1])[1].content).transcript[0].modelOutput;
  assert.equal(seen.trim(), ['CHAPTER 2', 'Alice slept.', 'item: ring'].join('\n'), 'exactly lines 5 to 7');
});
