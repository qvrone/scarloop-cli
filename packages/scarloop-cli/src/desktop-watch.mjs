// `scarloop desktop watch`.
//
// The one window where the person answers each press of a desktop run and types the desktop write commands.
//   - It registers with POST /v1/desktop/watch and keeps the secret it gets back in memory only (never printed,
//     never logged). WATCHER_BUSY (another window holds the slot) is a clear message and exit non-zero.
//   - It polls GET /v1/desktop/asks with the secret (the poll is its heartbeat) every pollMs (default 500 ms).
//   - Each card is printed exactly as the harness sent it, after one more strip of control and bidi characters
//     (desktop-command.mjs plain()), then ONE line is read: the answer is allow only when that line is exactly `y`.
//     Everything else is a no: `Y`, `yes`, ` y`, `y `, an empty line, end of input, Ctrl-C. The answer goes to
//     POST /v1/desktop/answer {id, allow} with the secret. Lines typed before the card was printed are thrown away, so
//     a queued `y` cannot answer a question the person has not seen.
//   - A line typed while no card is shown is a window command (enable | disable | allow | forget, runWindowCommand from
//     desktop-command.mjs, with the secret and the host app); anything else gets a one-line hint.
//   - End of input with no card shown exits 0 and answers nothing. End of input or Ctrl-C while a card is shown
//     answers no for that card and exits non-zero.
// Plain readline on the input stream: no raw mode, so it works on a pseudo-terminal (I47).
import { createInterface } from 'node:readline';
import { plain, runWindowCommand } from './desktop-command.mjs';

export const WATCH_POLL_MS = 500;
export const WATCH_EXIT = Object.freeze({ OK: 0, DENIED_ON_EXIT: 1, BUSY: 12, NOT_RUNNING: 6, NOT_A_TTY: 2, LOST: 7 });
export const ANSWER_PROMPT = 'Press this? Type y and Enter to allow; anything else is no: ';
const HINT = 'no question is waiting. Type enable, disable, allow <app> --element "<name>", forget <app> or stop (ends the run); Ctrl-D closes this window\n';

/** The answer rule (I47): allow only for exactly `y` (the newline already removed). */
export const isAllow = (line) => line === 'y';

/** The card as printed: the harness's text with control and bidi characters shown as '?', line by line. */
export function cardText(card) {
  return String(card ?? '').split('\n').map((l) => plain(l)).join('\n');
}

/**
 * A line source over a readable stream. Lines are numbered as they arrive, so a reader can ignore lines that arrived
 * before a point (type-ahead). next(fromSeq) resolves the first line with seq >= fromSeq, or null at end of input.
 */
export function lineSource(input) {
  const rl = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const lines = [];
  let seq = 0;
  let ended = false;
  let waiter = null;
  const wake = () => { const w = waiter; waiter = null; w?.(); };
  rl.on('line', (l) => { lines.push({ seq: seq++, text: l }); wake(); });
  rl.on('close', () => { ended = true; wake(); });
  return {
    get seq() { return seq; },
    get ended() { return ended; },
    /** Lines waiting to be read (with seq >= fromSeq), without taking them. */
    pending(fromSeq = 0) { return lines.some((x) => x.seq >= fromSeq); },
    async next(fromSeq = 0) {
      for (;;) {
        while (lines.length && lines[0].seq < fromSeq) lines.shift();
        if (lines.length) return lines.shift().text;
        if (ended) return null;
        await new Promise((r) => { waiter = r; });
      }
    },
    /** Resolves when a line or the end arrives (or now, if one is already there). */
    async ready(fromSeq = 0) {
      while (lines.length && lines[0].seq < fromSeq) lines.shift();
      if (lines.length || ended) return;
      await new Promise((r) => { waiter = r; });
    },
    wake,
    close() { rl.close(); },
  };
}

/**
 * Runs the window until end of input, Ctrl-C (signal()) or the harness going away.
 * @param {object} o
 * @param {(method: string, path: string, body?: object, secret?: string) => Promise<{status:number, body:object}>} o.call
 *   one harness request; `secret`, when given, is sent the way the watcher routes take it
 * @param {import('node:stream').Readable} o.input   the person's typing (process.stdin)
 * @param {{out:(s:string)=>void, err:(s:string)=>void}} o.io
 * @param {number} [o.pollMs]
 * @param {(ms:number) => Promise<void>} [o.sleep]
 * @param {string|null} [o.hostApp]   findHostApp() of this window's process
 * @param {string} [o.workspaceId]
 * @param {(onSignal: () => void) => (() => void)} [o.onInterrupt]  subscribe to Ctrl-C; returns an unsubscribe
 * @returns {Promise<{code:number, answered:number}>}
 */
export async function runDesktopWatch({ call, input, io, pollMs = WATCH_POLL_MS, sleep = defaultSleep, hostApp = null, workspaceId, onInterrupt, pid = process.pid }) {
  // The window's own process id: the harness frees the slot the moment that process is gone (desktop-watcher.mjs pidAlive).
  const reg = await call('POST', '/v1/desktop/watch', { pid });
  if (reg.status === 0) { io.err('scarloop: the harness is not running: run scarloop start\n'); return { code: WATCH_EXIT.NOT_RUNNING, answered: 0 }; }
  if (reg.status === 409 && (reg.body?.code === 'WATCHER_BUSY' || /WATCHER_BUSY/.test(String(reg.body?.error ?? '')))) {
    io.err('scarloop: another `scarloop desktop watch` window is already open (WATCHER_BUSY). Answer there, or close it and open this one again. If you did not open one, something else on this computer did: close it before you start a desktop run.\n');
    return { code: WATCH_EXIT.BUSY, answered: 0 };
  }
  const secret = typeof reg.body?.secret === 'string' ? reg.body.secret : null;
  if (reg.status !== 200 || !secret) {
    io.err('scarloop: the watch window was refused: ' + plain(reg.body?.error ?? reg.body?.code ?? ('HTTP ' + reg.status)).slice(0, 300) + '\n');
    return { code: WATCH_EXIT.NOT_RUNNING, answered: 0 };
  }
  io.out('Watching for desktop questions. Each press asks you here first: type y and Enter to allow it, anything else is no.\n'
    + 'You can also type enable, disable, allow <app> --element "<name>" or forget <app>. Ctrl-D or Ctrl-C closes this window.\n');

  const src = lineSource(input);
  let interrupted = false;
  const unsub = onInterrupt?.(() => { interrupted = true; src.wake(); src.close(); }) ?? (() => {});
  const seen = new Set();
  let answered = 0;
  let code = WATCH_EXIT.OK;
  const readLine = async (prompt) => { io.out(prompt); return src.next(src.seq); };
  // The poll is the watcher's heartbeat (a registration with no poll for 10 s expires and ends its run), so it keeps
  // going while the person reads a card or answers the enable question. Cards it sees then are shown after this one.
  let lost = null;
  // -addendum-1 A1b: the harness's lines for derived presses (no question: a line each, handed out once by the poll
  // that got it).
  const printNotes = (body) => {
    for (const n of Array.isArray(body?.notes) ? body.notes : []) if (typeof n?.text === 'string') io.out(plain(n.text) + '\n');
  };
  const whileAlive = async (promise) => {
    let stop = false;
    void (async () => {
      while (!stop) {
        await sleep(pollMs);
        if (stop) break;
        const b = await call('GET', '/v1/desktop/asks', undefined, secret);
        if (b.status === 403 || b.status === 0) lost = b.status;
        else if (b.status === 200) printNotes(b.body);
      }
    })();
    try { return await promise; } finally { stop = true; }
  };

  try {
    for (;;) {
      if (interrupted) break;
      // A typed line while no card is shown: a window command.
      if (src.pending()) {
        const line = await src.next();
        if (line === null) break;
        if (line.trim() === '') continue;
        // -addendum-1 A1b: `stop` ends the open desktop run. It never allows anything.
        if (line.trim() === 'stop') {
          const st = await call('POST', '/v1/desktop/stop', {}, secret);
          if (st.status === 200) io.out('stopped: the run ends and nothing more is pressed\n');
          else io.err('scarloop: nothing to stop (' + plain(st.body?.code ?? st.body?.error ?? ('HTTP ' + st.status)).slice(0, 200) + ')\n');
          continue;
        }
        const r = await whileAlive(runWindowCommand(line, { post: (path, body) => call('POST', path, body, secret), io, secret, readLine, hostApp, workspaceId }));
        if (!r.handled) io.out(HINT);
        continue;
      }
      if (src.ended) break;
      if (lost !== null) {
        io.err(lost === 0 ? 'scarloop: the harness stopped answering; this window closes\n' : 'scarloop: this window is no longer the watcher (it expired or was replaced); open it again\n');
        code = lost === 0 ? WATCH_EXIT.NOT_RUNNING : WATCH_EXIT.LOST;
        break;
      }
      // The heartbeat poll.
      const r = await call('GET', '/v1/desktop/asks', undefined, secret);
      if (r.status === 0) { io.err('scarloop: the harness stopped answering; this window closes\n'); code = WATCH_EXIT.NOT_RUNNING; break; }
      if (r.status === 403) { io.err('scarloop: this window is no longer the watcher (it expired or was replaced); open it again\n'); code = WATCH_EXIT.LOST; break; }
      if (r.status === 200) printNotes(r.body);
      const asks = r.status === 200 && Array.isArray(r.body?.asks) ? r.body.asks.filter((a) => typeof a?.id === 'string' && !seen.has(a.id)) : [];
      if (asks.length) {
        const ask = asks[0];
        seen.add(ask.id);
        const card = typeof ask.card === 'string' ? ask.card : typeof ask.view?.card === 'string' ? ask.view.card : '';
        io.out('\n' + cardText(card) + '\n');
        // Type-ahead: everything typed before the card was on screen is thrown away (one turn of the event loop lets
        // bytes already in the input buffer arrive first, then they are skipped by sequence number).
        await new Promise((res) => setImmediate(res));
        const from = src.seq;
        io.out(ANSWER_PROMPT);
        const line = interrupted ? null : await whileAlive(src.next(from));
        const allow = line !== null && !interrupted && isAllow(line);
        const a = await call('POST', '/v1/desktop/answer', { id: ask.id, allow }, secret);
        answered += 1;
        if (a.status === 200) io.out(allow ? 'allowed: this one press goes ahead\n' : 'not allowed: nothing is pressed\n');
        else io.err('scarloop: the answer was not taken (' + plain(a.body?.code ?? a.body?.error ?? ('HTTP ' + a.status)).slice(0, 200) + '); nothing is pressed\n');
        if (line === null || interrupted) { code = WATCH_EXIT.DENIED_ON_EXIT; break; }
        continue;
      }
      // Wait for the next poll, or for a typed line, whichever comes first.
      await Promise.race([sleep(pollMs), src.ready()]);
    }
  } finally {
    unsub();
    src.close();
  }
  if (interrupted && code === WATCH_EXIT.OK) code = WATCH_EXIT.DENIED_ON_EXIT;
  io.out('watch window closed\n');
  return { code, answered };
}

/** The header the watcher routes read the secret from (src/desktop-watcher.mjs WATCHER_SECRET_HEADER). */
export const SECRET_HEADER = 'x-scarloop-watcher-secret';

/**
 * `scarloop desktop watch` from cli.mjs (desktopCommand calls deps.desktopWatch(rest, ctx)).
 * deps: watchInput (default process.stdin), watchIsTTY (default: stdin and stdout are TTYs), print / printErr,
 * watchPollMs, onInterrupt, findHostApp, workspaceId (or loadWorkspace()).
 */
export async function desktopWatchCommand(rest, deps, { socket, harnessRequest, exit }) {
  if (rest.length) return { code: exit.USAGE, stdout: '', stderr: 'scarloop: desktop watch takes nothing after it\n' };
  const isTTY = deps.watchIsTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  if (!isTTY) return { code: exit.USAGE, stdout: '', stderr: 'scarloop: NOT_A_TTY: desktop watch answers questions typed by a person, so it needs a terminal (stdin and stdout)\n' };
  const out = deps.print ?? ((s) => process.stdout.write(s));
  const err = deps.printErr ?? ((s) => process.stderr.write(s));
  let hostApp = null;
  try { hostApp = (deps.findHostApp ?? (() => null))(); } catch { hostApp = null; }
  let workspaceId;
  try { workspaceId = deps.workspaceId ?? (await deps.loadWorkspace?.()) ?? undefined; } catch { workspaceId = undefined; }
  const onInterrupt = deps.onInterrupt ?? ((fn) => { process.on('SIGINT', fn); return () => process.off('SIGINT', fn); });
  const call = (method, path, body, secret) => harnessRequest(socket, method, path, body, 15_000, secret ? { [SECRET_HEADER]: secret } : undefined);
  const r = await runDesktopWatch({ call, input: deps.watchInput ?? process.stdin, io: { out, err }, pollMs: deps.watchPollMs ?? WATCH_POLL_MS, hostApp, workspaceId, onInterrupt });
  return { code: r.code, stdout: '', stderr: '' };
}

function defaultSleep(ms) { return new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }); }
