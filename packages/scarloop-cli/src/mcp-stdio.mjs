// `scarloop mcp`: MCP over stdio (JSON-RPC 2.0, one message per line). It holds no gate of its own: the tool list is the
// running harness's allowlist (GET /v1/tools) and every call is a governed harness run (POST /v1/runs), so a Claude
// Code or Codex pointed here gets exactly the tools, rules, read-backs and audit lines `scarloop run` gets.
import { createInterface } from 'node:readline';

export const PROTOCOL_VERSION = '2025-06-18';
export const MAX_LINE_BYTES = 64 * 1024;

const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// harness(method, path, body) → {status, body}; status 0 = no harness.
export async function handleMessage(msg, { harness, version }) {
  if (msg === null || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return fail(msg?.id ?? null, -32600, 'invalid request');
  }
  const { id, method, params } = msg;
  if (id === undefined) return null; // a notification (notifications/initialized and the rest): no answer
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'scarloop', version },
      instructions: 'Scarloop on this computer. Every write is decided by the workspace rules, read back and recorded in the signed local audit.',
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    const r = await harness('GET', '/v1/tools');
    if (r.status !== 200) return fail(id, -32603, r.status === 0 ? 'the harness is not running: run scarloop start' : 'the harness refused the list (' + r.status + ')');
    return reply(id, { tools: r.body.tools.map(({ name, description, inputSchema, riskClass }) => ({
      name, description, inputSchema,
      annotations: { readOnlyHint: riskClass === 'read', destructiveHint: riskClass !== 'read' && riskClass !== 'reversible_write' },
    })) });
  }
  if (method === 'tools/call') {
    if (typeof params?.name !== 'string') return fail(id, -32602, 'params.name is required');
    const r = await harness('POST', '/v1/runs', { tool: params.name, args: params.arguments ?? {} });
    if (r.status === 0) return fail(id, -32603, 'the harness is not running: run scarloop start');
    if (r.status !== 200) return reply(id, { isError: true, content: [{ type: 'text', text: 'refused by the harness (' + r.status + '): ' + (r.body.error ?? '') }] });
    const b = r.body;
    const done = b.state === 'VERIFIED' || b.state === 'READ';
    const summary = {
      state: b.state, rule: b.ruleId + '@' + b.ruleVersion, reason: b.reason ?? null,
      readback: b.readbackDigest ?? null, audit: b.auditDigest, ...(b.value !== undefined ? { value: b.value } : {}),
    };
    return reply(id, { isError: !done, content: [{ type: 'text', text: JSON.stringify(summary) }], structuredContent: summary });
  }
  return fail(id, -32601, 'method not found: ' + method);
}

// Serves until stdin ends. Answers are written in request order.
export async function serveMcp({ input, output, harness, version }) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    let answer;
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) answer = fail(null, -32600, 'message over ' + MAX_LINE_BYTES + ' bytes');
    else {
      let msg;
      try { msg = JSON.parse(line); } catch { msg = undefined; }
      answer = msg === undefined ? fail(null, -32700, 'parse error') : await handleMessage(msg, { harness, version });
    }
    if (answer) output.write(JSON.stringify(answer) + '\n');
  }
}

// `scarloop mcp --drive "<task>"` (drive.mjs): an MCP client drives one full coding run in this folder. The client is
// the run's model: its tool calls are the model's proposals, put to the same gateway, rules, sandbox and audit chain
// as any run; goal.set, the engine's derived steps and RLM work as they do for a model. `run_finish` is the final
// answer: the engine may send the run back (the reply then says what is not proven), or the run ends with its record.
// MCP clients take tool names of letters, digits, _ and - only, so a dot becomes "__" on this side.
export const DRIVE_FINISH = 'run_finish';
export const MAX_DRIVE_LINE_BYTES = 2 * 1024 * 1024;
const toMcp = (n) => n.replace(/\./g, '__');

export const DRIVE_STILL_RUNNING = 'Still running (the run is waiting for you or for a tool): call any tool again to wait; that call only waits and runs nothing.';

export function createDriveMcp({ harness, version, task, cwd, desktop = false }) {
  let drive = null; // {driveId, turn, tools, ended}
  const names = new Map();
  const asText = (b) => (b.kind === 'turn'
    ? `${b.from === 'rlm' ? '[RLM sub-question for you as the model]\n' : ''}${b.view}`
    : b.kind === 'end' ? 'The run has ended.\n' + JSON.stringify(summaryOf(b.result?.body ?? {}), null, 1) : DRIVE_STILL_RUNNING);
  const summaryOf = (r) => ({ state: r.state, goal: r.goal ?? null, obligations: r.obligations ?? [], answer: r.answer ?? null, error: r.error ?? null,
    steps: (r.toolCalls ?? []).map((c) => `${c.tool} ${c.state}${c.reason ? ': ' + String(c.reason).slice(0, 120) : ''}`) });
  // A `waiting` answer means the posted turn was consumed and the step is still running, so the next call posts
  // /v1/drive/next and never re-posts that turn (which would be 409 DRIVE_NO_SUCH_TURN).
  const track = (b) => { if (b.kind === 'turn') drive.turn = b.turn; if (b.kind === 'waiting') drive.turn = null; if (b.kind === 'end') drive.ended = true; return b; };
  async function open() {
    if (drive) return drive;
    const r = await harness('POST', '/v1/drive/open', { prompt: task, cwd, ...(desktop === true ? { desktop: true } : {}) });
    if (r.status !== 200) throw new Error(r.status === 0 ? 'the harness is not running: run scarloop start' : 'the harness refused the driven run (' + r.status + '): ' + driveRefusal(r.body));
    drive = { driveId: r.body.driveId, turn: null, tools: r.body.tools ?? [], ended: false };
    track(r.body);
    return drive;
  }
  return async function handle(msg) {
    if (msg === null || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg?.id ?? null, -32600, 'invalid request');
    const { id, method, params } = msg;
    if (id === undefined) return null;
    if (method === 'initialize') {
      return reply(id, { protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'scarloop-drive', version },
        instructions: 'You are the model of one Scarloop coding run. Call tools as the model would; every call is decided by the '
          + 'workspace rules, read back and recorded. Start with goal__set. Call run_finish with your final answer: if the rules '
          + 'engine cannot prove your goal it sends you back with what is missing. Task: ' + task });
    }
    if (method === 'ping') return reply(id, {});
    try {
      if (method === 'tools/list') {
        const d = await open();
        for (const t of d.tools) names.set(toMcp(t.name), t.name);
        return reply(id, { tools: [
          ...d.tools.map((t) => ({ name: toMcp(t.name), description: t.description, inputSchema: t.parameters ?? { type: 'object' } })),
          { name: DRIVE_FINISH, description: 'Give the final answer of the run. The rules engine may send you back.', inputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } },
        ] });
      }
      if (method === 'tools/call') {
        const d = await open();
        if (d.ended) return reply(id, { isError: true, content: [{ type: 'text', text: 'The run has ended.' }] });
        const name = String(params?.name ?? '');
        const body = name === DRIVE_FINISH
          ? { driveId: d.driveId, turn: d.turn, text: String(params?.arguments?.answer ?? '') }
          : { driveId: d.driveId, turn: d.turn, calls: [{ name: names.get(name) ?? name, args: params?.arguments ?? {} }] };
        const r = d.turn === null ? await harness('POST', '/v1/drive/next', { driveId: d.driveId }) : await harness('POST', '/v1/drive/step', body);
        if (r.status !== 200) return reply(id, { isError: true, content: [{ type: 'text', text: 'refused by the harness (' + r.status + '): ' + driveRefusal(r.body) }] });
        const b = track(r.body);
        return reply(id, { content: [{ type: 'text', text: asText(b) }] });
      }
    } catch (e) {
      return fail(id, -32603, String(e?.message ?? e));
    }
    return fail(id, -32601, 'method not found: ' + method);
  };
}

/**
 * `scarloop mcp --drive "<task>" [--desktop]`: argv is the whole command line. --desktop is accepted as the LAST
 * argument only (length 3 or 4); anything else (a 5th word, the flag twice or first) is not this command. Returns
 * {task, desktop} or null.
 */
export function parseMcpDrive(argv) {
  if (argv[0] !== 'mcp' || argv[1] !== '--drive' || typeof argv[2] !== 'string' || argv[2] === '--desktop') return null;
  if (argv.length === 3) return { task: argv[2], desktop: false };
  if (argv.length === 4 && argv[3] === '--desktop') return { task: argv[2], desktop: true };
  return null;
}

/** A harness refusal in words: its `error` AND its `code` (2.2 step 1, R4-m2), control characters shown as spaces. */
export function driveRefusal(body) {
  const clean = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  const error = typeof body?.error === 'string' ? clean(body.error) : '';
  const code = typeof body?.code === 'string' ? clean(body.code) : '';
  if (!error && !code) return '(no reason given)';
  if (!code || error.startsWith(code)) return error;
  return (error ? error + ' ' : '') + '(' + code + ')';
}

export async function serveDriveMcp({ input, output, harness, version, task, cwd, desktop = false }) {
  const handle = createDriveMcp({ harness, version, task, cwd, desktop });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    let answer;
    if (Buffer.byteLength(line) > MAX_DRIVE_LINE_BYTES) answer = fail(null, -32600, 'message over ' + MAX_DRIVE_LINE_BYTES + ' bytes');
    else {
      let msg;
      try { msg = JSON.parse(line); } catch { msg = undefined; }
      answer = msg === undefined ? fail(null, -32700, 'parse error') : await handle(msg);
    }
    if (answer) output.write(JSON.stringify(answer) + '\n');
  }
}
