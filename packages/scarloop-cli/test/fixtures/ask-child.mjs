// H7: a harness in its own process on REAL files that SIGKILLs itself right after an asked call's PENDING line is
// durable (deps.jobHooks 'audit:afterIntent' with info.tool === killTool), before the tool runs. The parent restarts a
// harness on the same home and checks that boot recovery's UNCERTAIN line carries the intent's `asked` (and
// shell.run's `sandbox`). Environment ASK_CHILD (JSON set by the parent): {home, userHome, project, keychainFile,
// killTool, script}. Prints one JSON line: {boot:'ok', socket} when ready, or {boot:'error', message} and exits 3.
import { fileURLToPath } from 'node:url';
import { makeDeps } from '../helpers.mjs';
import { fileKeychain } from '../job-helpers.mjs';
import { startHarness } from '../../src/harness.mjs';

const RUNNER = fileURLToPath(new URL('../../../../target/release/scarloop-sandbox', import.meta.url));
const cfg = JSON.parse(process.env.ASK_CHILD);
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const fetch = async (url) => (/\/heartbeat$/.test(url) ? new Response(null, { status: 204 }) : new Response('{}', { status: 404 }));
let i = 0;
const provider = { name: 's', async chat() {
  const step = cfg.script[Math.min(i++, cfg.script.length - 1)];
  const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
  return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 's' };
} };
try {
  const deps = {
    ...makeDeps({ home: cfg.home, keychain: fileKeychain(cfg.keychainFile), fetch, lines: [], now: () => 1_000_000, cwd: cfg.project, homeDir: cfg.userHome,
      sandboxBinary: RUNNER, makeProvider: () => provider }),
    jobHooks: { at: async (point, info) => { if (point === 'audit:afterIntent' && info?.tool === cfg.killTool) process.kill(process.pid, 'SIGKILL'); } },
  };
  const h = await startHarness(deps);
  say({ boot: 'ok', socket: h.socketPath });
} catch (error) {
  say({ boot: 'error', message: String(error?.message ?? error).slice(0, 300) });
  process.exit(3);
}
