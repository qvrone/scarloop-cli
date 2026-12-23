#!/usr/bin/env node
// Copies the CLI's runtime dependencies (package.json "dependencies") into <stage>/node_modules for install.sh,
// dereferenced, from wherever the source tree resolves them, with each one's optionalDependencies that match this
// os/cpu (a napi package keeps its native binary there). A dependency the source tree cannot resolve is installed from
// the registry into the stage. Usage: stage-deps.mjs <src> <stage>
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const [src, stage] = process.argv.slice(2);
const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
const fromSrc = createRequire(join(src, 'package.json'));

function packageDir(name, req) {
  try {
    return dirname(req.resolve(name + '/package.json'));
  } catch {
    return null;
  }
}

const matches = (list, value) => !Array.isArray(list) || list.includes(value) || (list.every((x) => x.startsWith('!')) && !list.includes('!' + value));

// Linux only: glibc or musl, the way npm picks a napi binary.
const libc = process.platform !== 'linux' ? null : process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl';

const missing = [];
for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
  const dir = packageDir(name, fromSrc);
  if (!dir) { missing.push(name + '@' + range); continue; }
  cpSync(dir, join(stage, 'node_modules', name), { recursive: true, dereference: true });
  const dep = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const fromDep = createRequire(join(dir, 'package.json'));
  for (const opt of Object.keys(dep.optionalDependencies ?? {})) {
    const optDir = packageDir(opt, fromDep);
    if (!optDir) continue;
    const meta = JSON.parse(readFileSync(join(optDir, 'package.json'), 'utf8'));
    if (!matches(meta.os, process.platform) || !matches(meta.cpu, process.arch)) continue;
    if (libc && !matches(meta.libc, libc)) continue;
    const to = join(stage, 'node_modules', opt);
    mkdirSync(dirname(to), { recursive: true });
    if (!existsSync(to)) cpSync(optDir, to, { recursive: true, dereference: true });
  }
}
if (missing.length > 0) {
  const r = spawnSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund', '--no-package-lock', ...missing], { cwd: stage, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) {
    process.stderr.write('stage-deps: could not install ' + missing.join(' ') + '\n');
    process.exit(1);
  }
}
