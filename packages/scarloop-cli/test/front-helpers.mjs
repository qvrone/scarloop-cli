// front door: shared test fixtures (NOT a test file: the name does not match *.test.mjs). Nothing here calls a Scarloop
// model: every provider is scripted and records the request it received, and an "ACP" provider is a scripted object
// whose name is 'acp'.
//
// SEAMS these tests assume the implementation adds (all on `deps`, test-only unless said otherwise). The first six are
// NAMED in the doc; the last two are named by these tests (the doc names the crash points only as "jobHooks at named
// crash points" in the brief, in the style of checkpointStore's `beforeRename`), and are the contract for the build:
//   deps.frontDoor 'on' | 'off' overrides the persisted setting and the env
//   deps.frontDoorTimer { set(fn, ms) -> handle, clear(handle) } the door's own clock
//   deps.frontDoorTimeoutMs number overrides the per-provider default
//   deps.runStateProbe true the harness object then exposes runState()
//   deps.acpAgents, deps.env, deps.mcpConnect, deps.now, deps.runDeadlineMs    (existing)
//   deps.frontDoorClassTable    object                    replaces TOOL_CLASS for the run-time unclassified rule (D2)
//   deps.frontDoorHooks         { afterGoal, beforeReceipt, afterReceipt }   each called (awaited) at that point of
//                               the door, so a child process can SIGKILL itself there (crash windows)
import './temp-root.mjs';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fsp from 'node:fs/promises';
import { login } from '../src/device-login.mjs';
import { startHarness, harnessPaths } from '../src/harness.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { main } from '../src/cli.mjs';
import { addServer, trustTool } from '../src/mcp-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

export const WS = '11111111-1111-4111-8111-111111111111';
export const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** The owner's two sentences (docs section 1), verbatim. */
export const M1 = 'please connect my mail, check it and reply to the new messages';
export const M2 = 'use computer use to open my browser, open my webmail, read the new messages and connect the mail if there is a way';
export const CODE_TASK = 'add a mean function to stats.js and keep the test passing';
export const ASK = 'what is two plus two';

/** The first words of the door's frozen system text: how the scripted provider tells a door call from a run call. */
export const DOOR_SYSTEM_START = "You write one JSON object for the person's request and nothing else.";
export const DOOR_TOKENS = 1000;

export const need = (facet, reach, effect, account = false, by = [], why = 'the request needs it') => ({ facet, why, reach, effect, account, by });
export const goalOf = (needs, extra = {}) => ({ v: 1, kind: 'work', summary: 'connect the mail and reply', needs, success: ['the mail is connected'], ...extra });
export const M1_GOAL = goalOf([need('mail_read', 'outside', 'read', true), need('mail_send', 'outside', 'write', true)]);
export const M2_GOAL = goalOf([need('computer_use', 'device', 'write', false), need('mail_connect', 'outside', 'write', true)], { summary: 'open chrome and connect webmail mail' });
export const CODE_GOAL = goalOf([need('edit_code', 'files', 'write')], { summary: 'add a function to stats.js' });
export const TALK_GOAL = { v: 1, kind: 'talk', summary: 'a plain question', needs: [], success: [] };
export const WEB_GOAL = goalOf([need('weather_lookup', 'outside', 'read', false)], { summary: 'look up the weather' });

// ---- scripted replies for the door call ----
/** A door reply with full control: raw content, finishReason, toolCalls, usage. */
export const reply = (r) => ({ __reply: r });
export const throwsError = (message = 'provider down') => ({ __throw: message });
/** The call never answers until its abort signal fires (the person's cancel or the door's own timer). */
export const hang = () => ({ __hang: true });
export const usageOf = (total = DOOR_TOKENS) => ({ promptTokens: Math.round(total * 0.7), completionTokens: total - Math.round(total * 0.7), totalTokens: total });

/**
 * A scripted model that serves BOTH the door call and the run. The door is told apart by the first words of its
 * system text (never by tools, so a door request that wrongly carries tools is still seen as the door and fails I15).
 * `door`: replies in order (an object is a goal and is sent as JSON, a string is sent raw, see reply/throwsError/hang).
 * `run`: the run's scripted steps ({text, calls: [[name, args]]}), the last one repeats.
 */
export function scriptedModel({ name = 'scripted', door = [], run = [{ text: 'Done.' }], onRun = null } = {}) {
  const doorQ = [...door];
  const calls = [];
  const started = [];
  let runI = 0;
  const provider = {
    name,
    async chat(request) {
      const first = String(request.messages?.[0]?.content ?? '');
      const isDoor = first.startsWith(DOOR_SYSTEM_START);
      const entry = { kind: isDoor ? 'door' : 'run', request, text: JSON.stringify({ ...request, signal: undefined }) };
      calls.push(entry);
      for (const w of started.splice(0)) w(entry);
      if (isDoor) {
        if (doorQ.length === 0) throw new Error('the scripted door has no reply left (an unscripted door call)');
        const item = doorQ.shift();
        if (item?.__throw) throw new Error(item.__throw);
        if (item?.__hang) {
          await new Promise((_, reject) => {
            const s = request.signal;
            const fail = () => reject(Object.assign(new Error('the door call was aborted'), { name: 'AbortError' }));
            if (!s) { setTimeout(() => reject(new Error('the door request carried no abort signal')), 8000); return; }
            if (s.aborted) fail(); else s.addEventListener('abort', fail, { once: true });
          });
        }
        const r = item?.__reply ?? { content: typeof item === 'string' ? item : JSON.stringify(item) };
        if (r.delay) await wait(r.delay);
        return { content: r.content ?? null, toolCalls: r.toolCalls ?? [], wantsTools: Boolean(r.toolCalls?.length), finishReason: r.finishReason ?? (r.toolCalls?.length ? 'tool_calls' : 'stop'),
          usage: r.usage ?? usageOf(), model: 'scripted' };
      }
      onRun?.(runI + 1);
      const step = run[Math.min(runI++, run.length - 1)];
      const toolCalls = (step.calls ?? []).map(([n, args], i) => ({ id: `c${runI}-${i}`, name: n, args }));
      return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'scripted' };
    },
  };
  return {
    provider, calls,
    doors: () => calls.filter((c) => c.kind === 'door'),
    runs: () => calls.filter((c) => c.kind === 'run'),
    /** Resolves when the next call (door or run) begins. */
    nextCall: () => new Promise((r) => started.push(r)),
    doorsLeft: () => doorQ.length,
  };
}

/** A fake timer for deps.frontDoorTimer: records every arm and fires on demand. */
export function fakeTimer() {
  const armed = [];
  return {
    armed,
    set(fn, ms) { const h = { fn, ms, cleared: false, fired: false }; armed.push(h); return h; },
    clear(h) { if (h) h.cleared = true; },
    fire(i = armed.length - 1) { const h = armed[i]; if (h && !h.cleared) { h.fired = true; h.fn(); } return Boolean(h); },
    async armedCount(n = 1, ms = 1500) { const end = Date.now() + ms; while (armed.length < n && Date.now() < end) await wait(10); return armed.length; },
  };
}

/** A keychain kept in a folder, so a second process (and a restarted harness) sees the same device key. */
export function fileKeychain(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'keys.json');
  const load = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  const exec = async (_f, args, { input }) => {
    const get = (flag) => args[args.indexOf(flag) + 1];
    const items = load();
    if (args[0] === 'store') { items[get('account')] = input; writeFileSync(file, JSON.stringify(items)); return { code: 0, stdout: '' }; }
    if (args[0] === 'lookup') return items[get('account')] === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: items[get('account')] + '\n' };
    if (args[0] === 'clear') { delete items[get('account')]; writeFileSync(file, JSON.stringify(items)); return { code: 0, stdout: '' }; }
    return { code: 9, stdout: '' };
  };
  return { exec, items: { get: (k) => load()[k] } };
}

/** A fake MCP server for deps.mcpConnect: no process, a fixed tool list, a call counter. */
export function fakeMcp(tools, description = 'a tool') {
  const defs = tools.map((t) => ({ name: t, description, inputSchema: { type: 'object', properties: {} } }));
  const log = [];
  const connect = () => ({ initialize: async () => ({}), listTools: async () => defs, callTool: async (tool) => { log.push(tool); return { text: 'ok', isError: false }; }, close() {} });
  return { defs, connect, log };
}

/**
 * The whole fixture: sign-in, a project, the scripted model, a real harness. `o.frontDoor`: 'on' (default), 'off', or
 * 'bare' (no deps.frontDoor at all: the shipped default). `o.mcp`: [{server, tools:[names],
 * trust:{tool:'read'|'write'}}] written to <home>/mcp.json before the harness starts.
 */
export async function doorSetup(o = {}) {
  const home = o.home ?? tempHome();
  const userHome = o.userHome ?? realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project, { recursive: true });
  if (o.instructionFiles !== false) {
    writeFileSync(join(project, 'AGENTS.md'), 'AGENTS-CANARY-7731: project instructions.\n');
    writeFileSync(join(project, 'CLAUDE.md'), 'CLAUDE-CANARY-4419: more project instructions.\n');
  }
  for (const [p, c] of Object.entries(o.files ?? {})) writeFileSync(join(project, p), c);
  const clock = { t: 1_000_000 };
  const keychain = o.keychain ?? fakeKeychain();
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain, fetch, lines: ['C'.repeat(43)], now: () => clock.t, cwd: project, homeDir: userHome, sandboxBinary: null };
  if (!o.loggedIn) await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const mcpDefs = [];
  for (const s of o.mcp ?? []) {
    const m = fakeMcp(s.tools, s.description);
    mcpDefs.push({ ...s, ...m });
    addServer(home, s.server, 'fake-' + s.server);
    for (const [tool, cls] of Object.entries(s.trust ?? {})) trustTool(home, s.server, tool, cls, m.defs.find((d) => d.name === tool));
  }
  const model = o.model ?? scriptedModel(o);
  const mcpConnect = mcpDefs.length ? ({ command }) => mcpDefs.find((s) => 'fake-' + s.server === command).connect() : undefined;
  const mk = (extra = {}) => {
    const d = makeDeps({ ...opts, makeProvider: () => model.provider });
    if (o.frontDoor === 'bare') delete d.frontDoor; else d.frontDoor = o.frontDoor ?? 'on';
    return Object.assign(d, { ...(mcpConnect ? { mcpConnect } : {}), ...(o.deps ?? {}), ...extra });
  };
  const h = await startHarness(mk());
  const paths = harnessPaths(home);
  const eventsFile = join(paths.dataDir, 'front-door.jsonl');
  const c = {
    h, home, userHome, project, model, clock, opts, mk, eventsFile, mcp: mcpDefs, paths,
    /** Stream route (REPL, VS Code, SDK stream): {status, body, events}. `extra` carries task, sessionId, mode, front, ... */
    async stream(prompt, extra = {}) {
      const events = [];
      const { onEvent, ...rest } = extra;
      const r = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt, cwd: project, ...rest }, (e) => { events.push(e); onEvent?.(e); }, 30_000);
      return { ...r, events };
    },
    /** Non-stream route (scarloop run, SDK non-stream): {status, body}. This route passes no abort signal to the run. */
    post: (prompt, extra = {}) => harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt, cwd: project, ...extra }, 30_000),
    /** `scarloop run` through the real CLI entry. */
    async cli(prompt, { json = true, pretty = null, model: m = null } = {}) {
      const deps = { ...makeDeps(opts), ...(pretty ? { pretty } : {}) };
      const r = await main(['run', prompt, ...(json ? ['--json'] : [])], deps);
      return { ...r, body: json && r.stdout ? JSON.parse(r.stdout) : null };
    },
    cancel: (cancelToken) => harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken }, 5000),
    audit: () => (existsSync(paths.audit) ? readFileSync(paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    verify: () => verifyAudit(readFileSync(paths.audit, 'utf8'), c.h.publicKey),
    events: () => (existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { torn: l }; } }) : []),
    /** Every signed gated read of a file by the harness or a run. */
    fileReads: () => c.audit().filter((l) => l.tool === 'file.read'),
    doorLines: () => c.audit().filter((l) => l.tool === 'front.door'),
    /** Stop this harness and start another on the same home (a restart). */
    async restart(extra = {}) { await c.h.stop(); c.h = await startHarness(mk(extra)); return c.h; },
    stop: () => c.h.stop(),
  };
  return c;
}

// A project with a seeded kept rule, kept tool and executable skill, so the run-state control has something in every
// key. The rule and the tool are written into the same files the harness reads (rules.json, tools.json).
export async function seedRunState(c, runtime) {
  const root = realpathSync(c.project);
  writeFileSync(join(root, 'hello.txt'), 'hello world\n');
  const GREETED = 'greeted :- file_contains("hello.txt", "hello world").';
  const goal = GREETED + '\ndone :- greeted, changed("hello.txt").';
  const wrote = { ran: [], changed: [['hello.txt']], read: [] };
  let l = runtime.learnFromProvenRun({}, root, 'run-1', goal, 1, wrote);
  l = runtime.learnFromProvenRun(l.book, root, 'run-2', goal, 2, wrote);
  const { ruleStore } = await import('../src/rules.mjs');
  ruleStore(c.home).save(l.book);
  const CATALOG = {
    file_read: { riskClass: 'read', reversibility: 'reversible', tables: [], connectors: [] },
    file_edit: { riskClass: 'reversible_write', reversibility: 'reversible', tables: [], connectors: [], undo: 'file_write' },
    file_write: { riskClass: 'reversible_write', reversibility: 'reversible', tables: [], connectors: [], undo: 'file_write' },
    shell_run: { riskClass: 'committing_write', reversibility: 'compensatable', tables: [], connectors: [] },
  };
  const spec = runtime.checkProposal({
    name: 'mark_done', description: 'Mark a status file done.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    outputSchema: { type: 'object', properties: { edited: { type: 'string' } }, required: ['edited'] },
    steps: [{ tool: 'file.read', args: { path: { $ref: 'input.path' } } }, { tool: 'file.edit', args: { path: { $ref: 'input.path' }, oldText: 'todo', newText: 'done' } }],
    output: { edited: { $ref: 'steps.1.result.path' } },
  }, CATALOG, 'run-x').spec;
  const { toolStore } = await import('../src/learned-tools.mjs');
  const ts = toolStore(c.home);
  ts.save({ [root]: { rows: [{ name: 'mark_done', version: 1, status: 'active', spec }], proofs: [], proposals: [], runs: [] } });
  mkdirSync(join(root, '.scarloop', 'skills'), { recursive: true });
  writeFileSync(join(root, '.scarloop', 'skills', 'lint.md'), '---\nname: lint\ndescription: Lint the project\nrun: ["echo", "lint"]\n---\nRun the linter.\n');
  return { tools: ['learned__mark_done', 'skill__lint'] };
}


/** Facts of the Gmail contract read from its source, so the test never uses the code under test to compute its own expectation. */
export function gmailFacts() {
  const src = readFileSync(new URL('../../../libs/agent-runtime/src/connectors/contracts/gmail.ts', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('tools: {', src.indexOf('GMAIL_CONTRACT')));
  const reads = [...block.matchAll(/^ {4}(\w+): \{ riskClass: 'read'/gm)].map((m) => m[1]);
  const writes = [...block.matchAll(/^ {4}(\w+): \{\s*\n\s*riskClass: '(?:committing_write|reversible_write|high_risk)'/gm)].map((m) => m[1]);
  return { reads, writes };
}

/** The lines of `answer` between a heading line and the next heading-like line. */
export const answerLines = (answer) => String(answer ?? '').split('\n');
export const section = (answer, head) => {
  const lines = answerLines(answer);
  const at = lines.findIndex((l) => l.startsWith(head));
  if (at < 0) return [];
  const out = [lines[at]];
  for (const l of lines.slice(at + 1)) { if (/^\S/.test(l)) break; out.push(l); }
  return out;
};


/** The real `scarloop` entry on a fake terminal, against the harness of `c` (the REPL path: it sends `task` and a sessionId). */
export function replSession(c) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 100;
  let text = '';
  output.on('data', (d) => { text += d; });
  const deps = { ...makeDeps(c.opts), pretty: { color: false }, terminal: { input, output }, version: 'v' };
  const done = main([], deps);
  return {
    text: () => text,
    /** Types one line and waits until `until(output since the line)` is true; throws with the screen text when it never is. */
    async send(line, until, ms = 10_000) {
      const start = text.length;
      input.write(line + '\r');
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (until(text.slice(start))) return text.slice(start);
        await wait(25);
      }
      throw new Error('the REPL never showed the expected output for: ' + line + '\n--- screen since the line ---\n' + text.slice(start).slice(-800));
    },
    async end() { input.end(); await done; },
  };
}

/** Polls `read()` until it returns something truthy (or time runs out, then returns the last value). */
export async function until(read, ms = 4000) {
  const end = Date.now() + ms;
  let v = read();
  while (!v && Date.now() < end) { await wait(25); v = read(); }
  return v;
}

/** Dynamic import of the not-yet-built module, so a missing file fails ONE test with a clear message, not the whole file. */
export async function needModule(rel) {
  try { return await import(new URL(rel, import.meta.url).href); } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find module|ENOENT/.test(String(e?.message))) throw new Error(`${rel} does not exist yet (A4-min is not built): ${String(e.message).slice(0, 160)}`);
    throw e;
  }
}

export { appendFileSync, existsSync, fsp, join, mkdtempSync, mkdirSync, readFileSync, realpathSync, tmpdir, writeFileSync, fakeKeychain, makeDeps, tempHome, scriptedFetch, login, startHarness, harnessPaths, harnessRequest, harnessStream, verifyAudit, main };
