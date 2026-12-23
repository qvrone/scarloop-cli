// What `scarloop team` and `scarloop team settings show` do with the saved settings. The harness answers GET
// /v1/team-settings (the two layers and whether they are fresh); this file hands them, the flags and this computer's
// agents.json to the pure resolver (team-settings.mjs), works the check word out, and renders every value with where
// it came from.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACP_AGENTS } from './acp-client.mjs';
import { layerState, malformedNote } from './team-settings-client.mjs';
import { detectCheck } from './team-detect.mjs';
import { localLayerOf, resolveTeamSettings, SIZES } from './team-settings.mjs';
import { memberLabel } from './team-members.mjs';

const SETTINGS_TIMEOUT_MS = 8_000;
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/** D13 words for where a value came from. */
const SOURCE_WORDS = Object.freeze({ flag: 'flag', 'this computer': 'agents.json', personal: 'personal', workspace: 'workspace', 'built-in': 'table', 'not refreshed': 'not refreshed' });
export const sourceWord = (s) => SOURCE_WORDS[s] ?? plain(s);

export const NO_SETTINGS_ANSWER = 'the harness did not answer for the saved settings';

/**
 * The harness's answer for the saved settings: {fresh, source, savedAt, workspace, personal} where each layer is {version, body, updatedAt} or null.
 * Anything but a clear 200 is "not fresh, nothing saved" (D12: the team still starts, narrowed), never an error and never "fresh".
 */
export async function loadSettingsView(ctx) {
  let r = null;
  try { r = await ctx.harnessRequest(ctx.socket, 'GET', '/v1/team-settings', undefined, SETTINGS_TIMEOUT_MS); } catch { r = null; }
  const b = r && r.status === 200 && r.body && typeof r.body === 'object' ? r.body : null;
  if (!b) return { fresh: false, source: 'none', savedAt: null, workspace: null, personal: null, unanswered: true };
  // A layer that is present but malformed is not "nothing saved": the whole view is not fresh and a note names the
  // layer.
  const w = layerState(b.workspace);
  const p = layerState(b.personal);
  const problems = [
    ...(Array.isArray(b.problems) ? b.problems.filter((x) => typeof x === 'string').slice(0, 5) : []),
    ...(w.bad ? [malformedNote('workspace')] : []),
    ...(p.bad ? [malformedNote('personal')] : []),
  ];
  return {
    fresh: b.fresh === true && !w.bad && !p.bad,
    source: b.source === 'server' || b.source === 'cache' ? b.source : 'none',
    savedAt: typeof b.savedAt === 'string' ? b.savedAt : null,
    workspace: w.bad ? null : (b.workspace ?? null),
    personal: p.bad ? null : (b.personal ?? null),
    problems,
    unanswered: false,
    ...(b.local === true ? { local: true } : {}),
  };
}

/** The text of this computer's agents.json, or null when there is no file (the layer exists only if the file does, J16). */
export function agentsRawOf(home) {
  try { return readFileSync(join(home, 'agents.json'), 'utf8'); } catch (err) { if (err && err.code === 'ENOENT') return null; throw err; }
}

/** The pure resolver on what the harness and this computer hold. facts: {notInstalled: [family], limited: [family]}. */
export function resolveFromView({ flags = {}, view, home, notInstalled = [], limited = [] }) {
  const installed = Object.keys(ACP_AGENTS).filter((f) => !notInstalled.includes(f));
  return resolveTeamSettings({
    flags,
    local: localLayerOf(agentsRawOf(home)),
    personal: view.personal?.body ?? null,
    workspace: view.workspace?.body ?? null,
    device: { installed, limited },
    fresh: view.fresh === true,
    savedAt: view.savedAt,
  });
}

/**
 * The check the settings give (D8): a flag command, a closed word, or `detect` worked out from the folder's own files.
 * Returns {command: text|null, source, text}: `command` null means no check (the pieces end unchecked, honestly).
 */
export function checkOf(resolved, folder) {
  const c = resolved.effective.check;
  const source = resolved.sources.check;
  if (c.kind === 'command') return { command: c.value, source, text: plain(c.value) };
  if (c.value === 'none') return { command: null, source, text: 'none' };
  if (c.value === 'detect') {
    const d = detectCheck(folder);
    return d.word === 'none' ? { command: null, source, text: 'none (no check was found in this folder)' } : { command: d.word, source, text: `${d.word} (worked out: ${d.why})` };
  }
  return { command: c.value, source, text: c.value };
}

/** Settings notes for a person: the resolver's, with the "not saved at all" case said plainly. */
export function notesOf(resolved, view) {
  const notes = [...(Array.isArray(view.problems) ? view.problems : [])];
  for (const n of resolved.notes) {
    if (n.startsWith('using settings saved') && view.source === 'none') {
      notes.push('no saved settings could be read, so built-in values are used, review is off, review text is not shared and one agent runs at a time');
    } else notes.push(n);
  }
  if (view.fresh === true && view.source === 'cache') notes.unshift(`the settings could not be refreshed; using the copy saved ${view.savedAt} (less than 15 minutes old)`);
  return notes;
}

/** Every effective value with its source (D13). `check` is checkOf's answer. */
export function renderSettings(resolved, check) {
  const e = resolved.effective;
  const s = resolved.sources;
  const w = (k) => `[${sourceWord(s[k])}]`;
  const lines = ['settings (each value, and where it came from):'];
  lines.push(e.members.length > 0
    ? `  members     ${e.members.map((m) => plain(memberLabel(m))).join(', ')}  ${w('members')}`
    : `  members     none named: the router picks an agent for each piece  ${w('members')}`);
  for (const size of SIZES) {
    const z = e.sizeModels[size];
    lines.push(`  ${size.padEnd(11)} ${z.family ? `${plain(z.family)} ${plain(z.model ?? 'default')}` : 'no agent'}  [${sourceWord(s[`sizeModels.${size}.family`])}${s[`sizeModels.${size}.model`] !== s[`sizeModels.${size}.family`] ? ` / model ${sourceWord(s[`sizeModels.${size}.model`])}` : ''}]${e.members.length > 0 ? '  (used only when no members are named)' : ''}`);
  }
  lines.push(`  check       ${check.text}  [${sourceWord(check.source)}]`);
  lines.push(`  mode        ${e.mode}  ${w('mode')}`);
  lines.push(`  at once     ${e.maxAtOnce}  ${w('maxAtOnce')}`);
  lines.push(`  review      ${e.review.on ? 'on' : 'off'}  ${w('review.on')}`);
  lines.push(`  review text ${e.review.shareText ? 'goes to your panel' : 'not shared'}  ${w('review.shareText')}`);
  lines.push(`  nesy model  ${plain(e.nesyModel)}  ${w('nesyModel')}`);
  return lines;
}
