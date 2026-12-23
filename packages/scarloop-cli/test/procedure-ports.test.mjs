// Tests for src/formalizer-ports.mjs: claudePort, qwenPort, qwenControl, antigravityPort, buildFormalizerPorts.
// All tests use fake seams only: no real model, no real spawn, no network.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FormalizerPortError,
  NO_SECOND_FAMILY_TEXT,
  antigravityPort,
  buildFormalizerPorts,
  claudePort,
  exchangesFileOf,
  qwenControl,
  qwenPort,
} from '../src/formalizer-ports.mjs';
import { tempHome } from './helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function fakeAcpProvider(reply = '{"v":1}', { name = 'acp', calls = [] } = {}) {
  return {
    name,
    acp: { stats: () => ({ sessions: 1 }) },
    async chat(req) {
      calls.push(req);
      if (typeof reply === 'function') return reply(req);
      return { content: reply, model: 'claude-sonnet', usage: { totalTokens: 30, input: 10, cachedRead: 0, cachedWrite: 0, output: 20, source: 'usage' } }; // The agent's own count
    },
  };
}

test('PORTS-ACP-ONLY: claudePort enforces acp provider, sends model-only toolChoice none and temperature 0, and writes usage.jsonl', async () => {
  const home = tempHome();
  const seen = [];
  const p = fakeAcpProvider('{"ok":true}', { calls: seen });
  const port = await claudePort({ deps: { scarloopHome: home }, provider: p, purpose: 'formalizer' });
  assert.equal(port.provider, 'acp:claude');
  const out = await port.call({ system: 'SYS', user: 'USR', maxTokens: 500 });
  assert.equal(out, '{"ok":true}');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolChoice, 'none');
  assert.equal(seen[0].temperature, 0);
  assert.equal(seen[0].maxTokens, 500);
  assert.deepEqual(seen[0].messages, [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USR' }]);

  const usageFile = join(home, 'data', 'steps', 'usage.jsonl');
  assert.equal(existsSync(usageFile), true, 'usage.jsonl written');
  const rows = readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, 'acp:claude');
  assert.equal(rows[0].purpose, 'formalizer');
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].usage.totalTokens, 30);

  // Refuses any provider whose name is not 'acp'
  await assert.rejects(
    () => claudePort({ deps: { scarloopHome: home }, provider: fakeAcpProvider('{}', { name: 'other' }) }),
    (e) => e instanceof FormalizerPortError && e.code === 'no_claude' && /acp:claude/.test(e.message),
  );

  // Refuses toolCalls reply
  const toolPort = await claudePort({
    deps: { scarloopHome: home },
    provider: fakeAcpProvider(() => ({ content: '', toolCalls: [{ name: 'shell.run', args: {} }] })),
  });
  await assert.rejects(() => toolPort.call({ system: 's', user: 'u', maxTokens: 100 }), /tool call/);
});

test('PORTS-QWEN: qwenPort calls /health and /v1/chat/completions with enable_thinking:false, temperature 0, no logprobs, and throws plain error when down', async () => {
  const requests = [];
  const fetchOk = async (url, init) => {
    requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"v":1,"examples":[]}' } }] }), { status: 200 });
  };
  const qp = qwenPort({ env: { SCARLOOP_QWEN_URL: 'http://127.0.0.1:8091' }, fetch: fetchOk });
  assert.equal(qp.provider, 'local-qwen');
  assert.equal(await qp.health(), true);
  const text = await qp.call({ system: 'R1 sys', user: 'R1 user', maxTokens: 400 });
  assert.equal(text, '{"v":1,"examples":[]}');

  assert.equal(requests[0].url, 'http://127.0.0.1:8091/health');
  assert.equal(requests[1].url, 'http://127.0.0.1:8091/v1/chat/completions');
  assert.equal(requests[1].body.temperature, 0);
  assert.deepEqual(requests[1].body.chat_template_kwargs, { enable_thinking: false });
  assert.equal('logprobs' in requests[1].body, false, 'no logprobs sent');
  assert.equal(requests[1].body.max_tokens, 400);

  const fetchDown = async () => { throw new Error('ECONNREFUSED'); };
  const down = qwenPort({ fetch: fetchDown });
  assert.equal(await down.health(), false);
  await assert.rejects(
    () => down.call({ system: 's', user: 'u', maxTokens: 100 }),
    (e) => e instanceof FormalizerPortError && e.code === 'qwen_not_running' && /scarloop procedure qwen start/.test(e.message),
  );
});

test('PORTS-QWEN-STOP-OWNED-ONLY: qwenControl starts only when unhealthy, writes pid file, stops owned server, and refuses to stop externally started server', async () => {
  const home = tempHome();
  const gguf = join(home, 'model.gguf');
  writeFileSync(gguf, 'fake');
  let healthy = false;
  const spawned = [];
  const killed = [];
  const alive = new Set();

  const fakeFetch = async (url) => {
    if (url.endsWith('/health')) return new Response(healthy ? 'ok' : 'down', { status: healthy ? 200 : 503 });
    return new Response('{}', { status: 404 });
  };
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    const pid = 42424;
    alive.add(pid);
    healthy = true;
    return { pid, unref() {}, once() {} };
  };
  const fakeKill = (pid, sig) => {
    if (sig === 0) {
      if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return;
    }
    killed.push({ pid, sig });
    alive.delete(pid);
    healthy = false;
  };

  const ctl = qwenControl({
    scarloopHome: home,
    env: { SCARLOOP_QWEN_GGUF: gguf },
    fetch: fakeFetch,
    spawn: fakeSpawn,
    kill: fakeKill,
    sleep: async () => {},
  });

  // Start when unhealthy -> spawns detached and writes pid file
  const s1 = await ctl.start();
  assert.equal(s1.ok, true);
  assert.equal(s1.started, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'llama-server');
  assert.equal(spawned[0].opts.detached, true);
  assert.ok(spawned[0].args.includes(gguf));
  assert.ok(spawned[0].args.includes('--alias') && spawned[0].args.includes('qwen'));
  assert.equal(existsSync(ctl.pidFile), true);

  // Start again when already healthy -> does NOT spawn a second server
  const s2 = await ctl.start();
  assert.equal(s2.ok, true);
  assert.equal(s2.started, false);
  assert.equal(s2.alreadyRunning, true);
  assert.equal(spawned.length, 1);

  const st = await ctl.status();
  assert.equal(st.running, true);
  assert.equal(st.owned, true);
  assert.equal(st.pid, 42424);

  // Stop owned server -> sends SIGTERM and removes pid file
  const stopOwned = await ctl.stop();
  assert.equal(stopOwned.ok, true);
  assert.equal(stopOwned.stopped, true);
  assert.equal(killed.length, 1);
  assert.equal(killed[0].pid, 42424);
  assert.equal(existsSync(ctl.pidFile), false);

  // External server is running (no pid file written by Scarloop) -> stop MUST REFUSE
  healthy = true;
  const stopExternal = await ctl.stop();
  assert.equal(stopExternal.ok, false, 'refuses to stop a server Scarloop did not start');
  assert.equal(stopExternal.stopped, false);
  assert.match(stopExternal.text, /not started by Scarloop/i);
  assert.equal(killed.length, 1, 'kill was not called for external server');
});

test('PORTS-ANTIGRAVITY-STDERR: antigravityPort reads reply JSON from stderr when stdout holds only the two acp summary lines, and logs usage', async () => {
  const home = tempHome();
  const qHome = join(home, '.scarloop');
  mkdirSync(qHome, { recursive: true });
  const argvs = [];
  const reply = { v: 1, examples: [{ request: 'Ship release 2.4', kind: 'positive' }] };
  const port = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async (argv) => {
      argvs.push(argv);
      return {
        code: 0,
        stdout: 'finished (antigravity, mode auto; 0 allowed, 0 refused)\nfiles changed: none\n',
        stderr: JSON.stringify(reply, null, 2) + '\n',
      };
    },
  });
  assert.equal(port.provider, 'acp:antigravity');
  const out = await port.call({ system: 'SYS', user: 'USR', maxTokens: 500 });
  assert.deepEqual(JSON.parse(out), reply);
  assert.equal(argvs.length, 1);
  assert.deepEqual(argvs[0].slice(0, 5), ['acp', 'run', 'antigravity', '--auto', '--folder']);
  assert.ok(argvs[0][5].startsWith(home + '/'), 'scratch folder is inside homeDir');
  assert.match(argvs[0][6], /JSON object only/i);

  const usage = readFileSync(join(qHome, 'data', 'steps', 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(usage[0].provider, 'acp:antigravity');
  assert.equal(usage[0].ok, true);
});

test('PORTS-ANTIGRAVITY-STDOUT: antigravityPort still reads JSON on stdout only, reports which streams were empty when neither has JSON, and keeps exit-code failure', async () => {
  const home = tempHome();
  const qHome = join(home, '.scarloop');
  mkdirSync(qHome, { recursive: true });

  // JSON on stdout only still works
  const stdoutPort = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({
      code: 0,
      stdout: 'Sure:\n{"v":1,"examples":[{"request":"a","kind":"positive"}]}\nfinished (antigravity, mode auto)\nfiles changed: none\n',
      stderr: '',
    }),
  });
  const out = await stdoutPort.call({ system: 'SYS', user: 'USR', maxTokens: 500 });
  assert.deepEqual(JSON.parse(out), { v: 1, examples: [{ request: 'a', kind: 'positive' }] });

  // Neither stream holds JSON: stderr empty (stdout has only summary lines)
  const emptyErrPort = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({
      code: 0,
      stdout: 'finished (antigravity, mode auto; 0 allowed, 0 refused)\nfiles changed: none\n',
      stderr: '',
    }),
  });
  await assert.rejects(
    () => emptyErrPort.call({ system: 'SYS', user: 'USR', maxTokens: 100 }),
    (e) => e instanceof FormalizerPortError && e.code === 'antigravity_no_json'
      && /no JSON object/i.test(e.message) && /stderr was empty/i.test(e.message),
  );

  // Neither stream holds JSON: both streams empty
  const bothEmptyPort = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
  });
  await assert.rejects(
    () => bothEmptyPort.call({ system: 'SYS', user: 'USR', maxTokens: 100 }),
    (e) => e instanceof FormalizerPortError && e.code === 'antigravity_no_json'
      && /stdout and stderr were empty/i.test(e.message),
  );

  // Neither stream holds JSON: stdout empty, stderr plain text
  const emptyOutPort = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({ code: 0, stdout: '', stderr: 'I cannot help with that today.' }),
  });
  await assert.rejects(
    () => emptyOutPort.call({ system: 'SYS', user: 'USR', maxTokens: 100 }),
    (e) => e instanceof FormalizerPortError && e.code === 'antigravity_no_json'
      && /stdout was empty/i.test(e.message),
  );

  // Exit-code failure path unchanged
  const failPort = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({ code: 7, stdout: '', stderr: 'scarloop: Antigravity (Google) is not installed\n' }),
  });
  await assert.rejects(
    () => failPort.call({ system: 'SYS', user: 'USR', maxTokens: 100 }),
    (e) => e instanceof FormalizerPortError && e.code === 'antigravity_failed'
      && /exit 7/.test(e.message) && /not installed/i.test(e.message),
  );
});

test('PORTS-ANTIGRAVITY-STDERR-PROGRESS: antigravityPort extracts pretty-printed multi-line JSON after progress and step event lines on stderr, and never accepts JSON from an event line alone', async () => {
  const home = tempHome();
  const qHome = join(home, '.scarloop');
  mkdirSync(qHome, { recursive: true });

  const expected = {
    v: 1,
    steps: [
      { item: 1, from: [1], depends_on: [] },
      { item: 2, from: [2], depends_on: [1] },
    ],
  };
  const stderrWithProgress = [
    '  acp.read UNCERTAIN by local.acp-permission@1  {"path":"scratch"}',
    '  file.read VERIFIED by local_files.allow_read@1  notes.txt',
    'Reviewing the steps now:',
    JSON.stringify(expected, null, 2),
  ].join('\n') + '\n';

  const port = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({
      code: 0,
      stdout: 'finished (antigravity, mode auto; 1 allowed, 0 refused)\nfiles changed: none\n',
      stderr: stderrWithProgress,
    }),
  });
  const out = await port.call({ system: 'R2 SYS', user: 'R2 USR', maxTokens: 500 });
  assert.deepEqual(JSON.parse(out), expected);

  // Step event line carrying JSON with no agent reply MUST NOT be accepted as the agent's JSON
  const eventOnlyPort = antigravityPort({
    deps: { scarloopHome: qHome, homeDir: home },
    run: async () => ({
      code: 0,
      stdout: 'finished (antigravity, mode auto; 1 allowed, 0 refused)\nfiles changed: none\n',
      stderr: '  acp.read UNCERTAIN by local.acp-permission@1  {"path":"scratch"}\n',
    }),
  });
  await assert.rejects(
    () => eventOnlyPort.call({ system: 'R2 SYS', user: 'R2 USR', maxTokens: 100 }),
    (e) => e instanceof FormalizerPortError && e.code === 'antigravity_no_json',
  );
});

test('PORTS-DEFAULT-QWEN: buildFormalizerPorts defaults reviewer to local Qwen and builds a separate acp:claude typer', async () => {
  const home = tempHome();
  let made = 0;
  const deps = {
    scarloopHome: home,
    makeAcpProvider: async () => { made += 1; return fakeAcpProvider('{}'); },
    fetch: async (url) => new Response('ok', { status: url.endsWith('/health') ? 200 : 404 }),
  };
  const ports = await buildFormalizerPorts({ deps });
  assert.equal(ports.f.provider, 'acp:claude');
  assert.equal(ports.typer.provider, 'acp:claude');
  assert.notEqual(ports.f, ports.typer, 'typer is another claudePort');
  assert.equal(made, 2);
  assert.equal(ports.reviewer?.provider, 'local-qwen');
});

test('PORTS-SINGLE-FAMILY-FLAG: unreachable reviewer throws exact contract text unless singleFamily is true', async () => {
  const home = tempHome();
  const deps = {
    scarloopHome: home,
    makeAcpProvider: async () => fakeAcpProvider('{}'),
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  };
  await assert.rejects(
    () => buildFormalizerPorts({ deps }),
    (e) => e instanceof FormalizerPortError && e.code === 'no_reviewer' && e.message === NO_SECOND_FAMILY_TEXT,
  );
  // Even passing reviewer: null without singleFamily: true is refused
  await assert.rejects(
    () => buildFormalizerPorts({ deps, reviewer: null, singleFamily: false }),
    (e) => e instanceof FormalizerPortError && e.code === 'no_reviewer' && e.message === NO_SECOND_FAMILY_TEXT,
  );
  // Explicit singleFamily: true succeeds with reviewer: null
  const sf = await buildFormalizerPorts({ deps, singleFamily: true });
  assert.equal(sf.reviewer, null);
  assert.equal(sf.f.provider, 'acp:claude');
  assert.equal(sf.typer.provider, 'acp:claude');
});

test('PORTS-EXCHANGES-LOG: buildFormalizerPorts logs every f, typer and reviewer call to exchanges.jsonl (mode 0600, reply or error) and swallows write failures', async () => {
  const home = tempHome();
  const qHome = join(home, '.scarloop');
  mkdirSync(qHome, { recursive: true });
  let tick = Date.parse('2026-11-20T08:00:00.000Z');
  const now = () => { const t = tick; tick += 25; return t; };

  const boom = new Error('acp boom');
  let acpMade = 0;
  let fCalls = 0;
  const makeAcpProvider = async () => {
    const idx = acpMade++;
    if (idx === 0) {
      return fakeAcpProvider(() => {
        fCalls += 1;
        if (fCalls === 1) {
          return { content: '{"v":1,"class":"ship_release"}', model: 'claude-sonnet', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, estimated: true } };
        }
        throw boom;
      });
    }
    return fakeAcpProvider('{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}');
  };

  let qwenCalls = 0;
  const fetch = async (url) => {
    if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
    qwenCalls += 1;
    if (qwenCalls === 1) {
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"v":1,"examples":[]}' } }] }), { status: 200 });
    }
    return new Response('err', { status: 500 });
  };

  const ports = await buildFormalizerPorts({ deps: { scarloopHome: qHome, homeDir: home, now, makeAcpProvider, fetch } });
  assert.equal(await ports.f.call({ system: 'F-SYS', user: 'F-USR', maxTokens: 512 }), '{"v":1,"class":"ship_release"}');
  assert.equal(await ports.typer.call({ system: 'T-SYS', user: 'T-USR', maxTokens: 256 }), '{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}');
  assert.equal(await ports.reviewer.call({ system: 'R1-SYS', user: 'R1-USR', maxTokens: 400 }), '{"v":1,"examples":[]}');

  let caught = null;
  try {
    await ports.f.call({ system: 'F-SYS-2', user: 'F-USR-2', maxTokens: 300 });
  } catch (e) {
    caught = e;
  }
  assert.equal(caught, boom, 'throwing port call still throws the exact same error');

  await assert.rejects(
    () => ports.reviewer.call({ system: 'R2-SYS', user: 'R2-USR', maxTokens: 400 }),
    (e) => e instanceof FormalizerPortError && e.code === 'qwen_not_running',
  );

  const agPorts = await buildFormalizerPorts({
    deps: {
      scarloopHome: qHome,
      homeDir: home,
      now,
      makeAcpProvider: async () => fakeAcpProvider('{}'),
      runCli: async () => ({
        code: 0,
        stdout: 'finished (antigravity, mode auto; 0 allowed, 0 refused)\nfiles changed: none\n',
        stderr: '{"v":1,"ok":true}\n',
      }),
    },
    reviewer: 'antigravity',
  });
  assert.equal(await agPorts.reviewer.call({ system: 'AG-SYS', user: 'AG-USR', maxTokens: 600 }), '{"v":1,"ok":true}');

  const exchangesFile = join(qHome, 'data', 'procedures', 'exchanges.jsonl');
  assert.equal(exchangesFileOf(qHome), exchangesFile);
  assert.equal(existsSync(exchangesFile), true, 'exchanges.jsonl exists');
  assert.equal(statSync(exchangesFile).mode & 0o777, 0o600, 'exchanges.jsonl is mode 0600');

  const rows = readFileSync(exchangesFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.v, 1);
    assert.ok(typeof row.at === 'string' && row.at.startsWith('2026-11-20T08:00:00.'), 'at uses deps clock: ' + row.at);
    assert.equal(typeof row.ms, 'number');
    assert.ok(row.ms >= 0);
  }

  assert.equal(rows[0].purpose, 'formalizer');
  assert.equal(rows[0].provider, 'acp:claude');
  assert.equal(rows[0].system, 'F-SYS');
  assert.equal(rows[0].user, 'F-USR');
  assert.equal(rows[0].maxTokens, 512);
  assert.equal(rows[0].reply, '{"v":1,"class":"ship_release"}');
  assert.equal('error' in rows[0], false);

  assert.equal(rows[1].purpose, 'typer');
  assert.equal(rows[1].provider, 'acp:claude');
  assert.equal(rows[1].reply, '{"v":1,"class":"ship_release","has":[],"lacks":[],"wants":[]}');
  assert.equal('error' in rows[1], false);

  assert.equal(rows[2].purpose, 'reviewer');
  assert.equal(rows[2].provider, 'local-qwen');
  assert.equal(rows[2].reply, '{"v":1,"examples":[]}');
  assert.equal('error' in rows[2], false);

  assert.equal(rows[3].purpose, 'formalizer');
  assert.equal(rows[3].provider, 'acp:claude');
  assert.equal(rows[3].system, 'F-SYS-2');
  assert.equal(rows[3].user, 'F-USR-2');
  assert.equal(rows[3].maxTokens, 300);
  assert.equal(rows[3].error, 'acp boom');
  assert.equal('reply' in rows[3], false);

  assert.equal(rows[4].purpose, 'reviewer');
  assert.equal(rows[4].provider, 'local-qwen');
  assert.match(rows[4].error, /answered status 500/);
  assert.equal('reply' in rows[4], false);

  assert.equal(rows[5].purpose, 'reviewer');
  assert.equal(rows[5].provider, 'acp:antigravity');
  assert.equal(rows[5].system, 'AG-SYS');
  assert.equal(rows[5].user, 'AG-USR');
  assert.equal(rows[5].maxTokens, 600);
  assert.equal(rows[5].reply, '{"v":1,"ok":true}');
  assert.equal('error' in rows[5], false);

  // Unwritable directory must never change a succeeding or throwing call's outcome
  const badHome = tempHome();
  mkdirSync(join(badHome, 'data'), { recursive: true });
  writeFileSync(join(badHome, 'data', 'procedures'), 'blocks-directory');
  const badErr = new Error('upstream failure');
  let badTurn = 0;
  const badPorts = await buildFormalizerPorts({
    deps: {
      scarloopHome: badHome,
      makeAcpProvider: async () => fakeAcpProvider(() => {
        badTurn += 1;
        if (badTurn === 1) return { content: '{"v":1,"ok":true}', model: 'claude-sonnet', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, estimated: true } };
        throw badErr;
      }),
    },
    singleFamily: true,
  });
  assert.equal(await badPorts.f.call({ system: 'S', user: 'U', maxTokens: 100 }), '{"v":1,"ok":true}');
  let badCaught = null;
  try {
    await badPorts.f.call({ system: 'S2', user: 'U2', maxTokens: 100 });
  } catch (e) {
    badCaught = e;
  }
  assert.equal(badCaught, badErr, 'unwritable directory does not change a throwing call outcome');
});

test('PORTS-NO-OWN-MODEL: formalizer-ports.mjs and procedure.mjs never import or reference Sarvam, DeepSeek, OpenAI, Anthropic, or API keys', () => {
  for (const f of ['formalizer-ports.mjs', 'procedure.mjs']) {
    const code = readFileSync(join(here, '..', 'src', f), 'utf8').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(
      code,
      /SarvamProvider|AnthropicProvider|OpenAICompatible|SARVAM_API_KEY|ANTHROPIC_API_KEY|OPENAI|keys\.read|loadKey|makeProvider|sarvam|deepseek|whatsapp|instagram|messenger|slack/i,
      f,
    );
  }
});
