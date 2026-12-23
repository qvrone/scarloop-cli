// `scarloop acp serve`: what the server can reach and what it can do to the machine.
//   T21          the import graph from acp-server.mjs and from harness-client.mjs: only the allowed files and built-ins
//                (never child_process, fs only realpathSync/statSync/existsSync; harness-client only node:http), checked
//                by a scanner that is itself shown to catch a bad import.
//   T21-moves    ACP_PROTOCOL_VERSION, acpFolder, CONTEXT_TURNS and promptWithContext live once, in acp-shared.mjs.
//   T21-preload  T5 and T17 pass in a process where starting a child process or writing a file throws.
//   T1           the real bin: stdout carries only JSON-RPC 2.0 frames; logs go to stderr.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');
const BIN = join(HERE, '..', 'bin', 'scarloop.mjs');
const PRELOAD = join(HERE, 'fixtures', 'acp-serve-no-side-effects.mjs');
const CHILD = join(HERE, 'fixtures', 'acp-serve-side-effects-child.mjs');

const ALLOWED_FILES = ['acp-server.mjs', 'acp-shared.mjs', 'harness-client.mjs', 'safe-text.mjs'];
const ALLOWED_BUILTINS = ['node:readline', 'node:crypto', 'node:path', 'node:os', 'node:http', 'node:fs'];
// This pin CHANGED in S2a review round 1 (C6, m6): projectDirOf moved unchanged from harness.mjs into acp-shared.mjs so
// session/new refuses the same folders the harness refuses, and projectDirOf calls existsSync. existsSync only reads;
// every node:fs write is still refused.
const FS_NAMES = ['realpathSync', 'statSync', 'existsSync'];
// harness-client.mjs (cli.mjs injects its harnessRequest/harnessStream into serveAcp) may reach only node:http.
const CLIENT_BUILTINS = ['node:http'];

// The helpers import src/acp-server.mjs; loaded lazily so a missing server fails the test that needs it, not the file.
async function home() {
  const { homeAndProject } = await import('./acp-serve-helpers.mjs');
  return homeAndProject();
}

// ---------------------------------------------------------------------------------------------------------------------
// The scanner.

// Source with every comment blanked (newlines kept). Strings, template literals and regex literals are copied as they
// are, so a '//' in a URL or a quote in a regex does not hide or invent an import.
export function stripComments(src) {
  let out = '';
  let i = 0;
  let last = ''; // the last character that was not white space
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];
    if (ch === '/' && nx === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && nx === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < n && src[j] !== ch) {
        if (src[j] === '\\') j++;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      last = ch;
      continue;
    }
    if (ch === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(?:return|typeof|case|in|of|void|delete|throw|new|yield|await)$/.test(out.trimEnd()))) {
      let j = i + 1;
      let cls = false;
      while (j < n) {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '\n') break;
        if (cls) { if (c === ']') cls = false; } else if (c === '[') cls = true; else if (c === '/') break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      last = '/';
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) last = ch;
    i++;
  }
  return out;
}

// Every module specifier in a source: { kind: 'import' | 'side-effect' | 'export' | 'dynamic', spec, clause }.
// A dynamic import whose argument is not a plain string literal is a problem (it could load anything).
const CLAUSE = String.raw`((?:(?!\bimport\b|\bexport\b)[\w$*{}\s,])+?)`;
const STATIC_RE = new RegExp(String.raw`\bimport\s+` + CLAUSE + String.raw`\s*\bfrom\s*(['"])([^'"\n]+)\2`, 'g');
const SIDE_RE = /\bimport\s*(['"])([^'"\n]+)\1/g;
const EXPORT_RE = new RegExp(String.raw`\bexport\s+` + CLAUSE + String.raw`\s*\bfrom\s*(['"])([^'"\n]+)\2`, 'g');
const DYN_RE = /\bimport\s*\(/g;
const DYN_LITERAL_RE = /^\s*(?:'([^'\n]*)'|"([^"\n]*)"|`([^`$\n]*)`)\s*\)/;

export function scanImports(source, label) {
  const src = stripComments(source);
  const imports = [];
  const problems = [];
  for (const m of src.matchAll(STATIC_RE)) imports.push({ kind: 'import', clause: m[1].trim(), spec: m[3] });
  for (const m of src.matchAll(SIDE_RE)) imports.push({ kind: 'side-effect', clause: '', spec: m[2] });
  for (const m of src.matchAll(EXPORT_RE)) imports.push({ kind: 'export', clause: m[1].trim(), spec: m[3] });
  for (const m of src.matchAll(DYN_RE)) {
    const lit = DYN_LITERAL_RE.exec(src.slice(m.index + m[0].length));
    if (!lit) {
      problems.push(label + ': a dynamic import( ) of something that is not a plain string: ' + JSON.stringify(src.slice(m.index, m.index + 60)));
      continue;
    }
    imports.push({ kind: 'dynamic', clause: '', spec: lit[1] ?? lit[2] ?? lit[3] });
  }
  return { imports, problems };
}

// The imported names of a `{ a, b as c }` clause, or null when the clause is not exactly one named list.
export function namedOnly(imp) {
  if (imp.kind !== 'import' && imp.kind !== 'export') return null;
  const m = /^\{([^{}]*)\}$/.exec(imp.clause);
  if (!m) return null;
  const names = [];
  for (const part of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
    const p = /^([\w$]+)(?:\s+as\s+[\w$]+)?$/.exec(part);
    if (!p) return null;
    names.push(p[1]);
  }
  return names;
}

const isRelative = (spec) => spec.startsWith('./') || spec.startsWith('../');

// The rule for one non-relative specifier reached from acp-server.mjs. Returns a problem or null.
function builtinProblem(label, imp) {
  if (!ALLOWED_BUILTINS.includes(imp.spec)) return label + ': imports ' + JSON.stringify(imp.spec) + ' (allowed: ' + ALLOWED_BUILTINS.join(', ') + ')';
  if (imp.spec === 'node:fs') {
    const names = namedOnly(imp);
    if (!names) return label + ': imports node:fs as ' + (imp.clause || imp.kind) + ' (only a named list of ' + FS_NAMES.join(', ') + ' is allowed)';
    const bad = names.filter((n) => !FS_NAMES.includes(n));
    if (bad.length) return label + ': imports ' + bad.join(', ') + ' from node:fs (only ' + FS_NAMES.join(', ') + ')';
  }
  return null;
}

// The rules applied to one source string (no following of relative files): for the scanner's self-check.
export function checkSource(source, label) {
  const { imports, problems } = scanImports(source, label);
  for (const imp of imports) {
    if (isRelative(imp.spec)) continue;
    const p = builtinProblem(label, imp);
    if (p) problems.push(p);
  }
  return problems;
}

// Walk the graph from one file, following every relative specifier. Returns the files reached and the problems.
export function walkGraph(entry) {
  const reached = new Map(); // absolute path -> basename
  const problems = [];
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    if (reached.has(file)) continue;
    reached.set(file, basename(file));
    let source;
    try { source = readFileSync(file, 'utf8'); } catch (e) {
      problems.push(basename(file) + ': cannot be read (' + e.code + ')');
      continue;
    }
    const label = basename(file);
    const scan = scanImports(source, label);
    problems.push(...scan.problems);
    for (const imp of scan.imports) {
      if (isRelative(imp.spec)) {
        const target = resolve(dirname(file), imp.spec);
        if (!existsSync(target)) problems.push(label + ': imports ' + imp.spec + ', which does not exist');
        else queue.push(target);
      } else {
        const p = builtinProblem(label, imp);
        if (p) problems.push(p);
      }
    }
  }
  return { files: [...reached.entries()].map(([abs, name]) => ({ abs, name })), problems };
}


test('T21: the import graph from acp-server.mjs holds only the allowed files and built-ins', () => {
  // The scanner is shown to bite first.
  const bad = [
    ["import { spawn } from 'node:child_process';\n", 'node:child_process'],
    ["import * as fs from 'node:fs';\n", 'node:fs'],
    ["import fs from 'node:fs';\n", 'node:fs'],
    ["import { readFileSync } from 'node:fs';\n", 'readFileSync'],
    ["import { realpathSync, writeFileSync as w } from 'node:fs';\n", 'writeFileSync'],
    ["import 'node:fs';\n", 'node:fs'],
    ["import { readFile } from 'fs';\n", '"fs"'],
    ["import x from 'some-package';\n", 'some-package'],
    ["export { spawn } from 'child_process';\n", 'child_process'],
    ["const m = await import('node:child_process');\n", 'node:child_process'],
    ["const m = await import(name);\n", 'dynamic'],
    ["const u = 'http://example.com'; import { spawn } from 'node:child_process';\n", 'node:child_process'],
    ["const r = /['\"]/; import { spawn } from 'node:child_process';\n", 'node:child_process'],
    ["/* a note */ import {\n  spawn,\n} from 'node:child_process';\n", 'node:child_process'],
    ["export { a }\nimport * as fs from 'node:fs';\n", 'node:fs'],
  ];
  for (const [src, word] of bad) {
    const problems = checkSource(src, 'sample.mjs');
    assert.ok(problems.length >= 1, 'not reported: ' + JSON.stringify(src));
    assert.ok(problems.some((p) => p.includes('sample.mjs') && p.includes(word)), JSON.stringify({ src, problems }));
  }
  const good = [
    "import { realpathSync, statSync as st } from 'node:fs';\nimport { randomUUID } from 'node:crypto';\n",
    "// import { spawn } from 'node:child_process';\n/* import * as fs from 'node:fs'; */\nimport { join } from 'node:path';\n",
    "const s = 'http://example.com/a'; // import x from 'child_process'\nimport { homedir } from 'node:os';\n",
    "import { safeText } from './safe-text.mjs';\nexport { acpFolder } from './acp-shared.mjs';\n",
  ];
  for (const src of good) assert.deepEqual(checkSource(src, 'sample.mjs'), [], JSON.stringify(src));
  // And it sees each form.
  const forms = scanImports("import a from './a.mjs';\nimport './b.mjs';\nexport * from './c.mjs';\nconst d = import('./d.mjs');\n", 's').imports;
  assert.deepEqual(forms.map((f) => f.spec).sort(), ['./a.mjs', './b.mjs', './c.mjs', './d.mjs']);

  // The real graph.
  const entry = join(SRC, 'acp-server.mjs');
  assert.ok(existsSync(entry), 'src/acp-server.mjs does not exist');
  const { files, problems } = walkGraph(entry);
  assert.deepEqual(problems, []);
  const names = files.map((f) => f.name);
  for (const f of files) {
    assert.ok(ALLOWED_FILES.includes(f.name), 'reached a file that is not allowed: ' + f.abs);
    assert.equal(dirname(f.abs), resolve(SRC), 'reached a file outside src/: ' + f.abs);
  }
  assert.ok(names.includes('acp-shared.mjs'), JSON.stringify(names));
  assert.ok(names.includes('safe-text.mjs'), JSON.stringify(names));

  // The graph from harness-client.mjs too: cli.mjs injects it into serveAcp, so it runs inside acp serve. Its files are
  // within the same allowlist and its only built-in is node:http.
  const clientEntry = join(SRC, 'harness-client.mjs');
  assert.ok(existsSync(clientEntry), 'src/harness-client.mjs does not exist');
  const client = walkGraph(clientEntry);
  assert.deepEqual(client.problems, []);
  for (const f of client.files) {
    assert.ok(ALLOWED_FILES.includes(f.name), 'harness-client.mjs reaches a file that is not allowed: ' + f.abs);
    assert.equal(dirname(f.abs), resolve(SRC), 'harness-client.mjs reaches a file outside src/: ' + f.abs);
    const { imports } = scanImports(readFileSync(f.abs, 'utf8'), f.name);
    for (const imp of imports) {
      if (isRelative(imp.spec)) continue;
      assert.ok(CLIENT_BUILTINS.includes(imp.spec), f.name + ' (from harness-client.mjs) imports ' + JSON.stringify(imp.spec) + ' (allowed: ' + CLIENT_BUILTINS.join(', ') + ')');
    }
  }
});

test('T21-moves: the moved names live once, in acp-shared.mjs, and the old files re-export them', async () => {
  const read = (name) => readFileSync(join(SRC, name), 'utf8');
  const shared = read('acp-shared.mjs');
  for (const s of ['export const ACP_PROTOCOL_VERSION = 1', 'export function acpFolder(', 'export const CONTEXT_TURNS = 3', 'export function promptWithContext(']) {
    assert.ok(shared.includes(s), 'acp-shared.mjs lacks ' + JSON.stringify(s));
  }
  assert.ok(!read('acp-client.mjs').includes('export const ACP_PROTOCOL_VERSION ='), 'acp-client.mjs still defines ACP_PROTOCOL_VERSION');
  assert.ok(!read('acp-command.mjs').includes('export function acpFolder('), 'acp-command.mjs still defines acpFolder');
  const repl = read('repl.mjs');
  assert.ok(!repl.includes('export const CONTEXT_TURNS ='), 'repl.mjs still defines CONTEXT_TURNS');
  assert.ok(!repl.includes('export function promptWithContext('), 'repl.mjs still defines promptWithContext');

  const url = (name) => pathToFileURL(join(SRC, name)).href;
  const s = await import(url('acp-shared.mjs'));
  const client = await import(url('acp-client.mjs'));
  const command = await import(url('acp-command.mjs'));
  const r = await import(url('repl.mjs'));
  assert.equal(s.ACP_PROTOCOL_VERSION, 1);
  assert.equal(typeof s.acpFolder, 'function');
  assert.equal(s.CONTEXT_TURNS, 3);
  assert.equal(typeof s.promptWithContext, 'function');
  assert.ok(client.ACP_PROTOCOL_VERSION === s.ACP_PROTOCOL_VERSION, 'acp-client.mjs ACP_PROTOCOL_VERSION');
  assert.ok(command.acpFolder === s.acpFolder, 'acp-command.mjs acpFolder is not the shared one');
  assert.ok(r.CONTEXT_TURNS === s.CONTEXT_TURNS, 'repl.mjs CONTEXT_TURNS');
  assert.ok(r.promptWithContext === s.promptWithContext, 'repl.mjs promptWithContext is not the shared one');

  // acp-shared.mjs is a leaf: only these names from these built-ins.
  const allowed = { 'node:fs': FS_NAMES, 'node:os': ['homedir'], 'node:path': null };
  const { imports, problems } = scanImports(shared, 'acp-shared.mjs');
  assert.deepEqual(problems, []);
  for (const imp of imports) {
    assert.ok(Object.hasOwn(allowed, imp.spec), 'acp-shared.mjs imports ' + JSON.stringify(imp.spec));
    assert.equal(imp.kind, 'import', 'acp-shared.mjs: ' + imp.kind + ' of ' + imp.spec);
    const names = namedOnly(imp);
    assert.ok(names, 'acp-shared.mjs imports ' + imp.spec + ' as ' + JSON.stringify(imp.clause) + ' (a named list only)');
    if (allowed[imp.spec]) {
      const bad = names.filter((n) => !allowed[imp.spec].includes(n));
      assert.deepEqual(bad, [], 'acp-shared.mjs imports ' + bad.join(', ') + ' from ' + imp.spec);
    }
  }
});

test('T21-preload: with a preload that throws on any child process or file write, T5 and T17 still pass; the preload is shown to bite', async () => {
  const { homeDir } = await home(); // made here, before the child starts: the child writes nothing
  const lastLine = (r) => {
    const lines = String(r.stdout).trim().split('\n');
    return lines.at(-1);
  };
  const show = (r) => JSON.stringify({ status: r.status, signal: r.signal, error: r.error?.message, stdout: String(r.stdout).slice(-4000), stderr: String(r.stderr).slice(-4000) });

  const run = spawnSync(process.execPath, ['--import', PRELOAD, CHILD, homeDir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 0, show(run));
  let parsed;
  assert.doesNotThrow(() => { parsed = JSON.parse(lastLine(run)); }, show(run));
  assert.deepEqual(parsed, { ok: true, t5: true, t17: true }, show(run));

  const bite = spawnSync(process.execPath, ['--import', PRELOAD, CHILD, homeDir, 'bite'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(bite.status, 0, show(bite));
  assert.deepEqual(JSON.parse(lastLine(bite)), { bite: true, spawnThrew: true, writeThrew: true }, show(bite));
  assert.ok(!existsSync(join(homeDir, 'x')), 'the bite run wrote a file');
});

test('T1: the real bin speaks only JSON-RPC 2.0 on stdout; its logs go to stderr', async () => {
  const { homeDir, proj } = await home();
  const child = spawn(process.execPath, [BIN, 'acp', 'serve'], {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir, SCARLOOP_HOME: join(homeDir, 'no-harness') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  const exited = new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectExit(new Error('acp serve did not exit in 15 s; stdout:\n' + stdout + '\nstderr:\n' + stderr));
    }, 15000);
    child.on('error', (e) => { clearTimeout(timer); rejectExit(e); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolveExit({ code, signal }); });
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'spawn-editor' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: proj, mcpServers: [] } }) + '\n');
  child.stdin.end();

  const { code, signal } = await exited;
  const show = JSON.stringify({ code, signal, stdout, stderr: stderr.slice(-4000) });
  assert.equal(code, 0, show);
  const lines = stdout.split('\n').filter((l) => l !== '');
  assert.equal(lines.length, 2, show);
  assert.ok(stdout.endsWith('\n'), show);
  const frames = lines.map((l) => {
    let m;
    assert.doesNotThrow(() => { m = JSON.parse(l); }, 'not JSON on stdout: ' + JSON.stringify(l));
    assert.equal(m.jsonrpc, '2.0', l);
    return m;
  });
  assert.equal(frames[0].id, 1, show);
  assert.equal(frames[0].result?.protocolVersion, 1, show);
  assert.equal(frames[1].id, 2, show);
  assert.equal(frames[1].error?.code, -32603, show);
  assert.match(frames[1].error.message, /scarloop start/);
  assert.ok(stderr.includes('spawn-editor'), show);
  assert.ok(!stdout.includes('spawn-editor'), show);
});

test('T1-usage: acp serve with anything else after it is a usage error and serves nothing', async () => {
  const { homeDir } = await home();
  const env = { ...process.env, HOME: homeDir, SCARLOOP_HOME: join(homeDir, 'no-harness') };
  for (const extra of [['--nope'], ['--auto', 'x']]) {
    const r = spawnSync(process.execPath, [BIN, 'acp', 'serve', ...extra], { cwd: homeDir, env, input: '', encoding: 'utf8', timeout: 15000 });
    const show = JSON.stringify({ extra, status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr });
    assert.equal(typeof r.status, 'number', show); // a timeout or a signal is not a usage error
    assert.notEqual(r.status, 0, show);
    assert.match(r.stderr, /usage: scarloop acp serve \[--auto\]/, show);
    assert.equal(r.stdout, '', show);
  }
});
