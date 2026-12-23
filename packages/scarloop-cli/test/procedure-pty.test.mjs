// `/steps` NO PROCEDURE draft-and-confirm flow in a REAL pseudo-terminal: real REPL, real input box, real tty,
// keys sent as a person types them, and a FAKE formalizer seam (no real model, no spawn of a model, no network).
// Skipped, saying so, where a pty cannot be opened.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NO_PROCEDURE_OFFER } from '../src/steps.mjs';
import { makeFakePending } from './procedure-fakes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const strip = (t) => t.replace(/\u001b\][^\u0007]*\u0007/g, '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'proc-pty-fx-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'index.mjs'), 'export const x = 1;\n');
  return dir;
}

function makeRunnerScript(dir, logFile) {
  const cliUrl = pathToFileURL(join(root, 'src', 'cli.mjs')).href;
  const depsUrl = pathToFileURL(join(root, 'src', 'deps.mjs')).href;
  const pkgUrl = pathToFileURL(join(root, 'package.json')).href;
  const fakesUrl = pathToFileURL(join(here, 'procedure-fakes.mjs')).href;
  const runner = join(dir, 'pty-runner.mjs');
  const script = [
    `import { appendFileSync } from 'node:fs';`,
    `import { main } from ${JSON.stringify(cliUrl)};`,
    `import { realDeps } from ${JSON.stringify(depsUrl)};`,
    `import { makeFakeBundle, makeFakePorts } from ${JSON.stringify(fakesUrl)};`,
    `const logFile = ${JSON.stringify(logFile)};`,
    `const bundle = await makeFakeBundle({ id: 'ship_release', cls: 'ship_release' });`,
    `const origDraft = bundle.draftProcedure;`,
    `bundle.draftProcedure = async (args, ports, env) => {`,
    `  appendFileSync(logFile, JSON.stringify({ ev: 'draft', words: args.words }) + '\\n');`,
    `  return origDraft(args, ports, env);`,
    `};`,
    `const deps = {`,
    `  ...realDeps(${JSON.stringify(pkgUrl)}),`,
    `  loadRuntime: async () => ({ SARVAM_MODELS: {} }),`,
    `  loadSteps: async () => bundle,`,
    `  formalizerPorts: async () => makeFakePorts(),`,
    `  stepsWriter: async () => ({ calls: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, async write() { this.calls += 1; return { v: 1, class: null, has: [], lacks: [], wants: [] }; } }),`,
    `};`,
    `await main([], deps);`,
  ].join('\n') + '\n';
  writeFileSync(runner, script);
  return runner;
}

function drive(steps, { cwd }) {
  const home = mkdtempSync(join(tmpdir(), 'qv-proc-pty-'));
  const scarloopHome = join(home, '.scarloop');
  const logFile = join(home, 'formalizer.jsonl');
  const runner = makeRunnerScript(home, logFile);
  const stepsFile = join(home, 'steps.json');
  writeFileSync(stepsFile, JSON.stringify(steps));
  const r = spawnSync(
    'python3',
    [join(here, 'fixtures', 'pty-drive.py'), cwd, home, stepsFile, '--', process.execPath, runner],
    { encoding: 'utf8', timeout: 90_000, env: { ...process.env, HOME: home, SCARLOOP_HOME: scarloopHome } },
  );
  if (r.error || r.status !== 0) return { skip: String(r.error?.message ?? r.stderr).slice(0, 200) };
  return {
    raw: Buffer.from(JSON.parse(r.stdout).raw, 'base64').toString('utf8'),
    home,
    scarloopHome,
    logFile,
  };
}

test('PROC-PTY-YES-AND-NO: in a real terminal, /steps NO PROCEDURE offers draft -> yes -> code writes trial file; no writes nothing and never calls formalizer', (t) => {
  const cwd = fixtureRepo();
  const probe = drive([['wait', 0.1]], { cwd });
  if (probe.skip) { t.skip('no pseudo-terminal here: ' + probe.skip); return; }

  const words = 'when I ship a release: bump version, write notes';
  const expectedCode = makeFakePending({ id: 'ship_release', cls: 'ship_release', words }).screen.code;

  // Run 1: /steps hits NO PROCEDURE -> yes -> type confirm code -> trial file exists
  const yesRun = drive([
    ['wait', 2.5],
    ['send', '/steps ' + words + '\r'],
    ['wait', 2.5],
    ['send', 'yes\r'],
    ['wait', 1.5],
    ['send', expectedCode + '\r'],
    ['wait', 1.5],
  ], { cwd });
  assert.ok(!yesRun.skip, 'yes run executed');
  const yesText = strip(yesRun.raw);
  assert.match(yesText, /NO PROCEDURE/);
  assert.ok(yesText.includes(NO_PROCEDURE_OFFER), 'offer sentence shown in PTY: ' + yesText);
  assert.ok(yesText.includes('to confirm this trial procedure, type code: ' + expectedCode), 'confirm screen shown in PTY: ' + yesText);
  assert.match(yesText, /kept as a trial procedure for you: ship_release/);
  const trialFile = join(yesRun.scarloopHome, 'data', 'procedures', 'user', 'ship_release.json');
  assert.equal(existsSync(trialFile), true, 'confirmed trial file exists: ' + trialFile);
  const yesLogs = readFileSync(yesRun.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(yesLogs.length, 1, 'fake formalizer was called once on yes');

  // Run 2: /steps hits NO PROCEDURE -> no -> nothing written and fake formalizer was NEVER called
  const noRun = drive([
    ['wait', 2.5],
    ['send', '/steps ' + words + '\r'],
    ['wait', 2.5],
    ['send', 'no\r'],
    ['wait', 1.5],
  ], { cwd });
  assert.ok(!noRun.skip, 'no run executed');
  const noText = strip(noRun.raw);
  assert.match(noText, /NO PROCEDURE/);
  assert.ok(noText.includes(NO_PROCEDURE_OFFER), 'offer sentence shown in PTY on second run');
  assert.match(noText, /nothing was drafted and nothing ran/);
  assert.equal(existsSync(join(noRun.scarloopHome, 'data', 'procedures')), false, 'nothing was written under data/procedures');
  assert.equal(existsSync(noRun.logFile), false, 'fake formalizer was never called on no');
});
