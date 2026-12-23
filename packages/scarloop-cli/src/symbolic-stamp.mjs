// 2.5: the stamp the big test leaves in dist/ and the hashes it is read against (writer, release script, self-check
// G). A stamp is a record of a run made at build time, not a proof made now.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
export const BENCH_FILES = ['scripts/front-chain-bench.mjs', 'test/front-chain-helpers.mjs',
  'scripts/front-chain-mutants.mjs', 'test/front-chain-spec.json', 'scripts/no-net.mjs'];
export const STAMP = 'dist/front-chain-bench.json';
export const STAMP_CMD = 'npm run stamp-bench (checkout)';

export function hashes(root) {
  const at = (f) => (existsSync(join(root, f)) ? sha(join(root, f)) : null);
  const h = createHash('sha256');
  const have = BENCH_FILES.every((f) => existsSync(join(root, f)));
  if (have) for (const f of BENCH_FILES) h.update(f + '\n').update(readFileSync(join(root, f)));
  return { bundle: at('dist/front-chain.mjs'), runtime: at('dist/runtime.mjs'), catalogue: at('src/front-door.mjs'), bench: have ? h.digest('hex') : null };
}

export function stampState(root) {
  let stamp = null;
  try { stamp = JSON.parse(readFileSync(join(root, STAMP), 'utf8')); } catch { return { state: 'MISSING', stamp: null, why: 'no stamp' }; }
  const now = hashes(root);
  const why = ['bundle', 'runtime', 'catalogue'].filter((k) => stamp[k] !== now[k]);
  if (stamp.bench && now.bench && stamp.bench !== now.bench) why.push('bench');
  return { state: why.length ? 'STALE' : 'FRESH', stamp, why: why.join(', ') };
}
