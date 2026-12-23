// Real token counts from Claude's own reports. No model is called. Real here: the ACP client reading a session/prompt
// answer, the fake ACP adapter process (test/fixtures/fake-acp-agent.mjs, --token-count scripts
// `_meta.quota.token_count` the way claude-agent-acp 0.107.0 sends it), the provider's sum (providers.mjs usageOf),
// the CLI's `scarloop steps ... --go`, the bundled reasoner, and the run's files. Faked: the harness's run route (as in
// test/steps-runner.test.mjs); each step's run opens the REAL fake adapter, sends one prompt and hands back exactly
// what the adapter counted.
//
// SABOTAGE: make tokenCountOf (src/acp-client.mjs) return an invented count when none was sent (for example
// `return { input: 1, cachedRead: 0, cachedWrite: 0, output: 1, source: 'usage' }` in place of its final `null`): TOK3 turns
// red (the closing line no longer says "not reported"), and TOK1's `{}` case too.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { openAcpSession, tokenCountOf, usageUpdateOf } from '../src/acp-client.mjs';
import { addTokens, emptyTokens, usageOf } from '../src/providers.mjs';
import { TOKEN_WEIGHTS } from '../src/steps-runner.mjs';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-acp-agent.mjs');

test('TOK1: tokenCountOf reads ACP usage, then _meta.quota.token_count, and never guesses', () => {
  assert.deepEqual(tokenCountOf({ stopReason: 'end_turn', usage: { inputTokens: 10, cachedReadTokens: 200, cachedWriteTokens: 30, outputTokens: 4, totalTokens: 244 } }),
    { input: 10, cachedRead: 200, cachedWrite: 30, output: 4, source: 'usage' });
  // the other spelling of the cache read in `usage`
  assert.deepEqual(tokenCountOf({ usage: { inputTokens: 1, cachedInputTokens: 2, cachedWriteTokens: 3, outputTokens: 4 } }),
    { input: 1, cachedRead: 2, cachedWrite: 3, output: 4, source: 'usage' });
  assert.deepEqual(tokenCountOf({ stopReason: 'end_turn', _meta: { quota: { token_count: { totalTokens: 1650, inputTokens: 100, cachedInputTokens: 1000, cachedWriteTokens: 200, outputTokens: 350 } } } }),
    { input: 100, cachedRead: 1000, cachedWrite: 200, output: 350, source: 'quota' });
  assert.equal(tokenCountOf({}), null, 'no count sent: null');
  assert.equal(tokenCountOf({ stopReason: 'end_turn' }), null);
  assert.equal(tokenCountOf(null), null);
  assert.equal(tokenCountOf({ usage: { inputTokens: -1, outputTokens: 4 } }), null, 'a negative count: null');
  assert.equal(tokenCountOf({ _meta: { quota: { token_count: { inputTokens: 5, cachedInputTokens: 0, cachedWriteTokens: 0, outputTokens: -2 } } } }), null);
  assert.equal(tokenCountOf({ usage: { inputTokens: Infinity, outputTokens: 4 } }), null, 'a non-finite count: null');
  // usage_update, for the rollover (U10a)
  assert.deepEqual(usageUpdateOf({ sessionUpdate: 'usage_update', used: 5000, size: 200000 }), { used: 5000, size: 200000 });
  assert.equal(usageUpdateOf({ sessionUpdate: 'agent_message_chunk' }), null);
  assert.equal(usageUpdateOf({ sessionUpdate: 'usage_update', used: 'x', size: 1 }), null);
  // the provider's sum: totalTokens is the four added; none reported is not_reported, never an estimate
  assert.deepEqual(usageOf(addTokens(emptyTokens(), { input: 1, cachedRead: 2, cachedWrite: 3, output: 4, source: 'quota' })),
    { totalTokens: 10, input: 1, cachedRead: 2, cachedWrite: 3, output: 4, source: 'quota' });
  assert.deepEqual(usageOf(addTokens(emptyTokens(), null)), { totalTokens: 0, source: 'not_reported', unreported: 1 });
});

// ---- the steps run (setup as in test/steps-runner.test.mjs)
const JOB = (over = {}) => ({ v: 1, class: 'fix_bug', has: ['symptom'], lacks: [], wants: [], ...over });
const BUG = 'export const add = (a, b) => a - b;\n';
const FIXED = 'export const add = (a, b) => a + b;\n';
const NODE_PASS = '# tests 1\n# pass 1\n# fail 0';
const NODE_FAIL = '# tests 1\n# pass 0\n# fail 1';
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'acp-tokens-'));
  const files = {
    'package.json': JSON.stringify({ name: 'fx', type: 'module', scripts: { test: 'node --test' } }),
    'sum.mjs': BUG,
    'sum.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './sum.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}
const realTest = (dir) => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 }).status;
};
const read = (path) => ({ tool: 'file.read', label: path });
const edit = () => ({ tool: 'file.edit', label: 'sum.mjs', effect: (dir) => writeFileSync(join(dir, 'sum.mjs'), FIXED) });
const npmTest = () => ({ tool: 'shell.run', label: 'npm test', real: true });
const HAPPY = () => ({
  'bf.red': [npmTest()],
  'bf.locate': [read('sum.test.mjs'), read('sum.mjs')],
  'bf.fix': [edit()],
  'bf.green': [npmTest()],
});

/** One prompt to the REAL fake adapter process; returns its own count as tokenCountOf read it (or null). */
async function adapterTurn(dir, tokenCount) {
  const refuse = async () => { throw Object.assign(new Error('no files here'), { code: -32602 }); };
  const session = await openAcpSession({ command: process.execPath, args: [FAKE, ...(tokenCount ? ['--token-count', JSON.stringify(tokenCount)] : [])], cwd: dir, env: process.env,
    gate: { read: refuse, write: refuse, permission: async () => false }, timeoutMs: 20_000 });
  try {
    const out = await session.prompt(JSON.stringify([{ do: 'say', text: 'did the step' }]));
    return out.tokens;
  } finally { session.close(); }
}

/** The harness's run route as a script; each step's run is one real turn of the fake adapter, summed by the provider's own code. */
function harness(dir, plays, tokenCount) {
  const log = { calls: [], counts: [] };
  const stream = async (prompt, onEvent, opts) => {
    const step = /steps: (\S+)/.exec(opts.task)[1];
    log.calls.push(step);
    onEvent({ type: 'run', cancelToken: 'tok-' + log.calls.length });
    const toolCalls = [];
    for (const a of plays[step] ?? []) {
      onEvent({ type: 'step', tool: a.tool, state: 'PENDING', label: a.label });
      a.effect?.(dir);
      const exit = a.real ? realTest(dir) : undefined;
      const state = a.tool === 'file.read' ? 'READ' : 'VERIFIED';
      onEvent({ type: 'step', tool: a.tool, state, label: a.label, reason: null });
      toolCalls.push({ tool: a.tool, state, ...(Number.isInteger(exit) ? { exitCode: exit, firstLine: '', tail: exit === 0 ? NODE_PASS : NODE_FAIL } : {}) });
    }
    const counted = await adapterTurn(dir, tokenCount);
    log.counts.push(counted);
    const usage = usageOf(addTokens(emptyTokens(), counted));
    return { status: 200, body: { runId: 'r' + log.calls.length, state: 'VERIFIED', answer: 'Did the step.', toolCalls, usage, acp: { agent: 'claude', prompts: 1, chats: 1, tokens: usage } } };
  };
  return { stream, log };
}
const GO = ['fix the failing test in this folder', '--no', 'cause_unclear', '--no', 'handles_credentials', '--go'];
async function run(dir, h) {
  const writer = { seen: [], calls: 0, usage: {}, write: async (r) => { writer.calls += 1; writer.seen.push(r); return JOB(); } };
  const deps = {
    ...makeDeps({ home: tempHome(), cwd: dir }), pretty: null, stepsWriter: async () => writer, stepStream: h.stream,
    stepSeal: async () => ({ status: 200, body: { state: 'VERIFIED', runId: 'seal-1', auditDigest: 'ab'.repeat(32), ruleId: 'RULE' } }),
  };
  const r = await main(['steps', ...GO, '--folder', dir], deps);
  return { ...r, deps };
}
const traceOf = (deps) => {
  const base = join(deps.scarloopHome, 'data', 'steps');
  const d = readdirSync(base).find((n) => existsSync(join(base, n, 'plan.json')));
  return readFileSync(join(base, d, 'trace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
};

test('TOK2: a steps run on the fake adapter prints Claude\'s own count (scripted _meta.quota), summed per step, and the weighted sum is right', async () => {
  const dir = fixture();
  const scripted = { totalTokens: 1650, inputTokens: 100, cachedInputTokens: 1000, cachedWriteTokens: 200, outputTokens: 350 };
  const h = harness(dir, HAPPY(), scripted);
  const r = await run(dir, h);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(h.log.calls, ['bf.red', 'bf.locate', 'bf.fix', 'bf.green']);
  for (const c of h.log.counts) assert.deepEqual(c, { input: 100, cachedRead: 1000, cachedWrite: 200, output: 350, source: 'quota' }, 'the adapter\'s count came over the wire');
  const n = h.log.calls.length;
  const I = 100 * n, R = 1000 * n, W = 200 * n, O = 350 * n;
  const X = I * TOKEN_WEIGHTS.input + R * TOKEN_WEIGHTS.cachedRead + W * TOKEN_WEIGHTS.cachedWrite + O * TOKEN_WEIGHTS.output;
  assert.equal(X, I * 1 + R * 0.1 + W * 1.25 + O * 5, 'the published relative prices');
  const f = (v) => Math.round(v).toLocaleString('en-US');
  assert.ok(r.stdout.includes(`tokens (Claude's own count): input ${f(I)} · cache read ${f(R)} · cache write ${f(W)} · output ${f(O)} · weighted ≈ ${f(X)}`), r.stdout);
  assert.equal(f(X), '8,800');
  assert.doesNotMatch(r.stdout, /not reported/);
  assert.doesNotMatch(r.stdout, /an estimate/);
  // the trace stores the four raw counts and the source
  const trace = traceOf(r.deps);
  const stop = trace.at(-1);
  assert.equal(stop.type, 'stop');
  assert.deepEqual({ input: stop.tokens.input, cachedRead: stop.tokens.cachedRead, cachedWrite: stop.tokens.cachedWrite, output: stop.tokens.output, source: stop.tokens.source }, { input: I, cachedRead: R, cachedWrite: W, output: O, source: 'claude' });
  const results = trace.filter((t) => t.type === 'result');
  assert.equal(results.length, n);
  for (const t of results) assert.deepEqual(t.tokens, { input: 100, cachedRead: 1000, cachedWrite: 200, output: 350, source: 'quota' });
});

test('TOK3: with no count from the adapter the line says not reported, and no estimate is shown anywhere', async () => {
  const dir = fixture();
  const h = harness(dir, HAPPY(), null);
  const r = await run(dir, h);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  for (const c of h.log.counts) assert.equal(c, null, 'the adapter sent no count');
  assert.match(r.stdout, /tokens \(Claude's own count\): none was sent \(4 steps: not reported\)/);
  assert.doesNotMatch(r.stdout + r.stderr, /an estimate/);
  assert.doesNotMatch(r.stdout, /weighted/);
  const trace = traceOf(r.deps);
  assert.equal(trace.at(-1).tokens.source, 'not_reported');
  for (const t of trace.filter((x) => x.type === 'result')) assert.deepEqual(t.tokens, { source: 'not_reported' });
});
