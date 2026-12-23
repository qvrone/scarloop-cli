#!/usr/bin/env node
// The site rule (site_rule@3) and the D12 site-slice wrapper as their own closed bundles, modelled on
// build-act-rule.mjs. Nothing in runtime.mjs imports them yet (S2b is shadow).
//   runtime/site-rule.ts         -> dist/site-rule.mjs                (production: the pinned rule and the wrapper)
//   runtime/site-rule-testing.ts -> test/dist/site-rule-testing.mjs   (test-only: the loader with the engine seam, the
//                                                                      engine and the envelope helpers; git-ignored,
//                                                                      not in package.json `files`, never shipped)
// Runs standalone (`node scripts/build-site-rule.mjs`, one line printed) or from build-runtime.mjs through buildSiteRule.
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTERNAL = ['@gorules/zen-engine', '@anthropic-ai/sdk', 'pg', 'pg-native', 'playwright-core'];

export async function buildSiteRule({ build, root, external = EXTERNAL }) {
  const options = {
    bundle: true, platform: 'node', format: 'esm', target: 'node22', external, logLevel: 'warning', metafile: true,
    banner: { js: "import { createRequire as __r } from 'node:module'; "
      + 'const require = __r(import.meta.url);' },
  };
  const production = await build({ ...options, entryPoints: [join(root, 'runtime/site-rule.ts')],
    outfile: join(root, 'dist/site-rule.mjs') });
  const testing = await build({ ...options, entryPoints: [join(root, 'runtime/site-rule-testing.ts')],
    outfile: join(root, 'test/dist/site-rule-testing.mjs') });
  return { production, testing };
}

const isMain = () => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};

if (isMain()) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { build } = await import('../../../node_modules/esbuild/lib/main.js');
  const { production, testing } = await buildSiteRule({ build, root });
  const bytes = [production, testing]
    .flatMap((r) => Object.values(r.metafile.outputs)).reduce((n, o) => n + o.bytes, 0);
  process.stdout.write(`dist/site-rule.mjs + test/dist/site-rule-testing.mjs ${bytes} bytes\n`);
}
