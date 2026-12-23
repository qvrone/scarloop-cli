// code.search over the Rust index. Built in a driven run (Claude as the model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeTools, importTargets } from '../dist/runtime.mjs';

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-cs-')));
  writeFileSync(join(dir, 'stats.js'), 'export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\nexport function mean(xs) { return sum(xs) / xs.length; }\n');
  writeFileSync(join(dir, 'stats.test.js'), "import { sum } from './stats.js';\nconsole.log(sum([1]));\n");
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(dir, 'lib', 'use.ts'), "import { mean } from '../stats.js';\nexport class Report { total = mean([1]); }\n");
  return dir;
}
const run = (tools, args) => tools[0].handler({ args });

test('CS-1: definition finds where a symbol is defined, exact before partial', async () => {
  const dir = project();
  const tools = codeTools(() => dir);
  assert.equal(tools[0].name, 'code.search');
  assert.equal(tools[0].riskClass, 'read');
  const r = await run(tools, { kind: 'definition', query: 'mean' });
  assert.equal(r.match, 'exact');
  assert.deepEqual(r.hits.map((h) => `${h.path}:${h.line}`), ['stats.js:2']);
  const p = await run(tools, { kind: 'definition', query: 'repo' });
  assert.equal(p.match, 'partial');
  assert.ok(p.hits.some((h) => h.name === 'Report' && h.path === 'lib/use.ts'));
});

test('CS-2: importers of a file, through the .js-for-.ts habit and parent paths', async () => {
  const dir = project();
  const r = await run(codeTools(() => dir), { kind: 'importers', path: 'stats.js' });
  assert.deepEqual(r.hits.map((h) => h.path).sort(), ['lib/use.ts', 'stats.test.js']);
  assert.ok(importTargets('lib/use.ts', './x.js').includes('lib/x.ts'));
  assert.deepEqual(importTargets('a.ts', 'zod'), []);
});

test('CS-3: the map ranks files; a protected path is refused (the leak check needs a protected folder: code-search-run.test.mjs)', async () => {
  const dir = project();
  const tools = codeTools(() => dir);
  const m = await run(tools, { kind: 'map' });
  assert.ok(m.files.some((f) => f.path === 'stats.js'));
  await assert.rejects(run(tools, { kind: 'importers', path: '.env' }), /PROTECTED_PATH/);
});

test('CS-4: no index addon is an error, never an empty answer', async () => {
  const dir = project();
  const tools = codeTools(() => dir, () => { throw new Error('SCARLOOP_INDEX_UNAVAILABLE: test'); });
  await assert.rejects(run(tools, { kind: 'definition', query: 'mean' }), /SCARLOOP_INDEX_UNAVAILABLE/);
});
