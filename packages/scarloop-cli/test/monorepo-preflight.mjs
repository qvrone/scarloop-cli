// Proof-fix P8: one clear message when a suite needs the monorepo and it is not there. Loaded by test/temp-root.mjs,
// which every run imports before any suite. It reads the SOURCE of the test file being run (process.argv[1]) and of
// the test helpers that file imports, looks for paths outside this package, and checks they exist. Missing libs or
// config: the suite does not load, with one message that names them (a lone copy of the package cannot run
// it). Missing runner: one line, no failure, because most suites that name it still have tests that do not need it.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('..', import.meta.url));
const repo = resolve(pkg, '../..');
const OUTSIDE = /\.\.\/\.\.\/(?:\.\.\/)?(libs|config|target)\b/g;
const IMPORTS = /(?:from\s+|import\s+)['"](\.\/[\w.-]+\.mjs)['"]/g;

/** The outside folders a source file (and the test helpers it imports, up to three levels) reads. */
export function outsideReads(file, seen = new Set(), depth = 0) {
  const found = new Set();
  if (depth > 3 || seen.has(file) || !existsSync(file)) return found;
  seen.add(file);
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return found; }
  for (const m of text.matchAll(OUTSIDE)) found.add(m[1]);
  for (const m of text.matchAll(IMPORTS)) for (const x of outsideReads(join(dirname(file), m[1]), seen, depth + 1)) found.add(x);
  return found;
}

export function preflight(file = process.argv[1]) {
  if (typeof file !== 'string' || !/\.test\.mjs$/.test(file)) return;
  const reads = outsideReads(file);
  const missing = [...reads].filter((d) => d !== 'target' && !existsSync(join(repo, d)));
  if (missing.length) {
    throw new Error(`this suite (${basename(file)}) needs the Scarloop monorepo checkout: ${missing.map((d) => join(repo, d)).join(', ')} `
      + 'not found. Run it from packages/scarloop-cli inside a full checkout; a lone copy of this package cannot run it.');
  }
  if (reads.has('target') && !existsSync(join(repo, 'target/release/scarloop-sandbox'))) {
    process.stderr.write(`scarloop-sandbox is not built (${join(repo, 'target/release/scarloop-sandbox')}): tests in ${basename(file)} that run commands in the sandbox fail without it: cargo build --release -p scarloop-sandbox\n`);
  }
}
preflight();
