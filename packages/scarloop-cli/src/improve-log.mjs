// One improve loop (runtime/improve.ts): every keep-or-refuse decision about a rule, a lesson or a learned tool is
// one line of <scarloop home>/improve.jsonl (0600, outside every project): what it was, the stage that decided, why,
// its held-out score and the scorer's digest. `/improve` shows the latest. Kept items live in their own stores.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_IMPROVE_LOG_BYTES = 1024 * 1024;

export function improveLog(scarloopHome) {
  const file = join(scarloopHome, 'improve.jsonl');
  return {
    file,
    add(verdicts, extra = {}) {
      if (!Array.isArray(verdicts) || !verdicts.length) return;
      try {
        if (existsSync(file) && statSync(file).size > MAX_IMPROVE_LOG_BYTES) return;
        mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
        appendFileSync(file, verdicts.map((v) => JSON.stringify({ at: new Date().toISOString(), ...extra, kind: v.kind, name: String(v.name).slice(0, 200), kept: v.kept, stage: v.stage, why: v.why, heldOut: v.heldOut, scorer: v.scorer })).join('\n') + '\n', { mode: 0o600 });
        chmodSync(file, 0o600);
      } catch { /* the record never fails a run */ }
    },
    recent(n = 20) {
      try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n).map((l) => JSON.parse(l)); } catch { return []; }
    },
  };
}
