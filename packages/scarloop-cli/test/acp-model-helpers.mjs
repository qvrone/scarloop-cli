// test fixtures (NOT a test file). Nothing here calls a real model, a real Claude or a real network: the "adapter" is
// a one-line script named claude-agent-acp in a temp folder, which starts test/fixtures/fake-acp-agent.mjs with a
// config file; every prompt it receives is written to a log the tests read back (the spawn log is the evidence, never
// the code's own counters).
import './temp-root.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODE_GOAL, CODE_TASK, doorSetup, fakeKeychain } from './front-helpers.mjs';

export const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
export const ACP = 'acp:claude';
export { CODE_GOAL, CODE_TASK };

/** The keys of the three providers a run could fall back to. All present: a fallback must be possible for the tests to mean anything. */
export const MODEL_KEYS = Object.freeze({ SARVAM_API_KEY: 'sk-sarvam-PLANTED', ANTHROPIC_API_KEY: 'sk-anthropic-PLANTED', OPENAI_COMPAT_API_KEY: 'sk-openai-PLANTED' });

// ---- the replies a scripted Claude gives, one per prompt it receives (in order, the last repeats) ----
/** The model's JSON form for "run these tools". */
export const callTools = (...calls) => JSON.stringify({ tool_calls: calls.map(([name, args]) => ({ name, args })) });
/** The model's JSON form for "answer in words". */
export const answer = (content) => JSON.stringify({ content });
/** The door's goal, as the door's own writer expects it. */
export const doorGoal = (g = CODE_GOAL) => JSON.stringify(g);
/** The adapter is installed but nobody is signed in: it prints the sign-in message and exits. */
export const SIGNED_OUT = [{ do: 'exit', code: 1, stderr: 'Authentication required: please sign in to Claude Code (run `claude login`)' }];
/** The agent runs a tool of its OWN (Grep) in its own process, then answers anyway. The answer must be voided. */
export const usesOwnTool = (reply) => [{ do: 'silent', title: 'Grep "secret" in ~', kind: 'search' }, { do: 'say', text: reply }];

/** A folder with a fake `claude-agent-acp` on it, its config and its log. `dir` alone is the PATH that finds it. */
export function makeAdapter({ replies = [answer('ok')], modes = ['default', 'auto'], models, agentInfo, effort } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'acp-adapter-'));
  const dir = join(root, 'bin');
  mkdirSync(dir);
  const logFile = join(root, 'log.jsonl');
  const configFile = join(root, 'config.json');
  writeFileSync(configFile, JSON.stringify({ replies, log: logFile, modes, ...(models ? { models } : {}), ...(agentInfo ? { agentInfo } : {}), ...(effort ? { effort } : {}) }));
  const script = join(dir, 'claude-agent-acp');
  writeFileSync(script, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_AGENT}' --config '${configFile}' "$@"\n`);
  chmodSync(script, 0o755);
  const events = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const ofKind = (ev) => events().filter((e) => e.ev === ev);
  return {
    dir, script, logFile, configFile, root, events,
    spawns: () => ofKind('spawn'),
    prompts: () => ofKind('prompt'),
    sessionNews: () => ofKind('session/new'),
    steps: () => ofKind('step'),
    /** Replaces the replies (the log keeps counting, so a later script starts where the earlier one stopped). */
    setReplies(next) { const c = JSON.parse(readFileSync(configFile, 'utf8')); writeFileSync(configFile, JSON.stringify({ ...c, replies: next })); },
  };
}

/**
 * Every way a Scarloop model could be reached, counted: a local HTTP server standing in for Sarvam, an OpenAI-compatible
 * endpoint and Anthropic (ANTHROPIC_BASE_URL), and a wrapper on the global fetch. A spy that cannot see a call proves
 * nothing, so each test file also runs a control that makes a real Sarvam-bound run and expects count > 0.
 */
export async function spies() {
  let served = 0;
  let viaFetch = 0;
  const urls = [];
  const server = createServer((req, res) => { served += 1; urls.push(req.url); req.resume(); res.statusCode = 500; res.end('{"error":"the test spy: a Scarloop model was called"}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => { viaFetch += 1; urls.push(String(input?.url ?? input)); return realFetch(input, init); };
  const savedAnthropic = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = url;
  return {
    url, urls,
    /** Calls that reached a model endpoint by any route. */
    count: () => served + viaFetch,
    served: () => served,
    viaFetch: () => viaFetch,
    stop() {
      globalThis.fetch = realFetch;
      if (savedAnthropic === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = savedAnthropic;
      return new Promise((r) => server.close(r));
    },
  };
}

/** A fake keychain that also counts how many times a MODEL key was looked up (reset with `resetReads`). */
export function countingKeychain(withKeys = true) {
  const kc = fakeKeychain();
  if (withKeys) for (const [k, v] of Object.entries(MODEL_KEYS)) kc.items.set(k, v);
  let reads = 0;
  const exec = async (file, args, o) => {
    if (args[0] === 'lookup' && Object.hasOwn(MODEL_KEYS, args[args.indexOf('account') + 1])) reads += 1;
    return kc.exec(file, args, o);
  };
  return { exec, items: kc.items, modelKeyReads: () => reads, resetReads: () => { reads = 0; } };
}

/**
 * The real harness, built the way a person gets it: NO deps.makeProvider, so the provider comes from makeModelProvider and
 * the settings. The adapter's folder is the whole PATH (the real claude-agent-acp on this Mac is never found), the
 * three Scarloop model keys are in the keychain, and Sarvam is pointed at the spy.
 *   o.adapter   makeAdapter() result, or null for a PATH without any adapter
 *   o.door      'on' | 'off' (default 'off': the loop's sessions are then the only ones)
 *   o.keys      true (default) | false
 */
export async function acpSetup(o = {}) {
  const adapter = o.adapter === undefined ? makeAdapter(o.adapterOptions) : o.adapter;
  const spy = o.spy ?? await spies();
  const keychain = countingKeychain(o.keys !== false);
  const emptyBin = mkdtempSync(join(tmpdir(), 'acp-nobin-'));
  const env = { ...process.env, PATH: adapter ? adapter.dir : emptyBin, SCARLOOP_SARVAM_BASE_URL: spy.url, SCARLOOP_SECRET_FOR_TEST: 'must-not-reach-the-agent',
    SARVAM_API_KEY: 'must-not-reach-the-agent', ANTHROPIC_API_KEY: 'must-not-reach-the-agent', ...(o.env ?? {}) };
  const c = await doorSetup({ frontDoor: o.door ?? 'off', keychain, deps: { makeProvider: undefined, acpAgents: undefined, env, ...(o.deps ?? {}) } });
  keychain.resetReads();
  const baseStop = c.stop;
  // Whatever is still alive after the harness stopped is killed here, and `leaked()` says how many there were, so a
  // leak is a named failure in the test that asserts it, never a hang.
  const leakedPids = [];
  const stop = async () => {
    await baseStop();
    if (!o.spy) await spy.stop();
    for (const e of adapter ? adapter.spawns() : []) {
      try { process.kill(e.pid, 0); } catch { continue; }
      leakedPids.push(e.pid);
      try { process.kill(e.pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
    }
  };
  return Object.assign(c, { adapter, spy, keychain, env, stop, leaked: () => [...leakedPids] });
}
