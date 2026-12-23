// test helper: a scripted fake of the person's local harness for the agent router tests (t.router.escalate,
// t.router.cap). It gives a `harnessStream(socket, path, body, onEvent, ms)` and a `harnessRequest(socket, method,
// path, body, ms)` with the real signatures (src/harness-client.mjs), driven by a list of scripted attempts, and
// records every request body so a test can check that the agent was never asked to run the check and that every run
// names an ACP_AGENTS key and a model. Also a scripted check, a scripted `git status --porcelain` and the router deps.
// No network, no real agent, no model: nothing here starts a process or opens a socket.
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpRunOnce } from '../src/acp-command.mjs';

/** The fixed clock of every router test (UTC; the machine's zone is never read). */
export const NOW = () => new Date(Date.UTC(2026, 10, 24, 4, 30, 0));
const PROBED_AT = '2026-11-24T04:00:00.000Z';

/** A small model table: one row per (size, family), one exact id each. */
export const MODEL_TABLE = Object.freeze({
  v: 1,
  rows: Object.freeze([
    Object.freeze({ id: 'm.small.ag', size: 'small', family: 'antigravity', choices: Object.freeze([Object.freeze({ id: 'gem-low' })]) }),
    Object.freeze({ id: 'm.small.cl', size: 'small', family: 'claude', choices: Object.freeze([Object.freeze({ id: 'cl-small' })]) }),
    Object.freeze({ id: 'm.medium.cl', size: 'medium', family: 'claude', choices: Object.freeze([Object.freeze({ id: 'cl-mid' })]) }),
    Object.freeze({ id: 'm.medium.ag', size: 'medium', family: 'antigravity', choices: Object.freeze([Object.freeze({ id: 'gem-high' })]) }),
    Object.freeze({ id: 'm.large.cl', size: 'large', family: 'claude', choices: Object.freeze([Object.freeze({ id: 'cl-big' })]) }),
    Object.freeze({ id: 'm.large.ag', size: 'large', family: 'antigravity', choices: Object.freeze([Object.freeze({ id: 'gem-max' })]) }),
  ]),
});

/** What each family offers (the probe results the router reads). */
export const PROBES = Object.freeze({
  claude: Object.freeze({ family: 'claude', offered: Object.freeze(['cl-small', 'cl-mid', 'cl-big']), agentVersion: null, at: PROBED_AT, error: null }),
  antigravity: Object.freeze({ family: 'antigravity', offered: Object.freeze(['gem-low', 'gem-high', 'gem-max']), agentVersion: null, at: PROBED_AT, error: null }),
});

/** The person's list (the default list's shape): small tries antigravity first, medium and large claude first. */
export const LIST = Object.freeze({
  v: 1,
  families: Object.freeze(['claude', 'antigravity']),
  order: Object.freeze({
    small: Object.freeze(['antigravity', 'claude']),
    medium: Object.freeze(['claude', 'antigravity']),
    large: Object.freeze(['claude', 'antigravity']),
  }),
});

/**
 * The scripted harness. attempts: one entry per POST /v1/acp-runs, in order; `rest` (optional) answers every run after
 * the list ends (without it, a run past the list throws, so a loop shows up as a failure).
 * Attempt fields: status (default 200), code, error, offered, stopReason (default 'end_turn'), model (the confirmed id;
 * default the one asked), offeredModels, started (true | false | 'before-model-check'; default true on 200, false
 * otherwise), restorePoint (default {run:'r-<n>', files:['README.md']}; null allowed), writes (default 1), unasked
 * (default []), permissions (default null; {allowed, refused} like the harness), text, throwAfterStarted, interrupt.
 */
export function fakeHarness(attempts = [], { probes = PROBES, rest = null } = {}) {
  const requests = []; // every POST /v1/acp-runs body, in order
  const others = []; // every harnessRequest {method, path, body}
  const cancels = [];
  const interrupts = new Set();
  const socket = '/fake/harness.sock';
  let runs = 0;

  async function harnessStream(sock, path, body, onEvent) {
    if (path !== '/v1/acp-runs') throw new Error('the fake harness only knows POST /v1/acp-runs, got ' + path);
    requests.push({ socket: sock, path, body: JSON.parse(JSON.stringify(body)) });
    runs += 1;
    const n = runs;
    const a = attempts[n - 1] ?? rest;
    if (!a) throw new Error('no scripted attempt left (run ' + n + ')');
    const status = a.status ?? 200;
    const agent = body.agent;
    const asked = body.model ?? null;
    const confirmed = Object.hasOwn(a, 'model') ? a.model : asked;
    if (status === 0) return { status: 0, body: null };
    onEvent({ type: 'run', cancelToken: 'tok-' + n, agent, model: asked });
    if (a.started === 'before-model-check') {
      onEvent({ type: 'started', agent, model: confirmed });
      return { status: 502, body: { agent, model: asked, error: 'the agent did not confirm the model', code: 'MODEL_NOT_CONFIRMED' } };
    }
    const started = a.started ?? (status === 200);
    if (started) onEvent({ type: 'started', agent, model: confirmed });
    if (a.text) onEvent({ type: 'acp', kind: 'text', text: a.text });
    if (a.interrupt) {
      for (const fn of [...interrupts]) fn();
      await new Promise((r) => setImmediate(r));
      return { status: 502, body: { agent, model: confirmed, error: 'the run was cancelled', code: 'CANCELLED' } };
    }
    if (a.throwAfterStarted) throw new Error('the stream broke after started (scripted)');
    if (status !== 200) {
      return { status, body: { agent, model: asked, error: a.error ?? 'refused by the fake harness', ...(a.code !== undefined ? { code: a.code } : {}), ...(a.offered ? { offered: [...a.offered] } : {}) } };
    }
    return {
      status: 200,
      body: {
        agent,
        model: confirmed,
        stopReason: a.stopReason ?? 'end_turn',
        permissions: a.permissions ?? null,
        restorePoint: Object.hasOwn(a, 'restorePoint') ? a.restorePoint : { run: 'r-' + n, files: ['README.md'] },
        writes: a.writes ?? 1,
        unasked: a.unasked ?? [],
        offeredModels: a.offeredModels ?? (probes[agent]?.offered ? [...probes[agent].offered] : []),
      },
    };
  }

  async function harnessRequest(sock, method, path, body) {
    others.push({ method, path, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
    if (method === 'POST' && path === '/v1/acp-models') {
      const p = probes[body?.agent];
      return { status: 200, body: { agent: body?.agent, offered: p?.offered ? [...p.offered] : [], current: p?.offered?.[0] ?? null, agentInfo: null, probedAt: PROBED_AT } };
    }
    if (method === 'POST' && path === '/v1/agent-runs/cancel') { cancels.push(body); return { status: 200, body: { ok: true } }; }
    if (method === 'POST' && path === '/v1/agent-runs/answer') return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: 'not in the fake harness' } };
  }

  const onInterrupt = (fn) => { interrupts.add(fn); return () => interrupts.delete(fn); };
  return { socket, harnessStream, harnessRequest, onInterrupt, requests, others, cancels };
}

/** The scripted check: results in order ({exitCode, tail?, timedOut?}); the last one repeats. */
export function fakeCheck(results = []) {
  const calls = [];
  async function runCheck(cmd, folder) {
    calls.push({ cmd, folder });
    if (results.length === 0) throw new Error('the test gave no scripted check result');
    const r = results[Math.min(calls.length - 1, results.length - 1)];
    return { exitCode: r.exitCode, tail: r.tail ?? '', timedOut: r.timedOut ?? false };
  }
  return { runCheck, calls };
}

/** The scripted `git status --porcelain`: outputs in call order (the last repeats); [] means "not a git folder". */
export function fakeGit(outputs = []) {
  const calls = [];
  function git(folder, args) {
    calls.push({ folder, args: [...args] });
    if (outputs.length === 0) return null;
    return outputs[Math.min(calls.length - 1, outputs.length - 1)];
  }
  return { git, calls };
}

/** A fresh router home and a run folder (siblings in the temp folder, so neither holds the other). */
export function tempDirs() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'qrouter-home-')));
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'qrouter-proj-')));
  writeFileSync(join(folder, 'README.md'), '# demo\nTeh first line has a typo.\n');
  return { home, folder };
}

/**
 * Everything runTask needs, scripted. Returns {deps, fake, check, gitFake, plans, home, folder}. `plans` records every
 * plan the router handed to runOne (the real acpRunOnce over the fake harness).
 */
export function routerDeps({ attempts = [], rest = null, checks = [], gitOutputs = [], list = LIST, probes = PROBES, home, folder } = {}) {
  const dirs = home && folder ? { home, folder } : tempDirs();
  const fake = fakeHarness(attempts, { probes, rest });
  const check = fakeCheck(checks);
  const gitFake = fakeGit(gitOutputs);
  const plans = [];
  const ctx = { socket: fake.socket, harnessStream: fake.harnessStream, harnessRequest: fake.harnessRequest };
  const runOne = async (plan) => { plans.push(plan); return acpRunOnce(ctx, plan); };
  const deps = {
    runOne,
    runCheck: check.runCheck,
    git: gitFake.git,
    now: NOW,
    home: dirs.home,
    modelTable: MODEL_TABLE,
    list,
    probes,
    harnessRequest: (method, path, body) => fake.harnessRequest(fake.socket, method, path, body, 10_000),
    onInterrupt: fake.onInterrupt,
    terminal: null,
  };
  return { deps, fake, check, gitFake, plans, home: dirs.home, folder: dirs.folder };
}

/** The ledger lines of one task (complete JSON lines only), read from <home>/ledger.jsonl. */
export function ledgerLinesOf(home, taskId) {
  let text = '';
  try { text = readFileSync(join(home, 'ledger.jsonl'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); if (o && o.task === taskId) out.push(o); } catch { /* a half line is not counted */ }
  }
  return out;
}
