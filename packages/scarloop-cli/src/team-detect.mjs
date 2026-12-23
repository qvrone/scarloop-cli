// `check: detect` is a FACT worked out by code from the project's own files. It reads files and nothing else: no
// model, no network, no process. The same project always gives the same word; nothing found gives `none`, and the team
// says so ("no check was found"), so the pieces end unchecked honestly. The words are five test words. Order (the
// first that fits): package.json scripts.test, Cargo.toml, go.mod, a pytest config, a Makefile `test:` target.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const READ_MAX = 256 * 1024;
const readText = (folder, name) => {
  const p = join(folder, name);
  try { if (!existsSync(p) || !statSync(p).isFile() || statSync(p).size > READ_MAX) return null; return readFileSync(p, 'utf8'); } catch { return null; }
};
/** The placeholder `npm init` writes: it is not a test. */
const NPM_STUB = /no test specified/i;

/**
 * detectCheck(folder) -> {word: 'npm test'|'cargo test'|'go test ./...'|'pytest'|'make test'|'none', why: text}
 * `why` names the file that decided, or says nothing was found.
 */
export function detectCheck(folder) {
  const pkg = readText(folder, 'package.json');
  if (pkg !== null) {
    try {
      const test = JSON.parse(pkg)?.scripts?.test;
      if (typeof test === 'string' && test.trim() !== '' && !NPM_STUB.test(test)) return { word: 'npm test', why: 'package.json has a test script' };
    } catch { /* a package.json that is not JSON decides nothing */ }
  }
  if (readText(folder, 'Cargo.toml') !== null) return { word: 'cargo test', why: 'Cargo.toml' };
  if (readText(folder, 'go.mod') !== null) return { word: 'go test ./...', why: 'go.mod' };
  const py = readText(folder, 'pyproject.toml');
  const cfg = readText(folder, 'setup.cfg');
  const tox = readText(folder, 'tox.ini');
  if (readText(folder, 'pytest.ini') !== null || (py !== null && /^\[tool\.pytest/m.test(py)) || (cfg !== null && /^\[tool:pytest\]/m.test(cfg)) || (tox !== null && /^\[pytest\]/m.test(tox))) {
    return { word: 'pytest', why: 'a pytest configuration' };
  }
  const make = readText(folder, 'Makefile');
  if (make !== null && /^test[ \t]*:/m.test(make)) return { word: 'make test', why: 'Makefile has a test target' };
  return { word: 'none', why: 'no check was found in this folder' };
}
