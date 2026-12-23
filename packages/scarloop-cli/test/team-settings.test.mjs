import './temp-root.mjs';
// The closed schema `team-settings@1` and the pure resolver `team_settings_resolve@1`.
//   - the schema is an ALLOWLIST of keys; a model string's first character is never `-`; no command text can be stored
//   - the resolver: flags > this computer's agents.json (only if the file exists) > personal > workspace > built-in, one rule per field
//   - review sharing, review on and the number at once only ever get narrower; a stale or unrefreshed cache forces all three to their narrowest
//   - every family and model from a server row passes checkNamedMember (and the first-character rule) before a spawn;
// nesyModel too The cases live in test/fixtures/team-settings-cases.json and are run by the backend and web copies as
// well (T2), so every copy answers alike.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CHECK_WORDS, DEFAULT_NESY_MODEL, MODEL_ONLY_FAMILIES, SETTINGS_MODEL_RE, checkNesyModel, checkServerSourced, localLayerOf, parseNesyModel,
  resolveTeamSettings, validateBody,
} from '../src/team-settings.mjs';
import { MEMBER_CAPABILITY_V1, checkNamedMember } from '../src/team-members.mjs';
import { runModelOf } from '../src/connect.mjs';
import { ACP_AGENTS } from '../src/acp-client.mjs';

const CASES = JSON.parse(readFileSync(new URL('./fixtures/team-settings-cases.json', import.meta.url), 'utf8'));

/** Every key of `want` (recursively) equals the same key of `got`. */
function assertSubset(got, want, where) {
  if (want !== null && typeof want === 'object' && !Array.isArray(want)) {
    assert.ok(got !== null && typeof got === 'object', `${where}: expected an object, got ${JSON.stringify(got)}`);
    for (const [k, v] of Object.entries(want)) assertSubset(got[k], v, `${where}.${k}`);
    return;
  }
  assert.deepEqual(got, want, `${where}: ${JSON.stringify(got)} !== ${JSON.stringify(want)}`);
}

let n = 0;
for (const c of CASES.validate) {
  n += 1;
  test(`TS0-V${n} validate: ${c.name}`, () => {
    const body = c.rawJson ? JSON.parse(c.rawJson) : c.body;
    const r = validateBody(body, { scope: c.scope });
    assert.equal(r.ok, c.ok, JSON.stringify(r.errors ?? []));
    if (!c.ok) assert.ok(r.errors.some((e) => e.includes(c.error)), `no error mentions "${c.error}": ${JSON.stringify(r.errors)}`);
  });
}
n = 0;
for (const c of CASES.resolve) {
  n += 1;
  test(`TS0-R${n} resolve: ${c.name}`, () => {
    const base = { ...CASES.base };
    for (const k of c.dropBase ?? []) delete base[k];
    const r = resolveTeamSettings({ ...base, ...c.input });
    assertSubset(r.effective, c.effective, 'effective');
    for (const [k, v] of Object.entries(c.sources ?? {})) assert.equal(r.sources[k], v, `sources["${k}"]`);
    for (const t of c.notesInclude ?? []) assert.ok(r.notes.some((x) => x.includes(t)), `no note includes "${t}": ${JSON.stringify(r.notes)}`);
    for (const t of c.notesExclude ?? []) assert.ok(!r.notes.some((x) => x.includes(t)), `a note includes "${t}"`);
    if (c.refusedKeys) assert.deepEqual(r.refused.map((x) => `${x.layer}:${x.key}`).sort(), [...c.refusedKeys].sort());
    else assert.deepEqual(r.refused, [], 'nothing should be refused');
  });
}

test('TS0-C1 the pieces the cases rely on are the documented ones', () => {
  assert.deepEqual([...CHECK_WORDS], ['detect', 'none', 'npm test', 'cargo test', 'go test ./...', 'pytest', 'make test']);
  assert.equal(DEFAULT_NESY_MODEL, 'acp:claude:sonnet');
  assert.ok(SETTINGS_MODEL_RE.test('claude-opus-5-5-high') && !SETTINGS_MODEL_RE.test('-x') && !SETTINGS_MODEL_RE.test('a'.repeat(101)) && SETTINGS_MODEL_RE.test('a'.repeat(100)));
});

test('TS0-C2 parseNesyModel: acp:family:model, family an ACP agent, model never starting with -', () => {
  assert.deepEqual(parseNesyModel('acp:claude:sonnet'), { family: 'claude', model: 'sonnet' });
  assert.deepEqual(parseNesyModel('acp:antigravity:gemini-4-argon-low'), { family: 'antigravity', model: 'gemini-4-argon-low' });
  for (const bad of ['', 'x:claude:sonnet', 'claude:sonnet', 'acp:claude', 'acp:claude:', 'acp:claude:-x', 'acp:claude:--x', 'acp:bash:x', 'acp:scarloop:x', 'acp:claude:a:b', 'acp:claude:a b', null, 7, 'acp:claude:' + 'a'.repeat(100)]) {
    assert.equal(parseNesyModel(bad), null, String(bad));
  }
});

test('TS0-C3 the layer from agents.json exists only if the file does (loadAgentList(null) is not a file)', () => {
  assert.equal(localLayerOf(null), null);
  assert.equal(localLayerOf(undefined), null);
  const sameAsDefault = JSON.stringify({ v: 1, families: ['claude', 'antigravity'] });
  const layer = localLayerOf(sameAsDefault);
  assert.ok(layer && layer.families.includes('claude'), 'a file that says the default list IS a layer');
  const none = resolveTeamSettings({ ...CASES.base, local: localLayerOf(null) });
  const some = resolveTeamSettings({ ...CASES.base, local: layer });
  assert.ok(none.notes.some((x) => x.includes('no agents.json on this computer')));
  assert.ok(!some.notes.some((x) => x.includes('no agents.json on this computer')));
  assert.equal(none.sources['sizeModels.large.family'], 'built-in');
  assert.equal(some.sources['sizeModels.large.family'], 'this computer');
});

test('TS0-C4 the resolver never changes what it is given, and calls no model or network', () => {
  const input = Object.freeze({ ...CASES.base, flags: Object.freeze({ serial: true }), personal: Object.freeze({ check: 'none', members: Object.freeze([Object.freeze({ family: 'claude', model: 'opus', role: 'edit' })]) }), workspace: null });
  const before = JSON.stringify(input);
  const a = resolveTeamSettings(input);
  const b = resolveTeamSettings(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(a, b);
});

test('TS0-C5 the capability the schema enforces is team-members.mjs MEMBER_CAPABILITY_V1 (edit: claude only)', () => {
  assert.deepEqual(MEMBER_CAPABILITY_V1.map((r) => [r.id, r.allowed]), [['c.review', true], ['c.claude_edit', true], ['c.agy_edit', false], ['c.other_edit', false]]);
});

test('TS0-C6 MODEL_ONLY_FAMILIES is exactly the agents the run-model table has a model-only row for', () => {
  const rowed = Object.keys(ACP_AGENTS).filter((f) => runModelOf(f) !== null).sort();
  assert.deepEqual([...MODEL_ONLY_FAMILIES].sort(), rowed);
});

// ---- the use-time check (J15): everything from a server row passes checkNamedMember before a spawn ----
const NOW = new Date('2026-12-08T10:00:00Z');
const facts = (offered = { claude: ['default', 'opus', 'sonnet', 'haiku'], antigravity: ['gemini-4-argon-low', 'claude-opus-5-5-high'] }) => ({
  probes: Object.fromEntries(Object.entries(offered).map(([f, list]) => [f, { offered: list, at: NOW.toISOString() }])), notInstalled: [], limited: {}, now: () => NOW,
});
const eff = (input) => resolveTeamSettings({ ...CASES.base, ...input });

test('TS0-U1 a server member whose model the agent does not offer is refused before any spawn, naming it', () => {
  const r = eff({ personal: { members: [{ family: 'claude', model: 'opus-9', role: 'edit' }] } });
  const out = checkServerSourced(r, facts());
  assert.equal(out.ok, false);
  assert.ok(out.failures.some((f) => f.what === 'members[0]' && f.reason === 'not_offered' && f.text.includes('opus-9')), JSON.stringify(out.failures));
});

test('TS0-U2 a server member the agent offers passes; a flag member is the person\'s own and is not re-checked here', () => {
  assert.equal(checkServerSourced(eff({ personal: { members: [{ family: 'claude', model: 'opus', role: 'edit' }] } }), facts()).ok, true);
  const flagged = eff({ flags: { members: [{ index: 0, family: 'claude', model: 'not-offered', role: 'edit' }] } });
  assert.equal(checkServerSourced(flagged, facts()).ok, true);
});

test('TS0-U3 a size override from a server row whose model is not in the probed list is refused', () => {
  const r = eff({ personal: { sizeModels: { medium: { family: 'claude', model: 'sonnet-9' } } } });
  const out = checkServerSourced(r, facts());
  assert.equal(out.ok, false);
  assert.ok(out.failures.some((f) => f.what === 'sizeModels.medium' && f.reason === 'not_offered'), JSON.stringify(out.failures));
});

test('TS0-U4 built-in size rows are not checked here (they are not server-sourced)', () => {
  assert.equal(checkServerSourced(eff({}), { ...facts({}), probes: {} }).ok, true);
});

test('TS0-U5 a server nesyModel the agent does not offer is refused, at use', () => {
  const r = eff({ workspace: { nesyModel: 'acp:claude:haiku-9' } });
  const out = checkServerSourced(r, facts());
  assert.equal(out.ok, false);
  assert.ok(out.failures.some((f) => f.what === 'nesyModel' && f.reason === 'not_offered'), JSON.stringify(out.failures));
});

test('TS0-U6 a nesyModel for an agent with no model-only meta is refused even if the agent offers the model (checkNesyModel)', () => {
  const f = facts({ claude: ['sonnet'], codex: ['gpt-x'] });
  const bad = checkNesyModel('acp:codex:gpt-x', f);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'no_model_only_meta');
  assert.equal(checkNesyModel('acp:claude:sonnet', f).ok, true);
  assert.equal(checkNesyModel('acp:claude:sonnet', facts({ claude: ['opus'] })).ok, false);
});

test('TS0-U7 a leading - is refused at use even when the agent\'s own list names it (the first-character rule runs again)', () => {
  const f = facts({ claude: ['--x', 'opus'] });
  const forced = { effective: { members: [{ index: 0, family: 'claude', model: '--x', role: 'edit' }], sizeModels: {}, nesyModel: 'acp:claude:--x' },
    sources: { members: 'personal', nesyModel: 'workspace' } };
  const out = checkServerSourced(forced, f);
  assert.equal(out.ok, false);
  assert.ok(out.failures.some((x) => x.what === 'members[0]' && x.reason === 'bad_shape'), JSON.stringify(out.failures));
  assert.ok(out.failures.some((x) => x.what === 'nesyModel' && x.reason === 'bad_shape'), JSON.stringify(out.failures));
  assert.equal(checkNamedMember({ family: 'claude', model: '--x', role: 'edit' }, f).ok, true, 'checkNamedMember alone would have passed it: the extra rule is what stops it');
});

test('TS0-U8 a stale probe or an agent at its limit refuses a server member (it is checkNamedMember)', () => {
  const r = eff({ personal: { members: [{ family: 'claude', model: 'opus', role: 'edit' }] } });
  const old = { ...facts(), probes: { claude: { offered: ['opus'], at: '2026-12-08T09:00:00Z' } } };
  assert.equal(checkServerSourced(r, old).failures[0].reason, 'stale_probe');
  assert.equal(checkServerSourced(r, { ...facts(), limited: { claude: '2026-12-09T00:00:00Z' } }).failures[0].reason, 'limited');
});
