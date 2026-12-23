#!/usr/bin/env node
// Builds dist/runtime.mjs: the cloud's ToolGateway, ZEN policy engine and Agent (libs/agent-runtime) for the local
// harness. Native and optional packages stay external and are declared in package.json. In a repo checkout the
// external packages are linked from node_modules so the CLI runs without its own install.
import { build } from '../../../node_modules/esbuild/lib/main.js';
import { createHash } from 'node:crypto';
import { buildSteps } from './build-steps.mjs';
import {
  existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const runtimeModules = join(root, '../../node_modules');
// 3.2: playwright-core is the local browser runner's (optional) dependency, never bundled.
export const EXTERNAL = [
  '@gorules/zen-engine', '@anthropic-ai/sdk', 'pg', 'pg-native', 'playwright-core',
];

const result = await build({
  entryPoints: [join(root, 'runtime/local-runtime.ts')],
  outfile: join(root, 'dist/runtime.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: EXTERNAL,
  // One zod: the one agent-runtime's own schemas are built with. The Anthropic SDK is required on first use
  // (runtime/anthropic-sdk-lazy.ts), never imported at the top of the bundle, so an install without the optional SDK
  // still loads the harness.
  alias: { zod: join(runtimeModules, 'zod'), '@anthropic-ai/sdk': join(root, 'runtime/anthropic-sdk-lazy.ts') },
  banner: { js: "import { createRequire as __scarloopCreateRequire } from 'node:module'; const require = __scarloopCreateRequire(import.meta.url);" },
  logLevel: 'warning',
  metafile: true,
});
for (const name of ['@gorules/zen-engine']) {
  const linked = join(root, 'node_modules', name);
  if (!existsSync(linked) && existsSync(join(runtimeModules, name))) {
    mkdirSync(dirname(linked), { recursive: true });
    // The platform binary package sits beside it under @gorules.
    for (const pkg of ['zen-engine', 'zen-engine-linux-x64-gnu', 'zen-engine-linux-x64-musl', 'zen-engine-darwin-arm64', 'zen-engine-darwin-x64']) {
      const from = join(runtimeModules, '@gorules', pkg);
      const to = join(root, 'node_modules/@gorules', pkg);
      if (existsSync(from) && !existsSync(to)) symlinkSync(from, to, 'dir');
    }
  }
}
// The outbound scan runs in a worker the guard loads from beside the bundle (guard/outbound-pool.ts).
const worker = await build({
  entryPoints: [join(root, '../../libs/agent-runtime/src/guard/outbound-worker.ts')],
  outfile: join(root, 'dist/outbound-worker.js'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', external: EXTERNAL,
  alias: { zod: join(runtimeModules, 'zod') }, logLevel: 'warning', metafile: true,
});
// In a repo checkout the optional Anthropic SDK is linked from libs/agent-runtime (the lazy loader resolves it from
// dist/).
{
  const from = join(runtimeModules, '@anthropic-ai/sdk');
  const to = join(root, 'node_modules/@anthropic-ai/sdk');
  if (existsSync(from) && !existsSync(to)) {
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(realpathSync(from), to, 'dir');
  }
}
// The closed bundle of the symbolic chain (datalog and table only) and the stamp the bench checks it against: the
// sha256 of every bundled source file and of the bundle itself.
const chain = await build({ entryPoints: ['runtime/front-chain.ts'],
  outfile: 'dist/front-chain.mjs', absWorkingDir: root, bundle: true, platform: 'node',
  format: 'esm', target: 'node22',
  external: EXTERNAL, logLevel: 'warning', metafile: true,
  banner: { js: "import { createRequire as __r } from 'node:module'; "
    + 'const require = __r(import.meta.url);' } });
const sha = (f) => createHash('sha256').update(readFileSync(join(root, f))).digest('hex');
const sources = Object.fromEntries(Object.keys(chain.metafile.inputs).map((f) => [f, sha(f)]));
writeFileSync(join(root, 'dist/front-chain.meta.json'), JSON.stringify(chain.metafile));
writeFileSync(join(root, 'dist/runtime.sources.json'),
  JSON.stringify({ bundle: sha('dist/front-chain.mjs'), sources }));
await buildSteps({ build, root, external: EXTERNAL });
// The role card's own bundle. The live driver (src/roles-live.mjs) loads it and runs the model turns over ACP itself.
await build({
  entryPoints: [join(root, 'runtime/roles.ts')],
  outfile: join(root, 'dist/roles.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', external: EXTERNAL,
  alias: { zod: join(runtimeModules, 'zod') }, logLevel: 'warning',
  banner: { js: "import { createRequire as __r } from 'node:module'; "
    + 'const require = __r(import.meta.url);' },
});
await (await import('./build-act-rule.mjs')).buildActRule({ build, root, external: EXTERNAL });
await (await import('./build-site-rule.mjs')).buildSiteRule({ build, root, external: EXTERNAL });
// 3.2: the local mini screens. The runner (infrastructure/browser-runner/runner.ts, the container's own runner, which
// has a local mode) runs as its own process; the host side (src/browser-local.mjs) loads the adapter, the gate and the
// reply seal from ONE bundle, because a gate receipt is only spendable in the module that minted it.
const browserRunner = await build({
  entryPoints: [join(root, '../../infrastructure/browser-runner/runner.ts')],
  outfile: join(root, 'dist/browser-runner.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', external: EXTERNAL,
  alias: { zod: join(runtimeModules, 'zod') }, logLevel: 'warning', metafile: true,
});
const browserHost = await build({
  entryPoints: [join(root, 'runtime/browser-host.ts')],
  outfile: join(root, 'dist/browser-host.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', external: EXTERNAL,
  alias: { zod: join(runtimeModules, 'zod') }, logLevel: 'warning', metafile: true,
});
// In a repo checkout playwright-core is linked from apps/backend-api (the version the
// container image pins), resolved to its real path so no link points into a worktree.
{
  const from = join(root, '../../node_modules/playwright-core');
  const to = join(root, 'node_modules/playwright-core');
  if (existsSync(from) && !existsSync(to)) {
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(realpathSync(from), to, 'dir');
  }
}
const bytes = [result, worker, browserRunner, browserHost]
  .flatMap((r) => Object.values(r.metafile.outputs)).reduce((n, o) => n + o.bytes, 0);
const outs = 'dist/runtime.mjs + dist/outbound-worker.js'
  + ' + dist/browser-runner.mjs + dist/browser-host.mjs';
process.stdout.write(`${outs} ${bytes} bytes\n`);
