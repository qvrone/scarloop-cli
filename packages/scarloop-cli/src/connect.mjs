// `scarloop connect <url>` and `/connect <url>`: connect to any OpenAI-compatible model server (a free open model on
// llama.cpp, Ollama, vLLM, LM Studio, a Colab notebook behind a tunnel, ...) with one command.
//
// Order, and why: the URL is checked, the key is asked for (hidden; enter = the server has no key), the server is ASKED
// which models it serves, and only then is anything saved. A wrong key or a wrong URL therefore changes nothing. Saving
// goes through the same path as /login openai (providers.mjs loginProvider): the key to the keychain and read back,
// then the provider and the endpoint to settings.json and read back.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AGENTS, ACP_PROBE_TIMEOUT_MS, CLAUDE_MODEL_ONLY_META, OFFERED_MODEL_ID, agentEnv, onPath, probeAcpModels } from './acp-client.mjs';
import { modelKeystore } from './keystore.mjs';
import { ACP_BILLING_WORDS, ACP_MODELS, checkEndpointUrl, discoverEndpoint, hostOf, MODEL_ID, NO_SERVER_KEY, originOf, PROVIDERS } from './providers.mjs';

/** The key saved for a server that has none: the OpenAI wire still sends a Bearer header, and an empty value cannot be stored. */
export const NO_KEY = NO_SERVER_KEY;
export const CONNECT_USAGE = 'usage: scarloop connect <https-url> [--model <id>] [--env-key]  (the key is typed hidden, or read from stdin; enter = the server has no key; --env-key, on a computer with no keychain: send the one in ' + PROVIDERS.openai.key + ')'
  + ' | scarloop connect <agent> [--model <id>]  (an agent on this computer: ' + Object.keys(ACP_AGENTS).join(', ') + ')';
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/** `connect <target> [--model <id>] [--env-key]`, or {error}. */
export function parseConnect(args) {
  let model = null;
  let envKey = false;
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--model') {
      const v = args[i + 1];
      if (model !== null) return { error: 'give --model once' };
      if (typeof v !== 'string' || v.startsWith('--')) return { error: '--model takes a model id' };
      if (!MODEL_ID.test(v) && !OFFERED_MODEL_ID.test(v)) return { error: 'not a model id: ' + plain(v).slice(0, 60) };
      model = v;
      i += 1;
    } else if (a === '--env-key') envKey = true; // for a server only: an agent has no key here
    else if (a.startsWith('--')) return { error: 'unknown option ' + plain(a).slice(0, 40) };
    else rest.push(a);
  }
  if (rest.length !== 1) return { error: 'give one server URL or one agent name' };
  if (envKey && isAgentName(rest[0])) return { error: '--env-key is for a model server' };
  return { target: rest[0], model, envKey };
}

/** A typed key as it is saved: a trailing newline dropped; nothing typed means the server has no key. */
export const keyOf = (typed) => {
  const k = String(typed ?? '').replace(/[\r\n]+$/, '');
  return k === '' ? NO_KEY : k;
};

/**
 * The connect steps shared by the session and the command line. ctx: {login (cli.mjs providerLogin(deps)), settings
 * (settingsStore)}. discover() changes nothing; save() is the only write.
 */
export function connectOf(deps, { login, settings }) {
  return {
    checkUrl: (url) => checkEndpointUrl(url),
    discover: (url, key) => discoverEndpoint(url, key, { fetch: deps.fetch ?? globalThis.fetch, ...(deps.discoverTimeoutMs ? { timeoutMs: deps.discoverTimeoutMs } : {}) }),
    agents: () => agentsHere(deps.env ?? process.env),
    isAgent: (t) => isAgentName(t),
    agentProblem,
    agentConnectedLines,
    checkAgent: (name) => checkAgent(name, deps),
    saveAgent: (name, model, opts) => saveAgent(name, model, settings, opts),
    canBeModel: (name) => runModelOf(name) !== null,
    /**
     * The key to send to `url`: {key, note} or {error}. A typed key is the key. Nothing typed means the server has none, and
     * then nothing is sent. Only where there is no keychain (the key can only come from the environment) the key set there is
     * used, and only when the person says so (--env-key) or it already belongs to this very server (the saved endpoint, same
     * scheme, host and port, connected with that key). Any other server never gets it: `note` says it was held back.
     */
    async keyHere(key, url, envKey = false) {
      const name = PROVIDERS.openai.key;
      const ks = deps.makeKeystore ? await modelKeystore(deps) : null;
      if (ks?.mode !== 'ephemeral') return envKey ? { error: '--env-key is for a computer with no keychain; here, type the key' } : { key };
      const inEnv = await ks.read(name);
      if (envKey && key !== NO_KEY) return { error: 'give the key by typing it or with --env-key, not both' };
      if (envKey && !inEnv) return { error: name + ' is not set in the environment' };
      if (key !== NO_KEY || !inEnv) return { key };
      const saved = settings.load().endpoint;
      const itsOwn = saved?.envKeyFor === originOf(url); // KEY-1
      if (envKey || itsOwn) return { key: inEnv };
      return { key, note: 'the key in ' + name + ' was not sent to ' + plain(hostOf(url)) + '; if it is meant for that server, add --env-key' };
    },
    /** Saves the endpoint with `chosen` first (the endpoint's first model is its default). Returns loginProvider's result plus {host, model}. */
    async save({ key, baseUrl, models, chosen }) {
      const ordered = [chosen, ...models.filter((m) => m !== chosen)];
      const ks = deps.makeKeystore ? await modelKeystore(deps) : null;
      const noChain = ks?.mode === 'ephemeral';
      const inEnv = noChain && key === await ks.read(PROVIDERS.openai.key);
      const r = await login.save({ provider: 'openai', key: inEnv ? '' : key, envKey: inEnv, baseUrl, models: ordered, ...(noChain && key === NO_KEY ? { noKey: true } : {}) });
      // A default model saved earlier with /settings model (acp:claude, or another id this server also lists) would win
      // over the one chosen here; the person just chose, so the earlier one is cleared and the clearing is read back.
      let cleared = true;
      const now = settings.load();
      if (now.defaultModel !== undefined && now.defaultModel !== chosen) cleared = settings.save({}, ['defaultModel']);
      return { ...r, settingsConfirmed: r.settingsConfirmed && cleared, host: hostOf(baseUrl), model: chosen, others: ordered.slice(1) };
    },
  };
}

/** The plain lines that report a save: what is connected, and what the read-backs confirmed. */
export function connectedLines(r) {
  const ok = r.keyConfirmed && r.settingsConfirmed;
  return [
    (ok ? 'connected to ' : 'NOT fully connected to ') + plain(r.host) + ' · default model ' + plain(r.model),
    ok ? (r.noKey ? 'no key needed; settings' : r.keyInEnv ? 'key taken from the environment (' + PROVIDERS.openai.key + '); settings' : 'key and settings') + ' read back confirmed' : 'key read back ' + (r.keyConfirmed ? 'confirmed' : 'NOT confirmed') + ' · settings read back ' + (r.settingsConfirmed ? 'confirmed' : 'NOT confirmed'),
    ...(r.others.length ? ['it also serves: ' + r.others.map(plain).join(', ') + ' (switch with /model, or keep one with settings model <id>)'] : []),
  ];
}

/**
 * `scarloop connect <url> [--model <id>] [--env-key]`. deps as in cli.mjs; ctx: {login, settings, exit, maxKeyBytes, KeystoreError}.
 * Returns {code, stdout, stderr}. The key is never an argument and never printed.
 */
export async function connectCommand(args, deps, ctx) {
  const { exit } = ctx;
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg + '\n' });
  const p = parseConnect(args);
  if (p.error) return fail(exit.USAGE, p.error + '. ' + CONNECT_USAGE);
  const c = connectOf(deps, ctx);
  if (isAgentName(p.target)) return agentCommand(p, c, exit, activeAgentLabel(ctx.settings));
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(p.target)) {
    return fail(exit.USAGE, 'not a server URL (https://...) or an agent this computer knows (' + Object.keys(ACP_AGENTS).join(', ') + '): ' + plain(p.target).slice(0, 60));
  }
  const u = c.checkUrl(p.target);
  if (u.error) return fail(exit.USAGE, u.error + '; nothing changed');
  let typed;
  try {
    // A terminal gets a hidden prompt (nothing typed is shown); a pipe gives the key on stdin. Never an argument.
    typed = deps.terminal && deps.readSecret
      ? await deps.readSecret('the server\'s API key (hidden; press enter if it has none): ')
      : await deps.readStdin(ctx.maxKeyBytes);
  } catch (error) {
    return fail(exit.KEYSTORE, String(error?.message ?? error).slice(0, 200));
  }
  if (typed === null) return fail(exit.USAGE, 'cancelled; nothing changed');
  const { key, note, error: keyError } = await c.keyHere(keyOf(typed), u.url, p.envKey);
  if (keyError) return fail(exit.USAGE, keyError + '; nothing changed');
  const d = await c.discover(u.url, key);
  if (d.error) return fail(exit.USAGE, plain(d.error).slice(0, 400) + (note ? '. ' + note : '') + '; nothing was saved');
  if (p.model !== null && !d.models.includes(p.model)) {
    return fail(exit.USAGE, hostOf(d.baseUrl) + ' does not serve ' + p.model + ' (it serves: ' + d.models.map(plain).join(', ') + '); nothing was saved');
  }
  let r;
  try {
    r = await c.save({ key, baseUrl: d.baseUrl, models: d.models, chosen: p.model ?? d.models[0] });
  } catch (error) {
    const keystore = ctx.KeystoreError && error instanceof ctx.KeystoreError;
    return fail(keystore ? exit.KEYSTORE : exit.USAGE, plain(String(error?.message ?? error)).slice(0, 200) + '; nothing changed');
  }
  return { code: r.keyConfirmed && r.settingsConfirmed ? exit.OK : exit.KEYSTORE, stdout: connectedLines(r).join('\n') + '\n' + (note ? note + '\n' : ''), stderr: '' };
}

// ---------------------------------------------------------------- agents on this computer (Claude Code, Codex, ...)
// Through the existing ACP layer (acp-client.mjs): the agent is checked the way `scarloop acp list` and the harness's model
// probe (POST /v1/acp-models) check it: on PATH, then one session opened and closed with NO prompt, so no model turn runs
// and nothing is billed. Its models are offered, and the chosen one becomes the run model the way `settings model
// acp:claude` makes it. Only an agent with a row in ACP_MODELS can be the run model: acp:claude today (providers.mjs:
// "acp:codex and the rest are NOT rows until each has had a real check"). The others are checked and named, and the words
// say how to use them (`scarloop acp run`), with nothing changed.

/** The agents of the ACP layer, in its order, and whether each is on this computer. */
export function agentsHere(env = process.env) {
  return Object.entries(ACP_AGENTS).map(([name, a]) => ({ name, label: a.label, installed: onPath(a.command, env) !== null }));
}
export const isAgentName = (t) => typeof t === 'string' && Object.hasOwn(ACP_AGENTS, t);
/** The run-model id an agent can be (acp:claude for claude), or null. */
export const runModelOf = (agent) => Object.keys(ACP_MODELS).find((id) => ACP_MODELS[id].agent === agent) ?? null;

/**
 * Is the agent installed, and does it start? Returns {name, label, installed, started, models, current, error?}. models:
 * what the agent offers (its live list) then its menu in ACP_AGENTS, ids by OFFERED_MODEL_ID only (an id that cannot be
 * asked for is not offered). rows: the agent's own name and words for each. The probe's folder is an empty temp folder, removed after; the gate refuses every read,
 * write and permission.
 */
export async function checkAgent(name, deps = {}) {
  const spec = ACP_AGENTS[name];
  const env = deps.env ?? process.env;
  const base = { name, label: spec.label, command: spec.command, installed: false, started: false, models: [], current: null };
  const command = onPath(spec.command, env);
  if (!command) return base;
  const dir = mkdtempSync(join(tmpdir(), 'scarloop-connect-'));
  try {
    const refuse = (what) => async () => { throw Object.assign(new Error('a connect check ' + what), { code: -32602 }); };
    const p = await (deps.acpProbe ?? probeAcpModels)({
      command, args: spec.args, askMode: spec.askMode ?? null,
      // Claude is checked as the run model opens it: its own tools removed.
      sessionMeta: runModelOf(name) ? CLAUDE_MODEL_ONLY_META : spec.sessionMeta ?? null,
      cwd: dir, env: agentEnv(env, spec), gate: { read: refuse('reads no file'), write: refuse('writes no file'), permission: async () => false },
      timeoutMs: deps.acpProbeTimeoutMs ?? ACP_PROBE_TIMEOUT_MS, clientInfo: { name: 'scarloop', version: '1' },
    });
    const models = [];
    for (const m of [...(p.offered ?? []), ...(spec.models ?? [])]) if (typeof m === 'string' && OFFERED_MODEL_ID.test(m) && !models.includes(m)) models.push(m);
    return { ...base, installed: true, started: true, models, rows: p.rows ?? [], current: typeof p.current === 'string' ? p.current : null };
  } catch (error) {
    return { ...base, installed: true, error: plain(String(error?.message ?? error)).slice(0, 300) };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* a temp folder left behind is harmless */ }
  }
}

/**
 * Makes the agent (and `model`, or null for the agent's own default) the run model. Returns {ok, runModel} read back.
 * asDefault false (/model, which is for this session): only which of the agent's models it runs is saved, not the default.
 */
export function saveAgent(name, model, settings, { asDefault = true } = {}) {
  const runModel = runModelOf(name);
  if (!runModel) return { ok: false, runModel: null };
  const said = settings.load().agentsConnected ?? [];
  const ok = settings.save({ ...(asDefault ? { defaultModel: runModel } : {}), ...(model ? { acpModel: model } : {}), agentsConnected: [...new Set([...said, name])] }, model ? [] : ['acpModel']);
  return { ok, runModel };
}

/** The plain words when an agent is not installed, did not start, or cannot be the run model. Each ends with what changed: nothing. */
export function agentProblem(a) {
  if (!a.installed) return a.label + ' is not installed on this computer (its ACP adapter "' + a.command + '" is not found on your PATH). Install it, then connect again. Nothing changed.';
  if (!a.started) return a.label + ' is installed but did not start: ' + (a.error ?? 'no answer') + '. If it asks you to sign in, open ' + a.label + ' once and sign in, then connect again. Nothing changed.';
  if (!runModelOf(a.name)) {
    return a.label + ' is installed and starts' + (a.models.length ? ' (models: ' + a.models.slice(0, 20).join(', ') + ')' : '') + ', but it cannot be the model for Scarloop\'s own tasks yet: only Claude Code has passed that check.'
      + ' Give it a whole task instead: scarloop acp run ' + a.name + (a.models.length ? ' --model <id>' : '') + ' "<task>". Nothing changed.';
  }
  return null;
}

/**
 * The plain lines after an agent is connected. `active`: the label of the outside agent that does the person's plain
 * tasks (their own /agent choice or saved defaultAgent), or null for Scarloop's own agent. Decision: connect never
 * silently changes the person's own /agent choice; it saves the agent as Scarloop's model only, so with an outside
 * agent active the words say who still does the plain tasks and how to change it, never "your next tasks run on it".
 */
export function agentConnectedLines(a, model, ok, active = null) {
  const other = typeof active === 'string' && active !== '';
  return [
    (ok ? 'connected to ' : 'NOT connected to ') + a.label + ' · model ' + (model ?? (a.current ? a.current + ' (its own default)' : 'its own default')) + ' · checked OK',
    !ok ? 'the setting was NOT confirmed by the read-back'
      : other ? 'saved as Scarloop\'s model (setting read back confirmed)' : 'your next tasks run on it (setting read back confirmed)',
    ...(other ? [plain(active) + ' still does the plain tasks (your agent choice is unchanged); to have Scarloop do them on ' + a.label + ', in a session: /agent scarloop'] : []),
    ACP_BILLING_WORDS,
  ];
}

/** The label of the outside agent in settings.defaultAgent, or null (absent, 'scarloop', or not an agent this computer knows). */
function activeAgentLabel(settings) {
  let d = null;
  try { d = settings?.load?.().defaultAgent ?? null; } catch { d = null; }
  return typeof d === 'string' && d !== 'scarloop' && isAgentName(d) ? ACP_AGENTS[d].label : null;
}

async function agentCommand(p, c, exit, active = null) {
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg + '\n' });
  const a = await c.checkAgent(p.target);
  const problem = agentProblem(a);
  if (problem) return fail(a.installed && !a.started ? exit.RUN_NOT_VERIFIED : exit.USAGE, problem);
  if (p.model !== null && !a.models.includes(p.model)) {
    return fail(exit.USAGE, a.label + ' does not offer ' + p.model + ' (it offers: ' + (a.models.join(', ') || 'none') + '); nothing changed');
  }
  const r = c.saveAgent(p.target, p.model);
  return { code: r.ok ? exit.OK : exit.KEYSTORE, stdout: agentConnectedLines(a, p.model, r.ok, active).join('\n') + '\n', stderr: '' };
}
