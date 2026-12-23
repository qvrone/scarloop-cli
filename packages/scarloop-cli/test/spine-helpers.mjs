// Shared fixtures for the spine tests (NOT a test file). Nothing here calls a model.
import './temp-root.mjs';

/** The same arithmetic as libs/agent-runtime/src/tracing/prompt-parts.ts (the harness passes the real one). */
export function measureLike(request) {
  const parts = { systemChars: 0, userChars: 0, assistantChars: 0, toolResultChars: 0, toolCallChars: 0, toolSchemaChars: 0, messages: request.messages.length, tools: request.tools?.length ?? 0 };
  for (const m of request.messages) {
    const n = typeof m.content === 'string' ? m.content.length : 0;
    if (m.role === 'system') parts.systemChars += n; else if (m.role === 'user') parts.userChars += n; else if (m.role === 'assistant') parts.assistantChars += n; else parts.toolResultChars += n;
    for (const c of m.toolCalls ?? []) parts.toolCallChars += JSON.stringify(c.args ?? {}).length;
  }
  for (const t of request.tools ?? []) parts.toolSchemaChars += JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length;
  return parts;
}

/** A ChatRequest: a system line, the user lines, optional later [role, text] messages, and tools by name. */
export function chatRequest({ system = 'SYSTEM PROMPT', user = [], more = [], tools = [] } = {}) {
  return {
    messages: [{ role: 'system', content: system }, ...user.map((u) => ({ role: 'user', content: u })), ...more.map(([role, content]) => ({ role, content }))],
    tools: tools.map((name) => ({ name, description: 'd-' + name, parameters: { type: 'object', properties: {} } })),
  };
}

// ---- the scripted scenario shared by the golden, the replay and the fault tests ----
import { ASK, CODE_GOAL, doorSetup, existsSync, mkdirSync, readFileSync } from './front-helpers.mjs';
import { readdirSync, statSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';

export const SCENARIO_PROMPT = 'read notes.txt and write its first line into out.txt';
/** Door reply, then three run steps: a read, a write, an answer. */
export const SCENARIO = {
  door: [CODE_GOAL],
  run: [
    { calls: [['file.read', { path: 'notes.txt' }]] },
    { calls: [['file.write', { path: 'out.txt', content: 'first line\n' }]] },
    { text: 'Done: out.txt holds the first line of notes.txt.' },
  ],
  files: { 'notes.txt': 'first line\nsecond line\n' },
};

/** Every file under `dir` as "relative path size" (sockets and the run folder excluded), sorted: the snapshot a before/after diff compares. */
export function snapshot(dir, { skip = [] } = {}) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const rel = relative(dir, p);
      if (skip.some((s) => rel === s || rel.startsWith(s + '/'))) continue;
      const s = statSync(p);
      if (s.isSocket()) continue;
      if (s.isDirectory()) { out.push(rel + '/'); walk(p); } else out.push(rel + ' ' + s.size);
    }
  };
  walk(dir);
  return out;
}

/** A scripted harness (door on) with the scenario's model; `deps` merged into the harness deps (deps.spine is the meter's seam). */
export async function scenarioSetup({ deps = {}, scenario = SCENARIO, ...rest } = {}) {
  return doorSetup({ frontDoor: 'on', ...scenario, ...rest, deps });
}
export { ASK, doorSetup, existsSync, mkdirSync, readFileSync, realpathSync };

// ---- what the scenario shows a person or leaves behind, normalised (the golden's own reading) ----
import assert from 'node:assert/strict';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const HEX64 = /\b[0-9a-f]{64}\b/g;
const HEX32 = /\b[0-9a-f]{32}\b/g; // the checkpoint folder is named by a hash of the temp project path
const EPOCH_MS = /\b1\d{12}\b/g;

/** The field list of the normalisation (O11): timestamps, uuids, 64-hex digests and signatures, temp paths, epoch clocks. Nothing else is touched. */
function normalise(value, paths) {
  if (typeof value === 'string') {
    let s = value;
    for (const [p, tag] of paths) s = s.split(p).join(tag);
    return s.replace(UUID, '<UUID>').replace(ISO, '<ISO>').replace(HEX64, '<HEX64>').replace(HEX32, '<HEX32>').replace(EPOCH_MS, '<CLOCK>');
  }
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1e12 && value < 1e13 ? '<CLOCK>' : value;
  if (Array.isArray(value)) return value.map((v) => normalise(v, paths));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v, paths)]));
  return value;
}
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const plain = (v) => JSON.parse(JSON.stringify(sortKeys(v)));

/** Everything the scenario shows a person or leaves behind, normalised. Exported for the flag-on rows. */
export async function observe(c, prompt = SCENARIO_PROMPT) {
  const out = await c.stream(prompt, { task: prompt });
  assert.equal(out.status, 200, JSON.stringify(out.body).slice(0, 300));
  const paths = [];
  for (const [p, tag] of [[c.project, '<PROJECT>'], [c.home, '<HOME>'], [c.userHome, '<USERHOME>']]) {
    paths.push([p, tag]);
    try { const r = realpathSync(p); if (r !== p) paths.push([r, tag]); } catch { /* gone */ }
  }
  paths.sort((a, b) => b[0].length - a[0].length);
  const requests = c.model.calls.map((x) => ({ kind: x.kind, messages: x.request.messages, tools: (x.request.tools ?? []).map((t) => t.name), keys: Object.keys(x.request).filter((k) => k !== 'signal').sort(), maxTokens: x.request.maxTokens ?? null }));
  const b = out.body;
  const body = { state: b.state, answer: b.answer, endReason: b.endReason, instructions: b.instructions, toolCalls: (b.toolCalls ?? []).map((t) => ({ tool: t.tool, state: t.state, ruleId: t.ruleId, ruleVersion: t.ruleVersion })), front: b.front?.verdict ?? null, keys: Object.keys(b).sort() };
  const audit = c.audit().map((l) => ({ tool: l.tool, state: l.state, ruleId: l.ruleId, ruleVersion: l.ruleVersion, decision: l.decision, keys: Object.keys(l).sort() }));
  const events = out.events.map((e) => ({ type: e.type, name: e.name ?? null, keys: Object.keys(e).sort() }));
  return plain(normalise({ requests, body, audit, events, homeFiles: snapshot(c.home, { skip: ['run'] }).map((l) => l.replace(/ \d+$/, '')), projectFiles: snapshot(c.project) }, paths));
}


/** The scenario with a goal the harness proves from what it observed (a changed file), so a run that really finishes would LEARN from it. */
export const GOAL_SCENARIO = {
  ...SCENARIO,
  run: [
    { calls: [['goal.set', { program: 'done :- changed("out.txt").' }]] },
    SCENARIO.run[0], SCENARIO.run[1], SCENARIO.run[2],
  ],
};
