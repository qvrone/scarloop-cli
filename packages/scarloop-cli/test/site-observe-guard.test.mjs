// The static guard. Over the source of the runner (infrastructure/browser-runner/*.ts), the CLI host
// (packages/scarloop-cli/src/**/*.mjs) and the CLI runtime (packages/scarloop-cli/runtime/*.ts):
//   - no cookie read, storage-state export, header lookup, CDP cookie call, HAR or trace recording anywhere, except
//     `.headers(` and `allHeaders(` inside infrastructure/browser-runner/observe-headers.ts (the single exempt file;
//     real Playwright gives set-cookie only through the raw allHeaders) and the exact pre-existing lines of the ALLOW
//     list below; `allHeaders(` stays forbidden in every other file;
//   - observe-headers.ts holds the header lookups and exports exactly hasHeader, hasHeaderAsync, headersReadable
//     (a boolean only, never a value), responseKind and responseKindAsync;
//   - no other file defines or imports a header lookup (only observe.ts uses the helpers; observe-testing.ts
//     re-exports them for tests and is imported by no shipped file).
// The scan reads raw text, comments included (fail closed): write prose about these calls without the call shape.
// Pure: reads source files only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const RUNNER_DIR = 'infrastructure/browser-runner';
const EXEMPT = `${RUNNER_DIR}/observe-headers.ts`;
/** The only pattern ids the exempt file may use (the header-map reads inside the helpers). */
const EXEMPT_IDS = Object.freeze(['headers', 'allHeaders']);

/** The forbidden call shapes. Matched per line, case-sensitive, on raw text. */
const PATTERNS = Object.freeze([
  { id: 'cookies', re: /\.cookies\s*\(/ },
  { id: 'storageState', re: /storageState\s*\(/ },
  { id: 'allHeaders', re: /allHeaders\s*\(/ },
  { id: 'headers', re: /\.headers\s*\(/ },
  { id: 'headerValue', re: /headerValues?\s*\(/ },
  { id: 'headersArray', re: /headersArray\s*\(/ },
  { id: 'document.cookie', re: /document\s*\.\s*cookie/ },
  { id: 'Network.getCookies', re: /Network\.get(All)?Cookies/ },
  { id: 'Storage.getCookies', re: /Storage\.getCookies/ },
  { id: 'recordHar', re: /recordHar/ },
  { id: 'tracing', re: /\.tracing\s*\.\s*start\s*\(/ },
]);

/**
 * Lines that used one of the patterns before, listed by exact (trimmed) text. Each must still exist exactly once: a
 * stale entry fails, so the list can only shrink with the code, never cover a new line.
 */
const ALLOW = Object.freeze([
  {
    // The `state_export` op hands the host this browser's storage state to seal
    // (libs/agent-runtime/src/computer-use/browser/profile.ts). Not served in local mode (the local op list) and not
    // used by any code; `stateImport` beside it writes with addCookies, which reads nothing.
    file: `${RUNNER_DIR}/runner.ts`,
    pattern: 'storageState',
    text: 'state = parseStorageState(await this.context.storageState());',
  },
]);

function listSources() {
  const out = [];
  const add = (rel) => out.push({ rel, text: readFileSync(join(REPO, rel), 'utf8') });
  for (const f of readdirSync(join(REPO, RUNNER_DIR)).sort()) if (f.endsWith('.ts')) add(`${RUNNER_DIR}/${f}`);
  for (const f of readdirSync(join(REPO, 'packages/scarloop-cli/src'), { recursive: true }).map(String).sort()) {
    if (f.endsWith('.mjs') && !f.split('/').includes('node_modules')) add(`packages/scarloop-cli/src/${f}`);
  }
  const runtime = join(REPO, 'packages/scarloop-cli/runtime');
  if (existsSync(runtime)) for (const f of readdirSync(runtime).sort()) if (f.endsWith('.ts')) add(`packages/scarloop-cli/runtime/${f}`);
  return out;
}

/** Every (pattern, line) hit of one text. */
function scan(text) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    for (const p of PATTERNS) if (p.re.test(line)) hits.push({ id: p.id, line: i + 1, text: line.trim() });
  });
  return hits;
}

const SOURCES = listSources();
const byRel = (rel) => SOURCES.find((s) => s.rel === rel);

test('the guard is not blind: each pattern catches its call shape and passes look-alikes', () => {
  const caught = [
    'const c = await context.cookies();', 'await page.context().cookies([url])', 'await context.storageState({ path })',
    'const h = await response.allHeaders();', 'const h = response.headers();', 'request.headers ()',
    "await response.headerValue('set-cookie')", "await r.headerValues('x')", 'await response.headersArray()',
    'return document.cookie;', 'document .cookie', "await cdp.send('Network.getCookies')", "cdp.send('Network.getAllCookies')",
    "cdp.send('Storage.getCookies', {})", 'newContext({ recordHar: { path } })', 'await context.tracing.start({ screenshots: true })',
  ];
  for (const line of caught) assert.ok(scan(line).length > 0, `not caught: ${line}`);
  const fine = [
    'await this.context.addCookies(state.cookies);', 'state = parseStorageState(x);', 'new Headers()',
    "route.fulfill({ status: 302, headers: { location: to }, body: '' })", 'const headers = { a: 1 };',
    'export interface HeaderSource { headers(): unknown }', 'res.setHeader(name, v)', 'res.getHeaders',
  ];
  for (const line of fine) assert.deepEqual(scan(line), [], `false hit: ${line}`);
});

test('the scan reads the runner, the CLI host and the CLI runtime', () => {
  const rels = SOURCES.map((s) => s.rel);
  for (const must of [`${RUNNER_DIR}/runner.ts`, `${RUNNER_DIR}/local-proxy.ts`, EXEMPT, 'packages/scarloop-cli/src/browser-local.mjs']) {
    assert.ok(rels.includes(must), `missing from the scan: ${must}`);
  }
  assert.ok(rels.some((r) => r.startsWith('packages/scarloop-cli/runtime/')), 'no runtime file scanned');
  assert.ok(rels.filter((r) => r.startsWith('packages/scarloop-cli/src/')).length >= 5, 'too few CLI host files scanned');
});

test('L2/L10/T5: no forbidden call outside the exempt file, except the listed pre-existing lines', () => {
  const bad = [];
  for (const { rel, text } of SOURCES) {
    for (const hit of scan(text)) {
      if (rel === EXEMPT && EXEMPT_IDS.includes(hit.id)) continue;
      if (ALLOW.some((a) => a.file === rel && a.pattern === hit.id && a.text === hit.text)) continue;
      bad.push(`${rel}:${hit.line} [${hit.id}] ${hit.text}`);
    }
  }
  assert.deepEqual(bad, [], `forbidden calls:\n${bad.join('\n')}`);
});

test('every ALLOW entry still matches exactly one line of its file', () => {
  for (const a of ALLOW) {
    const src = byRel(a.file);
    assert.ok(src, `${a.file} not scanned`);
    const n = src.text.split('\n').filter((l) => l.trim() === a.text).length;
    assert.equal(n, 1, `${a.file}: "${a.text}" found ${n} times`);
    assert.ok(scan(a.text).some((h) => h.id === a.pattern), `entry does not use ${a.pattern}`);
  }
});

test('L10: observe-headers.ts holds the header lookups (headers and allHeaders) and no other forbidden call', () => {
  const src = byRel(EXEMPT);
  assert.ok(src, `${EXEMPT} is missing`);
  const hits = scan(src.text);
  assert.ok(hits.some((h) => h.id === 'headers'), 'the header map is read here (.headers() inside the helpers)');
  assert.ok(hits.some((h) => h.id === 'allHeaders'), 'the raw header map is read here (allHeaders() inside the async helpers)');
  assert.deepEqual(hits.filter((h) => !EXEMPT_IDS.includes(h.id)).map((h) => `${h.line} [${h.id}] ${h.text}`), []);
});

test('allHeaders( is forbidden in every file but observe-headers.ts', () => {
  const bad = [];
  for (const { rel, text } of SOURCES) {
    if (rel === EXEMPT) continue;
    for (const hit of scan(text)) if (hit.id === 'allHeaders') bad.push(`${rel}:${hit.line} ${hit.text}`);
  }
  assert.deepEqual(bad, [], `allHeaders outside ${EXEMPT}:\n${bad.join('\n')}`);
});

test('L10: observe-headers.ts exports exactly hasHeader, hasHeaderAsync, headersReadable, responseKind and responseKindAsync (type exports aside)', () => {
  const text = byRel(EXEMPT).text;
  const values = [...text.matchAll(/^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
  // headersReadable returns a boolean only (whether the header map could be read), never a header value.
  assert.deepEqual(values.sort(), ['hasHeader', 'hasHeaderAsync', 'headersReadable', 'responseKind', 'responseKindAsync']);
  assert.doesNotMatch(text, /^\s*export\s+(default|\*|\{)/m, 'no default, star or list export');
  assert.doesNotMatch(text, /^\s*export\s+(?:declare\s+)?(?:enum|namespace)\b/m);
});

test('no other file defines or imports a header lookup', () => {
  const importsHeaders = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"][^'"]*observe-headers(?:\.js|\.ts|\.mjs)?['"]/;
  const importsTesting = /['"][^'"]*observe-testing(?:\.js|\.ts|\.mjs)?['"]/;
  const defines = /\b(?:function\s+(?:hasHeader|responseKind)(?:Async)?\b|(?:const|let|var)\s+(?:hasHeader|responseKind)(?:Async)?\s*=|(?:hasHeader|responseKind)(?:Async)?\s*:\s*(?:async\s*)?(?:function|\())/;
  const importers = [];
  for (const { rel, text } of SOURCES) {
    if (importsHeaders.test(text)) importers.push(rel);
    if (rel !== EXEMPT) assert.doesNotMatch(text, defines, `${rel} defines a header helper`);
    if (rel !== `${RUNNER_DIR}/observe-testing.ts`) assert.doesNotMatch(text, importsTesting, `${rel} imports the test-only bundle`);
  }
  const allowed = new Set([`${RUNNER_DIR}/observe.ts`, `${RUNNER_DIR}/observe-testing.ts`]);
  for (const rel of importers) assert.ok(allowed.has(rel), `${rel} imports observe-headers`);
});
