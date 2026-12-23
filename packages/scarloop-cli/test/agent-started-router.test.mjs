// t.harness.started_event again, with the REAL router (design draft 10, 3.10.1 (j) change 3 and (e) "Counting"): the
// real harness of src/harness.mjs (started by setupHarness of test/acp-codes-helpers.mjs, as
// test/acp-started-event.test.mjs starts it), the real harnessStream and harnessRequest of src/harness-client.mjs, the
// real acpRunOnce and the real runTask. The router counts `starts` only on the harness's `started` event: a confirmed
// run counts 1, a MODEL_NOT_CONFIRMED run counts 0, and an old harness (a scripted socket server that sends a 200
// result with no started) is refused with the self-check text. The agent is the existing scripted fake agent
// (test/fixtures/fake-acp-agent.mjs) under the names claude and antigravity. No network, no real agent, no model.
// (acp-started-event.test.mjs exports nothing, so only the helpers of acp-codes-helpers.mjs are imported.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpRunOnce } from '../src/acp-command.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { runTask } from '../src/agent-route.mjs';
import { fakeAgent, setupHarness } from './acp-codes-helpers.mjs';
import { MODEL_TABLE, NOW, PROBES, fakeCheck, fakeGit } from './fake-acp-run.mjs';

const SAY = JSON.stringify([{ do: 'say', text: 'the README typo is fixed' }]);
const NO_STARTED = 'the harness sent no started event (old harness?)';
const only = (family) => Object.freeze({ v: 1, families: [family], order: { small: [family], medium: [family], large: [family] } });

const agents = {
  claude: fakeAgent(['--models', 'cl-small,cl-mid,cl-big']),
  antigravity: fakeAgent(['--models', 'gem-low,gem-high,gem-max', '--model-confirm', 'other']),
};

function realDeps(socket, family) {
  const plans = [];
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'qrouter-home-')));
  const ctx = { socket, harnessStream, harnessRequest };
  return {
    plans,
    deps: {
      runOne: async (plan) => { plans.push(plan); return acpRunOnce(ctx, plan); },
      runCheck: fakeCheck([{ exitCode: 1 }]).runCheck,
      git: fakeGit([]).git,
      now: NOW,
      home,
      modelTable: MODEL_TABLE,
      list: only(family),
      probes: { [family]: PROBES[family] },
      harnessRequest: (method, path, body) => harnessRequest(socket, method, path, body, 30_000),
      onInterrupt: () => () => {},
      terminal: null,
    },
  };
}

test('t.harness.started_event: with the real router a confirmed run counts starts = 1', async (t) => {
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  const { deps, plans } = realDeps(c.h.socketPath, 'claude');
  const res = await runTask({ task: SAY, assignee: 'priya', folder: c.proj, size: 'small', mode: 'auto' }, deps);
  assert.equal(plans.length, 1, res.lines.join('\n'));
  assert.equal(plans[0].agent, 'claude');
  assert.equal(plans[0].model, 'cl-small');
  assert.equal(res.starts, 1, res.lines.join('\n'));
  assert.equal(res.attempts[0].started, true);
  assert.equal(res.attempts[0].model, 'cl-small', 'the confirmed id');
  assert.notEqual(res.outcome, 'refused', res.lines.join('\n'));
  assert.ok(!res.lines.join('\n').includes(NO_STARTED));
});

test('t.harness.started_event: with the real router a MODEL_NOT_CONFIRMED run counts starts = 0', async (t) => {
  const c = await setupHarness({ agents });
  t.after(() => c.h.stop());
  const { deps, plans } = realDeps(c.h.socketPath, 'antigravity');
  const res = await runTask({ task: SAY, assignee: 'priya', folder: c.proj, size: 'small', mode: 'auto' }, deps);
  assert.ok(plans.length >= 1, 'the router asked the harness');
  assert.equal(res.starts, 0, res.lines.join('\n'));
  assert.equal(res.judged, 0);
  assert.ok(res.attempts.length >= 1);
  assert.ok(res.attempts.every((a) => a.outcome === 'not_offered' && a.started === false), JSON.stringify(res.attempts));
  assert.equal(res.status, 'stopped');
});

test('t.harness.started_event: with the real router an old harness with no started is refused, "the harness sent no started event (old harness?)"', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qold-'));
  const sock = join(dir, 's.sock');
  let runs = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url !== '/v1/acp-runs') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not here"}'); return; }
      runs += 1;
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'run', cancelToken: 'tok-old-' + runs, agent: 'claude', model: 'cl-small' }) + '\n');
      res.write(JSON.stringify({ type: 'acp', kind: 'text', text: 'fixed the typo' }) + '\n');
      res.end(JSON.stringify({ type: 'result', status: 200, body: { agent: 'claude', model: 'cl-small', stopReason: 'end_turn', permissions: null, restorePoint: { run: 'r-old-1', files: ['README.md'] }, writes: 1, unasked: [] } }) + '\n');
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => new Promise((r) => server.close(r)));
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'qrouter-proj-')));
  writeFileSync(join(folder, 'README.md'), '# demo\nTeh first line has a typo.\n');
  const { deps, plans } = realDeps(sock, 'claude');
  const res = await runTask({ task: SAY, assignee: 'priya', folder, size: 'small', mode: 'auto' }, deps);
  assert.equal(runs, 1, 'one run, then the task stops');
  assert.equal(plans.length, 1);
  assert.equal(res.outcome, 'refused');
  assert.equal(res.status, 'stopped');
  assert.equal(res.starts, 0);
  assert.equal(res.judged, 0);
  assert.ok(res.lines.join('\n').includes(NO_STARTED), res.lines.join('\n'));
});
