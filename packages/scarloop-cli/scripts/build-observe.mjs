#!/usr/bin/env node
// The runner's observe pieces (header helpers, shape extraction, the Observer) as one test-only bundle, modelled on
// build-site-rule.mjs. The runner itself bundles observe.ts through runner.ts (build-runtime); this file builds only
// the test view:
//   infrastructure/browser-runner/observe-testing.ts -> test/dist/observe-testing.mjs (git-ignored, never shipped)
// Runs standalone (`node scripts/build-observe.mjs`, one line printed) or from another script through buildObserve.
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTERNAL = ['playwright-core'];

export async function buildObserve({ build, root, external = EXTERNAL }) {
  return build({
    bundle: true, platform: 'node', format: 'esm', target: 'node22', external, logLevel: 'warning', metafile: true,
    banner: { js: "import { createRequire as __r } from 'node:module'; "
      + 'const require = __r(import.meta.url);' },
    entryPoints: [join(root, '../../infrastructure/browser-runner/observe-testing.ts')],
    outfile: join(root, 'test/dist/observe-testing.mjs'),
  });
}

const isMain = () => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};

if (isMain()) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { build } = await import('../../../node_modules/esbuild/lib/main.js');
  const result = await buildObserve({ build, root });
  const bytes = Object.values(result.metafile.outputs).reduce((n, o) => n + o.bytes, 0);
  process.stdout.write(`test/dist/observe-testing.mjs ${bytes} bytes\n`);
}
