// The router's knowledge tables ship in the release. The router reads them at run time from DEFAULT_KNOWLEDGE_DIR
// (knowledge/router/ beside src/); a release stages only the package.json "files" parts, and checkStage refuses a
// release that lacks them. Names are compared by exact case against readdirSync, so a wrong-case name (PINS.json)
// fails here even on macOS, whose disk ignores case. No network, no model, no real release build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_KNOWLEDGE_DIR as ROUTE_DIR, MODEL_TABLE_FILE } from '../src/agent-route.mjs';
import { DEFAULT_KNOWLEDGE_DIR as SIZE_DIR } from '../src/agent-size.mjs';
import { ROUTER_KNOWLEDGE, ROUTER_PINS, ReleaseError, checkStage } from '../src/release.mjs';

const PKG_DIR = fileURLToPath(new URL('../', import.meta.url));
const PKG = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
const toPosix = (p) => p.split(sep).join('/');
const relToPkg = (abs) => toPosix(relative(PKG_DIR, abs));

const PINS_NAME = 'pins.json';
const pins = () => JSON.parse(readFileSync(join(ROUTE_DIR, PINS_NAME), 'utf8'));
// Every file the router reads: pins.json and every name it lists.
const routerFiles = () => [PINS_NAME, ...Object.keys(pins())];

test('router knowledge: both modules read the same folder, and it is knowledge/router of this package', () => {
  assert.equal(ROUTE_DIR, SIZE_DIR);
  assert.equal(relToPkg(ROUTE_DIR), ROUTER_KNOWLEDGE);
});

test('router knowledge: every file the router reads lies inside a package.json "files" part', () => {
  assert.ok(Array.isArray(PKG.files), 'package.json has a files list');
  const shipped = (rel) => PKG.files.some((part) => rel === part || rel.startsWith(part.replace(/\/+$/, '') + '/'));
  for (const name of routerFiles()) {
    const rel = relToPkg(join(ROUTE_DIR, name));
    assert.ok(shipped(rel), `${rel} is not inside any package.json "files" part (${PKG.files.join(', ')})`);
  }
});

test('router knowledge: names match the folder by exact case', () => {
  const onDisk = new Set(readdirSync(ROUTE_DIR));
  for (const name of routerFiles()) assert.ok(onDisk.has(name), `${name} is not in ${ROUTER_KNOWLEDGE} by exact case`);
  assert.ok(Object.hasOwn(pins(), MODEL_TABLE_FILE), `${MODEL_TABLE_FILE} is listed in ${PINS_NAME}`);
  // The path the release check reads must name the real file, letter for letter.
  assert.ok(ROUTER_PINS.startsWith(ROUTER_KNOWLEDGE + '/'), 'ROUTER_PINS lies in ROUTER_KNOWLEDGE');
  const pinsName = ROUTER_PINS.slice(ROUTER_KNOWLEDGE.length + 1);
  assert.ok(onDisk.has(pinsName), `checkStage reads ${ROUTER_PINS}, which is not in ${ROUTER_KNOWLEDGE} by exact case`);
});

// A fake stage with only what checkStage reads before the router check.
function fakeStage(t, { knowledge }) {
  const stage = mkdtempSync(join(tmpdir(), 'scarloop-pack-'));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ version: '0.0.1' }));
  for (const f of ['bin/scarloop.mjs', 'dist/runtime.mjs', 'src/cli.mjs']) {
    mkdirSync(join(stage, f, '..'), { recursive: true });
    writeFileSync(join(stage, f), '');
  }
  if (knowledge) {
    const dir = join(stage, ...ROUTER_KNOWLEDGE.split('/'));
    mkdirSync(dir, { recursive: true });
    for (const name of routerFiles()) copyFileSync(join(ROUTE_DIR, name), join(dir, name));
  }
  return stage;
}

const refusedFor = (missing) => (e) =>
  e instanceof ReleaseError && e.code === 'BAD_RELEASE' && e.message === 'the release has no ' + missing;

test('checkStage refuses a stage without knowledge/router/pins.json', (t) => {
  const stage = fakeStage(t, { knowledge: false });
  assert.throws(() => checkStage(stage, '0.0.1'), refusedFor('knowledge/router/pins.json'));
});

test('checkStage refuses a stage missing one table pins.json lists', (t) => {
  const stage = fakeStage(t, { knowledge: true });
  rmSync(join(stage, ...ROUTER_KNOWLEDGE.split('/'), MODEL_TABLE_FILE));
  assert.throws(() => checkStage(stage, '0.0.1'), refusedFor('knowledge/router/' + MODEL_TABLE_FILE));
});

test('checkStage passes the router check on a full stage (and stops later, at the missing sandbox)', (t) => {
  const stage = fakeStage(t, { knowledge: true });
  assert.throws(() => checkStage(stage, '0.0.1'), (e) => e instanceof ReleaseError && /sandbox/.test(e.message));
});
