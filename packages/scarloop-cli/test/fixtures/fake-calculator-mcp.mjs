#!/usr/bin/env node
// test double for `agent-desktop mcp` (1.2.0, envelope 2.6) with a CALCULATOR behind it: it keeps the display and the
// pending operator, so a press changes what the next snapshot shows the way the app would. Same wire as
// libs/agent-runtime/src/computer-use/adapters/fixtures/fake-agent-desktop-mcp.mjs (initialize, tools/call,
// envelopes).
//   AGENT_DESKTOP_FAKE_LOG   every call received is appended as one JSON line (the independent count of what reached "agent-desktop")
//   AGENT_DESKTOP_FAKE_DEAD  comma list of buttons the app ignores (the click is delivered and nothing changes)
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logPath = process.env.AGENT_DESKTOP_FAKE_LOG;
const dead = (process.env.AGENT_DESKTOP_FAKE_DEAD ?? '').split(',').filter(Boolean);
// -addendum-1 A1b: AGENT_DESKTOP_FAKE_SHAPE=real lays the display out as the real Calculator does: window > group >
// scrollarea "Last Expression" / "Edit field" > statictext. AGENT_DESKTOP_FAKE_SURPRISE=<key> makes that key also open
// a sheet (a surprise of kind (a)).
const realShape = process.env.AGENT_DESKTOP_FAKE_SHAPE === 'real';
const surpriseKey = process.env.AGENT_DESKTOP_FAKE_SURPRISE ?? '';
let sheet = false;
const KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'Add', 'Subtract', 'Multiply', 'Divide', 'Equals', 'Clear'];
const ARGS = {
  desktop_snapshot: ['app', 'compact', 'force_electron_a11y', 'include_bounds', 'interactive_only', 'max_depth', 'root', 'skeleton', 'surface', 'timeout_ms', 'window_id'],
  desktop_click: ['ref_id', 'timeout_ms'], desktop_set_value: ['ref_id', 'timeout_ms', 'value'], desktop_select: ['ref_id', 'timeout_ms', 'value'],
  desktop_check: ['ref_id', 'timeout_ms'], desktop_uncheck: ['ref_id', 'timeout_ms'], desktop_version: [], desktop_permissions: ['guide', 'request'], desktop_close_app: ['app', 'force'],
};
let display = '0'; let acc = null; let op = null; let fresh = true;
let snapshotCount = 0; let currentSnapshot = null;

const press = (name) => {
  if (dead.includes(name)) return;
  if (name === surpriseKey) sheet = true;
  if (/^\d$/.test(name)) { display = fresh ? name : display + name; fresh = false; return; }
  if (name === 'Clear') { display = '0'; acc = null; op = null; fresh = true; return; }
  const cur = Number(display);
  if (op !== null && acc !== null && !fresh) { acc = op === 'Add' ? acc + cur : op === 'Subtract' ? acc - cur : op === 'Multiply' ? acc * cur : acc / cur; display = String(acc); } else acc = cur;
  op = name === 'Equals' ? null : name;
  fresh = true;
};
const keys = () => KEYS.map((name, i) => ({ ref_id: `@${currentSnapshot}:e${i + 1}`, role: 'button', name, states: ['enabled', ...(op === name ? ['selected'] : [])] }));
const tree = () => (realShape ? {
  role: 'window', name: 'Calculator', children: [{ role: 'group', children: [
    { role: 'scrollarea', name: 'Last Expression', children: [{ role: 'statictext', name: op ?? '', value: op ?? '' }] },
    { role: 'scrollarea', name: 'Edit field', children: [{ ref_id: `@${currentSnapshot}:e0`, role: 'statictext', name: display, value: display }] },
    ...keys(),
    ...(sheet ? [{ role: 'sheet', name: 'Something happened', children: [] }] : []),
  ] }],
} : {
  role: 'window', name: 'Calculator', children: [
    { ref_id: `@${currentSnapshot}:e0`, role: 'statictext', name: 'Display', value: display, states: ['enabled'] },
    ...keys(),
  ],
});

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const meta = { 'io.modelcontextprotocol/serverInfo': { name: 'agent-desktop', version: '1.2.0' } };
const envelopeResult = (id, command, body) => {
  const env = { command, ...body, ok: !body.error, version: '2.6' };
  send({ id, jsonrpc: '2.0', result: { _meta: meta, content: [{ type: 'text', text: JSON.stringify(env) }], isError: !!body.error, resultType: 'complete', structuredContent: env } });
};

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ method: msg.method, params: msg.params ?? null })}\n`);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') return send({ id: msg.id, jsonrpc: '2.0', result: { _meta: meta, capabilities: { tools: {} }, instructions: 'fake calculator' } });
  if (msg.method !== 'tools/call') return send({ id: msg.id, jsonrpc: '2.0', error: { code: -32601, message: `Unknown method: ${msg.method}` } });
  const { name, arguments: args = {} } = msg.params;
  const known = ARGS[name];
  if (!known) return send({ id: msg.id, jsonrpc: '2.0', error: { code: -32602, message: `Unknown tool: ${name}` } });
  const command = name.replace(/^desktop_/, '').replace(/_/g, '-');
  if (name === 'desktop_version') return envelopeResult(msg.id, command, { data: { os: 'macos', target: 'aarch64', version: '1.2.0' } });
  if (name === 'desktop_permissions') return envelopeResult(msg.id, command, { data: { accessibility: { state: 'granted' }, automation: { state: 'unknown' }, screen_recording: { state: 'denied' } } });
  if (name === 'desktop_snapshot') {
    snapshotCount += 1;
    currentSnapshot = `s${String(snapshotCount).padStart(7, '0')}`;
    return envelopeResult(msg.id, command, { data: { app: 'Calculator', window: { id: 'w-1', title: 'Calculator' }, ref_count: KEYS.length + 1, complete: true, snapshot_id: currentSnapshot, tree: tree() } });
  }
  // A ref action. Refs from another snapshot are stale, exactly as the real binary refuses them.
  if (typeof args.ref_id !== 'string' || !currentSnapshot || !args.ref_id.startsWith(`@${currentSnapshot}:`)) {
    return envelopeResult(msg.id, command, { error: { code: 'STALE_REF', message: 'ref does not belong to the latest snapshot', disposition: { delivery: 'not_delivered', retry: 'safe' } } });
  }
  const at = Number(args.ref_id.split(':e')[1]);
  if (name === 'desktop_click' && KEYS[at - 1]) press(KEYS[at - 1]);
  return envelopeResult(msg.id, command, { data: { disposition: { delivery: 'delivered_verified', retry: 'unsafe' } } });
});
