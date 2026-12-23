// The licence notices that sources.json points at (`notice_file`) ship in both bundled knowledge folders, byte for byte the same
// as the source tree's copy. Real: the built dist/ (from `npm run build`) and the source knowledge folder. Nothing faked.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const srcText = join(here, '..', '..', '..', 'libs', 'agent-runtime', 'src', 'project-reasoner', 'knowledge', 'sources-text');
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

for (const folder of ['steps-knowledge', 'knowledge']) {
  test(`dist/${folder}: every notice_file in sources.json ships, same sha256 as the source tree`, () => {
    assert.ok(existsSync(join(dist, 'steps.mjs')), 'dist is not built: run npm run build');
    const parsed = JSON.parse(readFileSync(join(dist, folder, 'sources.json'), 'utf8'));
    const entries = Array.isArray(parsed) ? parsed : parsed.sources;
    assert.ok(Array.isArray(entries), `dist/${folder}/sources.json has no entries array`);
    const withNotice = entries.filter((e) => e && typeof e.notice_file === 'string' && e.notice_file.length > 0);
    assert.ok(withNotice.length >= 1, `no entry of dist/${folder}/sources.json has a notice_file (expected the PostgreSQL one)`);
    for (const e of withNotice) {
      const shipped = join(dist, folder, 'sources-text', e.notice_file);
      const source = join(srcText, e.notice_file);
      assert.ok(existsSync(shipped), `missing ${shipped}`);
      assert.ok(existsSync(source), `missing source ${source}`);
      assert.equal(sha(shipped), sha(source), `${e.notice_file} differs from the source tree`);
    }
  });
}
