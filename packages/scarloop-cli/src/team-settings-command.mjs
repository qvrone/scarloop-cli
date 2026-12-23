// `scarloop team settings show | set <key> <value> | unset <key>`. It reads and writes the person's OWN personal row
// only. The harness holds the device key and makes the device-signed read and write; this command checks the closed
// schema first, sends {expectedVersion, body}, and reads the row back by value before it says it saved. Words:
// "saved", "read back"; never "approved".
import { routerHomeOf } from './agent-ledger.mjs';
import { canonicalJson } from './team-settings-client.mjs';
import { checkOf, loadSettingsView, notesOf, renderSettings, resolveFromView } from './team-settings-use.mjs';
import { parseMembers } from './team-members.mjs';
import { CHECK_WORDS, MODES, SIZES, validateBody } from './team-settings.mjs';
import { readMarks } from './agent-usage.mjs';
import { NO_SERVER_WORDS } from './local-identity.mjs';

export const SETTINGS_USAGE = 'usage: scarloop team settings show\n'
  + '       scarloop team settings set <key> <value>\n'
  + '       scarloop team settings unset <key>\n'
  + '  keys (your own saved settings; the workspace owner sets the workspace defaults in the panel):\n'
  + '    members <family:model[:review],...>   check <detect|none|npm test|cargo test|go test ./...|pytest|make test>   mode <auto|parallel|serial>\n'
  + '    maxAtOnce <1-3>   review.on <true|false>   review.shareText <true|false>   nesyModel <acp:claude:model>   sizeModels.<small|medium|large> <family:model>\n'
  + '  A command is never saved here: type it with scarloop team --check "<command>".';
const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const KEYS = Object.freeze(['members', 'check', 'mode', 'maxAtOnce', 'review.on', 'review.shareText', 'nesyModel', ...SIZES.map((s) => `sizeModels.${s}`)]);

/** The value text to the stored value, or {error}. */
function parseValue(key, text) {
  if (key === 'members') {
    const r = parseMembers(text);
    return r.ok ? { value: r.members.map((m) => ({ family: m.family, model: m.model, role: m.role })) } : { error: r.error.replace(/^--members/, 'members') };
  }
  if (key === 'check') return CHECK_WORDS.includes(text) ? { value: text } : { error: `check must be one of ${CHECK_WORDS.join(', ')} (a command is typed with scarloop team --check)` };
  if (key === 'mode') return MODES.includes(text) ? { value: text } : { error: `mode must be one of ${MODES.join(', ')}` };
  if (key === 'maxAtOnce') return /^[1-9][0-9]*$/.test(text) ? { value: Number(text) } : { error: 'maxAtOnce must be a whole number from 1 to 3' };
  if (key === 'review.on' || key === 'review.shareText') return text === 'true' || text === 'false' ? { value: text === 'true' } : { error: `${key} must be true or false` };
  if (key === 'nesyModel') return { value: text };
  const parts = text.split(':');
  if (parts.length !== 2) return { error: `${key} must be family:model` };
  return { value: { family: parts[0], model: parts[1] } };
}

const setIn = (body, key, value) => {
  const out = structuredClone(body);
  if (key === 'review.on' || key === 'review.shareText') out.review = { ...(isObj(out.review) ? out.review : {}), [key.slice(7)]: value };
  else if (key.startsWith('sizeModels.')) out.sizeModels = { ...(isObj(out.sizeModels) ? out.sizeModels : {}), [key.slice(11)]: value };
  else out[key] = value;
  return out;
};
const unsetIn = (body, key) => {
  const out = structuredClone(body);
  if (key === 'review.on' || key === 'review.shareText') { if (isObj(out.review)) { delete out.review[key.slice(7)]; if (Object.keys(out.review).length === 0) delete out.review; } }
  else if (key.startsWith('sizeModels.')) { if (isObj(out.sizeModels)) { delete out.sizeModels[key.slice(11)]; if (Object.keys(out.sizeModels).length === 0) delete out.sizeModels; } }
  else delete out[key];
  return out;
};

/** `scarloop team settings ...`. args are what follows "settings". ctx {socket, harnessRequest}; deps as teamCommand's. Returns {code, stdout, stderr}. */
export async function teamSettingsCommand(args, deps, ctx) {
  const usage = (extra) => ({ code: EXIT.USAGE, stdout: '', stderr: SETTINGS_USAGE + '\n' + (extra ? 'scarloop: ' + extra + '\n' : '') });
  const failed = (msg, out = []) => ({ code: EXIT.FAILED, stdout: out.length ? out.join('\n') + '\n' : '', stderr: 'scarloop: ' + msg + '\n' });
  const [sub, key, ...rest] = Array.isArray(args) ? args : [];
  const env = deps.env ?? {};
  const now = typeof deps.now === 'function' ? () => { const v = deps.now(); return v instanceof Date ? v : new Date(v); } : () => new Date();
  const home = routerHomeOf({ env, scarloopHome: deps.home });
  try {
    if (sub === 'show') {
      if (args.length !== 1) return usage('show takes nothing else');
      const view = await loadSettingsView(ctx);
      const limited = Object.keys(readMarks(home, now) ?? {});
      const resolved = resolveFromView({ flags: {}, view, home, limited });
      const check = checkOf(resolved, deps.cwd ?? process.cwd());
      const lines = [...renderSettings(resolved, check), ...notesOf(resolved, view).map((n) => 'note: ' + plain(n))];
      lines.push(view.personal ? `your saved settings: version ${view.personal.version}, ${canonicalJson(view.personal.body)}` : 'your saved settings: none');
      lines.push(view.workspace ? `workspace defaults: version ${view.workspace.version}` : 'workspace defaults: none');
      return { code: EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' };
    }
    if (sub !== 'set' && sub !== 'unset') return usage(sub === undefined ? '' : `unknown settings command ${plain(sub).slice(0, 40)}`);
    if (typeof key !== 'string' || !KEYS.includes(key)) return usage(`the key must be one of: ${KEYS.join(', ')}`);
    if (sub === 'unset' && rest.length !== 0) return usage('unset takes only the key');
    if (sub === 'set' && rest.length !== 1) return usage('set takes the key and one value (quote a value that has spaces)');
    const view = await loadSettingsView(ctx);
    if (view.unanswered) return failed('the harness did not answer: run scarloop start, then try again; nothing was changed');
    if (view.local) return failed('team settings are kept by a Qvrone server, and ' + NO_SERVER_WORDS + '. Nothing was changed; settings for this computer alone go in agents.json');
    if (view.source === 'none' || view.source === 'cache') return failed('the settings could not be read from the Qvrone cloud just now, so nothing was changed; try again when it answers');
    const current = view.personal?.body ?? {};
    let next;
    if (sub === 'set') {
      const v = parseValue(key, rest[0]);
      if (v.error) return usage(v.error);
      next = setIn(current, key, v.value);
    } else {
      if (view.personal === null) return { code: EXIT.OK, stdout: 'nothing saved: you have no saved settings, so there is nothing to unset\n', stderr: '' };
      next = unsetIn(current, key);
    }
    const checked = validateBody(next, { scope: 'personal' });
    if (!checked.ok) return failed(`not saved: ${checked.errors.map(plain).join('; ')}`);
    const r = await ctx.harnessRequest(ctx.socket, 'POST', '/v1/team-settings', { expectedVersion: view.personal?.version ?? 0, body: next }, 15_000);
    if (!r || r.status === 0) return failed('the harness is not running, or stopped answering: run scarloop start; nothing was saved');
    if (r.status === 409) return failed(`your settings changed since you read them (now version ${Number.isInteger(r.body?.version) ? r.body.version : 'newer'}): run scarloop team settings show and try again; nothing was saved`);
    if (r.status === 400) return failed(`not saved: ${plain(Array.isArray(r.body?.errors) ? r.body.errors.join('; ') : r.body?.error ?? 'the settings were refused')}`);
    if (r.status !== 200) return failed(`not saved (${r.status}): ${plain(r.body?.error ?? 'the Qvrone cloud refused it')}`);
    // read back by value: a save counts only once a fresh read returns what was sent
    const back = await loadSettingsView(ctx);
    const same = back.source === 'server' && back.personal !== null && canonicalJson(back.personal.body) === canonicalJson(next);
    if (!same) return failed('saved, but the read-back did not return what was sent; run scarloop team settings show to see what is stored');
    return { code: EXIT.OK, stdout: `${sub === 'set' ? 'saved' : 'removed'} ${key}: version ${back.personal.version}, read back and matches\n`, stderr: '' };
  } catch (err) {
    return failed(plain(err?.message ?? err).slice(0, 400));
  }
}
