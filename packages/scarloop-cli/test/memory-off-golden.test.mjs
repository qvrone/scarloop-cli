// The GOLDEN of what the CLI sends today, recorded BEFORE any memory code exists, so that later `memory-pick off` is
// proven equal to today and not to "new code, switched off". Three requests through the real harness with the scripted
// model (no model, no network). For each one it records (a) the door model request and (b) the FIRST model request of
// the run after the door. SCARLOOP_WRITE_MEMORY_GOLDEN=1 writes test/fixtures/memory-off-golden.json; otherwise the
// recording must equal it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ASK, CODE_GOAL, CODE_TASK, TALK_GOAL, doorSetup, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from './front-helpers.mjs';
import { promptWithContext } from '../src/repl.mjs';

const GOLDEN = new URL('./fixtures/memory-off-golden.json', import.meta.url);
const MISSING = 'missing golden: run once with SCARLOOP_WRITE_MEMORY_GOLDEN=1 on the commit before the memory code';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const RUN_ID = /\brun[-_][A-Za-z0-9]{6,}\b/g;
const EPOCH_MS = /\b1\d{12}\b/g;

// Replaces what differs between runs (temp folders, uuids, ISO times, run ids, epoch-ms clock values); all else kept as is.
function normalise(value, paths) {
  if (typeof value === 'string') {
    let s = value;
    for (const [p, tag] of paths) s = s.split(p).join(tag);
    return s.replace(UUID, '<UUID>').replace(ISO, '<ISO>').replace(RUN_ID, '<RUNID>').replace(EPOCH_MS, '<CLOCK>');
  }
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1e12 && value < 1e13 ? '<CLOCK>' : value;
  if (Array.isArray(value)) return value.map((v) => normalise(v, paths));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v, paths)]));
  return value;
}

/** Object keys sorted at every level (the fixture is written with sorted keys); a JSON round trip drops undefined. */
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
const plain = (v) => JSON.parse(JSON.stringify(sortKeys(v)));

/** The door request: its messages, toolChoice, maxTokens, temperature (and the sorted key list, so a new field shows). */
const doorPart = (req) => ({
  keys: Object.keys(req).filter((k) => k !== 'signal').sort(),
  messages: req.messages ?? null,
  toolChoice: req.toolChoice ?? null,
  maxTokens: req.maxTokens ?? null,
  temperature: req.temperature ?? null,
});
/** The first run request: its messages and the names of the tools offered, sorted (and the sorted key list). */
const runPart = (req) => ({
  keys: Object.keys(req).filter((k) => k !== 'signal').sort(),
  messages: req.messages ?? null,
  tools: (req.tools ?? []).map((x) => x.name).sort(),
});

test('T12 N11: memory-pick off — today\'s door request and first run request for a question, a code task and a session follow-up equal the committed golden', async (t) => {
  // The memory switch, set OFF both ways. Nothing reads either today, so this is today's behaviour; later the memory code will.
  const prevEnv = process.env.SCARLOOP_MEMORY_PICK;
  process.env.SCARLOOP_MEMORY_PICK = 'off';
  const c = await doorSetup({ door: [TALK_GOAL, CODE_GOAL, TALK_GOAL], deps: { memoryPick: 'off' } });
  t.after(async () => {
    await c.stop();
    if (prevEnv === undefined) delete process.env.SCARLOOP_MEMORY_PICK; else process.env.SCARLOOP_MEMORY_PICK = prevEnv;
  });
  const paths = [];
  for (const [p, tag] of [[c.project, '<PROJECT>'], [c.home, '<HOME>'], [c.userHome, '<USERHOME>']]) {
    paths.push([p, tag]);
    try { const r = realpathSync(p); if (r !== p) paths.push([r, tag]); } catch { /* the folder is gone: nothing to add */ }
  }
  paths.sort((a, b) => b[0].length - a[0].length); // the longest path first, so <PROJECT> wins over <USERHOME>

  const sessionId = '12345678-1234-4234-8234-123456789abc';
  const followTask = 'and what is three plus four then'; // 7 words: a follow-up of 6 or more words is scored by the door
  const requests = [
    { name: '1-ask', prompt: ASK, extra: { task: ASK, sessionId } },
    { name: '2-code-task', prompt: CODE_TASK, extra: { task: CODE_TASK } },
    // The REPL's own prompt builder, so the "Earlier in this session I asked:" text is exactly what the REPL sends.
    { name: '3-ask-followup-in-session', prompt: promptWithContext([ASK], followTask), extra: { task: followTask, sessionId } },
  ];
  assert.ok(requests[2].prompt.startsWith('Earlier in this session I asked:'), 'the follow-up prompt carries the session context: ' + requests[2].prompt);

  const recorded = {};
  for (const r of requests) {
    const d0 = c.model.doors().length;
    const r0 = c.model.runs().length;
    const out = await c.stream(r.prompt, r.extra);
    assert.equal(out.status, 200, r.name + ': ' + JSON.stringify(out.body).slice(0, 300));
    assert.equal(out.body.front?.verdict, 'plan', r.name + ': the door ran and let the run start: ' + JSON.stringify(out.body.front));
    const door = c.model.doors()[d0];
    const run = c.model.runs()[r0];
    assert.ok(door, r.name + ': the door made a model call');
    assert.ok(run, r.name + ': the run made a model call after the door');
    recorded[r.name] = plain(normalise({ door: doorPart(door.request), run: runPart(run.request) }, paths));
  }
  assert.ok(JSON.stringify(recorded['3-ask-followup-in-session'].run.messages).includes('Earlier in this session I asked:'),
    'the follow-up run request carries the REPL session context (the path this request exists to cover)');
  assert.equal(c.model.doorsLeft(), 0, 'every scripted door reply was used');

  if (process.env.SCARLOOP_WRITE_MEMORY_GOLDEN === '1') {
    mkdirSync(new URL('./fixtures/', import.meta.url), { recursive: true });
    writeFileSync(GOLDEN, JSON.stringify(sortKeys(recorded), null, 2) + '\n');
    process.stdout.write('# wrote ' + GOLDEN.pathname + '\n');
    return;
  }
  assert.ok(existsSync(GOLDEN), MISSING);
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  assert.deepEqual(Object.keys(recorded).sort(), Object.keys(golden).sort(), 'the golden holds the same requests');
  for (const name of Object.keys(golden)) {
    assert.deepEqual(recorded[name].door, golden[name].door, `${name}: the DOOR request differs from today's golden`);
    assert.deepEqual(recorded[name].run, golden[name].run, `${name}: the first RUN request differs from today's golden`);
  }
});
