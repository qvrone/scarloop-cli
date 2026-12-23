// Shared fixtures for the browse tool tests (NOT a test file). No model, no network, no window:
//   fakeSite / fakeHost  the REAL browse host over a fake launch, so a page loads only through the real grounding, bounds and
//                        read-back, and `site.screens[].loads` is an independent count of what reached "the browser"
//   bootBrowse           a REAL harness (real gateway, real audit chain, real browse driver and tools) with a scripted model and
//                        fake fetch; `run(...)` drives one run through the same door a caller would use
import './temp-root.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { auditChainFiles } from '../src/audit.mjs';
import { createScreenSlots } from '../src/screen-slots.mjs';
import { createBrowseHost } from '../src/browse-host.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

export const runtime = await import('../dist/runtime.mjs');
export const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const A = 'https://example.org';
export const freshDir = (p) => mkdtempSync(join(tmpdir(), p));

export function fakeSite({ pages, redirects = {} } = {}) {
  const screens = [];
  const launch = async (opts) => {
    const exact = opts.hosts.filter((h) => !h.startsWith('*.'));
    const st = { opts, doc: 0, url: 'about:blank', closed: 0, verbs: [], loads: [] };
    screens.push(st);
    const adapter = {
      capture: async () => {
        const p = pages[st.url] ?? { title: 'blank', text: '', links: [] };
        const kids = [{ role: 'heading', name: p.text ?? '' }];
        for (const l of p.links ?? []) kids.push({ role: 'link', name: l.name, attrs: { href: l.href, ...(l.method ? { 'data-method': l.method } : {}) } });
        return { window: p.title, root: { role: 'document', name: 'Fake', children: kids }, windowRedacted: undefined };
      },
      get page() { return { origin: (() => { try { return new URL(st.url).origin; } catch { return 'null'; } })(), url: st.url, documentId: `d${st.doc}` }; },
      get readState() { return { inFlight: 0, quietMs: 1_000, truncated: false }; },
      performAt: () => async (a) => {
        st.verbs.push(a.verb);
        if (a.verb !== 'navigate') throw Object.assign(new Error('browse screens navigate only'), { code: 'BAD_REQUEST' });
        const u = new URL(a.payload);
        if (!exact.includes(u.hostname)) throw Object.assign(new Error('this screen does not list that host'), { code: 'NAVIGATION_NOT_ALLOWED' });
        st.doc += 1; st.url = redirects[a.payload] ?? a.payload; st.loads.push(a.payload);
        return { url: a.payload, status: 200 };
      },
    };
    return { adapter, close: async () => { st.closed += 1; }, frames: () => [], pid: 1 };
  };
  return { launch, screens, loads: () => screens.flatMap((s) => s.loads) };
}
export const fakeRules = () => ({
  buildSnapshot: () => ({ elements: [{ role: 'addressbar', ref: 'e1', name: 'Address', path: [] }] }),
  evaluateGate: () => ({ allowed: true, receipt: {} }),
  nameRedactionReason: () => null, detectHandoff: () => null, detectHandoffScreen: () => null,
});
export function fakeHost(site, { limits } = {}) {
  const slots = createScreenSlots({ dir: join(freshDir('qv-w1c-slots-'), 'screens'), exitHook: false });
  return createBrowseHost({ slots, launch: site.launch, rules: fakeRules(), sleep: async () => undefined, contextResultBudgetChars: runtime.contextResultBudgetChars, ...(limits ? { limits } : {}) });
}

const DUCK = (urls) => '<html><body>' + urls.map((u) => `<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(u)}">Found</a><a class="result__snippet">a result</a></div>`).join('') + '</body></html>';
const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** A scripted model: each run walks `script` ([{calls:[[name,args]], text}]) one step per chat call; the last step repeats. */
export function scriptedModel() {
  const state = { script: [{ text: 'done' }], i: 0, seen: [] };
  const provider = {
    name: 'scripted',
    async chat(request) {
      state.seen.push(request);
      const step = state.script[Math.min(state.i++, state.script.length - 1)];
      const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${state.i}-${n}`, name, args }));
      return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, usageEstimated: true, model: 'scripted' };
    },
  };
  return { state, provider, set(script) { state.script = script; state.i = 0; } };
}

/** The tool messages the model was sent in its last request, as text. */
export const lastToolText = (model) => {
  const req = model.state.seen.at(-1);
  return (req?.messages ?? []).filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
};

/**
 * A harness with browse on. `pages` is the fake site; `search` the addresses web.search returns; `webPages` what web.read fetches
 * (address -> html). `deps` is merged over the harness deps (deps.browse, deps.spine, deps.env ...).
 */
export async function bootBrowse({ pages = {}, redirects = {}, search = [], webPages = {}, deps = {}, browse = {}, mode = 'on', home = null } = {}) {
  const h0 = home ?? tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'qv-w1c-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), 'a project\n');
  const { fetch } = scriptedFetch([
    [/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE, workspaceId: WS, pairedAt: 1 } }],
    [/\/heartbeat$/, { status: 204 }],
  ]);
  const opts = { home: h0, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const site = fakeSite({ pages, redirects });
  const host = fakeHost(site);
  const model = scriptedModel();
  const fetched = [];
  const webFetch = async (url) => {
    fetched.push(url);
    if (/html\.duckduckgo\.com/.test(url)) return new Response(DUCK(search), { status: 200, headers: { 'content-type': 'text/html' } });
    const key = Object.keys(webPages).find((k) => url === k || url.startsWith(k + '?'));
    return new Response(html('W', webPages[key] ?? 'plain page'), { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const offered = [];
  const baseEnv = { ...process.env };
  delete baseEnv.SCARLOOP_TRACE_FILE;
  const hdeps = {
    ...makeDeps({ ...opts, makeProvider: () => model.provider, web: { fetch: webFetch, resolve: async () => ['93.184.216.34'] } }),
    desktopRunSeam: true, offeredToolsProbe: (x) => offered.push(x), env: baseEnv,
    browse: { switch: mode, host, supported: true, ...browse },
    ...deps,
  };
  const h = await startHarness(hdeps);
  const lines = () => auditChainFiles(h.paths.audit).flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean)).map((l) => JSON.parse(l));
  const linesOf = (tool) => lines().filter((l) => (l.tool ?? l.rec?.tool) === tool);
  /** One run through agentRun with the given option shape (the door's name is `entry`). */
  const run = async (script, runOpts = {}, prompt = 'do the task') => {
    model.set(script);
    return h.agentRunForTest(prompt, proj, undefined, [], { provider: model.provider, ...runOpts });
  };
  /** One run through the streamed route a REPL and an editor use. */
  const stream = async (script, body = {}) => {
    model.set(script);
    const events = [];
    const r = await harnessStream(h.socketPath, '/v1/agent-runs', { prompt: 'do the task', cwd: proj, stream: true, ...body }, (e) => events.push(e), 60_000);
    return { r, events };
  };
  const post = (path, body) => harnessRequest(h.socketPath, 'POST', path, body);
  return { h, proj, home: h0, site, host, model, fetched, offered, lines, linesOf, run, stream, post, stop: () => h.stop() };
}
export { assert };

/** Every tool message the model saw in its last request, parsed where it is JSON (the value of each result). */
export function toolResults(model) {
  const req = model.state.seen.at(-1);
  return (req?.messages ?? []).filter((m) => m.role === 'tool').map((m) => {
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    const open = text.indexOf('{');
    const close = text.lastIndexOf('}');
    let json = null;
    try { json = JSON.parse(text.slice(open, close + 1)); } catch { json = null; }
    return { text, json, value: json?.value ?? json };
  });
}
