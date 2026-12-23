// The ONE module that may touch dist/runtime.mjs, a child process or the test helpers (exempt from the scan by name).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const loadRuntime = () => import('../dist/runtime.mjs');

// one run under scripts/no-net.mjs: the 15 counters and the text printed (checkout only)
export function countedRun(root, args) {
  const code = "const { main } = await import('./src/cli.mjs'); const { realDeps } = await import('./src/deps.mjs');"
    + `const r = await main(${JSON.stringify(args)}, realDeps(new URL('./package.json', import.meta.url)));`
    + "console.log('COUNTERS ' + JSON.stringify({ c: globalThis.__counters, out: r.stdout.slice(0, 4000) }));";
  const r = spawnSync(process.execPath, ['--import', join(root, 'scripts/no-net.mjs'), '--input-type=module', '-e', code],
    { cwd: root, encoding: 'utf8', timeout: 120_000 });
  const m = /COUNTERS (\{.*\})/.exec(r.stdout ?? '');
  return m ? JSON.parse(m[1]) : { c: null, out: String(r.stderr).slice(-200) };
}

// the D and R cases of the test helpers (checkout only; null where they do not load)
export async function dAndR(root) {
  const f = join(root, 'test/front-chain-helpers.mjs');
  if (!existsSync(f)) return null;
  try { const h = await import(f); return [...(await h.dCases()), ...(await h.rCases(20261117, 3000))]; } catch { return null; }
}
