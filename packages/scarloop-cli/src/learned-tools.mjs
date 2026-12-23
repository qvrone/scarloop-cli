// Learned tools (runtime/tool-library.ts decides what is kept): <scarloop home>/tools.json, 0600, outside every project,
// so the agent's file tools can never reach it. Per project folder: the proven runs' recorded calls, the model's
// proposals, the kept tools (versioned rows of the frozen registry) and how each was proven.
// `/tools` lists the current project's kept tools, `/forget-tool N` removes one.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function toolStore(scarloopHome) {
  const file = join(scarloopHome, 'tools.json');
  const load = () => {
    try { const v = JSON.parse(readFileSync(file, 'utf8')); return v && typeof v.book === 'object' && v.book ? v.book : {}; } catch { return {}; }
  };
  const save = (book) => {
    mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ v: 1, book }, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
  const kept = (root) => {
    const pt = load()[root];
    if (!pt) return [];
    return (pt.rows ?? []).filter((r) => r.status === 'active').map((row) => ({ row, proof: (pt.proofs ?? []).find((p) => p.name === row.name && p.version === row.version) ?? null }));
  };
  return {
    file, load, save, kept,
    proposals: (root) => load()[root]?.proposals ?? [],
    runs: (root) => load()[root]?.runs ?? [],
    /** Forget kept tool N: its active version stops being offered (rolled back, no earlier version re-activated). */
    remove(root, n) {
      const book = load();
      const active = (book[root]?.rows ?? []).filter((r) => r.status === 'active');
      if (n < 1 || n > active.length) return false;
      active[n - 1].status = 'rolled_back';
      save(book);
      return true;
    },
  };
}
