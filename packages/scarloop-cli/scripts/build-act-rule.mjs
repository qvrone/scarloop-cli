// The act rule as its own closed bundles; nothing in runtime.mjs imports them yet. Called by build-runtime.mjs; kept
// in its own file so build-runtime.mjs (a counted file of the front-chain X15 cap) grows by one line.
//   runtime/act-rule.ts         -> dist/act-rule.mjs                (production: the pinned rule and its tables)
//   runtime/act-rule-testing.ts -> test/dist/act-rule-testing.mjs   (test-only: loaders, shape check, engine; git-ignored,
//                                                                    not in package.json `files`, never shipped)
import { join } from 'node:path';

export async function buildActRule({ build, root, external }) {
  const options = {
    bundle: true, platform: 'node', format: 'esm', target: 'node22', external, logLevel: 'warning',
    banner: { js: "import { createRequire as __r } from 'node:module'; "
      + 'const require = __r(import.meta.url);' },
  };
  const production = await build({ ...options, entryPoints: [join(root, 'runtime/act-rule.ts')],
    outfile: join(root, 'dist/act-rule.mjs') });
  const testing = await build({ ...options, entryPoints: [join(root, 'runtime/act-rule-testing.ts')],
    outfile: join(root, 'test/dist/act-rule-testing.mjs') });
  // The shadow wrapper, the census and the builders, closed (test-only entry; the harness uses runtime.mjs's copy).
  const shadow = await build({ ...options, entryPoints: [join(root, 'runtime/act-shadow.ts')],
    outfile: join(root, 'test/dist/act-shadow.mjs') });
  return { production, testing, shadow };
}
