// Antigravity model choice for `scarloop procedure draft` (--formalizer / --typer / --reviewer antigravity:<model>).
// Fakes only: the "scarloop acp run" runner is a function that records its argv; no agent, no model, no network.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { FormalizerPortError, antigravityPort, buildFormalizerPorts } from '../src/formalizer-ports.mjs';
import { parseDraftArgs, PROCEDURE_USAGE } from '../src/procedure.mjs';
import { makeDeps, tempHome } from './helpers.mjs';
import { makeFakeAntigravityRunner, makeFakeBundle, makeFakePending } from './procedure-fakes.mjs';

const OPUS = 'claude-opus-5-5-high';
const SONNET = 'claude-sonnet-5-5-high';
const GPT = 'gpt-oss-120b-medium';
const steps = await import('../dist/steps.mjs');
const familyOf = steps.familyOf;

function homes() {
  const home = tempHome();
  const qHome = join(home, '.scarloop');
  mkdirSync(qHome, { recursive: true });
  return { home, qHome };
}
const modelOf = (argv) => { const at = argv.indexOf('--model'); return at >= 0 ? argv[at + 1] : null; };
const usageRows = (qHome) => {
  const f = join(qHome, 'data', 'steps', 'usage.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};
const countingAcp = () => {
  const made = { n: 0 };
  return { made, makeAcpProvider: async () => { made.n += 1; return { name: 'acp', acp: { stats: () => ({ sessions: 1 }) }, chat: async () => ({ content: '{}', usage: null }) }; } };
};

test('PORTS-AG-MODEL-ARGV: a model-aware Antigravity port runs acp run antigravity --model <id>, names the model in its provider and usage; no model stays as before', async () => {
  const { home, qHome } = homes();
  const argvs = [];
  const run = makeFakeAntigravityRunner({ v: 1, ok: true }, { onCall: (a) => argvs.push(a) });
  const port = antigravityPort({ deps: { scarloopHome: qHome, homeDir: home }, run, model: OPUS, purpose: 'formalizer' });
  assert.equal(port.provider, 'acp:antigravity:' + OPUS);
  assert.deepEqual(JSON.parse(await port.call({ system: 'S', user: 'U', maxTokens: 100 })), { v: 1, ok: true });
  assert.deepEqual(argvs[0].slice(0, 7), ['acp', 'run', 'antigravity', '--model', OPUS, '--auto', '--folder']);
  assert.ok(argvs[0][7].startsWith(home + '/'));
  assert.match(argvs[0][8], /JSON object only/);
  const u = usageRows(qHome);
  assert.equal(u[0].purpose, 'formalizer');
  assert.equal(u[0].provider, 'acp:antigravity:' + OPUS);
  assert.equal(u[0].model, OPUS);

  const bare = antigravityPort({ deps: { scarloopHome: qHome, homeDir: home }, run });
  assert.equal(bare.provider, 'acp:antigravity');
  await bare.call({ system: 'S', user: 'U', maxTokens: 100 });
  assert.deepEqual(argvs[1].slice(0, 5), ['acp', 'run', 'antigravity', '--auto', '--folder']);
  assert.equal(modelOf(argvs[1]), null);
  assert.equal(usageRows(qHome)[1].purpose, 'reviewer');
});

test('PORTS-AG-PROMPT-TOO-LONG: a prompt over the acp run task limit is refused with its length, never cut and never sent', async () => {
  const { home, qHome } = homes();
  let calls = 0;
  const port = antigravityPort({ deps: { scarloopHome: qHome, homeDir: home }, run: async () => { calls += 1; return { code: 0, stdout: '', stderr: '{}' }; }, model: OPUS, purpose: 'typer' });
  await assert.rejects(() => port.call({ system: 'S', user: 'x'.repeat(20_001), maxTokens: 100 }), (e) => {
    assert.ok(e instanceof FormalizerPortError);
    assert.equal(e.code, 'prompt_too_long');
    assert.match(e.message, /typer prompt for Antigravity is \d+ characters, over the 20000/);
    return true;
  });
  assert.equal(calls, 0);
});

test('PORTS-AG-TYPER-DEFAULT: with F on an Antigravity model and no typer named, the typer runs on the SAME model (no acp:claude); every call carries its --model', async () => {
  assert.equal(typeof familyOf, 'function', 'the steps bundle exports familyOf (rebuild dist/steps.mjs)');
  const { home, qHome } = homes();
  const argvs = [];
  const { made, makeAcpProvider } = countingAcp();
  const deps = { scarloopHome: qHome, homeDir: home, makeAcpProvider, runCli: makeFakeAntigravityRunner({ v: 1 }, { onCall: (a) => argvs.push(a) }) };
  const ports = await buildFormalizerPorts({ deps, formalizer: 'antigravity:' + OPUS, reviewer: 'antigravity:' + GPT, familyOf });
  assert.equal(ports.f.provider, 'acp:antigravity:' + OPUS);
  assert.equal(ports.typer.provider, 'acp:antigravity:' + OPUS);
  assert.equal(ports.reviewer.provider, 'acp:antigravity:' + GPT);
  assert.equal(made.n, 0, 'the person\'s Claude was not even opened');
  await ports.f.call({ system: 'F', user: 'f', maxTokens: 10 });
  await ports.typer.call({ system: 'T', user: 't', maxTokens: 10 });
  await ports.reviewer.call({ system: 'R', user: 'r', maxTokens: 10 });
  assert.deepEqual(argvs.map(modelOf), [OPUS, OPUS, GPT]);
  assert.deepEqual(usageRows(qHome).map((r) => [r.purpose, r.model]), [['formalizer', OPUS], ['typer', OPUS], ['reviewer', GPT]]);
  const ex = readFileSync(join(qHome, 'data', 'procedures', 'exchanges.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(ex.map((r) => [r.purpose, r.provider]), [['formalizer', 'acp:antigravity:' + OPUS], ['typer', 'acp:antigravity:' + OPUS], ['reviewer', 'acp:antigravity:' + GPT]]);

  // A typer named explicitly wins; acp:claude is used only when asked.
  const t2 = await buildFormalizerPorts({ deps, formalizer: 'antigravity:' + OPUS, typer: 'acp:claude', reviewer: 'antigravity:' + GPT, familyOf });
  assert.equal(t2.typer.provider, 'acp:claude');
  assert.equal(made.n, 1);
});

test('PORTS-AG-SAME-FAMILY: F and a reviewer of the same family are refused before any port is built or any model is called', async () => {
  assert.equal(typeof familyOf, 'function', 'the steps bundle exports familyOf (rebuild dist/steps.mjs)');
  const { home, qHome } = homes();
  let runs = 0;
  const { made, makeAcpProvider } = countingAcp();
  const deps = { scarloopHome: qHome, homeDir: home, makeAcpProvider, runCli: async () => { runs += 1; return { code: 0, stdout: '', stderr: '{}' }; } };
  const refused = (e) => e instanceof FormalizerPortError && e.code === 'same_family' && /same model family \(anthropic\)/.test(e.message) && /Nothing ran/.test(e.message);
  await assert.rejects(() => buildFormalizerPorts({ deps, formalizer: 'antigravity:' + OPUS, reviewer: 'antigravity:' + SONNET, familyOf }), refused);
  // The person's own Claude as F and a Claude reached through Antigravity as reviewer: the same family too.
  await assert.rejects(() => buildFormalizerPorts({ deps, reviewer: 'antigravity:' + SONNET, familyOf }), refused);
  await assert.rejects(() => buildFormalizerPorts({ deps, formalizer: 'antigravity:gemini-4-argon-medium', reviewer: 'antigravity', familyOf }), /same model family \(google\)/);
  assert.equal(runs, 0);
  assert.equal(made.n, 0);
  // Different families pass the early check.
  const ok = await buildFormalizerPorts({ deps, formalizer: 'antigravity:' + OPUS, reviewer: 'antigravity:' + GPT, familyOf });
  assert.equal(ok.reviewer.provider, 'acp:antigravity:' + GPT);
  // --single-family keeps working (no reviewer, no family check).
  const sf = await buildFormalizerPorts({ deps, formalizer: 'antigravity:' + OPUS, reviewer: 'antigravity:' + SONNET, singleFamily: true, familyOf });
  assert.equal(sf.reviewer, null);
});

test('PROC-AG-PARSE: the model flags parse, an id not on the menu or of the wrong shape is refused at parse time, defaults are unchanged', () => {
  const d = parseDraftArgs(['do', 'it']);
  assert.deepEqual(d, { words: ['do', 'it'], file: null, reviewer: undefined, singleFamily: false, startQwen: false });
  const a = parseDraftArgs(['w', '--formalizer', 'antigravity:' + OPUS, '--typer', 'acp:claude', '--reviewer', 'antigravity:' + GPT]);
  assert.equal(a.formalizer, 'antigravity:' + OPUS);
  assert.equal(a.typer, 'acp:claude');
  assert.equal(a.reviewer, 'antigravity:' + GPT);
  assert.equal(parseDraftArgs(['w', '--reviewer', 'antigravity']).reviewer, 'antigravity');
  assert.match(parseDraftArgs(['w', '--formalizer', 'antigravity:claude-opus-9']).error, /--formalizer: Antigravity offers no model "claude-opus-9"/);
  assert.match(parseDraftArgs(['w', '--typer', 'antigravity:bad id']).error, /not a model id/);
  assert.match(parseDraftArgs(['w', '--reviewer', 'antigravity:nope']).error, /offers no model "nope"/);
  assert.match(parseDraftArgs(['w', '--formalizer', 'gemini']).error, /--formalizer must be acp:claude or antigravity:<model>/);
  assert.match(parseDraftArgs(['w', '--typer']).error, /--typer needs a value/);
  assert.match(PROCEDURE_USAGE, /--formalizer acp:claude\|antigravity:<model>/);
  assert.match(PROCEDURE_USAGE, /--typer acp:claude\|antigravity:<model>/);
  assert.match(PROCEDURE_USAGE, /--reviewer qwen\|antigravity\|antigravity:<model>/);
});

test('PROC-AG-CLI: procedure draft on Antigravity models end to end (fakes): each role\'s call carries its --model; an unknown id and a same-family pair are refused with zero calls', async () => {
  const { home, qHome } = homes();
  const cwd = mkdtempSync(join(tmpdir(), 'proc-cwd-'));
  const argvs = [];
  const bundle = await makeFakeBundle({
    onDraft: async (args, ports) => {
      await ports.f.call({ system: 'F', user: 'f', maxTokens: 10 });
      await ports.typer.call({ system: 'T', user: 't', maxTokens: 10 });
      await ports.reviewer.call({ system: 'R', user: 'r', maxTokens: 10 });
      const { pending, screen } = makeFakePending({ words: args.words, formalizer: ports.f.provider, reviewer: ports.reviewer.provider });
      return { status: 'ready', pending, screen, stats: { fTurns: 1, r1Turns: 1, r2Turns: 0, typerTurns: 1, repairs: 0, stagesRun: ['S0'], ms: 1 } };
    },
  });
  const { made, makeAcpProvider } = countingAcp();
  const deps = { ...makeDeps({ home: qHome, cwd, homeDir: home }), pretty: null, loadSteps: async () => bundle, makeAcpProvider,
    runCli: makeFakeAntigravityRunner({ v: 1 }, { onCall: (a) => argvs.push(a) }) };
  const words = 'when I ship a release: bump version, write notes';

  const r = await main(['procedure', 'draft', words, '--formalizer', 'antigravity:' + OPUS, '--reviewer', 'antigravity:' + GPT], deps);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(argvs.map(modelOf), [OPUS, OPUS, GPT]);
  assert.equal(made.n, 0);
  assert.deepEqual(usageRows(qHome).map((u) => u.model), [OPUS, OPUS, GPT]);

  const before = argvs.length;
  const bad = await main(['procedure', 'draft', words, '--formalizer', 'antigravity:claude-opus-9'], deps);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /offers no model "claude-opus-9"/);

  const same = await main(['procedure', 'draft', words, '--formalizer', 'antigravity:' + OPUS, '--reviewer', 'antigravity:' + SONNET], deps);
  assert.equal(same.code, 7);
  assert.match(same.stderr, /same model family/);
  assert.equal(argvs.length, before, 'no model call was made');
  assert.equal(bundle.calls.draft.length, 1, 'the draft never started');
  assert.equal(made.n, 0);
});
