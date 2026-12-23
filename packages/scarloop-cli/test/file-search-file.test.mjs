// 2026-11-12, found in a driven run: file.search with a FILE as its path returned no hits (it only walked folders),
// a silent no-op. A file path now searches that one file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codingTools } from '../dist/runtime.mjs';

test('FS-1: file.search on one file finds its lines; on a folder it still walks', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-fs-')));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.js'), 'const allowedTools = 1;\n');
  writeFileSync(join(dir, 'src', 'b.js'), 'const allowedTools = 2;\n');
  const search = codingTools(() => dir).find((t) => t.name === 'file.search');
  const one = await search.handler({ args: { text: 'allowedTools', path: 'src/a.js' } });
  assert.deepEqual(one.hits, ['src/a.js:1: const allowedTools = 1;']);
  const all = await search.handler({ args: { text: 'allowedTools', path: 'src' } });
  assert.equal(all.hits.length, 2);
});
