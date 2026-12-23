// Tests for src/agent-route.mjs: model choice for one person,, 3.10.1 (c) "Size to agent and model", "The person's own
// list" and (d) "Never Scarloop's own model". Test ids: t.router.model_pick, t.router.own_subscription_only,
// t.router.never_scarloop. Hermetic: scripted probe lists, a scripted harnessRequest, no process, no network, no model.
// Fake people: priya and arun. Fake folders only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACP_AGENTS, ACP_MODEL_ID } from '../src/acp-client.mjs';
import {
  OWN_MODEL_DENY,
  isOwnModel,
  DEFAULT_AGENT_LIST,
  DEFAULT_LIST_NOTE,
  loadAgentList,
  MODEL_TABLE_FILE,
  loadModelTable,
  validateModelTable,
  matchChoice,
  choiceLabel,
  probeFamily,
  refusalKind,
  ownModelRefusedText,
  checkConfirmed,
  runArgsOf,
  chooseModel,
} from '../src/agent-route.mjs';

const KNOWLEDGE_DIR = fileURLToPath(new URL('../knowledge/router/', import.meta.url));
const ROUTE_FILE = fileURLToPath(new URL('../src/agent-route.mjs', import.meta.url));
const SIZE_FILE = fileURLToPath(new URL('../src/agent-size.mjs', import.meta.url));
const SIZES = Object.freeze(['small', 'medium', 'large']);

// Every time below carries a zone, so the tests pass under any TZ.
const AT = '2026-11-24T04:32:00.000Z';
const NOW_ISO = '2026-11-24T05:00:00.000Z';
const NOW = () => new Date(NOW_ISO);
const FUTURE = '2026-11-24T14:00:00.000Z';
const PAST = '2026-11-24T04:00:00.000Z';

const CLAUDE_ALL = Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
const AGY_ALL = Object.freeze([...ACP_AGENTS.antigravity.models]);

function probesOf(map) {
  return Object.fromEntries(Object.entries(map).map(([family, offered]) => [family, { offered: [...offered], at: AT }]));
}
const FULL = probesOf({ claude: CLAUDE_ALL, antigravity: AGY_ALL });

const TABLE = loadModelTable();

function pick(over = {}) {
  return chooseModel({
    size: 'small',
    assignee: 'priya',
    list: DEFAULT_AGENT_LIST,
    table: TABLE,
    probes: FULL,
    limited: {},
    notInstalled: [],
    refused: [],
    now: NOW,
    ...over,
  });
}

function listOf(families, orderAll) {
  const order = orderAll ?? families;
  return { v: 1, families: [...families], order: { small: [...order], medium: [...order], large: [...order] } };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'r1br-'));
}

function realTableJson() {
  return JSON.parse(readFileSync(join(KNOWLEDGE_DIR, MODEL_TABLE_FILE), 'utf8'));
}

function tableWith(rowsFn) {
  const real = realTableJson();
  return { ...real, rows: rowsFn(real.rows) };
}

function throwsWith(fn, text) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, 'an Error is thrown');
    assert.ok(err.message.includes(text), `message "${err.message}" names "${text}"`);
    return true;
  });
}

// ---------------------------------------------------------------- t.router.model_pick

test('t.router.model_pick: the real model-table.v1 loads with its six rows', () => {
  assert.deepEqual(TABLE.rows.map((r) => r.id), ['m.s.claude', 'm.s.agy', 'm.m.claude', 'm.m.agy', 'm.l.claude', 'm.l.agy']);
  assert.equal(TABLE.version, 'model-table.v1');
  assert.ok(Object.isFrozen(TABLE.rows));
  const fromDir = loadModelTable(KNOWLEDGE_DIR);
  assert.deepEqual(fromDir, TABLE);
});

test('t.router.model_pick: the first offered choice in the person\'s order is used, at every size', () => {
  const small = pick({ size: 'small' });
  assert.deepEqual(small.choice, { family: 'antigravity', model: 'gemini-4-argon-low', row: 'm.s.agy', size: 'small' });
  assert.equal(small.stop, null);
  assert.equal(small.sizeUp, false);
  assert.equal(small.size, 'small');
  assert.equal(small.whyLines.at(-1),
    `model: antigravity gemini-4-argon-low  why: row m.s.agy (for priya; priya's order for small: antigravity, claude; probe ${AT})`);

  const medium = pick({ size: 'medium' });
  assert.deepEqual(medium.choice, { family: 'claude', model: 'claude-sonnet-5-5', row: 'm.m.claude', size: 'medium' });
  assert.equal(medium.whyLines.at(-1),
    `model: claude claude-sonnet-5-5  why: row m.m.claude (for priya; priya's order for medium: claude, antigravity; probe ${AT})`);

  const large = pick({ size: 'large' });
  assert.deepEqual(large.choice, { family: 'claude', model: 'claude-opus-5-5', row: 'm.l.claude', size: 'large' });
  assert.equal(large.sizeUp, false);
});

test('t.router.model_pick: an id not offered moves to the next choice with a why', () => {
  const twoChoice = tableWith((rows) => rows.map((r) => (r.id === 'm.s.claude'
    ? { ...r, choices: [{ id: 'claude-haiku-9-9' }, { class: 'haiku' }] } : r)));
  validateModelTable(twoChoice, { families: DEFAULT_AGENT_LIST.families });
  const r = pick({ table: twoChoice, list: listOf(['claude']) });
  assert.deepEqual(r.choice, { family: 'claude', model: 'claude-haiku-5-5', row: 'm.s.claude', size: 'small' });
  assert.ok(r.whyLines.includes('claude does not offer claude-haiku-9-9; next choice'), r.whyLines.join('\n'));
  assert.equal(choiceLabel({ id: 'claude-haiku-9-9' }), 'claude-haiku-9-9');
  assert.equal(choiceLabel({ class: 'haiku' }), 'class haiku');
});

test('t.router.model_pick: a model the agent does not confirm is not_offered, not a start; next choice', () => {
  const notOffered = { kind: 'not_offered', start: false, failure: false, limit: false, reprobe: true };
  const e1 = Object.assign(new Error('not confirmed'), { code: -32000, acpCode: 'MODEL_NOT_CONFIRMED' });
  const e2 = Object.assign(new Error('not offered'), { code: -32000, acpCode: 'MODEL_NOT_OFFERED', offered: ['gemini-4-argon-high'] });
  assert.deepEqual(refusalKind(e1), notOffered);
  assert.deepEqual(refusalKind(e2), notOffered);
  // Only acpCode is read; the numeric JSON-RPC code alone says nothing.
  assert.equal(refusalKind(Object.assign(new Error('x'), { code: -32000 })).kind, null);
  assert.equal(refusalKind(Object.assign(new Error('x'), { code: 'MODEL_NOT_CONFIRMED' })).kind, null);

  const r = pick({ size: 'small', refused: [{ family: 'antigravity', model: 'gemini-4-argon-low' }] });
  assert.deepEqual(r.choice, { family: 'claude', model: 'claude-haiku-5-5', row: 'm.s.claude', size: 'small' });
  assert.equal(r.sizeUp, false);
  assert.ok(r.whyLines.includes('antigravity does not offer gemini-4-argon-low; next choice'), r.whyLines.join('\n'));
});

test('t.router.model_pick: NOT_INSTALLED skips that family and tries the next at the same size', () => {
  const e = Object.assign(new Error('no agy'), { acpCode: 'NOT_INSTALLED' });
  assert.deepEqual(refusalKind(e), { kind: 'not_installed', start: false, failure: false, limit: false, reprobe: false });
  const r = pick({ size: 'small', notInstalled: ['antigravity'] });
  assert.deepEqual(r.choice, { family: 'claude', model: 'claude-haiku-5-5', row: 'm.s.claude', size: 'small' });
  assert.ok(r.whyLines.includes('antigravity skipped: not installed'), r.whyLines.join('\n'));
});

test('t.router.model_pick: (a) a family not in families is never used, even when it alone offers a model', () => {
  // A hand-made list (not through the loader) whose order names a family the person did not connect.
  const list = listOf(['claude'], ['antigravity', 'claude']);
  const probes = probesOf({ claude: ['claude-other-1'], antigravity: AGY_ALL });
  for (const size of SIZES) {
    const r = pick({ size, list, probes });
    assert.equal(r.choice, null, `${size}: no choice`);
    assert.equal(r.stop?.kind, 'nothing_offered', `${size}: ${r.whyLines.join(' | ')}`);
    assert.ok(r.whyLines.includes("antigravity skipped: not in priya's list"), r.whyLines.join('\n'));
  }
});

test('t.router.model_pick: a family on the list with no model-table.v1 row (codex) is skipped with a why', () => {
  const list = listOf(['codex', 'claude']);
  const probes = probesOf({ codex: ['gpt-5-codex'], claude: CLAUDE_ALL });
  for (const size of SIZES) {
    const r = pick({ size, list, probes });
    assert.equal(r.choice?.family, 'claude', size);
    assert.equal(r.choice?.size, size);
    assert.ok(r.whyLines.includes('no row for codex in model-table.v1'), r.whyLines.join('\n'));
  }
  // The lint covers only the default families: a table with no codex row still loads.
  validateModelTable(realTableJson(), { families: DEFAULT_AGENT_LIST.families });
});

test('t.router.model_pick: a family whose live list is empty is skipped at every size and the route says so', () => {
  const loud = 'claude offers no model list: skipped at every size; see scarloop agents probe claude';
  const probes = probesOf({ claude: [], antigravity: AGY_ALL });
  for (const size of SIZES) {
    const r = pick({ size, probes });
    assert.equal(r.choice?.family, 'antigravity', size);
    assert.equal(r.choice?.size, size);
    assert.equal(r.whyLines[0], loud, `${size}: the loud line comes first`);
    assert.equal(r.whyLines.filter((l) => l === loud).length, 1, 'said once');
  }
  const noProbe = pick({ size: 'medium', probes: probesOf({ antigravity: AGY_ALL }) });
  assert.equal(noProbe.choice?.family, 'antigravity');
  assert.ok(noProbe.whyLines.includes('claude skipped: no probe yet; see scarloop agents probe claude'), noProbe.whyLines.join('\n'));
});

test('t.router.model_pick: (b) a size with no offered model moves UP, never down', () => {
  const probes = probesOf({ claude: ['claude-haiku-5-5', 'claude-opus-5-5'], antigravity: ['gemini-4-argon-low'] });
  const r = pick({ size: 'medium', probes });
  assert.deepEqual(r.choice, { family: 'claude', model: 'claude-opus-5-5', row: 'm.l.claude', size: 'large' });
  assert.equal(r.size, 'large');
  assert.equal(r.sizeUp, true);
  assert.ok(r.whyLines.includes('size up: nothing offered at medium; trying large'), r.whyLines.join('\n'));
});

test('t.router.model_pick: at large with nothing offered the router stops and says so', () => {
  const probes = probesOf({ claude: ['claude-haiku-5-5'], antigravity: ['gemini-4-argon-low'] });
  const r = pick({ size: 'large', probes });
  assert.equal(r.choice, null);
  assert.equal(r.stop?.kind, 'nothing_offered');
  assert.equal(r.stop.text, 'stopped: no agent you connected offers a model at large. See scarloop agents probe <family>.');
  assert.ok(r.whyLines.includes(r.stop.text));
});

test('t.router.model_pick: a class word matches only a whole part between dashes or dots', () => {
  assert.equal(matchChoice({ class: 'haiku' }, ['claude-haikus-1', 'claude-haiku-5-5']), 'claude-haiku-5-5');
  assert.equal(matchChoice({ class: 'haiku' }, ['claude-haikus-1']), null);
  assert.equal(matchChoice({ class: 'haiku' }, ['haikus', 'haiku']), 'haiku');
  assert.equal(matchChoice({ class: 'haiku' }, ['claude.haiku.5']), 'claude.haiku.5');
  assert.equal(matchChoice({ class: 'haiku' }, ['claudehaiku-5']), null);
  assert.equal(matchChoice({ class: 'sonnet' }, ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-sonnet-4-1']), 'claude-sonnet-5-5');
  assert.equal(matchChoice({ class: 'haiku' }, []), null);
  assert.equal(matchChoice({ id: 'gemini-4-argon-low' }, AGY_ALL), 'gemini-4-argon-low');
  assert.equal(matchChoice({ id: 'gemini-4-argon' }, AGY_ALL), null);
  // A class word in the picker: haikus alone offers nothing at small.
  const r = pick({ size: 'small', list: listOf(['claude']), probes: probesOf({ claude: ['claude-haikus-1', 'claude-sonnet-5-5'] }) });
  assert.equal(r.choice?.row, 'm.m.claude');
  assert.equal(r.sizeUp, true);
});

test('t.router.model_pick: (c) the loader refuses a table with no row for (medium, antigravity)', () => {
  const dir = tempDir();
  const broken = tableWith((rows) => rows.filter((r) => r.id !== 'm.m.agy'));
  writeFileSync(join(dir, MODEL_TABLE_FILE), JSON.stringify(broken, null, 2) + '\n');
  throwsWith(() => loadModelTable(dir), 'no row for (medium, antigravity)');
});

test('t.router.model_pick: (c) the loader refuses a table missing any (size, default family)', () => {
  for (const row of realTableJson().rows) {
    const broken = tableWith((rows) => rows.filter((r) => r.id !== row.id));
    throwsWith(() => validateModelTable(broken, { families: DEFAULT_AGENT_LIST.families }),
      `no row for (${row.size}, ${row.family})`);
  }
  const dup = tableWith((rows) => [...rows, { id: 'm.m.agy2', size: 'medium', family: 'antigravity', choices: [{ id: 'claude-sonnet-5-5-low' }] }]);
  assert.throws(() => validateModelTable(dup, { families: DEFAULT_AGENT_LIST.families }), Error);
});

test('t.router.model_pick: (c) a claude limit at medium switches to antigravity at medium', () => {
  const r = pick({ size: 'medium', limited: { claude: FUTURE } });
  assert.deepEqual(r.choice, { family: 'antigravity', model: 'claude-sonnet-5-5-medium', row: 'm.m.agy', size: 'medium' });
  assert.equal(r.sizeUp, false);
  assert.ok(r.whyLines.includes(`claude skipped: limited until ${FUTURE}`), r.whyLines.join('\n'));
});

test('t.router.model_pick: (d) the only family with an id limited is all limited, never one size up', () => {
  const r = pick({ size: 'medium', list: listOf(['claude']), limited: { claude: FUTURE } });
  assert.equal(r.choice, null);
  assert.equal(r.stop?.kind, 'all_limited', r.whyLines.join(' | '));
  assert.equal(r.stop.text, 'stopped: every agent you connected is at its limit. Nothing was marked.');
  assert.equal(r.size, 'medium');
  assert.equal(r.sizeUp, false);
  // A limit that has passed is no limit.
  const later = pick({ size: 'medium', list: listOf(['claude']), limited: { claude: PAST } });
  assert.equal(later.choice?.model, 'claude-sonnet-5-5');
  // A limited family with NO id at this size does not block the size step.
  const probes = probesOf({ claude: ['claude-haiku-5-5'], antigravity: ['claude-opus-5-5-high'] });
  const up = pick({ size: 'medium', probes, limited: { claude: FUTURE } });
  assert.deepEqual(up.choice, { family: 'antigravity', model: 'claude-opus-5-5-high', row: 'm.l.agy', size: 'large' });
  assert.equal(up.sizeUp, true);
});

test('t.router.model_pick: the probe asks the harness POST /v1/acp-models through the injected harnessRequest', async () => {
  const calls = [];
  const ok = await probeFamily({
    family: 'claude',
    folder: '/work/priya/notes',
    now: NOW,
    harnessRequest: async (method, path, body) => {
      calls.push([method, path, body]);
      return { status: 200, body: { offered: ['claude-haiku-5-5', 'claude-sonnet-5-5'], agentVersion: '0.9.1' } };
    },
  });
  assert.deepEqual(calls, [['POST', '/v1/acp-models', { agent: 'claude', cwd: '/work/priya/notes' }]]);
  assert.deepEqual(ok, { family: 'claude', offered: ['claude-haiku-5-5', 'claude-sonnet-5-5'], agentVersion: '0.9.1', at: NOW_ISO, error: null });

  const refused = await probeFamily({
    family: 'antigravity', folder: '/work/priya/notes', now: NOW,
    harnessRequest: async () => ({ status: 409, body: { code: 'PLANNER_OPEN' } }),
  });
  assert.deepEqual(refused, { family: 'antigravity', offered: null, agentVersion: null, at: NOW_ISO, error: 'PLANNER_OPEN' });

  const broken = await probeFamily({
    family: 'antigravity', folder: '/work/priya/notes', now: NOW,
    harnessRequest: async () => ({ status: 500, body: null }),
  });
  assert.equal(broken.offered, null);
  assert.equal(broken.error, 'HTTP 500');
});

test('t.router.model_pick: the agent list loader (default note, refusals)', () => {
  const none = loadAgentList(null);
  assert.deepEqual(none.list, DEFAULT_AGENT_LIST);
  assert.equal(none.note, 'using the default agent list (claude, antigravity)');
  assert.equal(DEFAULT_LIST_NOTE, none.note);
  assert.deepEqual(loadAgentList(undefined).list, DEFAULT_AGENT_LIST);
  assert.deepEqual(DEFAULT_AGENT_LIST, {
    v: 1,
    families: ['claude', 'antigravity'],
    order: { small: ['antigravity', 'claude'], medium: ['claude', 'antigravity'], large: ['claude', 'antigravity'] },
  });
  throwsWith(() => loadAgentList(JSON.stringify(listOf(['claude'], ['antigravity', 'claude']))), 'is not in families');
  throwsWith(() => loadAgentList(JSON.stringify(listOf(['claude', 'zed']))), 'is not an ACP agent');
  const own = loadAgentList(JSON.stringify(listOf(['claude'])));
  assert.equal(own.note, null);
  assert.deepEqual(own.list.families, ['claude']);
  assert.ok(Object.isFrozen(own.list.families));
  assert.ok(Object.isFrozen(own.list.order.small));
  const noOrder = loadAgentList(JSON.stringify({ v: 1, families: ['antigravity', 'claude'], order: {} }));
  assert.deepEqual(noOrder.list.order.medium ?? noOrder.list.families, ['antigravity', 'claude']);
});

// ---------------------------------------------------------------- t.router.own_subscription_only
// Two scripted people, each with their own list: arun connected claude only; priya connected claude and antigravity.
// The router is given ONE assignee and that assignee's own list, never a merged list.

const ARUN = loadAgentList(JSON.stringify(listOf(['claude']))).list;
const PRIYA = loadAgentList(JSON.stringify({
  v: 1,
  families: ['claude', 'antigravity'],
  order: { small: ['antigravity', 'claude'], medium: ['claude', 'antigravity'], large: ['claude', 'antigravity'] },
})).list;

function forArun(over = {}) {
  return pick({ assignee: 'arun', list: ARUN, ...over });
}

test('t.router.own_subscription_only: for every size a run for arun never picks antigravity', () => {
  for (const size of SIZES) {
    const r = forArun({ size });
    assert.equal(r.choice?.family, 'claude', size);
    assert.equal(r.choice?.size, size);
  }
});

test('t.router.own_subscription_only: when only antigravity offers a model, arun still never gets it', () => {
  const probes = probesOf({ claude: ['claude-other-1'], antigravity: AGY_ALL });
  for (const size of SIZES) {
    const r = forArun({ size, probes });
    assert.equal(r.choice, null, size);
    assert.equal(r.stop?.kind, 'nothing_offered', size);
  }
});

test('t.router.own_subscription_only: arun\'s claude limited stops as all limited, never on priya\'s antigravity', () => {
  for (const size of SIZES) {
    const r = forArun({ size, limited: { claude: FUTURE } });
    assert.equal(r.choice, null, size);
    assert.equal(r.stop?.kind, 'all_limited', `${size}: ${r.whyLines.join(' | ')}`);
    assert.ok(r.stop.text.includes('every agent you connected is at its limit'));
    assert.equal(r.size, size);
    assert.equal(r.sizeUp, false);
  }
});

test('t.router.own_subscription_only: the why line names the assignee', () => {
  const a = forArun({ size: 'medium' });
  assert.equal(a.whyLines.at(-1),
    `model: claude claude-sonnet-5-5  why: row m.m.claude (for arun; arun's order for medium: claude; probe ${AT})`);
  const p = pick({ size: 'medium', list: PRIYA });
  assert.ok(p.whyLines.at(-1).includes('(for priya; '), p.whyLines.at(-1));
  assert.ok(!p.whyLines.join('\n').includes('arun'));
});

test('t.router.own_subscription_only: a run for priya may use both of her families', () => {
  assert.equal(pick({ size: 'small', list: PRIYA }).choice?.family, 'antigravity');
  assert.equal(pick({ size: 'medium', list: PRIYA }).choice?.family, 'claude');
  const limited = pick({ size: 'medium', list: PRIYA, limited: { claude: FUTURE } });
  assert.deepEqual(limited.choice, { family: 'antigravity', model: 'claude-sonnet-5-5-medium', row: 'm.m.agy', size: 'medium' });
});

test('t.router.own_subscription_only: a hand-made list for arun that orders antigravity still never runs on it', () => {
  throwsWith(() => loadAgentList(JSON.stringify(listOf(['claude'], ['antigravity', 'claude']))), 'is not in families');
  const handMade = listOf(['claude'], ['antigravity', 'claude']);
  for (const size of SIZES) {
    const r = pick({ size, assignee: 'arun', list: handMade, limited: { claude: FUTURE } });
    assert.equal(r.choice, null, size);
    assert.equal(r.stop?.kind, 'all_limited', `${size}: ${r.whyLines.join(' | ')}`);
    assert.ok(r.whyLines.includes("antigravity skipped: not in arun's list"));
  }
});

// ---------------------------------------------------------------- t.router.never_scarloop

test('t.router.never_scarloop: isOwnModel token match', () => {
  assert.deepEqual([...OWN_MODEL_DENY], ['sarvam', 'deepseek']);
  assert.ok(Object.isFrozen(OWN_MODEL_DENY));
  for (const id of ['sarvam', 'Sarvam-M', 'sarvam-m', 'sarvam-2', 'acme.sarvam.v2', 'deepseek', 'deepseekv4.1-flash-1017', 'deepseek-chat']) {
    assert.equal(isOwnModel(id), true, id);
  }
  for (const id of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'gemini-4-argon-low', 'gpt-oss-120b-medium', 'haiku', '', null, undefined, 42]) {
    assert.equal(isOwnModel(id), false, String(id));
  }
});

test('t.router.never_scarloop: the loader refuses a row whose family is not an ACP_AGENTS key', () => {
  const fams = { families: DEFAULT_AGENT_LIST.families };
  for (const family of ['scarloop', 'sarvam', 'gpt']) {
    const bad = tableWith((rows) => [...rows, { id: 'm.s.x', size: 'small', family, choices: [{ id: 'model-a' }] }]);
    throwsWith(() => validateModelTable(bad, fams), 'is not an ACP agent');
  }
  // A config entry (the person's list) is held to the same rule.
  throwsWith(() => loadAgentList(JSON.stringify(listOf(['claude', 'sarvam']))), 'is not an ACP agent');
});

test('t.router.never_scarloop: the loader refuses a choice id or class word on the own-model deny list', () => {
  const fams = { families: DEFAULT_AGENT_LIST.families };
  for (const choice of [{ id: 'sarvam-m' }, { id: 'deepseekv4.1-flash-1017' }, { class: 'deepseek' }, { class: 'sarvam' }]) {
    const bad = tableWith((rows) => rows.map((r) => (r.id === 'm.s.claude' ? { ...r, choices: [choice] } : r)));
    throwsWith(() => validateModelTable(bad, fams), 'is a Scarloop model');
  }
  // Plain fixture (draft 8): a Sarvam choice on disk is refused at load.
  const dir = tempDir();
  const withRow = tableWith((rows) => rows.map((r) => (r.id === 'm.m.claude' ? { ...r, choices: [{ id: 'sarvam-m' }, { class: 'sonnet' }] } : r)));
  writeFileSync(join(dir, MODEL_TABLE_FILE), JSON.stringify(withRow, null, 2) + '\n');
  throwsWith(() => loadModelTable(dir), 'is a Scarloop model');
});

test('t.router.never_scarloop: run time, a class-word match naming sarvam is stopped before any run', () => {
  const text = "refused: sarvam-haiku-2 is a Scarloop model; Scarloop's own model is never used";
  assert.equal(ownModelRefusedText('sarvam-haiku-2'), text);
  const r = forArun({ size: 'small', probes: probesOf({ claude: ['sarvam-haiku-2', 'claude-haiku-5-5'] }) });
  assert.equal(r.choice, null);
  assert.deepEqual(r.stop, { kind: 'refused', text });
  assert.ok(r.whyLines.includes(text));
  const d = forArun({ size: 'medium', probes: probesOf({ claude: ['deepseek-sonnet-1'] }) });
  assert.equal(d.choice, null);
  assert.equal(d.stop?.kind, 'refused');
});

test('t.router.never_scarloop: a confirmed model naming sarvam or deepseek is refused', () => {
  assert.deepEqual(checkConfirmed('deepseekv4.1-flash-1017'), {
    ok: false, outcome: 'refused', text: "refused: deepseekv4.1-flash-1017 is a Scarloop model; Scarloop's own model is never used",
  });
  assert.deepEqual(checkConfirmed('sarvam-m'), {
    ok: false, outcome: 'refused', text: "refused: sarvam-m is a Scarloop model; Scarloop's own model is never used",
  });
  assert.deepEqual(checkConfirmed('claude-sonnet-5-5'), { ok: true });
  assert.deepEqual(checkConfirmed('claude-opus-5-5-high'), { ok: true });
});

function importSpecifiers(src) {
  const specs = [];
  const patterns = [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]/g, /^\s*import\s*['"]([^'"]+)['"]/gm, /\brequire\s*\(\s*['"]([^'"]+)['"]/g];
  for (const re of patterns) {
    for (const m of src.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

test('t.router.never_scarloop: static scan of the router files', () => {
  for (const file of [ROUTE_FILE, SIZE_FILE]) {
    const src = readFileSync(file, 'utf8');
    assert.ok(!src.includes('SARVAM_'), `${file} has no SARVAM_ text`);
    assert.ok(!src.includes('DEFAULT_SARVAM_CHAT_MODEL'), `${file} has no DEFAULT_SARVAM_CHAT_MODEL text`);
    for (const spec of importSpecifiers(src)) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('./'), `${file} imports only node built-ins and local files, not ${spec}`);
      assert.ok(!/anthropic|openai|google|gemini|sarvam|deepseek|provider/i.test(spec), `${file} imports no provider module: ${spec}`);
    }
  }
  const route = readFileSync(ROUTE_FILE, 'utf8');
  assert.ok(!/process\s*\.\s*env/.test(route), 'agent-route.mjs reads no environment variable');
  assert.ok(importSpecifiers(route).includes('./acp-client.mjs'), 'agent-route.mjs takes ACP_AGENTS from acp-client.mjs');
});

test('t.router.never_scarloop: every scripted run request names an ACP_AGENTS key and a --model', () => {
  const people = [['priya', DEFAULT_AGENT_LIST], ['priya', PRIYA], ['arun', ARUN]];
  const limits = [{}, { claude: FUTURE }, { antigravity: FUTURE }];
  let seen = 0;
  for (const [assignee, list] of people) {
    for (const size of SIZES) {
      for (const limited of limits) {
        const r = pick({ assignee, list, size, limited });
        if (!r.choice) continue;
        seen += 1;
        const args = runArgsOf(r.choice);
        assert.equal(args.length, 5);
        assert.equal(args[0], 'acp');
        assert.equal(args[1], 'run');
        assert.ok(Object.hasOwn(ACP_AGENTS, args[2]), args[2]);
        assert.equal(args[3], '--model');
        assert.match(args[4], ACP_MODEL_ID);
        assert.equal(isOwnModel(args[4]), false);
        assert.ok(list.families.includes(args[2]), `${assignee}: ${args[2]} is on the list`);
      }
    }
  }
  assert.ok(seen >= 15, `enough scripted runs (${seen})`);
});
