#!/usr/bin/env node
// Test double for `agent-desktop mcp` (1.2.0, envelope 2.6), for the CU-AD
// adapter specs. Speaks newline-delimited JSON-RPC on stdio exactly as the real
// binary did when recorded (agent-desktop-1.2.0-contract.json): initialize ->
// serverInfo under result._meta, tools/call -> result.structuredContent holding
// the envelope { version, ok, command, data | error }. Unknown arguments get the
// real binary's plain-text rejection.
//
// Scripted by a JSON scenario file (AGENT_DESKTOP_FAKE_SCENARIO); every call it
// receives is appended to AGENT_DESKTOP_FAKE_LOG as one JSON line, so a spec
// can count what actually reached "agent-desktop" independently of the client.
//
// scenario = {
//   serverVersion?, binaryVersion?, envelopeVersion?   (default 1.2.0 / 1.2.0 / 2.6)
//   snapshots?: [ data | { error } ]   served in order, the last repeats.
//                                       "@S" inside a ref_id becomes the snapshot id.
//   actions?: { <tool>: [ { data } | { error } ] }  served in order, last repeats.
//   accessibility?: "granted" | "denied"
//   action step { hang: true } never replies; { partialThenHang: true } writes half a line, then hangs; { exit: true } kills the server mid-call;
//   snapshot step { data, hugeName: N } replies with an N-char name (oversized line).
// }
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = JSON.parse(readFileSync(process.env.AGENT_DESKTOP_FAKE_SCENARIO, 'utf8'));
const logPath = process.env.AGENT_DESKTOP_FAKE_LOG;
const serverVersion = scenario.serverVersion ?? '1.2.0';
const binaryVersion = scenario.binaryVersion ?? '1.2.0';
const envelopeVersion = scenario.envelopeVersion ?? '2.6';
const ARGS = {
  desktop_snapshot: ['app', 'compact', 'force_electron_a11y', 'include_bounds', 'interactive_only', 'max_depth', 'root', 'skeleton', 'surface', 'timeout_ms', 'window_id'],
  desktop_click: ['ref_id', 'timeout_ms'],
  desktop_set_value: ['ref_id', 'timeout_ms', 'value'],
  desktop_select: ['ref_id', 'timeout_ms', 'value'],
  desktop_check: ['ref_id', 'timeout_ms'],
  desktop_uncheck: ['ref_id', 'timeout_ms'],
  desktop_version: [],
  desktop_permissions: ['guide', 'request'],
  desktop_close_app: ['app', 'force'],
};
let snapshotCount = 0;
let currentSnapshot = null;
const actionCount = {};

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const meta = { 'io.modelcontextprotocol/serverInfo': { name: 'agent-desktop', version: serverVersion } };
const envelopeResult = (id, command, body) => {
  const env = { command, ...body, ok: !body.error, version: envelopeVersion };
  send({ id, jsonrpc: '2.0', result: { _meta: meta, content: [{ type: 'text', text: JSON.stringify(env) }], isError: !!body.error, resultType: 'complete', structuredContent: env } });
};
const nth = (list, i) => list[Math.min(i, list.length - 1)];
const swapRefs = (node, sid) => {
  if (!node || typeof node !== 'object') return node;
  const out = { ...node };
  if (typeof out.ref_id === 'string') out.ref_id = out.ref_id.replace('@S', `@${sid}`);
  if (Array.isArray(out.children)) out.children = out.children.map((c) => swapRefs(c, sid));
  return out;
};

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ method: msg.method, params: msg.params ?? null })}\n`);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({ id: msg.id, jsonrpc: '2.0', result: { _meta: meta, capabilities: { tools: {} }, instructions: 'fake agent-desktop' } });
    return;
  }
  if (msg.method !== 'tools/call') {
    send({ id: msg.id, jsonrpc: '2.0', error: { code: -32601, message: `Unknown method: ${msg.method}` } });
    return;
  }
  const { name, arguments: args = {} } = msg.params;
  const known = ARGS[name];
  if (!known) {
    send({ id: msg.id, jsonrpc: '2.0', error: { code: -32602, message: `Unknown tool: ${name}` } });
    return;
  }
  const bad = Object.keys(args).find((k) => !known.includes(k));
  if (bad) {
    send({ id: msg.id, jsonrpc: '2.0', result: { _meta: meta, content: [{ type: 'text', text: `Unknown argument '${bad}' for ${name}. Known arguments: ${known.join(', ')}` }], isError: true, resultType: 'complete' } });
    return;
  }
  const command = name.replace(/^desktop_/, '').replace(/_/g, '-');
  if (name === 'desktop_version') return envelopeResult(msg.id, command, { data: { os: 'macos', target: 'aarch64', version: binaryVersion } });
  if (name === 'desktop_permissions') {
    return envelopeResult(msg.id, command, { data: { accessibility: { state: scenario.accessibility ?? 'denied' }, automation: { state: 'unknown' }, screen_recording: { state: 'denied' } } });
  }
  if (name === 'desktop_snapshot') {
    const step = nth(scenario.snapshots ?? [{ error: { code: 'PERM_DENIED', message: 'Accessibility permission not granted', disposition: { delivery: 'not_delivered', retry: 'safe' } } }], snapshotCount);
    snapshotCount += 1;
    if (step.error) return envelopeResult(msg.id, command, { error: step.error });
    currentSnapshot = `s${String(snapshotCount).padStart(7, '0')}`;
    if (step.hugeName) return envelopeResult(msg.id, command, { data: { ...step.data, snapshot_id: currentSnapshot, tree: { role: 'window', name: 'x'.repeat(step.hugeName) } } });
    return envelopeResult(msg.id, command, { data: { ...step.data, snapshot_id: currentSnapshot, tree: swapRefs(step.data.tree, currentSnapshot) } });
  }
  // A ref action. Refs from another snapshot are stale, exactly as the real binary refuses them.
  if (typeof args.ref_id !== 'string' || !currentSnapshot || !args.ref_id.startsWith(`@${currentSnapshot}:`)) {
    return envelopeResult(msg.id, command, { error: { code: 'STALE_REF', message: 'ref does not belong to the latest snapshot', disposition: { delivery: 'not_delivered', retry: 'safe' } } });
  }
  const scripted = scenario.actions?.[name] ?? [{ data: { disposition: { delivery: 'delivered_verified', retry: 'unsafe' } } }];
  const i = actionCount[name] ?? 0;
  actionCount[name] = i + 1;
  const step = nth(scripted, i);
  if (step.hang) return; // never answers: the client's timeout fires
  if (step.partialThenHang) { process.stdout.write('{"id":' + msg.id + ',"jsonrpc":"2.0","result":{"structuredCont'); return; } // cut off mid-line
  if (step.exit) process.exit(1); // dies mid-call, after the request arrived
  return envelopeResult(msg.id, command, step.error ? { error: step.error } : { data: step.data });
});
