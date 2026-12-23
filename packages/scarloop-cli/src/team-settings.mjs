// The closed schema `team-settings@1` and the pure resolver `team_settings_resolve@1`. Pure: no network, no model, no
// file, no clock, no environment. The harness (TS3) reads the server rows, the cache and agents.json and hands them
// in. The backend and the web hold a COPY of the same schema and resolver
// (apps/backend-api/src/modules/work-items/team-settings/ team-settings.ts, apps/web/src/lib/team-settings.ts); the
// shared cases (test/fixtures/team-settings-cases.json) and the drift spec (team-settings.drift.spec.ts) fail, naming
// the difference, when a copy answers differently.
import { ACP_AGENTS, ACP_MODEL_ID } from './acp-client.mjs';
import { DEFAULT_AGENT_LIST, isOwnModel, loadAgentList, loadModelTable, ownModelRefusedText } from './agent-route.mjs';
import { MAX_MEMBERS, MEMBER_ROLES, checkNamedMember, memberCapability } from './team-members.mjs';

export const SETTINGS_VERSION = 1;
/** D2: the ALLOWLIST of keys. A key not on it is refused whatever it is called; this is not a list of bad names. */
export const SETTINGS_KEYS = Object.freeze(['v', 'members', 'sizeModels', 'check', 'mode', 'maxAtOnce', 'review', 'nesyModel', 'limits']);
export const SIZES = Object.freeze(['small', 'medium', 'large']);
/** `detect` (worked out from the project's own files), `none`, and five test words. Never a command. */
export const CHECK_WORDS = Object.freeze(['detect', 'none', 'npm test', 'cargo test', 'go test ./...', 'pytest', 'make test']);
export const MODES = Object.freeze(['auto', 'parallel', 'serial']);
/** D9: at most 3 agents at once on a computer (H:184; team-parallel.mjs DEFAULT_MAX_RUNS). */
export const MAX_AT_ONCE = 3;
/** D2: a model string's first character is never `-`, so it can never read as a flag. */
export const SETTINGS_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** D14: the model of the NeSy member's few language-model calls when nobody set one. */
export const DEFAULT_NESY_MODEL = 'acp:claude:sonnet';
/** The agents that have a model-only session meta. A test ties this to connect.mjs runModelOf. */
export const MODEL_ONLY_FAMILIES = Object.freeze(['claude']);
/** DESIGN: at most this many pairs in `limits.allowedPairs`. */
export const MAX_ALLOWED_PAIRS = 30;
export const NO_FILE_NOTE = 'no agents.json on this computer';
export const SERVER_LAYERS = Object.freeze(['personal', 'workspace']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 80);
/** A model string for a member, a size or a pair: the first-character rule, and no `:` (it would break `family:model:role`). */
const pairModelOk = (m) => typeof m === 'string' && SETTINGS_MODEL_RE.test(m) && ACP_MODEL_ID.test(m);

/** `acp:<family>:<model>` to {family, model}, or null. The family is an ACP agent (never scarloop); the model never starts with `-`. */
export function parseNesyModel(pin) {
  if (typeof pin !== 'string' || !SETTINGS_MODEL_RE.test(pin)) return null;
  const parts = pin.split(':');
  if (parts.length !== 3 || parts[0] !== 'acp') return null;
  const [, family, model] = parts;
  if (!Object.hasOwn(ACP_AGENTS, family) || !pairModelOk(model)) return null;
  return { family, model };
}

/** The pair fields {family, model}: exactly these two keys. Returns an error text or null. */
function pairError(p, where, { own = true } = {}) {
  if (!isObj(p)) return `${where}: must be {family, model}`;
  for (const k of Object.keys(p)) if (k !== 'family' && k !== 'model' && !(where.startsWith('members') && k === 'role')) return `${where}: the key "${plain(k)}" is not allowed`;
  if (!Object.hasOwn(ACP_AGENTS, p.family)) return `${where}.family: ${plain(p.family)} is not an agent${p.family === 'scarloop' ? ' (the Scarloop NeSy member is not a setting)' : ''}`;
  if (!pairModelOk(p.model)) return `${where}.model: "${plain(p.model)}" is not a model id (letters, digits, . _ -, first character never "-", at most 100)`;
  if (own && isOwnModel(p.model)) return `${where}.model: ${ownModelRefusedText(plain(p.model))}`;
  return null;
}

/**
 * Checks each key of a body on its own. Returns {valid: {key: value}, errors: [text]}. Errors name the key ("members[1].model: ...").
 * `scope` is 'workspace' or 'personal' (anything else refuses the whole body: fails closed).
 */
export function checkKeys(body, { scope } = {}) {
  const valid = {};
  const errors = [];
  if (scope !== 'workspace' && scope !== 'personal') return { valid, errors: ['scope: must be workspace or personal'] };
  if (!isObj(body)) return { valid, errors: ['body: must be an object'] };
  for (const key of Object.keys(body)) {
    const v = body[key];
    if (!SETTINGS_KEYS.includes(key)) { errors.push(`${plain(key)}: this key is not allowed`); continue; }
    let bad = null;
    if (key === 'v') bad = v === SETTINGS_VERSION ? null : `v: must be ${SETTINGS_VERSION}`;
    else if (key === 'members') {
      if (!Array.isArray(v)) bad = 'members: must be a list';
      else if (v.length > MAX_MEMBERS) bad = `members: a team has at most ${MAX_MEMBERS} members`;
      else {
        for (const [i, m] of v.entries()) {
          bad = pairError(m, `members[${i}]`);
          if (!bad && !MEMBER_ROLES.includes(m.role)) bad = `members[${i}].role: must be edit or review`;
          if (!bad) {
            const cap = memberCapability({ family: m.family, role: m.role });
            if (!cap.allowed) bad = `members[${i}]: ${cap.text}`;
          }
          if (bad) break;
        }
      }
    } else if (key === 'sizeModels') {
      if (!isObj(v)) bad = 'sizeModels: must be an object';
      else {
        for (const [size, p] of Object.entries(v)) {
          if (!SIZES.includes(size)) { bad = `sizeModels: "${plain(size)}" is not a size`; break; }
          bad = pairError(p, `sizeModels.${size}`);
          if (bad) break;
        }
      }
    } else if (key === 'check') bad = CHECK_WORDS.includes(v) ? null : `check: must be one of ${CHECK_WORDS.join(', ')} (a command is typed in the terminal with --check)`;
    else if (key === 'mode') bad = MODES.includes(v) ? null : `mode: must be one of ${MODES.join(', ')}`;
    else if (key === 'maxAtOnce') bad = Number.isInteger(v) && v >= 1 && v <= MAX_AT_ONCE ? null : `maxAtOnce: must be a whole number from 1 to ${MAX_AT_ONCE}`;
    else if (key === 'review') {
      if (!isObj(v)) bad = 'review: must be {on, shareText}';
      else {
        for (const [k, x] of Object.entries(v)) {
          if (k !== 'on' && k !== 'shareText') { bad = `review: the key "${plain(k)}" is not allowed`; break; }
          if (typeof x !== 'boolean') { bad = `review.${k}: must be true or false`; break; }
        }
      }
    } else if (key === 'nesyModel') {
      const p = parseNesyModel(v);
      if (!p) bad = `nesyModel: must be acp:<agent>:<model> with an agent and a model that does not start with "-"`;
      else if (!MODEL_ONLY_FAMILIES.includes(p.family)) bad = `nesyModel: ${p.family} has no model-only session (its own tools cannot be removed), so it cannot be the NeSy model`;
      else if (isOwnModel(p.model)) bad = `nesyModel: ${ownModelRefusedText(plain(p.model))}`;
    } else if (key === 'limits') {
      if (scope !== 'workspace') bad = 'limits: only the workspace sets limits';
      else if (!isObj(v) || Object.keys(v).some((k) => k !== 'allowedPairs')) bad = 'limits: must be {allowedPairs}';
      else if (v.allowedPairs !== null && !Array.isArray(v.allowedPairs)) bad = 'limits.allowedPairs: must be a list or null';
      else if (Array.isArray(v.allowedPairs) && v.allowedPairs.length > MAX_ALLOWED_PAIRS) bad = `limits.allowedPairs: at most ${MAX_ALLOWED_PAIRS} pairs`;
      else if (Array.isArray(v.allowedPairs)) {
        for (const [i, p] of v.allowedPairs.entries()) { bad = pairError(p, `limits.allowedPairs[${i}]`); if (!bad && 'role' in p) bad = `limits.allowedPairs[${i}]: the key "role" is not allowed`; if (bad) break; }
      }
    }
    if (bad) errors.push(bad); else valid[key] = v;
  }
  return { valid, errors };
}

/** The whole body, or the errors. {ok: true, body} | {ok: false, errors}. */
export function validateBody(body, opts) {
  const { valid, errors } = checkKeys(body, opts);
  return errors.length === 0 ? { ok: true, body: valid } : { ok: false, errors };
}

/**
 * The agents.json layer: `raw` is the file's text, or null/undefined when there is no file. There is a layer ONLY if
 * the file exists. loadAgentList(null) returns the built-in default list and cannot be told from a file saying the
 * same, so it is never called without a file.
 */
export function localLayerOf(raw) {
  if (raw === null || raw === undefined) return null;
  return loadAgentList(raw).list;
}

const builtinModelOf = (table, family, size) => {
  const row = table.rows.find((r) => r.family === family && r.size === size);
  const c = row?.choices?.[0];
  return c ? (c.class ?? c.id ?? null) : null;
};

export const staleNote = (savedAt) => `using settings saved ${savedAt ?? 'at an unknown time'}; they could not be refreshed, so review is off, review text is not shared and one agent runs at a time`;

/**
 * team_settings_resolve@1: the effective team, where each value came from, and words for anything the resolver
 * changed. input {flags, local, personal, workspace, builtin, device, fresh, savedAt}: flags {members: [{index,
 * family, model, role}], check: 'a command', serial, noReviewText} local the agents.json list (localLayerOf), or null
 * when there is no file personal, workspace the stored bodies, or null; checked key by key (checkKeys); a key that
 * fails is not used and is named in `refused` builtin {order, table} (default: DEFAULT_AGENT_LIST.order and the
 * shipped model table) device {installed: [family], limited: [family]} (installed undefined means every agent) fresh
 * true only when the server rows were fetched just now (D12). Anything else forces review off, review text off and
 * one at a time. Returns {effective, sources, notes, refused}. `sources` keys are flat ("sizeModels.large.family");
 * values are "flag", "this computer", "personal", "workspace", "built-in" or "not refreshed".
 */
export function resolveTeamSettings({ flags, local = null, personal = null, workspace = null, builtin, device, fresh = false, savedAt = null } = {}) {
  const f = isObj(flags) ? flags : {};
  const dev = isObj(device) ? device : {};
  const order = builtin?.order ?? DEFAULT_AGENT_LIST.order;
  const table = builtin?.table ?? loadModelTable();
  const notes = [];
  const refused = [];
  const sources = {};
  const layers = [];
  for (const [name, body, scope] of [['personal', personal, 'personal'], ['workspace', workspace, 'workspace']]) {
    if (body === null || body === undefined) { layers.push([name, {}]); continue; }
    const { valid, errors } = checkKeys(body, { scope });
    for (const e of errors) {
      const key = e.split(':')[0].split(/[.[]/)[0];
      refused.push({ layer: name, key, text: e });
      notes.push(`${name} setting not used: ${e}`);
      // D5, fail closed: a bad value must never widen what the owner chose. A narrowing key (maxAtOnce, review) that fails its check
      // resolves to its narrowest value, not to "unset". Rule for review: the WHOLE review object is narrowest (review off, review text
      // not shared) whatever the bad part was, so a bad sibling key cannot drop a valid {on: false} next to it.
      const path = e.split(':')[0];
      if (key === 'maxAtOnce') { valid.maxAtOnce = 1; notes.push(`${path} was invalid in the ${name} settings, so one agent runs at a time`); }
      else if (key === 'review') { valid.review = { on: false, shareText: false }; notes.push(`${path} was invalid in the ${name} settings, so review is off and review text is not shared`); }
    }
    layers.push([name, valid]);
  }
  const pick = (key) => { for (const [name, L] of layers) if (Object.hasOwn(L, key)) return { value: L[key], from: name }; return null; };
  const usable = (family) => (dev.installed === undefined || (Array.isArray(dev.installed) && dev.installed.includes(family))) && !(Array.isArray(dev.limited) && dev.limited.includes(family));
  const effective = {};

  // members: whole list, first present of flags, personal, workspace
  const withIndex = (list) => list.map((m, i) => ({ index: i, family: m.family, model: m.model, role: m.role }));
  if (Array.isArray(f.members) && f.members.length > 0) {
    // TS3 (carried from the TS0 review): a --members flag value gets the same SHAPE rules as a server value (an agent, a model whose first character is
    // never "-", the role, no other key). A bad one is refused by name; the command stops on a refusal from the flag layer, and no member list is used
    // from anywhere else in its place.
    const errors = [];
    for (const [i, m] of f.members.entries()) {
      const e = pairError({ family: m?.family, model: m?.model, role: m?.role }, `members[${i}]`, { own: false }) ?? (MEMBER_ROLES.includes(m?.role) ? null : `members[${i}].role: must be edit or review`);
      if (e) errors.push(e);
    }
    // What the shape rules do not say (an agent that cannot edit, Scarloop's own model, a model the agent does not offer) is checkNamedMember's, before any spawn,
    // with the same words a flag has always had; a server value gets both.
    if (errors.length > 0) {
      for (const e of errors) { refused.push({ layer: 'flag', key: 'members', text: e }); notes.push(`--members not used: ${e}`); }
      effective.members = [];
    } else effective.members = f.members.map((m, i) => ({ index: m.index ?? i, family: m.family, model: m.model, role: m.role }));
    sources.members = 'flag';
  } else {
    const p = pick('members');
    effective.members = p ? withIndex(p.value) : [];
    sources.members = p ? p.from : 'built-in';
  }

  // sizeModels, per size: the agents.json family, then the model from the first lower layer for that family, else the
  // built-in row
  effective.sizeModels = {};
  if (local === null || local === undefined) notes.push(NO_FILE_NOTE);
  for (const size of SIZES) {
    let chosen = null;
    if (local) {
      const fam = (local.order?.[size] ?? local.families ?? []).find(usable);
      if (fam) {
        let model = null;
        let modelFrom = 'built-in';
        for (const [name, L] of layers) {
          if (L.sizeModels?.[size]?.family === fam) { model = L.sizeModels[size].model; modelFrom = name; break; }
        }
        if (model === null) model = builtinModelOf(table, fam, size);
        chosen = { family: fam, model, familyFrom: 'this computer', modelFrom };
        for (const [name, L] of layers) {
          const s = L.sizeModels?.[size];
          if (s && s.family !== fam) {
            const who = name === 'personal' ? 'your personal' : 'the workspace';
            notes.push(`${size}: family from this computer (agents.json), model from ${modelFrom}; ${who} ${s.family} setting is not used because agents.json lists ${fam} first`);
            break;
          }
        }
      } else notes.push(`${size}: agents.json lists no agent that is installed and not at its limit, so the saved settings are used`);
    }
    if (!chosen) {
      let hit = null;
      for (const [name, L] of layers) if (L.sizeModels?.[size]) { hit = { ...L.sizeModels[size], from: name }; break; }
      if (hit) chosen = { family: hit.family, model: hit.model, familyFrom: hit.from, modelFrom: hit.from };
      else {
        const list = order[size] ?? [];
        const fam = list.find(usable) ?? list[0] ?? null;
        chosen = { family: fam, model: fam ? builtinModelOf(table, fam, size) : null, familyFrom: 'built-in', modelFrom: 'built-in' };
      }
    }
    effective.sizeModels[size] = { family: chosen.family, model: chosen.model };
    sources[`sizeModels.${size}.family`] = chosen.familyFrom;
    sources[`sizeModels.${size}.model`] = chosen.modelFrom;
  }

  // check
  if (typeof f.check === 'string' && f.check.trim() !== '') { effective.check = { kind: 'command', value: f.check }; sources.check = 'flag'; }
  else { const p = pick('check'); effective.check = { kind: 'word', value: p ? p.value : 'detect' }; sources.check = p ? p.from : 'built-in'; }

  // mode
  if (f.serial === true) { effective.mode = 'serial'; sources.mode = 'flag'; }
  else { const p = pick('mode'); effective.mode = p ? p.value : 'auto'; sources.mode = p ? p.from : 'built-in'; }

  // maxAtOnce: the smallest of every set value and 3 (D5)
  const widths = layers.filter(([, L]) => Object.hasOwn(L, 'maxAtOnce')).map(([name, L]) => ({ from: name, value: L.maxAtOnce }));
  let width = { value: MAX_AT_ONCE, from: 'built-in' };
  for (const w of widths) if (w.value < width.value || (width.from === 'built-in' && w.value <= width.value)) width = w;
  effective.maxAtOnce = width.value;
  sources.maxAtOnce = width.from;
  const wsWidth = widths.find((w) => w.from === 'workspace');
  const pWidth = widths.find((w) => w.from === 'personal');
  if (wsWidth && pWidth && pWidth.value > wsWidth.value) notes.push(`the workspace caps this at ${wsWidth.value}`);

  // review: AND of the layers (an unset value counts as on); never widened (D5)
  const andOf = (get) => {
    for (const [name, L] of layers) { const v = get(L); if (v === false) return { value: false, from: name }; }
    for (const [name, L] of layers) { const v = get(L); if (v === true) return { value: true, from: name }; }
    return { value: true, from: 'built-in' };
  };
  const on = andOf((L) => L.review?.on);
  const share = andOf((L) => L.review?.shareText);
  effective.review = { on: on.value, shareText: share.value };
  sources['review.on'] = on.from;
  sources['review.shareText'] = share.from;
  if (f.noReviewText === true) { effective.review.shareText = false; sources['review.shareText'] = 'flag'; }
  const ownRev = layers[0][1].review;
  const wsRev = layers[1][1].review;
  if (wsRev?.on === false && ownRev?.on === true) notes.push('the workspace switched review off, so your setting is not used');
  if (wsRev?.shareText === false && ownRev?.shareText === true) notes.push('the workspace switched review text sharing off, so your setting is not used');

  // nesyModel and the NeSy member (D14): always one, never a setting
  const nesy = pick('nesyModel');
  effective.nesyModel = nesy ? nesy.value : DEFAULT_NESY_MODEL;
  sources.nesyModel = nesy ? nesy.from : 'built-in';
  effective.nesyMember = { index: 6, family: 'scarloop', model: effective.nesyModel, role: 'host' };

  // limits.allowedPairs: the workspace only
  const lim = workspace ? layers.find(([n]) => n === 'workspace')[1].limits : undefined;
  effective.limits = { allowedPairs: lim ? lim.allowedPairs : null };
  sources['limits.allowedPairs'] = lim ? 'workspace' : 'built-in';

  // D12: anything but a fresh fetch forces the three narrowest values
  if (fresh !== true) {
    effective.review = { on: false, shareText: false };
    effective.maxAtOnce = 1;
    sources['review.on'] = 'not refreshed';
    sources['review.shareText'] = 'not refreshed';
    sources.maxAtOnce = 'not refreshed';
    notes.push(staleNote(savedAt));
  }
  return { effective, sources, notes, refused };
}

/** The use-time check of the NeSy model (E2, J15): parse, an agent with a model-only meta, then checkNamedMember. Returns {ok} or {ok: false, reason, text}. */
export function checkNesyModel(pin, factsIn) {
  const p = parseNesyModel(pin);
  if (!p) return { ok: false, reason: 'bad_shape', text: `nesyModel "${plain(pin)}" is not acp:<agent>:<model> with a model that does not start with "-"` };
  if (!MODEL_ONLY_FAMILIES.includes(p.family)) return { ok: false, reason: 'no_model_only_meta', text: `${p.family} has no model-only session, so it cannot be the NeSy model` };
  const r = checkNamedMember({ family: p.family, model: p.model, role: 'review' }, factsIn);
  return r.ok ? { ok: true } : { ok: false, reason: r.reason, text: r.text };
}

const isServer = (s) => SERVER_LAYERS.includes(s);

/**
 * Before any spawn: every family and model that came from a server row passes the first-character rule and
 * checkNamedMember (and nesyModel checkNesyModel). `resolved` is the resolver's {effective, sources}. facts as
 * checkNamedMember's. A value from a flag or the built-in table is the person's own or Scarloop's and is not checked
 * here. Returns {ok, failures: [{what, reason, text}]}.
 */
export function checkServerSourced(resolved, factsIn) {
  const failures = [];
  const { effective, sources } = resolved;
  const check = (what, family, model, role) => {
    if (typeof model !== 'string' || !SETTINGS_MODEL_RE.test(model)) { failures.push({ what, reason: 'bad_shape', text: `${what}: "${plain(model)}" is not a model id` }); return; }
    const r = checkNamedMember({ family, model, role }, factsIn);
    if (!r.ok) failures.push({ what, reason: r.reason, text: `${what}: ${r.text}` });
  };
  if (isServer(sources.members)) for (const [i, m] of effective.members.entries()) check(`members[${i}]`, m.family, m.model, m.role);
  for (const size of SIZES) {
    const s = effective.sizeModels?.[size];
    if (s && (isServer(sources[`sizeModels.${size}.family`]) || isServer(sources[`sizeModels.${size}.model`]))) check(`sizeModels.${size}`, s.family, s.model, 'edit');
  }
  if (isServer(sources.nesyModel)) {
    const r = checkNesyModel(effective.nesyModel, factsIn);
    if (!r.ok) failures.push({ what: 'nesyModel', reason: r.reason, text: `nesyModel: ${r.text}` });
  }
  return { ok: failures.length === 0, failures };
}
