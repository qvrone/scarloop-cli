// `scarloop acp serve [--auto]`: Scarloop as an ACP v1 agent over stdio (newline-delimited JSON-RPC 2.0), the twin of
// mcp-stdio.mjs. It is a translator with no gate of its own: no audit, no model, no process start, no file write.
// Every session/prompt is one POST /v1/agent-runs {stream: true, entry: 'acp-server'} to the person's running harness,
// and every card, message, verdict and stop reason is built only from what the harness sent back. stdout carries
// protocol frames only; every log goes through `log`. An ask is one session/request_permission to the editor; only its
// reply selecting 'allow' is forwarded as a yes (the harness decides), every other reply is a named no, and a question
// that was withdrawn (cancel, session/close, input end, the run ending or the harness closing it) never gets an
// answer. M1: the harness health states are READY, STALE (set by the harness itself after 90 s without an OK
// heartbeat), AUDIT_FAILED and SIGNED_OUT; READY and STALE open a session, STALE runs with a note first.
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { projectDirOf, promptWithContext, ACP_PROTOCOL_VERSION, CONTEXT_TURNS } from './acp-shared.mjs';
import { safeText } from './safe-text.mjs';

export const ACP_SERVER_ENTRY = 'acp-server';
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_SESSIONS = 50;
export const MAX_BODY_BYTES = 60 * 1024;
export const MAX_PROMPT_BLOCKS = 64;
export const MAX_MCP_NAMES = 32;
export const MAX_ATTACH = 5;
export const HEALTH_FRESH_MS = 90_000;
export const RUN_TIMEOUT_MS = 30 * 60_000;
export const SHUTDOWN_MS = 10_000; // S2a-m2: how long input end waits for live turns before their streams close

/** The ACP tool kind of each Scarloop tool; any other tool is 'other'. */
export const KIND = Object.freeze({
  'file.read': 'read',
  'file.search': 'search',
  'code.search': 'search',
  'file.write': 'edit',
  'file.edit': 'edit',
  'file.patch': 'edit',
  'shell.run': 'execute',
  'web.search': 'fetch',
  'web.read': 'fetch',
  // The kind of each browse tool: a read, and two navigations (a URL can carry data out).
  'browse.read': 'read',
  'browse.navigate': 'fetch',
  'browse.follow': 'fetch',
  'plan.update': 'think',
  'goal.set': 'think',
});

const END_STATES = new Set(['VERIFIED', 'UNCERTAIN', 'NO_EFFECTS', 'REFUSED', 'STOPPED', 'SAVED', 'NOT_SAVED']);
const END_REASONS = new Set([null, undefined, 'completed', 'max_wall_clock', 'denial_limit']);
const GOOD_VERDICTS = new Set(['VERIFIED', 'NO_EFFECTS', 'SAVED']);
const PLAN_STATUS = new Set(['pending', 'in_progress', 'completed']);

// r3: the note at the prompt when health is stale (changes wait; nothing says read-only).
const STALE_WORDS = "Scarloop's sign-in is not fresh right now: changes wait until it is. If this computer is offline that happens by itself when it is back; if it stays like this, run `scarloop login`.";
// The words of an ask card, and the two one-time options of every permission request (copies are sent).
const ALLOWED = 'you allowed it; the gate decides now';
const CLOSED = 'the question had closed (5-minute limit or the run ended): no';
const PLANNER = 'not delivered: a planner is open; counted as no';
const WITHDRAWN = 'cancelled: the question was withdrawn; counted as no';
const RUN_ENDED = 'the question closed: the run ended before an answer; counted as no';
const NO_OUTCOME = 'not confirmed: no signed outcome arrived before the run ended';
const PERMISSION_OPTIONS = Object.freeze([
  Object.freeze({ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }),
  Object.freeze({ optionId: 'reject', name: 'Refuse', kind: 'reject_once' }),
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// m7: a number id must be finite (1e999 parses to Infinity, which JSON writes back as null).
const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
const kindOf = (tool) => (typeof tool === 'string' && Object.hasOwn(KIND, tool) ? KIND[tool] : 'other');
const toolName = (tool) => (typeof tool === 'string' ? tool : '(unnamed tool)');
const errText = (err) => String(err?.message ?? err);
const okOut = (result) => ({ result });
const errOut = (code, message, data) => ({ error: { code, message, data } });

// A multi-line message: every line made one safe line.
const cleanLines = (text) => String(text ?? '').split('\n').map(safeText).join('\n');
// ACP tool call content, one safe line per item.
const content = (lines) => lines.map((t) => ({ type: 'content', content: { type: 'text', text: safeText(t) } }));

// Every string in an error's data made safe (keys too).
function cleanData(v) {
  if (typeof v === 'string') return safeText(v);
  if (Array.isArray(v)) return v.map(cleanData);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [safeText(k), cleanData(x)]));
  return v;
}

// The path of abs relative to dir when abs is inside dir (never dir itself), else null.
function insideRel(dir, abs) {
  const rel = relative(dir, abs);
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return rel;
}

// HEALTH: the harness's own answer decides (states READY, STALE, AUDIT_FAILED, SIGNED_OUT); anything not named here is
// a loud -32603. READY with a heartbeat older than HEALTH_FRESH_MS (or none) is stale too.
function healthOf(r, now) {
  const status = r?.status;
  const body = isObj(r?.body) ? r.body : {};
  const state = body.state;
  if (status === 0) return errOut(-32603, 'the Scarloop harness is not running: run `scarloop start`');
  // `status === 200 && ` kept on every state: only a 200 carries the harness's own state; any other status falls to
  // the loud 'not ready' line below, whatever state its body names.
  if (status === 200 && state === 'SIGNED_OUT') return errOut(-32000, 'Authentication required: run `scarloop login`');
  if (status === 200 && state === 'AUDIT_FAILED') return errOut(-32603, 'the Scarloop run audit could not be written: restart `scarloop start`');
  if (status === 200 && state === 'READY') {
    const at = body.lastHeartbeatOkAt;
    return { stale: typeof at !== 'number' || now() - at > HEALTH_FRESH_MS };
  }
  if (status === 200 && state === 'STALE') return { stale: true }; // M1: the harness's own stale state (m5: a 200 only)
  return errOut(-32603, 'the Scarloop harness is not ready (status ' + String(status) + ', state ' + String(state) + ')', { scarloop: { status, state } });
}

// The MCP server names shown back (never a command, args or env): the first MAX_MCP_NAMES, then 'and N more'.
function mcpNames(mcp) {
  const all = mcp.map((m) => safeText(String(m.name ?? '')).slice(0, 80));
  const more = all.length - MAX_MCP_NAMES;
  return more > 0 ? [...all.slice(0, MAX_MCP_NAMES), 'and ' + more + ' more'] : all;
}

// session/new params, checked in the contract's order (health and the session cap come after, in newSession).
function readNewSession(p, homeDir, scarloopHome) {
  if (!isObj(p)) return errOut(-32602, 'session/new needs its params');
  // m6: the same folder check the harness makes (projectDirOf), so a folder it refuses is refused here at once.
  const cwd = projectDirOf(p.cwd, homeDir, scarloopHome);
  if (cwd === null) return errOut(-32602, "cwd must be the absolute path of an existing project folder inside your home folder (not the home folder itself, ~/.scarloop, ~/.ssh, ~/Library or a folder holding Scarloop's own home)");
  const dirs = p.additionalDirectories;
  if (dirs !== undefined && !(Array.isArray(dirs) && dirs.length === 0)) return errOut(-32602, 'Scarloop works in one folder: additionalDirectories is not taken');
  if (p.systemPrompt !== undefined && p.systemPrompt !== null) return errOut(-32602, 'Scarloop does not take a system prompt from the editor');
  const mcp = p.mcpServers === undefined ? [] : p.mcpServers;
  if (!Array.isArray(mcp)) return errOut(-32602, 'mcpServers must be a list');
  for (const m of mcp) {
    if (!isObj(m)) return errOut(-32602, 'every mcpServers entry must be an object');
    if (m.type !== undefined && m.type !== 'stdio') return errOut(-32602, 'Scarloop does not take http or sse MCP servers from the editor');
  }
  return { cwd, names: mcpNames(mcp) };
}

// A file: link inside cwd → its relative path; any other link → null.
function linkInside(uri, cwd) {
  let url; let path;
  try {
    url = new URL(uri);
    path = decodeURIComponent(url.pathname);
  } catch { return null; }
  if (url.protocol !== 'file:' || (url.host !== '' && url.host !== 'localhost')) return null;
  return insideRel(cwd, resolve(path));
}

// The prompt blocks: text parts, file links inside cwd attached (at most MAX_ATTACH), every other link named.
function readBlocks(prompt, cwd) {
  if (!Array.isArray(prompt) || prompt.length > MAX_PROMPT_BLOCKS) {
    return errOut(-32602, 'the prompt must be a list of at most ' + MAX_PROMPT_BLOCKS + ' blocks');
  }
  const parts = [];
  const attach = [];
  const named = [];
  for (const block of prompt) {
    if (!isObj(block)) return errOut(-32602, 'every prompt block must be an object');
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return errOut(-32602, 'a text block needs its text');
      parts.push(block.text);
    } else if (block.type === 'resource_link') {
      if (typeof block.uri !== 'string') return errOut(-32602, 'a resource_link block needs its uri');
      const rel = linkInside(block.uri, cwd);
      if (rel !== null && attach.length < MAX_ATTACH) attach.push(rel);
      else named.push(safeText(block.uri));
    } else {
      return errOut(-32602, 'Scarloop takes text and file links only');
    }
  }
  const text = parts.join('\n');
  if (text.trim() === '' && attach.length === 0) return errOut(-32602, 'the prompt has no text and no file link Scarloop can open');
  return { text, attach, named };
}

// The run body; the history copy loses its oldest entry until the body fits MAX_BODY_BYTES. Null when it never fits.
function fitBody(s, text, attach) {
  const hist = s.history.slice();
  const make = () => ({
    stream: true,
    entry: ACP_SERVER_ENTRY,
    cwd: s.cwd,
    mode: s.mode,
    task: text,
    prompt: promptWithContext(hist, text),
    priorRunIds: s.runIds.slice(-10),
    ...(attach.length ? { attach } : {}),
  });
  for (;;) {
    const body = make();
    if (Buffer.byteLength(JSON.stringify(body)) <= MAX_BODY_BYTES) return body;
    if (hist.length === 0) return null;
    hist.shift();
  }
}

const stopped = (stopReason, b) => okOut({ stopReason, _meta: { scarloop: { runId: b.runId, state: b.state } } });

// The stop reason comes only from the harness result body. Unknown states and end reasons fail loud.
function stopOf(r, cancelled) {
  const b = isObj(r?.body) ? r.body : {};
  const status = r?.status;
  if (cancelled || b.endReason === 'cancelled') return stopped('cancelled', b);
  if (status === 400 || status === 413) {
    return errOut(-32602, typeof b.error === 'string' ? b.error : 'the harness refused the task (' + status + ')');
  }
  if (status !== 200) {
    const error = typeof b.error === 'string' ? b.error : typeof b.code === 'string' ? b.code : null;
    const message = status === 0 ? 'the harness stopped answering' : 'the harness could not run the task (' + String(status) + ')' + (error ? ': ' + error : '');
    return errOut(-32603, message, { scarloop: { status, error } });
  }
  // M2: a 200 always carries its run id; without one there is no verdict and no stop reason to give.
  if (typeof b.runId !== 'string' || b.runId === '') {
    return errOut(-32603, 'the harness sent a result without a run id', { scarloop: { runId: b.runId ?? null } });
  }
  if (b.endReason === 'max_spend') return stopped('max_tokens', b);
  if (b.endReason === 'max_iterations') return stopped('max_turn_requests', b);
  if (b.state === 'REFUSED' && isObj(b.front) && (b.front.verdict === 'cannot' || b.front.verdict === 'unavailable')) return stopped('refusal', b);
  if (END_STATES.has(b.state) && END_REASONS.has(b.endReason)) return stopped('end_turn', b);
  return errOut(-32603, 'Scarloop ended in a state this editor view does not know', { scarloop: { state: b.state, endReason: b.endReason } });
}

// The lines of a diff ('kind text' per row), shared by a VERIFIED step and an ask card.
function diffLines(diff) {
  const rows = isObj(diff) && Array.isArray(diff.rows) ? diff.rows : [];
  return rows.map((row) => String(isObj(row) ? row.kind ?? '' : '') + ' ' + String(isObj(row) ? row.text ?? '' : ''));
}

// The patch a step's state makes to its card. Any state not named is failed, never completed.
function stepPatch(e) {
  const rule = String(e.ruleId) + '@' + String(e.ruleVersion);
  switch (e.state) {
    case 'PENDING': return { status: 'in_progress' };
    case 'VERIFIED': {
      const lines = diffLines(e.diff); // Shared with the ask card
      return { status: 'completed', content: content(['read back; allowed by ' + rule, ...lines]) };
    }
    case 'READ': return { status: 'completed', content: content(['read allowed by ' + rule]) };
    case 'DENIED': return { status: 'failed', content: content(['refused by ' + rule + ': ' + String(e.reason)]) };
    default: return { status: 'failed', content: content(['not confirmed (' + String(e.state) + ')']) };
  }
}

const planEntries = (plan) => plan.slice(0, 20).map((x) => ({
  content: safeText(String(isObj(x) ? x.content ?? '' : x ?? '')),
  priority: 'medium',
  status: isObj(x) && PLAN_STATUS.has(x.status) ? x.status : 'pending',
}));

// The verdict words and card, built only from the result body (never from the answer text). S2a-1: checkedStale is
// what the health check said before the run (the stale note is only its prediction). r3: checkedStale no longer
// changes the words (the verdict follows the steps); kept for the callers.
function verdictOf(runId, b, checkedStale) {
  const state = safeText(String(b.state ?? ''));
  const counts = { verified: 0, read: 0, refused: 0, notConfirmed: 0 };
  const rules = new Set();
  for (const c of Array.isArray(b.toolCalls) ? b.toolCalls : []) {
    const st = isObj(c) ? c.state : undefined;
    if (st === 'VERIFIED') counts.verified++;
    else if (st === 'READ') counts.read++;
    else if (st === 'DENIED') {
      counts.refused++;
      rules.add(safeText(String(c.ruleId) + '@' + String(c.ruleVersion)));
    } else counts.notConfirmed++;
  }
  const words = [
    'Scarloop verdict: ' + state,
    counts.verified + ' verified, ' + counts.read + ' read, ' + counts.refused + ' refused'
      + (rules.size ? ' (' + [...rules].join(', ') + ')' : '') + ', ' + counts.notConfirmed + ' not confirmed',
  ];
  if (counts.verified > 0) words.push('Files can be put back with scarloop undo --list');
  // r3: the verdict follows what happened (a step refused as not fresh), never the start-of-run flag.
  if ((Array.isArray(b.toolCalls) ? b.toolCalls : []).some((c) => isObj(c) && c.ruleId === 'gateway.SESSION_NOT_FRESH')) words.push('some changes were refused: the sign-in was not fresh (see the steps)');
  if (b.state === 'CANCELLED' && typeof b.stoppedBy === 'string') words.push(safeText(b.stoppedBy)); // M1: why the run was stopped
  const card = {
    sessionUpdate: 'tool_call',
    toolCallId: 'verdict-' + runId,
    title: 'Scarloop verdict: ' + state,
    kind: 'other',
    status: GOOD_VERDICTS.has(b.state) ? 'completed' : 'failed',
    rawOutput: { runId, state, counts },
  };
  return { words: words.join('\n'), card };
}

/**
 * Serves ACP on input/output until input ends or is closed (or a line is over MAX_LINE_BYTES); then every live turn
 * is cancelled and the requests in flight finish before it resolves. `shutdownMs`: how long input end waits for live
 * turns before their streams are closed. Resolves { stoppedBy: 'line_too_long' } when it stopped on an oversize line,
 * else { stoppedBy: 'input_end' }. `sessions`: tests and S2b may pass their own Map to look at a session.
 * `scarloopHome`: the harness's own home, never inside a session's folder.
 */
export async function serveAcp({ input, output, log, harness, version, auto = false, homeDir, scarloopHome, now = Date.now, sessions = new Map(), shutdownMs = SHUTDOWN_MS }) {
  // sessions: creation order, the oldest is first
  const pending = new Set();
  const modes = [{ id: 'ask', name: 'Ask first' }, { id: 'read', name: 'Read only' }, ...(auto ? [{ id: 'auto', name: 'Full auto' }] : [])];
  let initialized = false;

  const send = (obj) => output.write(JSON.stringify(obj) + '\n');
  const note = (text) => log(safeText(text));
  const notify = (sessionId, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  const say = (sessionId, text, messageId = randomUUID()) => notify(sessionId, {
    sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: cleanLines(text) },
  });
  function fail(id, code, message, data) {
    const error = { code, message: safeText(message) };
    if (data !== undefined) error.data = cleanData(data);
    send({ jsonrpc: '2.0', id, error });
  }
  const answer = (id, out) => (out.error ? fail(id, out.error.code, out.error.message, out.error.data) : send({ jsonrpc: '2.0', id, result: out.result }));
  const sessionOf = (p) => (isObj(p) ? sessions.get(p.sessionId) : undefined);
  const unknownSession = (id, p) => fail(id, -32002, 'unknown session', { sessionId: safeText(String(isObj(p) ? p.sessionId : undefined)).slice(0, 100) });

  // Our own requests to the client, by id; each reply goes to the function waiting for it, once.
  const waitingReplies = new Map();
  let nextRequestId = 0;
  function request(method, params, onReply) {
    const id = 'perm-' + (++nextRequestId);
    waitingReplies.set(id, onReply);
    send({ jsonrpc: '2.0', id, method, params });
    return id;
  }
  function onResponse(msg) {
    const onReply = waitingReplies.get(msg.id);
    if (!onReply) return note('ignored a response to id ' + safeText(String(msg.id)).slice(0, 100) + ': no request of ours waits for it');
    waitingReplies.delete(msg.id);
    onReply(msg);
  }

  async function health() {
    let r;
    try {
      r = await harness.request('GET', '/v1/health', undefined, 5000);
    } catch (err) {
      note('the health check failed: ' + errText(err));
      r = { status: 0, body: {} };
    }
    return healthOf(r, now);
  }

  // MAX_SESSIONS: evict the oldest session with no live turn and no history; never a live one or one with history.
  function makeRoom() {
    if (sessions.size < MAX_SESSIONS) return true;
    for (const [sid, s] of sessions) {
      if (!s.live && s.history.length === 0) {
        sessions.delete(sid);
        note('closed the oldest idle empty session to make room');
        return true;
      }
    }
    return false;
  }

  // ---- cancel -------------------------------------------------------------------------------------------------------

  function postCancel(turn) {
    harness.request('POST', '/v1/agent-runs/cancel', { cancelToken: turn.token }, 10000).then(
      // m6: a cancel not taken closes the turn's stream (the harness cancels a run whose stream closes)
      (r) => {
        if (r?.status !== 200) {
          note('the harness did not take the cancel: status ' + String(r?.status));
          turn.abort.abort();
        }
      },
      (err) => {
        note('the cancel failed: ' + errText(err));
        turn.abort.abort();
      },
    );
  }

  function cancelTurn(turn) {
    if (turn.cancelled) return;
    turn.cancelled = true;
    if (turn.token) postCancel(turn); // else it goes out when the run event brings the token
    // Every question still open is withdrawn; nothing is ever posted for it
    for (const ask of turn.asks.values()) if (ask.state === 'waiting') withdraw(turn, ask, WITHDRAWN);
  }

  // An open question is withdrawn from the editor; its later reply is ignored. Callers pass only a waiting ask.
  function withdraw(turn, ask, words) {
    ask.state = 'closed';
    waitingReplies.delete(ask.reqId);
    send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: ask.reqId } });
    if (words) update(turn, ask.card, { status: 'failed', content: content([words]) });
    ask.finish();
  }

  // ---- cards --------------------------------------------------------------------------------------------------------

  function openCard(turn, id, fields) {
    notify(turn.sessionId, { sessionUpdate: 'tool_call', toolCallId: id, ...fields, status: 'pending' });
    turn.cards.set(id, 'pending');
  }

  // A settled card (completed or failed) never changes.
  function update(turn, id, patch) {
    const current = turn.cards.get(id);
    if (current === 'completed' || current === 'failed') return;
    notify(turn.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, ...patch });
    turn.cards.set(id, patch.status);
  }

  function mapStep(turn, e) {
    const tool = toolName(e.tool);
    const id = typeof e.askId === 'string' ? 'ask-' + e.askId : typeof e.callId === 'string' ? 'q-' + e.callId : null;
    // The harness closed the question itself; its signed line settles the card in the update below
    const asked = typeof e.askId === 'string' ? turn.asks.get(e.askId) : undefined;
    if (asked?.state === 'waiting') withdraw(turn, asked, null);
    if (id === null) {
      say(turn.sessionId, 'Scarloop could not show a step of ' + tool + ': it had no id');
    } else {
      if (!turn.cards.has(id)) {
        // Locations come only from a file tool's path inside cwd, never from a label.
        const abs = tool.startsWith('file.') && typeof e.path === 'string' ? resolve(turn.cwd, e.path) : null;
        // m4: and only a path that is already safe text (no bidi override or control character).
        const locations = abs !== null && insideRel(turn.cwd, abs) !== null && safeText(abs) === abs ? [{ path: abs }] : [];
        openCard(turn, id, { title: safeText(tool + ' ' + String(e.path ?? e.label ?? '')), name: safeText(tool), kind: kindOf(e.tool), locations });
      }
      update(turn, id, stepPatch(e));
    }
    if (Array.isArray(e.plan)) notify(turn.sessionId, { sessionUpdate: 'plan', entries: planEntries(e.plan) });
    if (typeof e.goalReadBack === 'string') say(turn.sessionId, 'What done means: ' + e.goalReadBack);
    if (Array.isArray(e.goalSteps)) say(turn.sessionId, 'Steps:\n- ' + e.goalSteps.map((x) => String(x)).join('\n- '));
  }

  // An ask is one session/request_permission on its own card. Nothing is posted until the editor replies.
  function permission(turn, e) {
    const tool = toolName(e.tool);
    const key = typeof e.askId === 'string' ? e.askId : typeof e.id === 'string' ? e.id : null;
    if (typeof e.id !== 'string') {
      if (key !== null) {
        const id = 'ask-' + key;
        const target = String((isObj(e.args) ? e.args.path : undefined) ?? e.label ?? '');
        if (!turn.cards.has(id)) openCard(turn, id, { title: safeText(tool + ' ' + target + ' — rule ' + String(e.rule) + ' asks you first'), kind: kindOf(e.tool) });
        update(turn, id, { status: 'failed', content: content(['not asked: the question had no id; counted as no']) });
      }
      say(turn.sessionId, 'Scarloop could not answer an ask of ' + tool + ': it had no id. The harness counts it as no when it times out.');
      return;
    }
    const card = 'ask-' + key;
    // R1-dup-ask-words: a true duplicate ask (already stored) is named as one, before the m4 card check.
    if (turn.asks.has(key)) return note('a second ask for ' + key + ' was ignored: one question per card');
    // m4: the signed lines already made this card; no dialog, nothing posted, the settled card is never reopened. It
    // also covers a second ask for the same card (one dialog per card): the first ask opened the card before it was
    // stored.
    if (turn.cards.has(card)) return note('an ask for ' + key + ' came after its signed lines; its card stays as signed');
    const a = isObj(e.args) ? e.args : {};
    const target = typeof a.path === 'string' ? a.path
      : typeof a.command === 'string' ? [a.command, ...(Array.isArray(a.args) ? a.args.map(String) : [])].join(' ')
        : String(e.label ?? '');
    const irreversible = typeof e.irreversible === 'string' ? e.irreversible : null;
    // Locations: mapStep's rule (a file tool's path inside cwd, already safe text).
    const abs = tool.startsWith('file.') && typeof a.path === 'string' ? resolve(turn.cwd, a.path) : null;
    const locations = abs !== null && insideRel(turn.cwd, abs) !== null && safeText(abs) === abs ? [{ path: abs }] : [];
    const fields = {
      title: safeText(tool + ' ' + target + ' — rule ' + String(e.rule) + ' asks you first' + (irreversible ? ' (cannot be undone: ' + irreversible + ')' : '')),
      kind: kindOf(e.tool),
      content: content([...diffLines(e.diff), ...(irreversible ? ['cannot be undone: ' + irreversible] : [])]),
      locations,
      rawInput: a,
    };
    openCard(turn, card, fields);
    let finish;
    const done = new Promise((r) => { finish = r; });
    const ask = { key, id: e.id, card, reqId: null, state: 'waiting', done, finish };
    turn.asks.set(key, ask);
    if (turn.cancelled) {
      ask.state = 'closed';
      update(turn, card, { status: 'failed', content: content([WITHDRAWN]) });
      finish();
      return;
    }
    ask.reqId = request('session/request_permission', {
      sessionId: turn.sessionId,
      toolCall: { toolCallId: card, ...fields, status: 'pending' },
      options: PERMISSION_OPTIONS.map((o) => ({ ...o })),
    }, (msg) => onPermissionReply(turn, ask, msg));
  }

  // Only a reply selecting 'allow' (and no error) is a yes; the harness decides. Every other reply is a named no.
  function onPermissionReply(turn, ask, msg) {
    ask.state = 'answered';
    const outcome = !Object.hasOwn(msg, 'error') && isObj(msg.result) && isObj(msg.result.outcome) ? msg.result.outcome : null;
    const allow = outcome !== null && outcome.outcome === 'selected' && outcome.optionId === 'allow';
    const why = allow ? null : (outcome !== null && outcome.outcome === 'selected' && outcome.optionId === 'reject' ? 'person' : 'client_error');
    harness.request('POST', '/v1/agent-runs/answer', { id: ask.id, cancelToken: turn.token, allow, ...(allow ? {} : { why }) }, 10000).then(
      (r) => {
        const status = r?.status;
        if (status === 200) {
          update(turn, ask.card, allow ? { status: 'in_progress', content: content([ALLOWED]) } : { status: 'failed', content: content(['refused (' + why + ')']) });
        } else if (status === 404) update(turn, ask.card, { status: 'failed', content: content([CLOSED]) });
        else if (status === 409) update(turn, ask.card, { status: 'failed', content: content([PLANNER]) });
        else note('the harness did not take the answer for ask ' + ask.id + ': status ' + String(status));
      },
      (err) => note('the answer for ask ' + ask.id + ' failed: ' + errText(err)),
    ).finally(() => ask.finish());
  }

  function onEvent(turn, e) {
    try {
      const type = isObj(e) && typeof e.type === 'string' ? e.type : '(no type)';
      switch (type) {
        case 'run':
          turn.token = typeof e.cancelToken === 'string' ? e.cancelToken : null;
          if (turn.cancelled && turn.token) postCancel(turn); // S2a-4: cancelSent dropped (no cancel goes out before the token)
          break;
        case 'step': mapStep(turn, e); break;
        case 'ask': permission(turn, e); break;
        case 'text': if (typeof e.delta === 'string') turn.answer += e.delta; break;
        case 'front': if (e.line) say(turn.sessionId, String(e.line)); break;
        case 'warning': say(turn.sessionId, String(e.text ?? '')); break;
        case 'stage': case 'tick': case 'started': break; // progress only
        default: {
          const shown = safeText(type).slice(0, 80);
          if (!turn.unshown.has(shown)) {
            turn.unshown.add(shown);
            note('an event this editor view does not show: ' + shown);
          }
        }
      }
    } catch (err) {
      note('an event could not be shown: ' + errText(err));
    }
  }

  // ---- one turn -----------------------------------------------------------------------------------------------------

  async function runTurn(s, turn, prompt) {
    const blocks = readBlocks(prompt, turn.cwd);
    if (blocks.error) return blocks;
    const h = await health();
    if (h.error) return h;
    if (turn.cancelled) return stopped('cancelled', {}); // m1: cancelled during the health check: no run starts
    if (h.stale) say(turn.sessionId, STALE_WORDS);
    const body = fitBody(s, blocks.text, blocks.attach);
    if (body === null) return errOut(-32602, 'the task is too long for Scarloop');
    if (blocks.named.length) say(turn.sessionId, 'Scarloop did not open these links: ' + blocks.named.join(', '));
    let r;
    try {
      // S2a-m2: the turn's signal closes the stream at input end after shutdownMs
      r = await harness.stream('/v1/agent-runs', body, (e) => onEvent(turn, e), RUN_TIMEOUT_MS, { signal: turn.abort.signal });
    } catch (err) {
      note('the run stream failed: ' + errText(err));
      r = { status: 0, body: {} };
    }
    // A question still open when the run ended is withdrawn
    for (const ask of turn.asks.values()) if (ask.state === 'waiting') withdraw(turn, ask, RUN_ENDED);
    const b = isObj(r?.body) ? r.body : {};
    s.history.push(blocks.text); // the person's text only, never the answer
    const runId = r?.status === 200 && typeof b.runId === 'string' && b.runId !== '' ? b.runId : null;
    if (runId !== null) s.runIds.push(runId);
    // m7: only what the next body can carry is kept.
    if (s.history.length > CONTEXT_TURNS) s.history.splice(0, s.history.length - CONTEXT_TURNS);
    if (s.runIds.length > 10) s.runIds.splice(0, s.runIds.length - 10);
    if (turn.answer) say(turn.sessionId, turn.answer, runId === null ? undefined : 'answer-' + runId);
    if (turn.unshown.size) say(turn.sessionId, 'This editor view did not show these Scarloop events: ' + [...turn.unshown].join(', '));
    // Every answer finished; a card with no signed outcome is not confirmed (update() skips a settled one)
    await Promise.all([...turn.asks.values()].map((ask) => ask.done));
    for (const ask of turn.asks.values()) update(turn, ask.card, { status: 'failed', content: content([NO_OUTCOME]) });
    if (runId !== null) {
      const v = verdictOf(runId, b, h.stale === true);
      say(turn.sessionId, v.words, 'verdict-' + runId);
      notify(turn.sessionId, v.card);
    }
    return stopOf(r, turn.cancelled);
  }

  // ---- methods ------------------------------------------------------------------------------------------------------

  async function initialize(id, p) {
    if (initialized) return fail(id, -32600, 'initialize was already sent');
    initialized = true;
    note('editor: ' + safeText(String((isObj(p) && isObj(p.clientInfo) ? p.clientInfo.name : undefined) ?? '(no name)')).slice(0, 80));
    answer(id, okOut({
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { close: {} },
      },
      agentInfo: { name: 'scarloop', title: 'Scarloop', version },
      authMethods: [],
    }));
  }

  async function newSession(id, p) {
    const got = readNewSession(p, homeDir, scarloopHome);
    if (got.error) return answer(id, got);
    const h = await health();
    if (h.error) return answer(id, h);
    if (!makeRoom()) return fail(id, -32603, 'too many open sessions: close one in your editor');
    const s = { id: randomUUID(), cwd: got.cwd, mode: auto ? 'auto' : 'ask', history: [], runIds: [], live: null };
    sessions.set(s.id, s);
    answer(id, okOut({
      sessionId: s.id,
      modes: { currentModeId: s.mode, availableModes: modes.map((m) => ({ ...m })) },
      _meta: { scarloop: { mcpServersIgnored: got.names } },
    }));
    // Right after the result line, never later.
    if (got.names.length) say(s.id, 'Scarloop did not connect these MCP servers: ' + got.names.join(', ') + '. Add one with scarloop mcp add.');
  }

  async function setMode(id, p) {
    const s = sessionOf(p);
    if (!s) return unknownSession(id, p);
    if (!modes.some((m) => m.id === p.modeId)) return fail(id, -32602, 'this mode is not offered here');
    if (s.live) return fail(id, -32602, 'the mode cannot change while a task runs');
    s.mode = p.modeId;
    answer(id, okOut({}));
    notify(s.id, { sessionUpdate: 'current_mode_update', currentModeId: s.mode });
  }

  async function closeSession(id, p) {
    const s = sessionOf(p);
    if (s) {
      const turn = s.live;
      if (turn) {
        cancelTurn(turn);
        await turn.replied;
      }
      sessions.delete(s.id);
    }
    answer(id, okOut({}));
  }

  async function sessionPrompt(id, p) {
    const s = sessionOf(p);
    if (!s) return unknownSession(id, p);
    if (s.live) return fail(id, -32602, 'a task is already running in this session');
    let replied;
    const turn = {
      token: null, cancelled: false, cards: new Map(), asks: new Map(), answer: '', unshown: new Set(), // S2a-4: no cancelSent;: asks by key
      sessionId: s.id, cwd: s.cwd, replied: new Promise((r) => { replied = r; }),
      promptId: id, // $/cancel_request names the prompt by its request id
      abort: new AbortController(), // S2a-m2: closes the run stream at input end after shutdownMs
    };
    s.live = turn; // before the first await: a second prompt, set_mode or cancel sees this turn at once
    try {
      answer(id, await runTurn(s, turn, p.prompt));
    } catch (err) {
      // S2a-2: a throw is answered here, before the finally lets a waiting session/close answer
      note('session/prompt failed: ' + errText(err));
      fail(id, -32603, 'Scarloop could not handle session/prompt');
    } finally {
      s.live = null; // still this turn: a second prompt is refused while it is live
      replied();
    }
  }

  const METHODS = new Map([
    ['initialize', initialize],
    ['session/new', newSession],
    ['session/set_mode', setMode],
    ['session/close', closeSession],
    ['session/prompt', sessionPrompt],
  ]);

  // ---- framing ------------------------------------------------------------------------------------------------------

  function startRequest(msg) {
    const { id, method } = msg;
    if (method !== 'initialize' && !initialized) return fail(id, -32600, 'send initialize first');
    const handler = METHODS.get(method);
    if (!handler) return fail(id, -32601, 'method not found: ' + safeText(method).slice(0, 80));
    const work = handler(id, msg.params ?? null).catch((err) => {
      note(method + ' failed: ' + errText(err));
      fail(id, -32603, 'Scarloop could not handle ' + method);
    });
    pending.add(work);
    work.then(() => pending.delete(work));
  }

  function onNotification(msg) {
    // $/cancel_request for a running session/prompt cancels that turn
    if (msg.method === '$/cancel_request') {
      const rid = isObj(msg.params) ? msg.params.requestId : undefined;
      const s = [...sessions.values()].find((x) => x.live && x.live.promptId === rid);
      if (s) cancelTurn(s.live);
      else note('$/cancel_request for no running prompt: ' + safeText(String(rid)).slice(0, 100));
      return;
    }
    if (msg.method !== 'session/cancel') return note('ignored a notification: ' + safeText(msg.method).slice(0, 80));
    const s = sessionOf(msg.params);
    if (s?.live) cancelTurn(s.live);
    else note('session/cancel for no running task: ' + safeText(String(isObj(msg.params) ? msg.params.sessionId : undefined)).slice(0, 100));
  }

  function handleLine(bytes) {
    const text = bytes.toString('utf8');
    if (text.trim() === '') return;
    let msg;
    try { msg = JSON.parse(text); } catch { return fail(null, -32700, 'parse error'); }
    const echo = isObj(msg) && validId(msg.id) ? msg.id : null;
    if (!isObj(msg) || msg.jsonrpc !== '2.0') return fail(echo, -32600, 'invalid request');
    const hasMethod = Object.hasOwn(msg, 'method');
    const hasId = Object.hasOwn(msg, 'id');
    if (hasMethod && typeof msg.method !== 'string') return fail(echo, -32600, 'invalid request');
    if (hasId && !validId(msg.id)) return fail(null, -32600, 'invalid request');
    if (hasMethod && hasId) return startRequest(msg);
    if (hasMethod) return onNotification(msg);
    if (hasId) return onResponse(msg);
    return fail(null, -32600, 'invalid request');
  }

  // MAX_LINE_BYTES: a line, or an unfinished buffer, over the limit stops the reading; nothing is answered for it.
  function lineTooLong(bytes) {
    if (bytes <= MAX_LINE_BYTES) return false;
    note('a message of ' + bytes + ' bytes is over the ' + MAX_LINE_BYTES + '-byte limit: stopped reading, nothing answered for it');
    return true;
  }

  let stoppedBy = 'input_end'; // m7: an input error or close is 'input_end' too
  await new Promise((ended) => {
    let buf = Buffer.alloc(0);
    let open = true;
    function stop() {
      if (!open) return;
      open = false;
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      input.removeListener('error', onError);
      ended();
    }
    function onData(chunk) {
      if (!open) return;
      buf = Buffer.concat([buf, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      let i;
      while ((i = buf.indexOf(0x0a)) !== -1) { // `open && ` dropped (the loop returns after stop())
        const line = buf.subarray(0, i);
        buf = buf.subarray(i + 1);
        if (lineTooLong(line.length)) {
          if (typeof input.pause === 'function') input.pause();
          stoppedBy = 'line_too_long';
          return stop();
        }
        handleLine(line);
      }
      if (open && lineTooLong(buf.length)) {
        if (typeof input.pause === 'function') input.pause();
        stoppedBy = 'line_too_long';
        stop();
      }
    }
    function onEnd() {
      if (open && buf.length) handleLine(buf);
      buf = Buffer.alloc(0);
      stop();
    }
    function onError(err) {
      note('input failed: ' + errText(err));
      stop();
    }
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);
    input.on('error', onError);
  });

  // Input is over: every live turn is cancelled; the requests in flight get at most shutdownMs with their streams
  // open; then every turn still live has its stream closed (the harness cancels a run whose stream closes); then the
  // requests in flight finish (each replies) before we resolve.
  for (const s of sessions.values()) if (s.live) cancelTurn(s.live);
  let timer;
  await Promise.race([Promise.allSettled([...pending]), new Promise((r) => { timer = setTimeout(r, shutdownMs); })]);
  clearTimeout(timer);
  for (const s of sessions.values()) if (s.live) s.live.abort.abort();
  while (pending.size) await Promise.allSettled([...pending]);
  return { stoppedBy };
}
