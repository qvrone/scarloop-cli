// I10: the job path spends none of Scarloop's model. Static, like src/app-boot.spec.ts: read the source, not run it.
// `jobs.mjs` imports neither `providers.mjs` nor `harness.mjs`; `job-verify.mjs` imports neither BUILD, LINT nor the
// executor (8.3).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SRC, need } from './need.mjs';
import { importsIn, reaches } from './import-scan.mjs';

const importsOf = (file) => importsIn(readFileSync(file, 'utf8'));
const need1 = (name) => { const f = join(SRC, name); if (!existsSync(f)) throw new Error('NOT BUILT: src/' + name + ' does not exist yet'); return f; };
const base = (spec) => spec.replace(/^.*\//, '');

const readSrc = (overrides = {}) => (name) => (name in overrides ? overrides[name] : existsSync(join(SRC, name)) ? readFileSync(join(SRC, name), 'utf8') : null);
const BANNED_FOR_JOBS = ['providers.mjs', 'harness.mjs'];
const BANNED_FOR_VERIFY = ['job-receipt.mjs', 'job-lint.mjs', 'job-fold.mjs', 'jobs.mjs', 'harness.mjs'];

test('I10 jobs.mjs imports neither providers.mjs nor harness.mjs (nor anything that reaches a Scarloop model), transitively through src/, in any import form', () => {
  need1('jobs.mjs');
  assert.equal(reaches('jobs.mjs', readSrc(), BANNED_FOR_JOBS), null);
});

test('I8 job-verify.mjs reaches none of BUILD, LINT, FOLD, the executor or the harness, transitively, in any import form', () => {
  need1('job-verify.mjs');
  assert.equal(reaches('job-verify.mjs', readSrc(), BANNED_FOR_VERIFY), null);
});

test('Z11 the import scanner sees every form: named, default, namespace, multi-line, bare side-effect, export-from, export-star, dynamic with a literal (and refuses a dynamic import it cannot read)', () => {
  const forms = {
    named: "import { a } from './x.mjs';", default: "import a from './x.mjs';", ns: "import * as a from './x.mjs';",
    multi: "import {\n  a,\n  b,\n} from './x.mjs';", bare: "import './x.mjs';", bareDq: 'import "./x.mjs";', bareNoSemi: "import './x.mjs'\nconst z = 1;",
    exportFrom: "export { a } from './x.mjs';", exportStar: "export * from './x.mjs';", exportStarAs: "export * as ns from './x.mjs';", dynamic: "const m = await import('./x.mjs');",
    afterCode: "const a = 1; import './x.mjs';",
  };
  for (const [name, text] of Object.entries(forms)) assert.deepEqual(importsIn(text.replace(/\\n/g, '\n')), ['./x.mjs'], name + ': ' + text);
  assert.deepEqual(importsIn("const m = await import(name);"), ['<dynamic>']);
  assert.deepEqual(importsIn("const m = await import(`./${name}.mjs`);"), ['<dynamic>']);
  assert.deepEqual(importsIn('// import "./x.mjs"\nconst a = 1;'), [], 'a comment is not an import');
});

test('Z11 a bare side-effect import, an export-from, an export-star and a dynamic import added to jobs.mjs (in memory) are each caught: the guard cannot go green over a line that still loads the module', () => {
  const jobs = readFileSync(need1('jobs.mjs'), 'utf8');
  for (const [what, line] of [['bare', "import './providers.mjs';"], ['bare, no semicolon', "import './harness.mjs'"], ['export-from', "export { makeModelProvider } from './providers.mjs';"],
    ['export-star', "export * from './harness.mjs';"], ['dynamic', "const p = await import('./providers.mjs');"], ['named', "import { x } from './providers.mjs';"]]) {
    const hit = reaches('jobs.mjs', readSrc({ 'jobs.mjs': line + '\n' + jobs }), BANNED_FOR_JOBS);
    assert.ok(hit, what + ' import was not seen');
    assert.match(hit.at(-1), /providers\.mjs|harness\.mjs/, what);
  }
  // transitively: a module jobs.mjs imports gets the bare import
  const viaLint = reaches('jobs.mjs', readSrc({ 'job-lint.mjs': "import './providers.mjs';\n" + readFileSync(need1('job-lint.mjs'), 'utf8') }), BANNED_FOR_JOBS);
  assert.deepEqual(viaLint?.slice(-2), ['job-lint.mjs', 'providers.mjs']);
  assert.ok(reaches('jobs.mjs', readSrc({ 'jobs.mjs': "const m = await import(process.env.X);\n" + jobs }), BANNED_FOR_JOBS), 'a dynamic import the scanner cannot read is a failure of its own');
});

test('Z11 a bare `import \'./job-receipt.mjs\'` (and the other four) added to job-verify.mjs (in memory) is caught', () => {
  const verify = readFileSync(need1('job-verify.mjs'), 'utf8');
  for (const name of ['job-receipt.mjs', 'job-lint.mjs', 'job-fold.mjs', 'jobs.mjs', 'harness.mjs']) {
    for (const line of ["import './" + name + "';", "export * from './" + name + "';", "export { x } from './" + name + "';"]) {
      const hit = reaches('job-verify.mjs', readSrc({ 'job-verify.mjs': line + '\n' + verify }), BANNED_FOR_VERIFY);
      assert.deepEqual(hit, ['job-verify.mjs', name], line);
    }
  }
});

test('I10 jobs.mjs holds no key name, no model constructor and no call of agentRun or makeModelProvider', () => {
  const text = readFileSync(need1('jobs.mjs'), 'utf8');
  for (const bad of [/agentRun\s*\(/, /makeModelProvider/, /makeProvider/, /SARVAM_API_KEY/, /ANTHROPIC_API_KEY/, /OPENAI_API_KEY/, /deepseek/i]) assert.doesNotMatch(text, bad, String(bad));
});

test('I8 job-verify.mjs imports neither BUILD (job-receipt), LINT (job-lint) nor the executor (jobs.mjs, harness.mjs)', () => {
  const imports = importsOf(need1('job-verify.mjs')).map(base);
  for (const bad of ['job-receipt.mjs', 'job-lint.mjs', 'jobs.mjs', 'harness.mjs', 'job-fold.mjs']) assert.ok(!imports.includes(bad), 'job-verify.mjs imports ' + bad + ': the verifier must derive everything itself');
});

test('I2 job-fold.mjs is pure: no fs, no harness, no clock', () => {
  const text = readFileSync(need1('job-fold.mjs'), 'utf8');
  assert.doesNotMatch(text, /from ['"]node:(fs|child_process|net|http)/);
  assert.doesNotMatch(text, /Date\.now|new Date\(/);
});

test('M10 every L1-L4 write and every signedChange in jobs.mjs names its point (static): no call of the write primitives without a point name', async () => {
  const text = readFileSync(need1('jobs.mjs'), 'utf8');
  const prims = [...text.matchAll(/\b(appendLine|replaceFile|createOnce|makeFolder|signedChange)\s*\(([^)]*)\)/g)];
  assert.ok(prims.length >= 8, 'jobs.mjs uses the write primitives: ' + prims.length);
  for (const m of prims) assert.match(m[2], /['"][a-z][\w.:-]*['"]/, 'a write primitive call without a point name: ' + m[0]);
  const { GUARDS } = await need('jobs.mjs');
  assert.ok(Array.isArray(GUARDS) && GUARDS.length > 0);
});
