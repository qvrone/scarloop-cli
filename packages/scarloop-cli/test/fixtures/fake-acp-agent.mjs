// A scripted ACP agent for the tests (acp.test.mjs): newline-delimited JSON-RPC 2.0 on stdin and stdout, as a
// real ACP agent (opencode acp, claude-code-acp) speaks it. The prompt text is a JSON list of steps:
//   {"do":"read","path":"a.txt"}                           fs/read_text_file, reports what came back
//   {"do":"write","path":"a.txt","content":"..."}          fs/write_text_file
//   {"do":"ask","kind":"edit","title":"edit a.txt"}        session/request_permission, reports the outcome
//     (optional "rawInput": {...} and "locations": [{path}] are put in the toolCall as given; default rawInput {title})
//     (: an optional "_meta": {...} is put in the toolCall as given, the way Claude's adapter sends
//     _meta.claudeCode.toolName, e.g. {"claudeCode":{"toolName":"mcp__scarloop__scarloop_run"}}; absent: no _meta, as before)
//   {"do":"say","text":"..."}                              an agent_message_chunk
//   {"do":"hang"} never ends the turn and sends nothing
//   {"do":"late","ms":200}                                 the turn goes on (and may end); `ms` ms later an agent_message_chunk "late" (a message between prompts)
//   {"do":"trickle","every":100,"times":5}                 one agent_thought_chunk "." every `every` ms, `times` times
//   {"do":"toolwait","ms":1000}                            a tool_call (pending), `ms` ms of silence, its tool_call_update (completed), then "toolwait: done"
// Each result is reported as an agent_message_chunk "<do>: <outcome>" so the test can read what the client answered.
// FAKE_ACP_VERSION sets the protocol version it answers with (to test the version check).
// FAKE_ACP_MODELS: a comma list of model ids it offers in session/new (the first is its default); the step
//   {"do":"model"} reports "model: <current> (set_model calls: <n>)". After session/set_model it confirms the switch with a
//   config_option_update the way Antigravity does; --model-confirm after|before|never|other|answer scripts how (see
// set_model). Each is switched by an argv flag OR the env name FAKE_ACP_<NAME> (argv wins). The planner starts the
// agent with a STRIPPED environment (PATH HOME USER LOGNAME SHELL LANG LC_ALL TERM TMPDIR only), so a test configures
// the fixture through `args`, and the env names are only for the older tests that start the agent with the full
// environment.
//   --reply-seq a|b|c      the n-th prompt this fixture has received (counted in --count-file when given, so a restarted
//                          process continues the count) is answered with the n-th text; the last repeats
//   --count-file <p>       appends one line per prompt received (cross-process counter; `wc -l` is the number of model calls)
//   --prompt-file <p>      appends one JSON line {n, text} per prompt received
//   --delay-ms <n> waits n ms before answering a free-text prompt
//   --toolcall             a `tool_call` update before the answer
//   --tool-update-only     a lone `tool_call_update` (no `tool_call` before it) before the answer
//   --permission           a session/request_permission during the turn (kind read)
//   --fsread               an fs/read_text_file during the turn
//   --terminal             a terminal/create request during the turn (no client callback answers it: only a tap on the agent's output sees it)
//   --events-file <p>      appends {ev, ...} lines: how each of the requests above was answered, and each session/set_mode
//   --meta-file <p>        writes the session/new `_meta` it received
//   --modes a,b,c          the modes it offers (default: it offers none); FAKE_ACP_MODES as before
//   --dump-env <p>         writes its own environment (JSON) at session/new
//   --pid-file <p>         writes its pid at start
//   --ignore-cancel keeps running after session/cancel
//   --ignore-term          ignores SIGTERM (records {ev:'SIGTERM'} in --events-file): only SIGKILL ends it, so a test can show the harness's own kill is the one that works
//   --crash-on-prompt      exits at once when a free-text prompt arrives (the ACP call itself fails)
//   (always, when --events-file is given) a {ev:'session/new', cwd, entries, mcpServers} line at session/new
//   --post-file <p>        JSON {sock, requests:[{method, path, body}]}: during the turn it makes each HTTP request over the unix
//                          socket `sock` and appends {method, path, status} to <p>.out (t.harness.error_codes,
// t.harness.models_route). Same switching (argv or FAKE_ACP_<NAME>):
//   --error-on <method>    answers that method (initialize, session/new, session/set_mode, session/set_model, session/prompt)
//                          with a JSON-RPC error: --error-code <n> (default -32000), --error-message <text> (default "refused by the fake agent")
//   --hold-session-new     never answers session/new (a probe that stays open)
//   --no-session-id        answers session/new with no sessionId ("the agent opened no session")
//   --long-line            answers initialize with one stdout line of over 4 MB (no newline)
//   --exit-on <method>     exits when that method arrives, before answering it: --exit-code <n> (default 1), --exit-stderr <text>
//   --silent               never answers anything (a probe that must time out)
//   --models a,b,c         the same as FAKE_ACP_MODELS (opt reads both); --protocol-version <n> the same as FAKE_ACP_VERSION
//   --methods-file <p>     appends {ev:'method', method} per received request or notice, and {ev:'exit', code} when the process exits
// Claude Code's ACP adapter's models (raw probe of @agentclientprotocol/claude-agent-acp 0.107.0, 2026-11-24):
//   --claude-config        session/new carries NO `models` field; the models are the config option {id:"model",
//                          category:"model", currentValue:"opus", options:[default, opus, claude-fable-5-2[1m], sonnet, haiku]};
//                          session/set_model answers -32601 "Method not found"; session/set_config_option
//                          {configId:"model", value} switches and answers {configOptions} with the new currentValue.
//                          The step {"do":"model"} then says "model: <current> (set_model calls: <n>, set_config_option calls: <m>)".
//   --claude-config-answer <v>  set_config_option answers currentValue <v> instead of the asked value (a switch that did not happen)
//
// `--config <file>`: the agent as the harness's RUN MODEL, started by a one-line adapter script on PATH (a provider
// only passes PATH, HOME and a few more variables, so nothing can come through env).
//   {replies: [...], log: <path>, modes?: [...], models?: [...], agentInfo?: {name, version}}
//   - `replies`: the answer to the Nth prompt that ANY process of this log has received (N counts the log's own "prompt"
//     lines, so the script reads the same whether the harness pooled one session or opened a new process per call; the
//     last reply repeats). A reply is a string (said as is) or a list of the steps above, plus {"do":"exit","code":1,
//     "stderr":"..."} (the process ends: a signed-out adapter) and {"do":"silent",...} (a tool call the agent made in its
//     own process, which the provider must void).
//   - `log`: one JSON line per event: spawn, session/new (with its _meta, cwd, mcpServers and the NAMES of its
//     environment variables), prompt (the whole text), step (what a read or a write came back with).
import { createInterface } from 'node:readline';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const opt = (name) => {
  const at = process.argv.indexOf('--' + name);
  if (at > 0) return process.argv[at + 1];
  const e = process.env['FAKE_ACP_' + name.toUpperCase().replace(/-/g, '_')];
  return e === undefined ? undefined : e;
};
const flag = (name) => process.argv.includes('--' + name) || ['1', 'true'].includes(process.env['FAKE_ACP_' + name.toUpperCase().replace(/-/g, '_')] ?? '');
const record = (file, o) => { if (file) appendFileSync(file, JSON.stringify(o) + '\n'); };
if (opt('pid-file')) writeFileSync(opt('pid-file'), String(process.pid));
let promptsSeen = 0;
if (flag('ignore-term')) process.on('SIGTERM', () => record(opt('events-file'), { ev: 'SIGTERM' }));

const cfgAt = process.argv.indexOf('--config');
const config = cfgAt > 0 ? JSON.parse(readFileSync(process.argv[cfgAt + 1], 'utf8')) : null;
const log = (o) => { if (config?.log) appendFileSync(config.log, JSON.stringify({ pid: process.pid, ...o }) + '\n'); };
const promptsSoFar = () => (config?.log && existsSync(config.log) ? readFileSync(config.log, 'utf8').split('\n').filter((l) => l.includes('"ev":"prompt"')).length : 0);
log({ ev: 'spawn', argv: process.argv.slice(2) });

let nextId = 1000;
const waiting = new Map();
let cwd = process.cwd();
let mode = 'auto';
let lastMeta = null;
// opt('models') reads --models or FAKE_ACP_MODELS (the env name it always read), so a harness test can give one agent its own list.
const models = config?.models ?? (opt('models') ? opt('models').split(',') : null);
const claudeCfg = flag('claude-config');
let model = models ? models[0] : claudeCfg ? 'opus' : 'fake-default';
let setModelCalls = 0;
let setConfigCalls = 0;
// The adapter's model option as it really answers it (value + name + description; "default" first, not a model id).
const CLAUDE_MODEL_OPTIONS = [
  { value: 'default', name: 'Default (recommended)', description: 'Use the default model' },
  { value: 'opus', name: 'Opus', description: 'Most capable' },
  { value: 'claude-fable-5-2[1m]', name: 'Fable (1M context)', description: 'Fable with a 1M context window' },
  { value: 'sonnet', name: 'Sonnet', description: 'Everyday tasks' },
  { value: 'haiku', name: 'Haiku', description: 'Fastest' },
];
const claudeModelRow = () => ({ id: 'model', name: 'Model', description: 'AI model to use', category: 'model', type: 'select', currentValue: model, options: CLAUDE_MODEL_OPTIONS });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
// config.tokenCount (or --token-count '<json>'): every session/prompt answer carries it as `_meta.quota.token_count`
// ({totalTokens, inputTokens, cachedInputTokens, cachedWriteTokens, outputTokens}), the way
// @agentclientprotocol/claude-agent-acp 0.107.0 reports one turn's tokens. Absent: the answer carries no count at all.
const tokenCount = config?.tokenCount ?? (opt('token-count') ? JSON.parse(opt('token-count')) : null);
const turnDone = (id) => send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', ...(tokenCount ? { _meta: { quota: { token_count: tokenCount } } } : {}) } });
const call = (method, params) => new Promise((res) => { const id = nextId++; waiting.set(id, res); send({ jsonrpc: '2.0', id, method, params }); });
// Antigravity's confirmation shape: "claude-opus-5-5-high" is reported as model "claude-opus-5-5" + thought_level "high";
// an id with no level suffix is reported whole with thought_level "default".
const configUpdate = (id) => {
  const lv = /^(.*)-(low|medium|high|xhigh)$/.exec(id);
  return { sessionUpdate: 'config_option_update', configOptions: [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: lv ? lv[1] : id, options: [] },
    { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: lv ? lv[2] : 'default', options: [] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [] }] };
};
const say = (sessionId, text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });

// A prompt that is not a JSON list of steps.
async function freeText(id, sessionId, text) {
  if (flag('crash-on-prompt')) process.exit(7);
  promptsSeen += 1;
  let n = promptsSeen;
  if (opt('count-file')) { appendFileSync(opt('count-file'), 'prompt\n'); n = readFileSync(opt('count-file'), 'utf8').split('\n').filter(Boolean).length; }
  record(opt('prompt-file'), { n, text });
  const events = opt('events-file');
  if (flag('toolcall')) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read notes/a.md', kind: 'read', status: 'pending' } } });
  if (flag('tool-update-only')) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-lone', status: 'completed' } } });
  if (flag('permission')) {
    const r = await call('session/request_permission', { sessionId, toolCall: { toolCallId: 'tc-perm', title: 'Read notes/a.md', kind: 'read', status: 'pending', rawInput: {} },
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] });
    record(events, { ev: 'permission', outcome: r.result?.outcome ?? null, error: r.error?.message ?? null });
  }
  if (flag('fsread')) {
    const r = await call('fs/read_text_file', { sessionId, path: resolve(cwd, 'a.md') });
    record(events, { ev: 'fsread', ok: !r.error, error: r.error?.message ?? null });
  }
  if (flag('terminal')) {
    // A request no gate callback answers (the client has no terminal): only the stdout tap on the agent's messages can
    // see it.
    const r = await call('terminal/create', { sessionId, command: 'ls' });
    record(events, { ev: 'terminal', error: r.error?.message ?? null });
  }
  if (opt('post-file')) {
    const spec = JSON.parse(readFileSync(opt('post-file'), 'utf8'));
    for (const q of spec.requests) {
      const status = await new Promise((done) => {
        const payload = JSON.stringify(q.body ?? {});
        const req = httpRequest({ socketPath: spec.sock, path: q.path, method: q.method, agent: false, timeout: 5000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => { res.resume(); res.on('end', () => done(res.statusCode)); });
        req.once('error', () => done(0));
        req.once('timeout', () => { req.destroy(); done(-1); });
        req.end(payload);
      });
      record(opt('post-file') + '.out', { method: q.method, path: q.path, status });
    }
  }
  if (opt('delay-ms')) await new Promise((r) => setTimeout(r, Number(opt('delay-ms'))));
  const seq = opt('reply-seq');
  const reply = seq !== undefined ? seq.split('|')[Math.min(n, seq.split('|').length) - 1] : (opt('reply') ?? 'not a script');
  say(sessionId, reply);
  turnDone(id);
}

async function runPrompt(id, params) {
  const sessionId = params.sessionId;
  let steps = [];
  const text = params.prompt?.[0]?.text ?? '[]';
  const nth = promptsSoFar();
  if (config) log({ ev: 'prompt', n: nth, chars: text.length, text });
  if (config?.replies) {
    const r = config.replies[Math.min(nth, config.replies.length - 1)];
    steps = typeof r === 'string' ? [{ do: 'say', text: r }] : r;
  } else try { steps = JSON.parse(text); if (!Array.isArray(steps)) throw new Error('not a script'); } catch { await freeText(id, sessionId, text); return; } // a non-script prompt: the planner's or the provider's rendered prompt (--reply <text> answers it)
  for (const [i, s] of steps.entries()) {
    if (s.do === 'say') { say(sessionId, s.text); continue; }
    if (s.do === 'exit') { process.stderr.write(String(s.stderr ?? '') + '\n', () => process.exit(s.code ?? 1)); await new Promise(() => {}); }
    if (s.do === 'mode') { say(sessionId, 'mode: ' + mode); continue; }
    if (s.do === 'model') { say(sessionId, `model: ${model} (set_model calls: ${setModelCalls}` + (claudeCfg ? `, set_config_option calls: ${setConfigCalls})` : ')')); continue; }
    if (s.do === 'pause') { await new Promise((r) => setTimeout(r, s.ms ?? 1000)); continue; } // silent: no text, so a scripted reply that follows stays valid JSON
    if (s.do === 'hang') { await new Promise(() => {}); }   // never ends the turn, sends nothing (a usage window that ran out)
    if (s.do === 'late') { const ms = s.ms ?? 200; setTimeout(() => say(sessionId, 'late'), ms); continue; } // the turn goes on; the message comes later
    if (s.do === 'trickle') { for (let k = 0; k < (s.times ?? 5); k++) { await new Promise((r) => setTimeout(r, s.every ?? 100)); send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '.' } } } }); } continue; }
    if (s.do === 'toolwait') { const toolCallId = 'toolwait-' + i; send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: 'mcp__scarloop__scarloop_run', kind: 'other', status: 'pending' } } }); await new Promise((r) => setTimeout(r, s.ms ?? 1000)); send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } } }); say(sessionId, 'toolwait: done'); continue; }
    if (s.do === 'wait') { await new Promise((r) => setTimeout(r, s.ms ?? 1000)); say(sessionId, 'waited'); continue; }
    if (s.do === 'meta') { say(sessionId, 'meta: ' + JSON.stringify(lastMeta)); continue; }
    if (s.do === 'selfwrite') {
      // Ask, then write the file in the agent's own process (what Claude Code's Write tool does): never handed over.
      const toolCallId = 'self-' + i;
      const abs = resolve(cwd, s.path);
      const r = await call('session/request_permission', {
        sessionId,
        toolCall: { toolCallId, title: 'Write ' + s.path, kind: 'edit', status: 'pending', locations: [{ path: abs }], rawInput: { file_path: abs, content: s.content } },
        options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
      });
      const ok = r.result?.outcome?.outcome === 'selected' && r.result.outcome.optionId === 'once';
      // writeDelayMs = the agent's own write comes this long AFTER the answer (a tool call that is still open when
      // something else happens).
      if (ok && s.writeDelayMs) await new Promise((res) => setTimeout(res, s.writeDelayMs));
      if (ok) writeFileSync(abs, s.content);
      say(sessionId, 'selfwrite: ' + (ok ? 'wrote it myself' : 'not allowed'));
      continue;
    }
    if (s.do === 'openask') {
      // Reports the call, asks for it, and never closes it, whatever the answer.
      const toolCallId = 'openask-' + i;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: s.title, kind: s.kind, status: 'pending' } } });
      await call('session/request_permission', { sessionId, toolCall: { toolCallId, title: s.title, kind: s.kind, status: 'pending', rawInput: s.rawInput ?? {} },
        options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] });
      continue;
    }
    if (s.do === 'runcmd') {
      // What Claude Code's Bash tool sends: the call, the question, then its end (failed when refused).
      const toolCallId = 'cmd-' + i;
      const update = (x) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { toolCallId, ...x } } });
      update({ sessionUpdate: 'tool_call', title: s.command, kind: 'execute', status: 'pending', rawInput: { command: s.command } });
      const r = await call('session/request_permission', { sessionId, toolCall: { toolCallId, title: s.command, kind: 'execute', status: 'pending', rawInput: { command: s.command } },
        options: [{ optionId: 'always', kind: 'allow_always', name: 'Always' }, { optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] });
      const ok = r.result?.outcome?.optionId === 'once';
      if (ok) { update({ sessionUpdate: 'tool_call_update', status: 'in_progress' }); await new Promise((res) => setTimeout(res, s.ms ?? 300)); }
      update({ sessionUpdate: 'tool_call_update', status: ok ? 'completed' : 'failed' });
      continue;
    }
    if (s.do === 'thought') { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: s.text ?? '...' } } } }); await new Promise((r) => setTimeout(r, s.ms ?? 0)); continue; }
    if (s.do === 'opencall') {
      // A file tool call of the given kind that stays OPEN (status in_progress) for ms, then completes (or fails). The
      // times are logged (--events-file) so a test can compare them with what the harness did meanwhile. `noId`: a
      // malformed call with a null toolCallId on its start and its completion (nothing can match the two).
      const toolCallId = s.noId ? null : 'open-' + i;
      const abs = resolve(cwd, s.path ?? 'x.txt');
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: `${s.kind ?? 'edit'} ${abs}`, kind: s.kind ?? 'edit', status: 'in_progress', rawInput: { file_path: abs }, locations: [{ path: abs }] } } });
      record(opt('events-file'), { ev: 'opencall-open', at: Date.now() });
      await new Promise((r) => setTimeout(r, s.ms ?? 1000));
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: s.status ?? 'completed' } } });
      record(opt('events-file'), { ev: 'opencall-close', at: Date.now() });
      say(sessionId, 'opencall: done');
      continue;
    }
    if (s.do === 'silent') {
      // A change the agent makes in its own process without asking (what opencode does under its own "*": "allow").
      const toolCallId = 'silent-' + i;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: s.title, kind: s.kind, status: 'pending' } } });
      // `status`: the status the call ends the turn with (failed, in_progress); a step with no `kind` sends none.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: s.status ?? 'completed' } } });
      say(sessionId, 'silent: done');
      continue;
    }
    if (s.do === 'claudeTool') {
      // Claude Code's OWN tool, as the real adapter treats the session options it was given (session/new
      // _meta.claudeCode.options). A tool the options disallow (or leave out of `tools`) does not run. A tool on the
      // ask list sends session/request_permission (kind read/search/fetch, the file named in rawInput and locations)
      // and runs only on a yes. A tool NOT on the ask list runs at once, in the agent's own process, with no question:
      // that is the unasked read. What it read is quoted in the answer, so a test sees whether text from outside the
      // prompt reached it.
      const o = lastMeta?.claudeCode?.options ?? {};
      const name = s.name;
      const kind = { Read: 'read', Grep: 'search', Glob: 'search', LS: 'search', WebFetch: 'fetch', WebSearch: 'search' }[name] ?? 'other';
      const out = (t) => say(sessionId, `claudeTool ${name}: ${t}`);
      if ((o.disallowedTools ?? []).includes(name) || (Array.isArray(o.tools) && !o.tools.includes(name))) { out('unavailable'); continue; }
      const toolCallId = 'claude-' + i;
      const abs = s.path.startsWith('/') ? s.path : resolve(cwd, s.path);
      const meta = { claudeCode: { toolName: name } };
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: `${name} ${abs}`, kind, status: 'pending', rawInput: { file_path: abs }, locations: [{ path: abs }], _meta: meta } } });
      let allowed = true;
      if ((o.settings?.permissions?.ask ?? []).includes(name)) {
        const r = await call('session/request_permission', {
          sessionId,
          toolCall: { toolCallId, title: `${name} ${abs}`, kind, status: 'pending', rawInput: { file_path: abs }, locations: [{ path: abs }], _meta: meta },
          options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
        });
        allowed = r.result?.outcome?.outcome === 'selected' && r.result.outcome.optionId === 'once';
      }
      if (!allowed) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' } } }); out('denied'); continue; }
      let content = '';
      try { content = readFileSync(abs, 'utf8'); } catch { content = '(no such file)'; }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } } });
      out('read: ' + content);
      continue;
    }
    if (s.do === 'read') {
      const r = await call('fs/read_text_file', { sessionId, path: resolve(cwd, s.path), ...(s.line ? { line: s.line } : {}), ...(s.limit ? { limit: s.limit } : {}) });
      log({ ev: 'step', do: 'read', path: s.path, error: r.error?.message ?? null });
      say(sessionId, 'read: ' + (r.error ? 'error ' + r.error.message : JSON.stringify(r.result.content)));
      continue;
    }
    if (s.do === 'write') {
      const r = await call('fs/write_text_file', { sessionId, path: s.path.startsWith('/') ? s.path : resolve(cwd, s.path), content: s.content });
      log({ ev: 'step', do: 'write', path: s.path, error: r.error?.message ?? null });
      say(sessionId, 'write: ' + (r.error ? 'error ' + r.error.message : 'ok'));
      continue;
    }
    if (s.do === 'ask') {
      const toolCallId = 'call-' + i;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: s.title, kind: s.kind, status: 'pending' } } });
      const r = await call('session/request_permission', {
        sessionId,
        // An optional rawInput and locations on the step are sent as they are (absent: as before).
        toolCall: { toolCallId, title: s.title, kind: s.kind, status: 'pending', rawInput: s.rawInput ?? { title: s.title }, ...(s.locations ? { locations: s.locations } : {}), ...(s._meta ? { _meta: s._meta } : {}) },
        options: s.noOptions ? [] : [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'always', kind: 'allow_always', name: 'Always allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
      });
      const o = r.result?.outcome;
      log({ ev: 'step', do: 'ask', title: s.title, outcome: o?.outcome === 'selected' ? o.optionId : o?.outcome ?? 'error' });
      // `complete: true` closes the tool call after the answer (what the real adapter does), so it is not an open call
      // for ever.
      if (s.complete) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: o?.outcome === 'selected' && o.optionId !== 'reject' ? 'completed' : 'failed' } } });
      say(sessionId, 'ask: ' + (o?.outcome === 'selected' ? o.optionId : o?.outcome ?? 'error'));
    }
  }
  turnDone(id);
}

if (opt('methods-file')) process.on('exit', (code) => { try { record(opt('methods-file'), { ev: 'exit', code }); } catch { /* the file is gone */ } });
let exiting = false;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && !m.method) {
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m); }
    return;
  }
  if (m.method) record(opt('methods-file'), { ev: 'method', method: m.method });
  if (exiting) return;
  if (flag('silent')) return;
  if (m.method && opt('exit-on') === m.method) {
    exiting = true;
    process.stderr.write(String(opt('exit-stderr') ?? '') + '\n', () => process.exit(Number(opt('exit-code') ?? 1)));
    return;
  }
  if (m.method && m.id !== undefined && opt('error-on') === m.method) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: Number(opt('error-code') ?? -32000), message: opt('error-message') ?? 'refused by the fake agent' } });
    return;
  }
  if (m.method === 'initialize' && flag('long-line')) { process.stdout.write('x'.repeat(4 * 1024 * 1024 + 4096)); return; }
  if (m.method === 'session/new' && flag('hold-session-new')) return;
  if (m.method === 'session/new' && flag('no-session-id')) { send({ jsonrpc: '2.0', id: m.id, result: {} }); return; }
  if (m.method === 'initialize') {
    process.stdout.write('this agent prints a stray non-JSON line first\n');
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: Number(opt('protocol-version') ?? process.env.FAKE_ACP_VERSION ?? 1), agentCapabilities: {}, authMethods: [], agentInfo: config?.agentInfo ?? { name: 'fake-acp', version: '1' } } });
  } else if (m.method === 'session/new') {
    cwd = m.params.cwd;
    { let entries = null; try { entries = readdirSync(cwd); } catch { entries = null; } record(opt('events-file'), { ev: 'session/new', cwd, entries, mcpServers: m.params.mcpServers ?? null }); }
    lastMeta = m.params._meta ?? null;
    if (opt('meta-file')) writeFileSync(opt('meta-file'), JSON.stringify(lastMeta));
    if (opt('dump-env')) writeFileSync(opt('dump-env'), JSON.stringify(process.env));
    log({ ev: 'session/new', cwd, meta: lastMeta, mcpServers: m.params.mcpServers ?? null, envKeys: Object.keys(process.env) });
    // --modes / FAKE_ACP_MODES: a comma list of modes; the session starts in "auto" (as Claude Code's adapter does).
    const modes = config?.modes ?? (opt('modes') ? opt('modes').split(',') : null);
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'fake-session-1', ...(modes ? { modes: { currentModeId: 'auto', availableModes: modes.map((id) => ({ id, name: id })) } } : {}),
      ...(models ? { models: { currentModelId: model, availableModels: models.map((id) => ({ modelId: id, name: id })) } } : {}),
      // config.effort: {levels, default}. Models the real adapter's key handling: the row's currentValue is a level only when
      // _meta.claudeCode.options.effort carried it (the key the real adapter reads), else the adapter's own default. An echo
      // of whatever was sent would pass against nothing.
      ...((claudeCfg || config?.effort) ? { configOptions: [
        ...(claudeCfg ? [claudeModelRow()] : []),
        ...(config?.effort ? [{ id: 'effort', name: 'Effort', type: 'select',
          currentValue: config.effort.levels.includes(lastMeta?.claudeCode?.options?.effort) ? lastMeta.claudeCode.options.effort : config.effort.default ?? 'high',
          options: config.effort.levels.map((value) => ({ value, name: value })) }] : [])] } : {}) } });
  } else if (m.method === 'session/set_model' && claudeCfg) {
    // The real adapter (0.107.0) has no session/set_model.
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
  } else if (m.method === 'session/set_config_option' && claudeCfg) {
    if (m.params?.configId !== 'model') { send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown config option ' + m.params?.configId } }); return; }
    if (!CLAUDE_MODEL_OPTIONS.some((o) => o.value === m.params.value)) { send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown model ' + m.params.value } }); return; }
    setConfigCalls += 1;
    model = opt('claude-config-answer') ?? m.params.value;
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [claudeModelRow()] } });
  } else if (m.method === 'session/set_mode') {
    mode = m.params.modeId;
    record(opt('events-file'), { ev: 'set_mode', modeId: mode });
    send({ jsonrpc: '2.0', id: m.id, result: {} });
  } else if (m.method === 'session/set_model') {
    setModelCalls += 1;
    const was = model;
    model = m.params.modelId;
    // How the switch is confirmed (--model-confirm / FAKE_ACP_MODEL_CONFIRM / config.modelConfirm), as Antigravity does it
    // (real probe 2026-11-20): the answer is {} and a config_option_update follows with the BASE id and the level apart.
    //   after (default)  the confirmation right after the answer     before  the confirmation before the answer
    //   never            no confirmation at all                      other   a confirmation naming another model
    //   answer           the answer itself carries models.currentModelId
    //   stale            first a report still naming the OLD model (as after another option changed), then the right one
    const how = config?.modelConfirm ?? opt('model-confirm') ?? 'after';
    const report = (id) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: configUpdate(id) } });
    const confirm = () => report(how === 'other' ? 'fake-other-model-high' : model);
    if (how === 'before') confirm();
    if (how === 'stale') report(was);
    send({ jsonrpc: '2.0', id: m.id, result: how === 'answer' ? { models: { currentModelId: model } } : {} });
    if (how === 'after' || how === 'other') confirm();
    if (how === 'stale') setTimeout(confirm, 50);
  } else if (m.method === 'session/prompt') {
    runPrompt(m.id, m.params);
  } else if (m.method === 'session/cancel') {
    record(opt('events-file'), { ev: 'session/cancel' });
    if (!flag('ignore-cancel')) process.exit(0);
  } else if (m.id !== undefined) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method ' + m.method } });
  }
});
