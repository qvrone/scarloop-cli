// `scarloop steps`: the symbolic reasoner as its own closed bundle, dist/steps.mjs, and its pinned knowledge files
// beside it, dist/steps-knowledge/ and dist/knowledge/ (where the bundle's own loadShippedProcedures reads them). The
// loader refuses a file whose sha256 is not in PINS.json, so the copy is checked when it is read, not trusted here.
// Called by build-runtime.mjs.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

function copyKnowledge(from, to) {
  rmSync(to, { recursive: true, force: true });
  // step-procedures/ too (the bundle's loadShippedStepProcedures reads dist/knowledge/step-procedures).
  for (const sub of ['', 'procedures', 'step-procedures']) {
    if (!existsSync(join(from, sub))) continue;
    mkdirSync(join(to, sub), { recursive: true });
    for (const f of readdirSync(join(from, sub))) if (f.endsWith('.json')) copyFileSync(join(from, sub, f), join(to, sub, f));
  }
  // The licence notices a sources.json row names (notice_file, e.g. notices/postgresql-LICENSE.txt) ship beside the
  // rows they cover.
  const notices = join(from, 'sources-text', 'notices');
  if (existsSync(notices)) {
    mkdirSync(join(to, 'sources-text', 'notices'), { recursive: true });
    for (const f of readdirSync(notices, { withFileTypes: true })) if (f.isFile()) copyFileSync(join(notices, f.name), join(to, 'sources-text', 'notices', f.name));
  }
}

export async function buildSteps({ build, root, external }) {
  const bundle = await build({
    entryPoints: ['runtime/steps.ts'], outfile: 'dist/steps.mjs', absWorkingDir: root, bundle: true, platform: 'node',
    format: 'esm', target: 'node22', external, logLevel: 'warning', metafile: true,
    banner: { js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);" },
  });
  const from = join(root, '../../libs/agent-runtime/src/project-reasoner/knowledge');
  copyKnowledge(from, join(root, 'dist/steps-knowledge'));
  copyKnowledge(from, join(root, 'dist/knowledge'));
  return bundle;
}
