// Kept rules (runtime/rule-library.ts decides what is kept): <scarloop home>/rules.json, 0600, outside every project, so
// the agent's file tools can never reach it. Per project folder: kept rules and candidates still counting proven runs.
// `/rules` lists the current project's kept rules, `/forget-rule N` removes one.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function ruleStore(scarloopHome) {
  const file = join(scarloopHome, 'rules.json');
  const load = () => {
    try { const v = JSON.parse(readFileSync(file, 'utf8')); return v && typeof v.book === 'object' && v.book ? v.book : {}; } catch { return {}; }
  };
  const save = (book) => {
    mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ v: 1, book }, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
  return {
    file, load, save,
    kept: (root) => load()[root]?.kept ?? [],
    candidates: (root) => load()[root]?.candidates ?? [],
    remove(root, n) {
      const book = load();
      const kept = book[root]?.kept ?? [];
      if (n < 1 || n > kept.length) return false;
      kept.splice(n - 1, 1);
      save(book);
      return true;
    },
  };
}
