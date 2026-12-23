// `scarloop desktop`.
//
// Two kinds of command, kept apart on purpose:
//   - Read-only, typed anywhere: `scarloop desktop status` and `scarloop desktop rules <app>` (GET /v1/desktop/status and
//     GET /v1/desktop/rules?app=...). They change nothing.
//   - Writes: `enable`, `disable`, `allow <app> --element "<name>" [--allow-risky-name]` and `forget <app>`. They are
//     typed INSIDE the `scarloop desktop watch` window, the one process that holds the watcher's secret. Typed anywhere
//     else they print "type this inside `scarloop desktop watch`" and post nothing (the harness would refuse them anyway:
//     both write routes need the secret, design 2.7 "Enforced at the route").
// The window itself (U7) calls runWindowCommand(line, ...) for each line the person types; this file owns the parsing,
// the enable consent (the redaction limits and the driver-company line, then a typed `yes`), and the plain-words output.
//
// The CLI checks here (empty name, typed yes) are the person's first answer, not the guard: the routes apply the same
// rules themselves (U3c). Plain words, no emojis.
import { execFile } from 'node:child_process';
import { AGENT_DESKTOP_PATHS, findBinary as findBinaryReal } from './desktop-store.mjs';

/** The agent-desktop version the library pins (design 2.8). */
export const REQUIRED_AGENT_DESKTOP = '1.2.0';
/** What Homebrew offered when this was measured (design 2.8, MEASURED `brew info`). */
const HOMEBREW_OFFERS = '1.3.1';
const PROBE_TIMEOUT_MS = 5000;

export const WRITE_WORDS = Object.freeze(['enable', 'disable', 'allow', 'forget']);
export const INSIDE_WATCH = 'type this inside `scarloop desktop watch`';

const USAGE_TEXT = [
  'usage: scarloop desktop status | scarloop desktop rules <app>',
  '  typed inside `scarloop desktop watch` only:',
  '    enable | disable | allow <app> --element "<name>" [--allow-risky-name] | forget <app>',
].join('\n');

/** The enable text: what desktop control does, where the screen text goes, and what redaction cannot do (design 2.5). */
export const ENABLE_LINES = Object.freeze([
  'Desktop control lets the model you drive Scarloop with read the screen of an app you allowed and press a control you named, and every press asks you first in this window.',
  'The screen text goes to the company behind the model you drive Scarloop with (Anthropic for Claude, OpenAI for Codex).',
  'Redaction limits: passwords and secrets are hidden by their English labels only, and a secret in an unlabelled field with no recognisable shape cannot be detected, so it would be sent.',
]);
export const ENABLE_PROMPT = 'Type yes to turn desktop control on (anything else changes nothing): ';

// Control characters (C0, DEL, C1) and the bidi controls (U+200E, U+200F, U+202A..U+202E, U+2066..U+2069) are shown
// as '?', so a route's text cannot rewrite the terminal. By code point, so no invisible character sits in this source.
const unsafeCode = (c) => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x200e || c === 0x200f
  || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
export const plain = (t) => Array.from(String(t ?? ''), (ch) => (unsafeCode(ch.codePointAt(0)) ? '?' : ch)).join('');
const quoted = (t) => JSON.stringify(plain(t).slice(0, 120));

/**
 * Splits one typed line into words, the way a shell would for quotes only: double or single quotes keep spaces and
 * colons inside one word (`"Save: draft"` is one word); no escapes. An unclosed quote is an error.
 * Returns { words: [{ text, quoted }] } or { error }.
 */
export function splitWords(line) {
  const words = [];
  let cur = null;
  let quote = null;
  for (const ch of String(line ?? '')) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur.text += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (cur === null) cur = { text: '', quoted: true };
      else cur.quoted = true;
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur !== null) { words.push(cur); cur = null; }
      continue;
    }
    if (cur === null) cur = { text: '', quoted: false };
    cur.text += ch;
  }
  if (quote !== null) return { error: 'a quote is not closed' };
  if (cur !== null) words.push(cur);
  return { words };
}

const isFlag = (w) => !w.quoted && w.text.startsWith('--');

/**
 * `allow <app> --element "<name>" [--allow-risky-name]`, the words after `allow`. The name is one word taken whole
 * (quote a name with spaces or a colon). There is no --verb and no --class (an unknown option is a usage error).
 * Returns { app, element, allowRiskyName } or { error, code }.
 */
export function parseAllow(words) {
  let app = null;
  let element;
  let risky = false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (isFlag(w)) {
      if (w.text === '--element') {
        if (element !== undefined) return { code: 'USAGE', error: 'give --element once' };
        const v = words[i + 1];
        if (v === undefined) return { code: 'USAGE', error: '--element takes the control\'s name, in quotes' };
        element = v.text;
        i += 1;
      } else if (w.text === '--allow-risky-name') {
        if (risky) return { code: 'USAGE', error: 'give --allow-risky-name once' };
        risky = true;
      } else {
        return { code: 'USAGE', error: 'unknown option ' + plain(w.text).slice(0, 40) + ' (allow takes --element and --allow-risky-name only)' };
      }
    } else {
      if (app !== null) return { code: 'USAGE', error: 'give one app name and one element name; put a name with spaces in quotes' };
      app = w.text;
    }
  }
  if (app === null || app.trim() === '') return { code: 'USAGE', error: 'allow needs an app name: allow <app> --element "<name>"' };
  if (element === undefined) return { code: 'USAGE', error: 'allow needs --element "<name>"' };
  if (element.trim() === '') return { code: 'EMPTY_NAME', error: 'the element name is empty: name the control exactly as the screen shows it' };
  return { app, element, allowRiskyName: risky };
}

/** `forget <app>`: exactly one app name and no option. */
export function parseForget(words) {
  if (words.length !== 1 || isFlag(words[0])) return { code: 'USAGE', error: 'forget takes one app name: forget <app> (put a name with spaces in quotes)' };
  if (words[0].text.trim() === '') return { code: 'USAGE', error: 'forget needs an app name' };
  return { app: words[0].text };
}

// The route's refusal, in the person's terminal (the full text is shown here once and is never signed, design 2.5).
function refusalText(r) {
  if (r.status === 0) return 'not done: the harness is not running (run scarloop start)';
  const code = typeof r.body?.code === 'string' ? r.body.code : 'HTTP_' + r.status;
  const said = typeof r.body?.error === 'string' && r.body.error !== '' ? r.body.error : code;
  const hint = code === 'RISKY_NAME' ? '\n  to allow it anyway, type the same command with --allow-risky-name' : '';
  return 'not done: ' + plain(said).slice(0, 400) + (said.startsWith(code) ? '' : ' (' + plain(code) + ')') + hint;
}

/**
 * One line typed inside the `scarloop desktop watch` window.
 * @param {string} line  what the person typed (the newline removed)
 * @param {object} ctx
 * @param {(path: string, body: object) => Promise<{status: number, body: object}>} ctx.post  a POST to the harness
 * @param {{out: (s: string) => void, err: (s: string) => void}} ctx.io  the window's output
 * @param {string} ctx.secret  the watcher's secret (sent as `watcherSecret`; never printed)
 * @param {(prompt: string) => Promise<string | null>} ctx.readLine  one line from the person (null at end of input)
 * @param {string | null} [ctx.hostApp]  the app this window was started from (desktop-host.mjs findHostApp)
 * @param {string} [ctx.workspaceId]  the signed-in workspace, sent with the config changes when known
 * @returns {Promise<{handled: boolean, ok: boolean, code: string, posted: number}>}
 *   handled false: the first word is not a window command (the window decides what to do with it; nothing printed).
 */
export async function runWindowCommand(line, { post, io, secret, readLine, hostApp = null, workspaceId } = {}) {
  const split = splitWords(line);
  if (split.error) {
    io.err('scarloop: ' + split.error + '\n');
    return { handled: true, ok: false, code: 'USAGE', posted: 0 };
  }
  const [first, ...rest] = split.words;
  const word = first && !first.quoted ? first.text : null;
  if (!WRITE_WORDS.includes(word)) return { handled: false, ok: false, code: 'NOT_A_WINDOW_COMMAND', posted: 0 };
  let posted = 0;
  const send = async (path, body) => { posted += 1; return post(path, { ...body, watcherSecret: secret }); };
  const ws = typeof workspaceId === 'string' && workspaceId !== '' ? { workspaceId } : {};
  const usage = (code, error) => { io.err('scarloop: ' + error + '\n'); return { handled: true, ok: false, code, posted }; };
  const refused = (r) => { io.err(refusalText(r) + '\n'); return { handled: true, ok: false, code: r.status === 0 ? 'NOT_RUNNING' : (r.body?.code ?? 'HTTP_' + r.status), posted }; };

  if (word === 'enable') {
    if (rest.length) return usage('USAGE', 'enable takes nothing after it');
    for (const l of ENABLE_LINES) io.out(l + '\n');
    io.out(hostApp
      ? 'The app this window runs in, ' + quoted(hostApp) + ', is never read or pressed.\n'
      : 'The app this window runs in was not found, so only the built-in list of apps that are never read or pressed applies.\n');
    let answer = null;
    try { answer = await readLine(ENABLE_PROMPT); } catch { answer = null; }
    const typed = typeof answer === 'string' ? answer.replace(/\r?\n$/, '') : null;
    // Exactly `yes`. `y`, `YES`, `yes ` (trailing space), an empty line and end of input are all no (I33).
    if (typed !== 'yes') {
      io.out('nothing changed: desktop control stays as it was\n');
      return { handled: true, ok: false, code: 'NOT_CONSENTED', posted };
    }
    const r = await send('/v1/desktop/config', { op: 'enable', consented: true, ...ws });
    if (r.status !== 200) return refused(r);
    io.out('desktop control is on\n');
    if (typeof hostApp === 'string' && hostApp !== '') {
      const h = await send('/v1/desktop/config', { op: 'host', hostApp, ...ws });
      if (h.status !== 200) {
        io.err('the app this window runs in was not recorded: ' + refusalText(h) + '\n');
        return { handled: true, ok: false, code: h.body?.code ?? 'HOST_NOT_RECORDED', posted };
      }
    }
    return { handled: true, ok: true, code: 'OK', posted };
  }

  if (word === 'disable') {
    if (rest.length) return usage('USAGE', 'disable takes nothing after it');
    const r = await send('/v1/desktop/config', { op: 'disable', ...ws });
    if (r.status !== 200) return refused(r);
    io.out('desktop control is off: nothing is read or pressed until you type enable again\n');
    return { handled: true, ok: true, code: 'OK', posted };
  }

  if (word === 'allow') {
    const a = parseAllow(rest);
    if (a.error) return usage(a.code, a.error);
    const r = await send('/v1/desktop/rules', { op: 'allow', app: a.app, element: a.element, ...(a.allowRiskyName ? { allowRiskyName: true } : {}) });
    if (r.status !== 200) return refused(r);
    io.out('allowed in ' + quoted(a.app) + ': the control named ' + quoted(a.element) + (a.allowRiskyName ? ' (a risky name, allowed on purpose)' : '') + '; every press still asks you here\n');
    return { handled: true, ok: true, code: 'OK', posted };
  }

  // forget
  const f = parseForget(rest);
  if (f.error) return usage(f.code, f.error);
  const r = await send('/v1/desktop/rules', { op: 'forget', app: f.app });
  if (r.status !== 200) return refused(r);
  io.out('forgotten: ' + quoted(f.app) + ' has no allowed controls now and cannot be read or pressed\n');
  return { handled: true, ok: true, code: 'OK', posted };
}

/**
 * `scarloop desktop ...` typed in an ordinary terminal.
 * ctx: { socket, harnessRequest, exit: {OK, USAGE, NOT_RUNNING, RUN_NOT_VERIFIED} } from cli.mjs.
 * deps.desktopWatch (U7): the watch window, when built; absent, `watch` says it is not in this build.
 */
export async function desktopCommand(args, deps, ctx) {
  const { socket, harnessRequest, exit } = ctx;
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg + '\n' });
  const [sub, ...rest] = args;
  if (WRITE_WORDS.includes(sub)) {
    // Nothing is posted from here: the write routes need the watch window's secret.
    return fail(exit.USAGE, INSIDE_WATCH + ' (nothing was changed): open it with scarloop desktop watch, then type ' + sub + (rest.length ? ' ...' : '') + ' there');
  }
  if (sub === 'watch') {
    if (typeof deps?.desktopWatch === 'function') return deps.desktopWatch(rest, ctx);
    return fail(exit.USAGE, 'scarloop desktop watch is not in this build yet; nothing was changed');
  }
  if (sub === 'status' && rest.length === 0) return status();
  if (sub === 'rules' && rest.length === 1 && rest[0] !== '') return rules(rest[0]);
  return fail(exit.USAGE, USAGE_TEXT);

  async function status() {
    const r = await harnessRequest(socket, 'GET', '/v1/desktop/status', undefined, 10_000);
    if (r.status === 0) return fail(exit.NOT_RUNNING, 'the harness is not running: run scarloop start');
    if (r.status !== 200) return fail(exit.RUN_NOT_VERIFIED, refusalText(r));
    const b = r.body ?? {};
    const lines = [
      'desktop control: ' + (b.enabled === true ? 'on' : 'off') + (b.configSigned === false ? ' (the settings file does not match its signed change, so it is not believed)' : ''),
      'the app you started from (never read or pressed): ' + (typeof b.hostApp === 'string' ? quoted(b.hostApp) : 'none recorded'),
      'watch window: ' + (b.watcher === true ? 'attached' : 'not attached (scarloop desktop watch)'),
    ];
    if (typeof b.accessibility === 'string') lines.push('Accessibility: ' + plain(b.accessibility).slice(0, 60));
    if (Array.isArray(b.rules)) {
      lines.push(b.rules.length === 0 ? 'apps with allowed controls: none' : 'apps with allowed controls:');
      for (const x of b.rules) lines.push('  ' + (typeof x?.app === 'string' ? quoted(x.app) : '(unreadable file)') + (x?.signed === false ? ' (not signed: refused)' : ''));
    }
    return { code: exit.OK, stdout: lines.join('\n') + '\n', stderr: '' };
  }

  async function rules(app) {
    const r = await harnessRequest(socket, 'GET', '/v1/desktop/rules?app=' + encodeURIComponent(app), undefined, 10_000);
    if (r.status === 0) return fail(exit.NOT_RUNNING, 'the harness is not running: run scarloop start');
    if (r.status !== 200) return fail(exit.RUN_NOT_VERIFIED, 'no readable rules for ' + quoted(app) + ': ' + refusalText(r).replace(/^not done: /, ''));
    const names = Array.isArray(r.body?.allowedElementNames) ? r.body.allowedElementNames : [];
    const lines = ['allowed controls in ' + quoted(app) + ': ' + names.length, ...names.map((n) => '  ' + quoted(n))];
    return { code: exit.OK, stdout: lines.join('\n') + '\n', stderr: '' };
  }
}

/** `agent-desktop --version` through an ASYNC spawn (never blocks), parsed as `agent-desktop <version>`; null on failure. */
export function probeVersion(binPath, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((done) => {
    execFile(binPath, ['--version'], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) return done(null);
      const m = /^agent-desktop (\S+)\s*$/.exec(String(stdout ?? '').trim());
      done(m ? m[1] : null);
    });
  });
}

/**
 * The `scarloop doctor` lines for desktop control (design 2.8): on or off, the binary at 1.2.0, Accessibility.
 * Never a warning (desktop control is optional), never an install command it has not measured.
 * deps: desktopFindBinary() and desktopProbeVersion(binPath) replace the real search and probe (tests).
 */
export async function desktopDoctorLines(deps, { socket, harnessRequest, harnessRunning }) {
  const lines = [];
  let st = null;
  if (harnessRunning) {
    const r = await harnessRequest(socket, 'GET', '/v1/desktop/status', undefined, 3000);
    if (r.status === 200) st = r.body ?? {};
  }
  lines.push('desktop control: ' + (st === null ? 'unknown (the harness is not running or did not answer)' : st.enabled === true ? 'on' : 'off'));
  let bin = null;
  let why = null;
  try { bin = (deps?.desktopFindBinary ?? findBinaryReal)(); } catch (error) { why = error?.code ?? 'DESKTOP_BINARY_MISSING'; }
  const version = bin ? await (deps?.desktopProbeVersion ?? probeVersion)(bin.binPath) : null;
  if (bin && version === REQUIRED_AGENT_DESKTOP) {
    lines.push('agent-desktop ' + REQUIRED_AGENT_DESKTOP + ' found at ' + plain(bin.binPath));
  } else {
    const found = bin ? (version === null ? 'a binary at ' + plain(bin.binPath) + ' that did not answer its version' : plain(version).slice(0, 40) + ' at ' + plain(bin.binPath))
      : why === 'DESKTOP_BINARY_UNSAFE' ? 'a binary Scarloop refuses (its file or a folder above it can be changed by another account)'
        : 'none at ' + AGENT_DESKTOP_PATHS.join(' or ');
    lines.push('agent-desktop ' + REQUIRED_AGENT_DESKTOP + ' is required; found ' + found + '; Homebrew currently offers ' + HOMEBREW_OFFERS + ', which this build does not accept yet');
  }
  // The harness has no Accessibility preflight yet (U7); until then this says so instead of guessing.
  const ax = typeof st?.accessibility === 'string' ? plain(st.accessibility).slice(0, 60) : null;
  lines.push('Accessibility: ' + (ax ?? 'not checked (this build has no permission check yet)'));
  return lines;
}
