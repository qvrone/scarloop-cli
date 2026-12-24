// The agent router's model choice for one person: the person's own agent list, the model table and its lints,
// class-word matching, the own-model deny list, the probe client and the walk that picks one (family, model). Every
// decision is a table row or a pure function. No model call, no network, no environment read. The probe goes only to
// the person's own local harness, through the injected harnessRequest.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACP_AGENTS, ACP_MODEL_ID } from './acp-client.mjs';
import { SIZE_ORDER } from './agent-size.mjs';
import { TASKS_DIR, appendLedger, assertHomeApart, readTask, writeTask } from './agent-ledger.mjs';
import { loadSteps as stepsBundleLoader } from './steps.mjs';
import { DEFAULT_LIMIT_HOURS, clockIn, instantOfWall, markLimited, readMarks, wallParts } from './agent-usage.mjs';

// The own-model deny list (design (d)): a model id or class word whose parts start with one of these is refused.
export const OWN_MODEL_DENY = Object.freeze(['sarvam', 'deepseek']);

// The every-size lint over the default families (draft 9 "one row, one size, one family").
const LINT_EVERY_SIZE = true;

export const DEFAULT_AGENT_LIST = deepFreeze({
  v: 1,
  families: ['claude', 'antigravity'],
  order: { small: ['antigravity', 'claude'], medium: ['claude', 'antigravity'], large: ['claude', 'antigravity'] },
});

export const DEFAULT_LIST_NOTE = 'using the default agent list (claude, antigravity)';

export const MODEL_TABLE_FILE = 'model-table.v1.json';
const MODEL_TABLE_NAME = 'model-table.v1';

// Shipped as-is: package.json "files" lists knowledge/router, so a release stages these exact bytes at the same
// path (scripts/release.mjs copies every "files" part). Chosen over a dist/ copy (the steps-knowledge pattern) because
// steps knowledge lives outside this package and must be copied in; these tables already live here, so one copy keeps
// the pins.json hashes exact in a checkout and a release alike, with no build step in between.
// test/agents-release-pack.test.mjs fails if this folder stops shipping.
export const DEFAULT_KNOWLEDGE_DIR = fileURLToPath(new URL('../knowledge/router/', import.meta.url));

const ALL_LIMITED_TEXT = 'stopped: every agent you connected is at its limit. Nothing was marked.';
const NOTHING_OFFERED_TEXT = 'stopped: no agent you connected offers a model at large. See scarloop agents probe <family>.';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function isAcpAgent(name) {
  return typeof name === 'string' && Object.hasOwn(ACP_AGENTS, name);
}

/** True when any part of the id (split on non letters and digits) starts with a deny word. */
export function isOwnModel(idOrWord) {
  if (typeof idOrWord !== 'string') return false;
  const tokens = idOrWord.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);
  return tokens.some((t) => OWN_MODEL_DENY.some((w) => t.startsWith(w)));
}

export function ownModelRefusedText(id) {
  return `refused: ${id} is a Scarloop model; Scarloop's own model is never used`;
}

/** After a run: the model the agent confirmed must not be Scarloop's own. */
export function checkConfirmed(model) {
  if (isOwnModel(model)) return { ok: false, outcome: 'refused', text: ownModelRefusedText(model) };
  return { ok: true };
}

/** The text of <router home>/agents.json (or null/undefined when there is no file) to the person's list. */
export function loadAgentList(raw) {
  if (raw === null || raw === undefined) return { list: DEFAULT_AGENT_LIST, note: DEFAULT_LIST_NOTE };
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) throw new Error('agents.json: v must be 1');
  const { families } = parsed;
  if (!Array.isArray(families) || families.length === 0 || !families.every((f) => typeof f === 'string')) {
    throw new Error('agents.json: families must be a non-empty list of names');
  }
  for (const f of families) {
    if (!isAcpAgent(f)) throw new Error(`agents.json: ${f} is not an ACP agent`);
  }
  const orderIn = parsed.order ?? {};
  if (typeof orderIn !== 'object' || Array.isArray(orderIn)) throw new Error('agents.json: order must be an object');
  const order = {};
  for (const size of SIZE_ORDER) {
    const entry = orderIn[size];
    if (entry === undefined) {
      order[size] = [...families];
      continue;
    }
    if (!Array.isArray(entry)) throw new Error(`agents.json: order.${size} must be a list`);
    for (const f of entry) {
      if (!families.includes(f)) throw new Error(`agents.json: ${f} in order.${size} is not in families`);
    }
    order[size] = [...entry];
  }
  return { list: deepFreeze({ v: 1, families: [...families], order }), note: null };
}

/** The same list with only the agents in `only` (the ones the person connected): no other agent is probed or picked. */
export function onlyFamilies({ list, note }, only) {
  if (!Array.isArray(only)) return { list, note };
  const keep = (names) => names.filter((n) => only.includes(n));
  return { list: deepFreeze({ v: 1, families: keep(list.families), order: Object.fromEntries(Object.entries(list.order).map(([size, names]) => [size, keep(names)])) }), note: null };
}

/** Throws when the model table breaks a lint (see the API notes). */
export function validateModelTable(table, { families } = { families: DEFAULT_AGENT_LIST.families }) {
  if (!table || typeof table !== 'object' || !Array.isArray(table.rows) || table.rows.length === 0) {
    throw new Error(`${MODEL_TABLE_NAME}: rows must be a non-empty list`);
  }
  const ids = new Set();
  const cells = new Set();
  for (const row of table.rows) {
    if (!row || typeof row.id !== 'string' || row.id.length === 0) throw new Error(`${MODEL_TABLE_NAME}: a row has no id`);
    if (ids.has(row.id)) throw new Error(`${MODEL_TABLE_NAME}: row id ${row.id} repeats`);
    ids.add(row.id);
    if (!SIZE_ORDER.includes(row.size)) throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} size ${row.size} is not a size`);
    if (!isAcpAgent(row.family)) throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} family ${row.family} is not an ACP agent`);
    const cell = `${row.size}|${row.family}`;
    if (cells.has(cell)) throw new Error(`${MODEL_TABLE_NAME}: more than one row for (${row.size}, ${row.family})`);
    cells.add(cell);
    if (!Array.isArray(row.choices) || row.choices.length === 0) throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} has no choices`);
    for (const choice of row.choices) {
      const keys = choice && typeof choice === 'object' ? Object.keys(choice) : [];
      if (keys.length !== 1 || (keys[0] !== 'id' && keys[0] !== 'class')) {
        throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} choice must be exactly one of {id} or {class}`);
      }
      const value = choice[keys[0]];
      if (typeof value !== 'string' || value.length === 0) throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} choice is empty`);
      if (keys[0] === 'id' && !ACP_MODEL_ID.test(value)) throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} id ${value} is not a model id`);
      if (isOwnModel(value)) throw new Error(`${MODEL_TABLE_NAME}: row ${row.id} choice ${value} is a Scarloop model`);
    }
  }
  if (LINT_EVERY_SIZE) {
    for (const size of SIZE_ORDER) {
      for (const family of families) {
        if (!cells.has(`${size}|${family}`)) throw new Error(`${MODEL_TABLE_NAME}: no row for (${size}, ${family})`);
      }
    }
  }
  return table;
}

/** Reads model-table.v1.json from dir (default the router knowledge folder), lints it, returns it frozen. */
export function loadModelTable(dir = DEFAULT_KNOWLEDGE_DIR) {
  const table = JSON.parse(readFileSync(path.join(dir, MODEL_TABLE_FILE), 'utf8'));
  validateModelTable(table, { families: DEFAULT_AGENT_LIST.families });
  return deepFreeze(table);
}

/** The offered id a choice picks: an exact id, or the first id with the class word as one whole part. */
export function matchChoice(choice, offered) {
  if (!choice || !Array.isArray(offered)) return null;
  if (typeof choice.id === 'string') return offered.includes(choice.id) ? choice.id : null;
  if (typeof choice.class === 'string') {
    const hit = offered.find((id) => typeof id === 'string' && id.split(/[-.]/).includes(choice.class));
    return hit ?? null;
  }
  return null;
}

export function choiceLabel(choice) {
  return typeof choice.id === 'string' ? choice.id : `class ${choice.class}`;
}

/** The argv of the one run path (design (d)). */
export function runArgsOf(choice) {
  return ['acp', 'run', choice.family, '--model', choice.model];
}

/** Asks the person's local harness which models one family offers. */
export async function probeFamily({ family, folder, harnessRequest, now }) {
  const res = await harnessRequest('POST', '/v1/acp-models', { agent: family, cwd: folder });
  const status = res?.status;
  const body = res?.body;
  const at = now().toISOString();
  if (status === 200 && body && Array.isArray(body.offered) && body.offered.every((m) => typeof m === 'string')) {
    return { family, offered: [...body.offered], agentVersion: body.agentVersion ?? null, at, error: null };
  }
  return { family, offered: null, agentVersion: null, at, error: body?.code ?? ('HTTP ' + status) };
}

/** What a refused start means for the router. Reads only err.acpCode (N6). */
export function refusalKind(err) {
  const code = err?.acpCode;
  if (code === 'MODEL_NOT_OFFERED' || code === 'MODEL_NOT_CONFIRMED') {
    return { kind: 'not_offered', start: false, failure: false, limit: false, reprobe: true };
  }
  if (code === 'NOT_INSTALLED') {
    return { kind: 'not_installed', start: false, failure: false, limit: false, reprobe: false };
  }
  return { kind: null, start: false, failure: false, limit: false, reprobe: false };
}

function isRefused(refused, family, model) {
  return refused.some((r) => r && r.family === family && r.model === model);
}

// The first offered, not refused id of a row, or null.
function firstUsableId(row, offered, refused, family) {
  for (const choice of row.choices) {
    const id = matchChoice(choice, offered);
    if (id !== null && !isRefused(refused, family, id)) return id;
  }
  return null;
}

/** Picks one (family, model) for one person's task, walking sizes upward. See the API notes. */
export function chooseModel({ size, assignee, list, table, probes = {}, limited = {}, notInstalled = [], refused = [], now }) {
  const nowMs = now().getTime();
  const whyLines = [];
  const say = (line) => {
    if (whyLines[whyLines.length - 1] !== line) whyLines.push(line);
  };
  const stopWith = (kind, text, s) => {
    say(text);
    return { choice: null, stop: { kind, text }, size: s, sizeUp: s !== size, whyLines };
  };

  for (const f of list.families) {
    const probe = probes[f];
    if (probe && Array.isArray(probe.offered) && probe.offered.length === 0) {
      say(`${f} offers no model list: skipped at every size; see scarloop agents probe ${f}`);
    }
  }

  const tried = new Set();
  let s = size;
  for (;;) {
    tried.add(s);
    let limitedHasId = false;
    const order = list.order?.[s] ?? list.families;
    for (const family of order) {
      if (!list.families.includes(family)) {
        say(`${family} skipped: not in ${assignee}'s list`);
        continue;
      }
      if (notInstalled.includes(family)) {
        say(`${family} skipped: not installed`);
        continue;
      }
      const row = table.rows.find((r) => r.size === s && r.family === family);
      const probe = probes[family];
      const offered = probe && Array.isArray(probe.offered) ? probe.offered : null;
      const until = limited[family];
      if (typeof until === 'string' && Date.parse(until) > nowMs) {
        if (row && offered && firstUsableId(row, offered, refused, family) !== null) limitedHasId = true;
        say(`${family} skipped: limited until ${until}`);
        continue;
      }
      if (!row) {
        say(`no row for ${family} in ${MODEL_TABLE_NAME}`);
        continue;
      }
      if (!offered) {
        say(`${family} skipped: no probe yet; see scarloop agents probe ${family}`);
        continue;
      }
      if (offered.length === 0) continue;
      let id = null;
      for (const choice of row.choices) {
        const hit = matchChoice(choice, offered);
        if (hit === null || isRefused(refused, family, hit)) {
          say(`${family} does not offer ${choiceLabel(choice)}; next choice`);
          continue;
        }
        id = hit;
        break;
      }
      if (id === null) continue;
      if (isOwnModel(id)) return stopWith('refused', ownModelRefusedText(id), s);
      say(`model: ${family} ${id}  why: row ${row.id} (for ${assignee}; ${assignee}'s order for ${s}: ${order.join(', ')}; probe ${probe.at})`);
      return { choice: { family, model: id, row: row.id, size: s }, stop: null, size: s, sizeUp: s !== size, whyLines };
    }
    if (limitedHasId) {
      say(ALL_LIMITED_TEXT);
      return { choice: null, stop: { kind: 'all_limited', text: ALL_LIMITED_TEXT }, size, sizeUp: false, whyLines };
    }
    const next = SIZE_ORDER[SIZE_ORDER.indexOf(s) + 1];
    if (next === undefined || tried.has(next)) return stopWith('nothing_offered', NOTHING_OFFERED_TEXT, s);
    say(`size up: nothing offered at ${s}; trying ${next}`);
    s = next;
  }
}

// ---------------------------------------------------------------- R1c-2: the attempt outcome, the check, going up
// Design: draft 10, 3.10.1 (e) "The check, the outcome, and going one size up", "Going up, and the bound", and review
// minors N1 and N3. The outcome of an attempt is a first-hit table (attempt-outcome.v1.json); the check is run by the
// HOST through deps.runCheck, never by the agent.

export const OUTCOME_TABLE_FILE = 'attempt-outcome.v1.json';
const OUTCOME_TABLE_NAME = 'attempt-outcome.v1';

export const JUDGED_OUTCOMES = Object.freeze(['not_finished', 'check_failed', 'unclear', 'unchecked', 'passed']);
// Outcomes of rows o.r1 to o.r5 (o.r4 on texts 1 and 2 only): when one holds, the check is not run after the attempt.
const EARLY_OUTCOMES = Object.freeze(['cancelled', 'no_harness', 'not_offered', 'not_installed', 'limited', 'refused']);
const NEXT_KINDS = Object.freeze(['stop', 'up', 'next_choice', 'skip_family', 'switch_family', 'done']);
const GIT_STATUS_ARGS = Object.freeze(['status', '--porcelain']);
const MAX_LOOP = 64; // a hard stop under the design bound, so no table edit can make a loop

export const NO_STARTED_TEXT = 'the harness sent no started event (old harness?)';
export const PRECHECK_PASSED_TEXT = 'your check already passes, so it cannot tell whether the task worked';
const RESUME_CHECK_TEXT = 'resume needs you to confirm the check; give --check again';

const plainText = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/** Throws when the outcome table is not usable (see the API notes). */
export function validateOutcomeTable(table) {
  if (!table || typeof table !== 'object' || !Array.isArray(table.rows) || table.rows.length === 0) {
    throw new Error(`${OUTCOME_TABLE_NAME}: rows must be a non-empty list`);
  }
  if (!table.codes || typeof table.codes !== 'object') throw new Error(`${OUTCOME_TABLE_NAME}: codes must be an object`);
  const ids = new Set();
  for (const row of table.rows) {
    if (!row || typeof row.id !== 'string' || row.id.length === 0) throw new Error(`${OUTCOME_TABLE_NAME}: a row has no id`);
    if (ids.has(row.id)) throw new Error(`${OUTCOME_TABLE_NAME}: row id ${row.id} repeats`);
    ids.add(row.id);
    if (!row.when || typeof row.when !== 'object' || Array.isArray(row.when)) throw new Error(`${OUTCOME_TABLE_NAME}: row ${row.id} has no when`);
    if (typeof row.outcome !== 'string' || !NEXT_KINDS.includes(row.next) || typeof row.text !== 'string') {
      throw new Error(`${OUTCOME_TABLE_NAME}: row ${row.id} needs outcome, next and text`);
    }
    if (row.judged !== JUDGED_OUTCOMES.includes(row.outcome)) throw new Error(`${OUTCOME_TABLE_NAME}: row ${row.id} judged is wrong`);
  }
  const last = table.rows[table.rows.length - 1];
  if (Object.keys(last.when).length !== 0) throw new Error(`${OUTCOME_TABLE_NAME}: the last row must be a catch-all`);
  return table;
}

/** Reads attempt-outcome.v1.json from dir (default the router knowledge folder), checks it, returns it frozen. */
export function loadOutcomeTable(dir = DEFAULT_KNOWLEDGE_DIR) {
  const table = JSON.parse(readFileSync(path.join(dir, OUTCOME_TABLE_FILE), 'utf8'));
  validateOutcomeTable(table);
  return deepFreeze(table);
}

// One condition of a row: a plain value is equality, {ne: x} is "not x", {in: [...]} is "one of".
function holds(cond, value) {
  if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
    if (Object.hasOwn(cond, 'ne')) return value !== cond.ne;
    if (Object.hasOwn(cond, 'in')) return Array.isArray(cond.in) && cond.in.includes(value);
    return false;
  }
  return value === cond;
}

/** "Nothing changed", the 4-part rule of (e): no restore point, no writes, nothing unasked, the same git status. */
export function noChange({ restorePoint, writes, unasked, gitBefore, gitAfter } = {}) {
  const w = Array.isArray(writes) ? writes.length : writes;
  const u = Array.isArray(unasked) ? unasked.length : 0;
  return restorePoint == null && w === 0 && u === 0 && (gitBefore ?? null) === (gitAfter ?? null);
}

/** The outcome of one attempt: the first row of the table whose conditions all hold on the typed facts. */
export function classifyAttempt(facts, table) {
  const status = facts.status;
  const codes = table.codes ?? {};
  const codeKind = typeof status === 'number' && status !== 200 && status !== 0
    ? (typeof facts.code === 'string' && Object.hasOwn(codes, facts.code) ? codes[facts.code] : 'unknown')
    : null;
  const f = { ...facts, codeKind };
  for (const row of table.rows) {
    if (Object.keys(row.when).every((k) => holds(row.when[k], f[k]))) {
      return { row: row.id, outcome: row.outcome, next: row.next, judged: row.judged === true, text: row.text };
    }
  }
  throw new Error(`${OUTCOME_TABLE_NAME}: no row matched (the table has no catch-all)`);
}

function renderText(text, vars) {
  return text.replace(/\{(\w+)\}/g, (_, k) => {
    const v = vars[k];
    if (v === null || v === undefined || v === '') return k === 'code' ? 'no code' : '';
    return plainText(v);
  });
}

function checkPassedOf(r) {
  return Boolean(r) && r.exitCode === 0 && r.timedOut !== true;
}

function newTaskId(now) {
  return `t-${now().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(4).toString('hex')}`;
}

function restorePointsOf(attempts) {
  return attempts.map((a) => a.restorePoint?.run).filter((r) => typeof r === 'string' && r.length > 0);
}

// ---------------------------------------------------------------- R1c-3: the state packet, its masking, --resume
// Design: draft 10, 3.10.1 (g) "The state packet" and "The agent can write the router's files" rule 2, review minors
// N5, N7 and N8. The packet is built by code from the run results; check tails go through commandTail, the diff
// through detect + maskText (secret classes only, no line cut). The maskers come from the built steps bundle
// (libs/agent-runtime guard/detect.ts), loaded through the same loader the steps runner uses (loadSteps in steps.mjs).

export const PACKET_LIMIT = 20000; // the CLI's MAX_TASK_CHARS
export const OUTPUT_WITHHELD = '[output withheld]';
export const SECRET_PATH_TEXT = 'content withheld: secret path';
export const DIFF_TOO_LARGE_TEXT = 'content withheld: the diff is over 1,048,576 characters, too large to check for secrets';
export const MASKERS_MISSING_TEXT = 'the masking code could not be loaded, so every check output and diff is "[output withheld]"';
// 'high', so bare high-entropy shapes (lockfile integrity hashes) stay readable; vendor keys are still masked.
export const DIFF_MIN_CONFIDENCE = 'high';
export const SECRET_PATHS_FILE = 'secret-paths.v1.json';
export const RESUME_NEEDS_CHECK = RESUME_CHECK_TEXT;
export const RESUME_CHECK_DIFFERS = 'the --check you gave is not the stored check; nothing was run';
export const RESUME_SIZE_CHANGED = (now, stored) => `the size worked out from the goal is now ${now}, the stored size is ${stored}; give --size to choose`;
const RESUME_NOT_YES = 'nothing was run';
const RESUME_ASK_TEXT = 'run the stored check? type yes: ';

const DETECT_MAX_CHARS = 1048576; // guard/detect.ts throws above this
const DIFF_MASK = '[withheld]';
const WITHHELD_TEXTS = Object.freeze([OUTPUT_WITHHELD, SECRET_PATH_TEXT, DIFF_TOO_LARGE_TEXT]);
// What renderPacket cuts, in order, when the prompt is over the limit. The goal is never cut.
const CUT_ORDER = Object.freeze(['diff', 'names', 'tails']);
const SECRET_RULE_KINDS = Object.freeze(['prefix', 'suffix']);

export class PacketTooLarge extends Error {
  constructor(length, limit) {
    super(`stopped: the task is ${length} characters; a prompt holds at most ${limit}. Nothing was run.`);
    this.name = 'PacketTooLarge';
    this.length = length;
    this.limit = limit;
  }
}

/** Throws PacketTooLarge when the goal alone is over the limit (called before any check or run). */
export function assertGoalFits(goal, { limit = PACKET_LIMIT } = {}) {
  const g = String(goal ?? '');
  if (g.length > limit) throw new PacketTooLarge(g.length, limit);
}

/** Reads secret-paths.v1.json (default the router knowledge folder), checks it, returns it frozen. */
export function loadSecretPaths(dir = DEFAULT_KNOWLEDGE_DIR) {
  const data = JSON.parse(readFileSync(path.join(dir, SECRET_PATHS_FILE), 'utf8'));
  if (!data || data.v !== 1 || !Array.isArray(data.rules) || data.rules.length === 0) {
    throw new Error(`${SECRET_PATHS_FILE}: v must be 1 and rules a non-empty list`);
  }
  for (const r of data.rules) {
    if (!r || !SECRET_RULE_KINDS.includes(r.kind) || typeof r.text !== 'string' || r.text.length === 0) {
      throw new Error(`${SECRET_PATHS_FILE}: each rule needs kind prefix or suffix and a text`);
    }
  }
  return deepFreeze(data);
}

let defaultSecretPaths = null;
function secretPathsOr(given) {
  if (given) return given;
  if (!defaultSecretPaths) defaultSecretPaths = loadSecretPaths();
  return defaultSecretPaths;
}

/** True when the file's base name matches a rule of secret-paths.v1.json (lower case), a secret folder, or a secret base name. */
const SECRET_SEGMENTS = ['.ssh', '.aws', '.gnupg'];
const SECRET_BASES = ['.npmrc', '.netrc', '.pgpass', 'credentials'];
export function isSecretPath(filePath, secretPaths) {
  // lower case throughout: macOS opens `.ENV` and `ID_RSA` as the real file
  const parts = String(filePath ?? '').replace(/\\/g, '/').toLowerCase().split('/').filter((x) => x !== '');
  const base = parts.length > 0 ? parts[parts.length - 1] : '';
  if (parts.some((seg) => SECRET_SEGMENTS.includes(seg))) return true;
  if (parts.some((seg, i) => seg === '.config' && parts[i + 1] === 'gcloud')) return true;
  if (SECRET_BASES.includes(base)) return true;
  return secretPathsOr(secretPaths).rules.some((r) => {
    const t = r.text.toLowerCase();
    return r.kind === 'prefix' ? base.startsWith(t) : base.endsWith(t);
  });
}

/** The maskers from the built bundle, or null when it cannot be loaded or lacks one of them. Never throws. */
export async function loadMaskers({ loadSteps } = {}) {
  try {
    const steps = await stepsBundleLoader({ loadSteps });
    if (!steps || typeof steps.commandTail !== 'function' || typeof steps.detect !== 'function' || typeof steps.maskText !== 'function') return null;
    return Object.freeze({ commandTail: steps.commandTail, detect: steps.detect, maskText: steps.maskText });
  } catch {
    return null;
  }
}

/** A check tail as commandTail shapes it; withheld when the maskers are missing or throw. */
export function maskTail(text, maskers) {
  if (!maskers) return OUTPUT_WITHHELD;
  if (typeof text !== 'string' || text === '') return '';
  try {
    return maskers.commandTail(text);
  } catch {
    return OUTPUT_WITHHELD;
  }
}

/** One file of the diff: secret path first, then names only, then the size check, then secret findings masked. */
export function maskDiff({ path: filePath, text } = {}, maskers, { secretPaths } = {}) {
  if (isSecretPath(filePath, secretPaths)) return SECRET_PATH_TEXT;
  if (text === null || text === undefined) return '';
  if (!maskers) return OUTPUT_WITHHELD;
  if (typeof text !== 'string') return OUTPUT_WITHHELD;
  if (text.length > DETECT_MAX_CHARS) return DIFF_TOO_LARGE_TEXT;
  try {
    const findings = maskers.detect(text, { minConfidence: DIFF_MIN_CONFIDENCE }).filter((f) => f && f.class === 'secret');
    return maskers.maskText(text, findings, DIFF_MASK);
  } catch {
    return OUTPUT_WITHHELD;
  }
}

/** The packet for the next agent, masked once before it is stored. Pure. */
export function buildPacket({ task, size, why, check, attempts = [], diff = [] }, { maskers, secretPaths } = {}) {
  return {
    v: 1,
    goal: task,
    size,
    why,
    check,
    maskers: maskers ? 'loaded' : 'missing',
    attempts: attempts.map((a) => ({
      n: a.n,
      size: a.size,
      agent: a.agent,
      modelAsked: a.modelAsked ?? null,
      modelConfirmed: a.modelConfirmed ?? null,
      outcome: a.outcome,
      checkTail: maskTail(a.checkTail, maskers),
      files: Array.isArray(a.files) ? [...a.files] : [],
      restorePoint: a.restorePoint ?? null,
    })),
    diff: diff.map((d) => ({ path: d.path, text: maskDiff(d, maskers, { secretPaths }) })),
  };
}

function attemptLine(a, tail) {
  const model = a.modelConfirmed ?? a.modelAsked ?? '';
  const words = String(a.outcome ?? '').replace(/_/g, ' ');
  const rp = a.restorePoint?.run ?? a.restorePoint;
  const files = (Array.isArray(a.files) ? a.files : []).join(', ');
  const restore = rp === null || rp === undefined ? '' : ` (restore point ${rp})`;
  return `${a.n}) ${a.size}, ${a.agent} ${model}: ${words}; last lines: ${tail}; files changed: ${files}${restore}`;
}

function composePacket(s) {
  const out = [s.goal, '', 'What was tried:'];
  s.attempts.forEach((a, i) => out.push(attemptLine(a, s.tails[i])));
  if (s.diffs.length > 0) {
    out.push('Diff so far:');
    for (const d of s.diffs) {
      out.push(`--- ${d.path}`);
      if (d.text) out.push(d.text);
    }
  }
  return out.join('\n');
}

// Each cutter shortens one part from its end until the text fits. 'goal' is never in CUT_ORDER.
const CUTTERS = Object.freeze({
  goal(s, limit) {
    const over = composePacket(s).length - limit;
    if (over > 0) s.goal = s.goal.slice(0, Math.max(0, s.goal.length - over));
  },
  diff(s, limit) {
    for (let i = s.diffs.length - 1; i >= 0; i -= 1) {
      const over = composePacket(s).length - limit;
      if (over <= 0) return;
      const t = s.diffs[i].text;
      s.diffs[i].text = t.slice(0, Math.max(0, t.length - over));
    }
  },
  names(s, limit) {
    while (s.diffs.length > 0 && composePacket(s).length > limit) s.diffs.pop();
  },
  tails(s, limit) {
    for (let i = s.tails.length - 1; i >= 0; i -= 1) {
      const over = composePacket(s).length - limit;
      if (over <= 0) return;
      const t = s.tails[i];
      s.tails[i] = t.slice(0, Math.max(0, t.length - over));
    }
  },
});

/** The prompt the next agent gets: the goal, what was tried, the diff; at most `limit` characters. */
export function renderPacket(packet, { limit = PACKET_LIMIT, maskers } = {}) {
  const goal = String(packet.goal ?? '');
  assertGoalFits(goal, { limit });
  const attempts = Array.isArray(packet.attempts) ? packet.attempts : [];
  const keep = (t, fn) => (WITHHELD_TEXTS.includes(t) ? t : fn(t));
  const tails = attempts.map((a) => {
    const t = typeof a.checkTail === 'string' ? a.checkTail : '';
    return maskers ? keep(t, (x) => maskTail(x, maskers)) : t;
  });
  const diffs = (Array.isArray(packet.diff) ? packet.diff : []).map((d) => {
    const t = typeof d.text === 'string' ? d.text : '';
    return { path: d.path, text: maskers ? keep(t, (x) => maskDiff({ path: d.path, text: x }, maskers, {})) : t };
  });
  const s = { goal, attempts, tails, diffs };
  if (composePacket(s).length <= limit) return composePacket(s);
  const smallest = composePacket({ goal, attempts, tails: tails.map(() => ''), diffs: [] });
  if (smallest.length > limit) throw new PacketTooLarge(smallest.length, limit);
  for (const part of CUT_ORDER) {
    if (composePacket(s).length <= limit) break;
    CUTTERS[part](s, limit);
  }
  const text = composePacket(s);
  if (text.length > limit) throw new PacketTooLarge(text.length, limit);
  return text;
}

/** --resume (rule 2 of (g), N5): never runs a stored check without the person. Runs nothing itself. */
export async function confirmResume({ task, flagCheck, flagSize, isTerminal, ask, recomputeSize, print }) {
  const goal = String(task.goal ?? '');
  print(`stored check: ${task.check}`);
  print(`goal: ${goal.slice(0, 200)}`);
  const now = recomputeSize(task.goal);
  const hasFlagSize = typeof flagSize === 'string' && flagSize !== '';
  if (now !== task.size && !hasFlagSize) {
    return { ok: false, reason: RESUME_SIZE_CHANGED(now, task.size) };
  }
  const size = hasFlagSize ? flagSize : task.size;
  const noStoredCheck = task.check === null || task.check === undefined || task.check === '';
  if (noStoredCheck && (flagCheck === undefined || flagCheck === null || flagCheck === '')) return { ok: true, check: null, size };
  if (typeof flagCheck === 'string' && flagCheck !== '') {
    if (flagCheck === task.check) return { ok: true, check: task.check, size };
    return { ok: false, reason: RESUME_CHECK_DIFFERS };
  }
  if (isTerminal === true && typeof ask === 'function') {
    const answer = await ask(RESUME_ASK_TEXT);
    const yes = String(answer ?? '').trim() === 'yes';
    if (yes) return { ok: true, check: task.check, size };
    return { ok: false, reason: RESUME_NOT_YES };
  }
  return { ok: false, reason: RESUME_NEEDS_CHECK };
}

function packetAttemptOf(a) {
  return {
    n: a.n, size: a.size, agent: a.agent, modelAsked: a.asked ?? a.model ?? null, modelConfirmed: a.model ?? null,
    outcome: a.outcome, checkTail: typeof a.checkTail === 'string' ? a.checkTail : '',
    files: Array.isArray(a.files) ? a.files : (Array.isArray(a.restorePoint?.files) ? a.restorePoint.files : []),
    restorePoint: a.restorePoint ?? null,
  };
}

async function diffOfAttempts(deps, folder, attempts) {
  const files = [...new Set(attempts.flatMap((a) => a.files))];
  if (typeof deps.diffOf === 'function') {
    try {
      const d = await deps.diffOf(folder, files);
      if (Array.isArray(d)) return d;
    } catch { /* names only */ }
  }
  return files.map((p) => ({ path: p, text: null }));
}

// ---------------------------------------------------------------- R1d: the limit rule, the reset time, the switch
// Design: draft 10, 3.10.1 (f) "Switching on a limit", review minors N1 and N2. A limit needs a pattern hit in exactly
// one narrow text; the patterns are a pinned, versioned list matched on whole tokens, never by a model.

export const LIMIT_PATTERNS_FILE = 'limit-patterns.v1.json';
export const LIMIT_TEXT2_MAX = 600;
export const LIMIT_TEXT3_TAIL = 300;
const TEXT1_CODES = Object.freeze(['SESSION_REFUSED', 'PROMPT_ERROR']);
const TEXT3_CODES = Object.freeze(['PROMPT_ERROR', 'AGENT_EXITED']);
const DEFAULT_SOURCE = 'default 5 h';
const MESSAGE_SOURCE = 'its message';
const LIMIT_QUOTE_MAX = 120;

/** Reads limit-patterns.v1.json (default the router knowledge folder); returns a frozen list of {id, re}. */
export function loadLimitPatterns(dir = DEFAULT_KNOWLEDGE_DIR) {
  const data = JSON.parse(readFileSync(path.join(dir, LIMIT_PATTERNS_FILE), 'utf8'));
  if (!data || data.v !== 1 || !Array.isArray(data.patterns) || data.patterns.length === 0) {
    throw new Error(`${LIMIT_PATTERNS_FILE}: v must be 1 and patterns a non-empty list`);
  }
  return Object.freeze(data.patterns.map((p) => {
    if (!p || typeof p.id !== 'string' || typeof p.regex !== 'string' || p.regex === '') {
      throw new Error(`${LIMIT_PATTERNS_FILE}: each pattern needs an id and a regex`);
    }
    return Object.freeze({ id: p.id, re: new RegExp(p.regex, 'i') });
  }));
}

let defaultLimitPatterns = null;
function limitPatternsOr(given) {
  if (given) return given;
  if (!defaultLimitPatterns) defaultLimitPatterns = loadLimitPatterns();
  return defaultLimitPatterns;
}

/** Whether a narrow text holds a limit pattern. Non-string text is never a hit. */
export function limitHit(text, patterns) {
  if (typeof text !== 'string' || text === '') return { hit: false, pattern: null };
  for (const p of limitPatternsOr(patterns)) {
    if (p.re.test(text)) return { hit: true, pattern: p.id };
  }
  return { hit: false, pattern: null };
}

const tail3 = (t) => t.slice(-LIMIT_TEXT3_TAIL);

/** The ONE narrow text of (f) a run may be scanned on, or {kind: null, text: null}. */
export function limitText(r = {}) {
  const code = typeof r.code === 'string' && r.code !== '' ? r.code : null;
  const text = typeof r.text === 'string' ? r.text : '';
  if (code !== null) {
    // A generic error after started whose agent text ends on a limit is text 3 (limited_task)
    if (TEXT3_CODES.includes(code) && r.started === true && text !== '') return { kind: 'text3', text: tail3(text) };
    if (TEXT1_CODES.includes(code)) return { kind: 'text1', text: typeof r.error === 'string' ? r.error : '' };
    return { kind: null, text: null }; // a crash is refused; stderr is never scanned
  }
  if (r.stopReason === 'end_turn' && r.noChange === true && text.length < LIMIT_TEXT2_MAX) return { kind: 'text2', text };
  if (r.stopReason !== 'end_turn' || r.checkFailed === true) return { kind: 'text3', text: tail3(text) };
  return { kind: null, text: null };
}

/** The reset time a limit message names, read in the given IANA zone; nothing named gives now + 5 h. */
export function parseResetTime(text, { now, zone }) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('parseResetTime needs now as a Date');
  if (typeof zone !== 'string' || zone === '') throw new Error('parseResetTime needs an IANA zone');
  const nowMs = now.getTime();
  const t = typeof text === 'string' ? text : '';
  const said = (ms) => ({ until: new Date(ms).toISOString(), source: MESSAGE_SOURCE });
  // an ISO time WITH a zone (Z or an offset); a text without a zone is never parsed as a date
  const iso = t.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i);
  if (iso) {
    const ms = Date.parse(iso[1].replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (!Number.isNaN(ms)) return said(ms);
  }
  const rel = t.match(/\bin\s+(\d{1,4})\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i);
  if (rel) {
    const n = Number(rel[1]);
    const unitMs = /^h/i.test(rel[2]) ? 3600000 : 60000;
    return said(nowMs + n * unitMs);
  }
  const clock = t.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (clock && (clock[2] !== undefined || clock[3] !== undefined)) {
    let hour = Number(clock[1]);
    const minute = clock[2] === undefined ? 0 : Number(clock[2]);
    const half = clock[3] ? clock[3].toLowerCase() : null;
    if (half === 'pm' && hour < 12) hour += 12;
    if (half === 'am' && hour === 12) hour = 0;
    if (hour <= 23 && minute <= 59) {
      const w = wallParts(nowMs, zone);
      let ms = instantOfWall({ year: w.year, month: w.month, day: w.day, hour, minute }, zone);
      if (ms <= nowMs) ms = instantOfWall({ year: w.year, month: w.month, day: w.day + 1, hour, minute }, zone);
      return said(ms);
    }
  }
  return { until: new Date(nowMs + DEFAULT_LIMIT_HOURS * 3600000).toISOString(), source: DEFAULT_SOURCE };
}

function quoteOf(text) {
  const q = plainText(text).trim();
  return q.length > LIMIT_QUOTE_MAX ? q.slice(-LIMIT_QUOTE_MAX) : q;
}

function backPart(family, mark, zone) {
  const src = mark.source === DEFAULT_SOURCE ? `${DEFAULT_SOURCE}: its message named no time` : mark.source;
  return `${family} back about ${clockIn(mark.until, zone)} (${src})`;
}

const n1Text = (id) => `stopped: each of your agents ended on what looks like a limit in this task. Nothing was marked. Try: scarloop agents run --resume ${id}`;

/** One task, start to stop: choose, run, check, classify, go up or stop (see the API notes). */
export async function runTask(input, deps) {
  const table = deps.outcomeTable ?? loadOutcomeTable();
  const list = deps.list;
  const lines = [];
  const say = (t) => lines.push(t);
  const families = list.families.length;
  const maxStarts = 3 + 2 * families + 1;
  const limitCap = 2 * families;
  const folder = input.folder;
  assertHomeApart(deps.home, folder);
  // a goal too long for any prompt is refused before the check and before any harness request (g)
  if (!input.resume) assertGoalFits(input.task);

  let task;
  let blocked = null;
  const check0 = typeof input.check === 'string' && input.check !== '' ? input.check : null;
  if (input.resume) {
    const stored = readTask(deps.home, input.resume);
    const { prev_hash: _p, hash: _h, written_at: _w, ...rest } = stored;
    task = { ...rest, attempts: Array.isArray(rest.attempts) ? [...rest.attempts] : [], mode: input.mode ?? rest.mode, folder };
    assertGoalFits(task.goal);
    // rule 2 of (g) and N5: the stored check runs only after a typed yes or the same --check byte for byte; the size
    // is worked out again from the stored goal (deps.sizeOf, the size table) and must match unless --size is given
    const recomputeSize = (goal) => (typeof deps.sizeOf === 'function' ? deps.sizeOf(goal)?.size : rest.size);
    let recomputed = null;
    const conf = await confirmResume({
      task: rest, flagCheck: check0 ?? undefined, flagSize: input.size, isTerminal: deps.terminal?.isTerminal === true,
      ask: deps.terminal?.ask, recomputeSize: (goal) => { recomputed = recomputeSize(goal); return recomputed; }, print: say,
    });
    if (!conf.ok) {
      say(conf.reason);
      return {
        status: 'stopped', outcome: 'resume_refused', stopReason: null, taskId: task.id,
        taskPath: path.join(deps.home, TASKS_DIR, `${task.id}.json`), attempts: task.attempts,
        starts: task.starts ?? 0, judged: task.judged ?? 0, limit_starts: task.limit_starts ?? 0, precheck: task.precheck ?? null, lines,
      };
    }
    task.check = conf.check;
    // --size given to settle a changed size: the person's size is used (otherwise the stored size stays)
    if (recomputed !== rest.size && typeof input.size === 'string' && input.size !== '') task.size = conf.size;
    // 3.10.1 (b): the size decision is shown once; on resume it is the stored line (the CLI asks for it with input.sized)
    if (input.sized === true) {
      say(task.size === rest.size && typeof rest.why === 'string' && rest.why !== ''
        ? `${rest.why} (from the saved task)`
        : `size: ${task.size}  why: chosen by you (--size ${task.size}) (from the saved task)`);
    }
  } else {
    // input.sized: the decision the CLI already made with the size table (decideSize, with --size when given)
    const made = input.sized && typeof input.sized === 'object' ? input.sized : null;
    const sized = made ?? (input.size ? { size: input.size, why: `size ${input.size} (set with --size)` } : deps.sizeOf?.(input.task));
    if (!sized || !SIZE_ORDER.includes(sized.size)) throw new Error('runTask needs a size (give --size or deps.sizeOf)');
    if (made) say(sized.why); // 3.10.1 step 3: every decision prints exactly one line
    task = {
      id: newTaskId(deps.now), goal: input.task, size: sized.size, why: sized.why, check: check0, mode: input.mode,
      folder, assignee: input.assignee, precheck: null, attempts: [], starts: 0, judged: 0, limit_starts: 0, status: 'running',
    };
  }
  const check = task.check ?? null;
  const taskPath = path.join(deps.home, TASKS_DIR, `${task.id}.json`);
  // the maskers of (g): absent loadSteps means the real built bundle; when they cannot be loaded, every tail and diff
  // is withheld and the route says so
  const maskers = await loadMaskers({ loadSteps: deps.loadSteps });
  if (!maskers) say(MASKERS_MISSING_TEXT);
  const secretPaths = loadSecretPaths();
  let starts = task.starts ?? 0;
  let judged = task.judged ?? 0;
  let limitStarts = task.limit_starts ?? 0;
  const save = () => writeTask(deps.home, { ...task, starts, judged, limit_starts: limitStarts }, { now: deps.now });
  const judgedAt = (s) => task.attempts.some((a) => a.judged === true && a.size === s);
  const sayStoppedWithFile = (head) => {
    say(`${head} Your task, the attempts and their changes are in ${taskPath}; undo with: scarloop undo <restore point>`);
    for (const rp of restorePointsOf(task.attempts)) say(`  undo with: scarloop undo ${rp}`);
  };

  let stopOutcome = null;
  if (blocked) {
    say(blocked);
    stopOutcome = 'refused';
  }

  // the check runs once BEFORE attempt 1, by the host
  if (!blocked && !input.resume && check !== null) {
    const pre = await deps.runCheck(check, folder);
    task.precheck = pre === null ? null : (checkPassedOf(pre) ? 'passed' : 'failed');
    if (task.precheck === 'passed') say(PRECHECK_PASSED_TEXT);
  }
  if (!blocked) await save();

  // one judged start per size per task, across --resume: start at the first size with no judged attempt
  let size = task.size;
  while (size !== undefined && judgedAt(size)) size = SIZE_ORDER[SIZE_ORDER.indexOf(size) + 1];
  if (!blocked && size === undefined) {
    sayStoppedWithFile('stopped: this task already had its one judged attempt at every size up to large.');
    stopOutcome = 'bound';
  }

  const probes = { ...(deps.probes ?? {}) };
  const refused = [];
  const notInstalled = [];
  const limitedHere = []; // families skipped for THIS task after limited_task (a --resume may use them again)
  const zone = typeof deps.zone === 'string' && deps.zone !== '' ? deps.zone : 'UTC';
  const patterns = deps.limitPatterns ?? loadLimitPatterns();

  for (let loop = 0; stopOutcome === null; loop += 1) {
    if (loop >= MAX_LOOP || starts >= maxStarts) {
      sayStoppedWithFile(`stopped: this task reached its bound of ${maxStarts} starts.`);
      stopOutcome = 'bound';
      break;
    }
    // the limited-until marks still in force (f): a family is usable again once its time has passed or it was unlimited
    const marks = readMarks(deps.home, deps.now);
    const usable = list.families.filter((f) => !notInstalled.includes(f) && !limitedHere.includes(f) && !Object.hasOwn(marks, f));
    const anyLimited = list.families.some((f) => limitedHere.includes(f) || Object.hasOwn(marks, f));
    if (usable.length === 0 && anyLimited) {
      const marked = list.families.filter((f) => Object.hasOwn(marks, f));
      if (marked.length > 0) {
        say(`stopped: every agent you connected is at its limit. ${marked.map((f) => backPart(f, marks[f], zone)).join('; ')}.`);
        say(`Your task is saved: scarloop agents run --resume ${task.id}`);
      } else {
        say(n1Text(task.id));
      }
      stopOutcome = 'all_limited';
      break;
    }
    const limitedUntil = { ...(deps.limited ?? {}) };
    for (const [f, m] of Object.entries(marks)) limitedUntil[f] = m.until;
    const picked = chooseModel({
      size, assignee: task.assignee, list, table: deps.modelTable, probes, limited: limitedUntil,
      notInstalled: [...notInstalled, ...limitedHere], refused, now: deps.now,
    });
    for (const w of picked.whyLines) say(w);
    if (!picked.choice) { stopOutcome = picked.stop.kind; break; }
    const choice = picked.choice;
    if (judgedAt(choice.size)) {
      sayStoppedWithFile(`stopped: this task already had its one judged attempt at ${choice.size}.`);
      stopOutcome = 'bound';
      break;
    }
    // the own-model deny check of the chosen id, before the run (d)
    if (isOwnModel(choice.model)) { say(ownModelRefusedText(choice.model)); stopOutcome = 'refused'; break; }
    size = choice.size;
    const n = task.attempts.length + 1;
    // who gets this attempt, told before it starts (the session shows it with the reason)
    deps.onPick?.({ n, size: choice.size, family: choice.family, model: choice.model, last: task.attempts.at(-1) ?? null });
    // the state packet of (g): built from the earlier started attempts, masked, stored, rendered as the prompt
    let packet = null;
    let prompt = task.goal;
    if (task.attempts.length > 0) {
      const tried = task.attempts.filter((a) => a.started).map(packetAttemptOf);
      const built = buildPacket({
        task: task.goal, size: task.size, why: task.why, check, attempts: tried, diff: await diffOfAttempts(deps, folder, tried),
      }, { maskers, secretPaths });
      packet = { ...built, path: taskPath };
      task.v = built.v;
      task.maskers = built.maskers;
      task.diff = built.diff;
      if (tried.length > 0) {
        try {
          prompt = renderPacket(built, { maskers });
        } catch (err) {
          if (!(err instanceof PacketTooLarge)) throw err;
          say(err.message);
          stopOutcome = 'packet_too_large';
          break;
        }
      }
      await save();
    }

    let sawStarted = false;
    let startedModel = null;
    const onEvent = (e) => {
      if (e && e.type === 'started') { sawStarted = true; startedModel = e.model ?? null; starts += 1; }
    };
    const gitBefore = deps.git(folder, GIT_STATUS_ARGS);
    const startedAtMs = deps.now().getTime();
    let r = null;
    let thrown = null;
    try {
      r = await deps.runOne({
        agent: choice.family, model: choice.model, mode: task.mode, folder, prompt, size, packet, onEvent,
        onInterrupt: deps.onInterrupt, terminal: deps.terminal ?? null,
      });
    } catch (err) {
      thrown = err ?? new Error('the run broke');
    }
    const gitAfter = deps.git(folder, GIT_STATUS_ARGS);

    const status = thrown ? null : (r?.status ?? null);
    const body = thrown ? null : (r?.body ?? null);
    const code = thrown
      ? (thrown.acpCode ?? null)
      : (r?.code ?? (status !== 200 && typeof body?.code === 'string' ? body.code : null));
    const confirmed = status === 200 && typeof body?.model === 'string' ? body.model : startedModel;
    // the own-model deny check of the confirmed model, after the run (d)
    const denyHit = typeof confirmed === 'string' && isOwnModel(confirmed);
    const stopReason = status === 200 ? (body?.stopReason ?? null) : null;
    const facts = {
      interrupted: r?.interrupted === true,
      status,
      code,
      started: sawStarted,
      thrown: thrown !== null,
      stopReason,
      denyHit,
      checkGiven: check !== null,
      checkPassed: null,
      checkTimedOut: false,
      precheckPassed: task.precheck === 'passed',
      noChange: status === 200
        ? noChange({ restorePoint: body?.restorePoint ?? null, writes: body?.writes, unasked: body?.unasked, gitBefore, gitAfter })
        : false,
      limitText12: false,
      limitText3: false,
      // an edit refused by the person or a rule: a bigger model would be refused too (row o.r5r stops, never up)
      editRefused: status === 200 && typeof body?.permissions?.refused === 'number' && body.permissions.refused > 0,
    };

    // the limit rule of (f): a pattern hit in exactly one narrow text. Texts 1 and 2 are known before the check;
    // text 3 of a check_failed run only after it.
    const agentText = thrown ? '' : (typeof r?.text === 'string' ? r.text : '');
    const errorText = thrown ? null : (typeof body?.error === 'string' ? body.error : null);
    const scanOf = (checkFailed) => limitText({
      code, error: errorText, started: sawStarted, stopReason, noChange: facts.noChange, checkFailed, text: agentText,
    });
    const hitOf = (s) => s.kind !== null && limitHit(s.text, patterns).hit;
    let scan = thrown ? { kind: null, text: null } : scanOf(false);
    facts.limitText12 = (scan.kind === 'text1' || scan.kind === 'text2') && hitOf(scan);

    // the host runs the check only when the run ended end_turn and none of o.r1 to o.r5 holds
    let checkResult = null;
    if (check !== null && stopReason === 'end_turn') {
      const early = classifyAttempt({ ...facts, checkGiven: false, limitText3: false }, table);
      if (!EARLY_OUTCOMES.includes(early.outcome)) {
        const after = await deps.runCheck(check, folder);
        checkResult = after;
        facts.checkPassed = checkPassedOf(after);
        facts.checkTimedOut = after?.timedOut === true;
      }
    }
    if (!thrown && scan.kind === null && facts.checkPassed === false) scan = scanOf(true);
    facts.limitText3 = scan.kind === 'text3' && hitOf(scan);

    const cls = classifyAttempt(facts, table);
    const restorePoint = body?.restorePoint ?? null;
    const attempt = {
      n, size, agent: choice.family, model: typeof confirmed === 'string' ? confirmed : choice.model, asked: choice.model,
      outcome: cls.outcome, row: cls.row, judged: cls.judged, started: sawStarted, checked: cls.outcome === 'passed',
      restorePoint, stopReason,
      ...(checkResult ? { check: { exitCode: checkResult.exitCode ?? null, timedOut: checkResult.timedOut === true } } : {}),
      ...(checkResult ? { checkTail: maskTail(checkResult.tail, maskers) } : {}),
    };
    const harnessText = cls.row === 'o.r2c' && typeof code === 'string' && table.harnessTexts && Object.hasOwn(table.harnessTexts, code)
      ? table.harnessTexts[code]
      : null;
    const text = harnessText ?? renderText(cls.text, {
      status, code, error: thrown ? thrown.message : body?.error, stopReason, exit: checkResult?.exitCode,
      refused: facts.editRefused ? body.permissions.refused : null,
      family: choice.family, model: choice.model, deny: denyHit ? ownModelRefusedText(confirmed) : '',
    });
    say(`attempt ${n}: ${size}  ${choice.family} ${choice.model}  ${text}`);

    if (cls.judged) judged += 1;
    const isLimit = cls.outcome === 'limited' || cls.outcome === 'limited_task';
    const limitJudged = 0;
    if (isLimit) { limitStarts += 1; judged += limitJudged; }
    let switchWhy = null;
    if (cls.outcome === 'limited') {
      // o.r4 (texts 1 and 2): the family is marked until the reset time its message names (or now + 5 h)
      const reset = parseResetTime(scan.text, { now: deps.now(), zone });
      await markLimited(deps.home, choice.family, reset.until, reset.source);
      switchWhy = `${choice.family} limited until ${clockIn(reset.until, zone)}, ${reset.source === MESSAGE_SOURCE ? 'its message' : 'its message named no time'}: "${quoteOf(scan.text)}"`;
    }
    if (cls.outcome === 'limited_task') {
      // o.r4b (text 3): no mark; the family is skipped for the rest of this task only
      limitedHere.push(choice.family);
      task.skippedThisTask = [...limitedHere];
      switchWhy = `${choice.family} looks limited in this task, its last words: "${quoteOf(scan.text)}"`;
    }
    if (switchWhy !== null) say(`why: switch w${n} (${switchWhy}; a limit is not a failure, size stays ${size})`);
    task.attempts.push(attempt);
    if (sawStarted) {
      const sent = prompt.length;
      const received = agentText.length;
      await appendLedger(deps.home, {
        task: task.id, n, size, family: choice.family, model: attempt.model, asked: choice.model, outcome: cls.outcome,
        judged: cls.judged, checked: attempt.checked, started: true,
        minutes: Math.max(0, Math.round((deps.now().getTime() - startedAtMs) / 60000)),
        sent, received, tokens_est: Math.ceil((sent + received) / 4), ...(typeof code === 'string' ? { code } : {}),
      }, { now: deps.now });
    }
    await save();

    if (cls.next === 'stop') { stopOutcome = cls.outcome; break; }
    if (cls.next === 'done') { stopOutcome = cls.outcome; break; }
    if (cls.next === 'skip_family') { notInstalled.push(choice.family); continue; }
    if (cls.next === 'next_choice') {
      refused.push({ family: choice.family, model: choice.model });
      if (deps.harnessRequest) {
        try {
          probes[choice.family] = await probeFamily({ family: choice.family, folder, harnessRequest: deps.harnessRequest, now: deps.now });
        } catch { /* a failed re-probe keeps the old list */ }
      }
      continue;
    }
    if (cls.next === 'switch_family') {
      // (f): the next family of the SAME person at the SAME size, with the packet; never a size change
      size = choice.size;
      if (limitStarts >= limitCap) { // The bound of 2 x families limit starts
        say(n1Text(task.id));
        stopOutcome = 'all_limited';
        break;
      }
      continue; // every family limited or skipped is the stop at the top of the loop
    }
    // up: not_finished or check_failed, one size up, never past large
    const next = SIZE_ORDER[SIZE_ORDER.indexOf(size) + 1];
    if (next === undefined) {
      sayStoppedWithFile(cls.outcome === 'check_failed' ? 'stopped: the check still fails at large.' : 'stopped: the run did not finish at large.');
      stopOutcome = cls.outcome;
      break;
    }
    say(`why: up e${n} (attempt ${n} at ${size}: ${text})`);
    size = next;
  }

  const last = task.attempts.length ? task.attempts[task.attempts.length - 1] : null;
  const outcome = stopOutcome ?? last?.outcome ?? null;
  const status = outcome === 'passed' ? 'passed' : 'stopped';
  task.status = status;
  if (!blocked) await save();
  return {
    status, outcome, stopReason: last?.stopReason ?? null, taskId: task.id, taskPath, attempts: task.attempts,
    starts, judged, limit_starts: limitStarts, precheck: task.precheck ?? null, lines,
  };
}
