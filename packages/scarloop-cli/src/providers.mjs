// Which model provider the harness uses, and the person's model settings.
//
//   /login [sarvam|anthropic|openai]   (and `scarloop login <provider>`)  choose the provider; the key is typed at a hidden
//                                      prompt straight into the keychain (never shown, never logged, never in a file)
//   /settings                          (and `scarloop settings`)  compaction %, default model, per-model context windows
//
// Where things live:
//   - keys: the OS keychain only (keystore.mjs), one name per provider (PROVIDERS[p].key);
//   - <scarloop home>/settings.json (0600): {compactAt, provider, endpoint?: {baseUrl, models}, defaultModel?};
//   - <scarloop home>/models.json (0600): {models: {<id>: {contextWindow}}}.
// Every write is read back before it is reported, and what is reported names what was confirmed. The AI has no tool
// for any of this: a provider, a key or a model setting is the person's choice, never a step a run can take.
// The provider is only the model: every tool call it proposes meets the same gate, read-back and signed audit.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// The provider is built from this imported MODULE (never a file path), so it works from dist/ in the repo and from a
// packaged install with no libs/ or packages/ folder (src/ ships beside dist/).
import * as defaultAcpClient from './acp-client.mjs';
import { effortRowOf, isUnpinnedEffort, OFFERED_MODEL_ID } from './acp-client.mjs';

/** The key sent to an OpenAI-compatible server that has none (the client needs some word there). */
export const NO_SERVER_KEY = 'none';

export const PROVIDERS = Object.freeze({
  sarvam: Object.freeze({ label: 'Sarvam', key: 'SARVAM_API_KEY' }),
  anthropic: Object.freeze({ label: 'Anthropic', key: 'ANTHROPIC_API_KEY' }),
  openai: Object.freeze({ label: 'OpenAI-compatible endpoint', key: 'OPENAI_COMPAT_API_KEY' }),
});
export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));
export const DEFAULT_PROVIDER = 'sarvam';
export const MODEL_ID = /^[A-Za-z0-9._:/@-]{1,128}$/;
export const MAX_ENDPOINT_MODELS = 20;
/** A context window override, in tokens. */
export const CONTEXT_WINDOW_RANGE = Object.freeze([1_000, 10_000_000]);

/**
 * The model a coding run uses when none is chosen, on Sarvam. Measured on the tinykv Rust project:
 * deepseekv4.1-flash-1017 (Sarvam-hosted) finished tasks 2-4 end to end; sarvam-105b lost its way. Still Sarvam's API
 * and key; `--model`, /model or /settings model picks another.
 */
export const CODING_DEFAULT_MODEL = 'deepseekv4.1-flash-1017';

/**
 * Models that are the person's own outside agent, not a Scarloop provider. One frozen table; `acp:codex` and the rest
 * are NOT rows until each has had a real check (the provider class refuses any agent but claude).
 */
export const ACP_MODELS = Object.freeze({ 'acp:claude': Object.freeze({ agent: 'claude' }) });
export const isAcpModel = (id) => typeof id === 'string' && Object.hasOwn(ACP_MODELS, id);
/** The words for billing: what is true. Claude Code uses whatever it is signed in with; Scarloop cannot tell which, nor the amount. */
export const ACP_BILLING_WORDS = 'billing is whatever your Claude sign-in uses (subscription limits or API credits); Scarloop cannot see the amount';
/** A ledger placeholder (the RLM tree needs SOME price; a packaged install has no config/ folder to read one from). Not a cost. Equals config/model-prices.json. */
export const ACP_NOMINAL_PRICE = Object.freeze({ inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 });
/** One loop round, in ms. ESTIMATE (nobody has measured a coding round yet); the provider's own default of 240 s is nearly the whole run deadline. */
export const ACP_ROUND_MS = 120_000;
/** Hard per-run caps (ESTIMATES until the first real run replaces them): prompts sent, agent processes started, and the tighter prompt cap for unattended runs. */
export const ACP_RUN_MAX_PROMPTS = 80;
export const ACP_MAX_RUN_SESSIONS = 6;
export const ACP_UNATTENDED_MAX_PROMPTS = 30;
export const ACP_UNATTENDED_WARNING = 'this uses your own Claude sign-in with nobody watching; billing is your Claude sign-in\'s';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
/** The endpoint's base URL as it will be used, or {error}: https anywhere, http only on this computer; no credentials, query or fragment. */
export function checkEndpointUrl(raw) {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 300) return { error: 'the endpoint must be a URL of at most 300 characters' };
  let u;
  try { u = new URL(raw.trim()); } catch { return { error: 'the endpoint is not a URL' }; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) return { error: 'the endpoint must use https (http only on this computer: 127.0.0.1 or localhost)' };
  if (u.username || u.password) return { error: 'the endpoint must not carry a user name or password (the key is asked for separately)' };
  if (u.search || u.hash) return { error: 'the endpoint must not have a query or fragment' };
  return { url: u.toString().replace(/\/+$/, '') };
}

/** The endpoint models as typed ("a b" or "a,b"), or {error}. */
export function checkModelList(raw) {
  const ids = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (!ids.length) return { error: 'name at least one model id the endpoint serves' };
  if (ids.length > MAX_ENDPOINT_MODELS) return { error: 'at most ' + MAX_ENDPOINT_MODELS + ' model ids' };
  const bad = ids.find((m) => !MODEL_ID.test(m));
  if (bad !== undefined) return { error: 'not a model id: ' + bad.slice(0, 60) };
  return { models: [...new Set(ids)] };
}

/** How long `scarloop connect` waits for one models list (a Colab T4 behind a quick tunnel can take seconds to answer). */
export const DISCOVER_TIMEOUT_MS = 20_000;
/** The most of a models list read: a real list is a few KB; anything far larger is not one. */
const MAX_MODELS_BODY_CHARS = 1_000_000;

/** The model ids in a models list: OpenAI's {data:[{id}]}, or Ollama / llama.cpp's {models:[{name|model}]}. Strings too. */
function modelIdsOf(body) {
  const rows = Array.isArray(body?.data) && body.data.length ? body.data : Array.isArray(body?.models) ? body.models : [];
  const ids = [];
  for (const r of rows) {
    const id = typeof r === 'string' ? r : [r?.id, r?.model, r?.name].find((x) => typeof x === 'string' && x.trim() !== '');
    if (typeof id === 'string' && MODEL_ID.test(id.trim()) && !ids.includes(id.trim())) ids.push(id.trim());
  }
  return ids;
}

/**
 * `scarloop connect <url>`: ask an OpenAI-compatible server which models it serves, BEFORE anything is saved. Tries
 * GET <url>/models, then GET <url>/v1/models (unless the URL already ends in /v1). The key goes only in the
 * Authorization header, a redirect is refused (it would carry the key to another host), and no message names the key.
 * Returns {baseUrl, models} (baseUrl is the one that answered: the one /chat/completions is under) or {error}.
 */
export async function discoverEndpoint(url, key, { fetch = globalThis.fetch, timeoutMs = DISCOVER_TIMEOUT_MS } = {}) {
  const u = checkEndpointUrl(url);
  if (u.error) return { error: u.error };
  const host = hostOf(u.url);
  const bases = /\/v1$/.test(new URL(u.url).pathname) ? [u.url] : [u.url, u.url + '/v1'];
  const tried = [];
  for (const base of bases) {
    const path = new URL(base + '/models').pathname;
    let res;
    try {
      res = await fetch(base + '/models', { method: 'GET', headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const why = String(e?.cause?.message ?? e?.message ?? '');
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') tried.push(path + ': no answer within ' + Math.round(timeoutMs / 1000) + ' seconds');
      else if (/redirect/i.test(why)) tried.push(path + ': it sent the request on to another address, which is not followed (the key would go with it)');
      else tried.push(path + ': could not be reached' + (typeof e?.cause?.code === 'string' && /^[A-Z_]{2,40}$/.test(e.cause.code) ? ' (' + e.cause.code + ')' : ''));
      continue;
    }
    if (res.status === 401 || res.status === 403) return { error: 'the server at ' + host + ' refused the key (' + res.status + '); check the key and try again' };
    if (!res.ok) { tried.push(path + ': answered ' + res.status); continue; }
    let body;
    try {
      const text = await res.text();
      if (text.length > MAX_MODELS_BODY_CHARS) { tried.push(path + ': the answer is too large to be a models list'); continue; }
      body = JSON.parse(text);
    } catch { tried.push(path + ': the answer is not a models list (not JSON)'); continue; }
    const ids = modelIdsOf(body).slice(0, MAX_ENDPOINT_MODELS);
    if (!ids.length) { tried.push(path + ': it lists no models'); continue; }
    const m = checkModelList(ids);
    if (m.error) { tried.push(path + ': ' + m.error); continue; }
    return { baseUrl: base, models: m.models };
  }
  return { error: 'no models list found at ' + host + ' (' + tried.join('; ') + ')' };
}

/** The provider fields of settings.json, checked; anything not valid is dropped (so a read-back of it fails). */
export function cleanProviderSettings(v) {
  const out = {};
  if (PROVIDER_IDS.includes(v?.provider)) out.provider = v.provider;
  if (v?.endpoint && typeof v.endpoint === 'object') {
    const u = checkEndpointUrl(v.endpoint.baseUrl);
    const m = checkModelList(v.endpoint.models);
    if (u.url && m.models && u.url === v.endpoint.baseUrl) out.endpoint = { baseUrl: u.url, models: m.models, ...(v.endpoint.noKey === true ? { noKey: true } : {}),
      ...(typeof v.endpoint.envKeyFor === 'string' ? { envKeyFor: v.endpoint.envKeyFor } : {}) };
  }
  if (typeof v?.defaultModel === 'string' && MODEL_ID.test(v.defaultModel)) out.defaultModel = v.defaultModel;
  // `scarloop connect claude --model <id>`: which of Claude Code's own models the acp:claude run model asks for (null: its default).
  if (typeof v?.acpModel === 'string' && OFFERED_MODEL_ID.test(v.acpModel)) out.acpModel = v.acpModel;
  return out;
}

/** The provider in use: the saved one, or Sarvam (also when OpenAI-compatible is saved without a valid endpoint). */
export function providerOf(settings) {
  const p = settings?.provider;
  if (p === 'openai' && !settings?.endpoint) return DEFAULT_PROVIDER;
  return PROVIDER_IDS.includes(p) ? p : DEFAULT_PROVIDER;
}

/** Sarvam's catalogue entries that can call tools (a run needs tools). */
export function sarvamToolModels(runtime) {
  return Object.entries(runtime.SARVAM_MODELS ?? {}).filter(([, m]) => m.tools).map(([id]) => id).sort();
}

/**
 * The models a run may use with the provider in use, and the defaults: `coding` for a run in a project folder, `chat`
 * for a notes/web run (null = the provider's own default). A saved default model (/settings model) wins when the
 * provider serves it.
 */
export function modelChoices(runtime, settings) {
  const provider = providerOf(settings);
  let models;
  let coding;
  let chat;
  if (provider === 'anthropic') {
    models = Object.keys(runtime.ANTHROPIC_MODELS ?? {}).sort();
    coding = chat = models.includes(runtime.DEFAULT_ANTHROPIC_CHAT_MODEL) ? runtime.DEFAULT_ANTHROPIC_CHAT_MODEL : (models[0] ?? null);
  } else if (provider === 'openai') {
    models = [...settings.endpoint.models];
    coding = chat = models[0] ?? null;
  } else {
    models = sarvamToolModels(runtime);
    coding = models.includes(CODING_DEFAULT_MODEL) ? CODING_DEFAULT_MODEL : null;
    chat = null;
  }
  // The owner's own outside agent is a model of EVERY provider: a saved acp default must never be dropped or silently ignored
  // (an ignored one would fall back to a Scarloop model), and a missing adapter must refuse at run time.
  models = [...models, ...Object.keys(ACP_MODELS).filter((id) => !models.includes(id))];
  const saved = typeof settings?.defaultModel === 'string' && models.includes(settings.defaultModel) ? settings.defaultModel : null;
  if (saved) coding = chat = saved;
  return { provider, label: PROVIDERS[provider].label, models, coding, chat, savedDefault: saved };
}

/** The header's words for the provider and model in use: an acp model is the person's own Claude sign-in, never "Sarvam". */
export const ACP_HEADER_LABEL = 'Claude Code (your sign-in)';
export function headerModelInfo(choices) {
  const model = choices.coding ?? choices.chat ?? null;
  return (isAcpModel(model) ? ACP_HEADER_LABEL : choices.label) + ' · ' + (model ?? 'its default');
}

export class NoModelKey extends Error {}
/** acp:claude chosen but its adapter is not on PATH. A NoModelKey, so every route answers 412 and the run never starts. */
export class AcpNotReady extends NoModelKey {}

/**
 * Token counts as Claude itself reported them (acp-client tokenCountOf, one per prompt), summed. `reported` and
 * `unreported` count the prompts with and without a count; `source` is the last reported one's ('usage' or 'quota').
 */
export const emptyTokens = () => ({ input: 0, cachedRead: 0, cachedWrite: 0, output: 0, reported: 0, unreported: 0, source: null });
export function addTokens(t, c) {
  if (!c) { t.unreported += 1; return t; }
  t.input += c.input; t.cachedRead += c.cachedRead; t.cachedWrite += c.cachedWrite; t.output += c.output;
  t.reported += 1; t.source = c.source;
  return t;
}
const diffTokens = (now, was) => ({ input: now.input - was.input, cachedRead: now.cachedRead - was.cachedRead, cachedWrite: now.cachedWrite - was.cachedWrite,
  output: now.output - was.output, reported: now.reported - was.reported, unreported: now.unreported - was.unreported, source: now.reported > was.reported ? now.source : null });
/**
 * The `usage` of an acp chat result or run: `{ totalTokens, input, cachedRead, cachedWrite, output, source }` with
 * totalTokens the sum of the four (so old readers keep working), or `{ totalTokens: 0, source: 'not_reported' }` when no
 * prompt reported a count. Never an estimate. `unreported` (when > 0) says how many prompts sent nothing.
 */
export function usageOf(t) {
  if (!t || !t.reported) return { totalTokens: 0, source: 'not_reported', ...(t?.unreported ? { unreported: t.unreported } : {}) };
  return { totalTokens: t.input + t.cachedRead + t.cachedWrite + t.output, input: t.input, cachedRead: t.cachedRead, cachedWrite: t.cachedWrite, output: t.output,
    source: t.source, ...(t.unreported ? { unreported: t.unreported } : {}) };
}

/**
 * The acp provider for one run: AcpProvider over a counting view of the ACP client module. The view (a) gives the model session
 * the REMOVAL table (CLAUDE_MODEL_ONLY_META) instead of the outside-agent one, (b) counts what really happened (agent processes
 * started, prompts sent, provider calls) and the model the agent reports, and (c) stops the run at the hard caps with
 * ACP_RUN_CAP (a harness error: never the model's failure, never retried, never handed to another model).
 * The returned object is a provider (`name`, `chat`) plus `acp`: {stats(), unattended(), pool}.
 */
function buildAcpProvider({ runtime, acpClient, id, env, limits, agentModel = null }) {
  const agent = ACP_MODELS[id].agent;
  const real = acpClient.ACP_AGENTS[agent];
  const caps = { prompts: limits?.prompts ?? ACP_RUN_MAX_PROMPTS, sessions: limits?.sessions ?? ACP_MAX_RUN_SESSIONS };
  const n = { sessions: 0, prompts: 0, chats: 0 };
  const warnings = [];
  const roundMs = [];
  let effortPinned = null; // The level the person pinned for the run's own sessions (never the door's)
  let lastEffort = null;
  let onStage = null; // The harness's listener for "the agent's process is opening" (set per run, through provider.acp.onStage)
  let reportedModel = null;
  const tally = emptyTokens(); // The run's real token counts, summed over every prompt's own report
  const cap = (what, used, max) => new runtime.AcpHarnessError('ACP_RUN_CAP', `this run reached its limit of ${max} ${what} on your Claude sign-in (${used} used); it stops here and does not switch to another model`);
  const client = {
    ...acpClient,
    ACP_AGENTS: { ...acpClient.ACP_AGENTS, [agent]: { ...real, sessionMeta: acpClient.CLAUDE_MODEL_ONLY_META } },
    async openAcpSession(options) {
      if (n.sessions >= caps.sessions) throw cap('agent processes', n.sessions, caps.sessions);
      n.sessions += 1;
      try { onStage?.('open'); } catch { /* a listener never fails a run */ }
      // `scarloop connect claude --model <id>`: the run's sessions ask the agent for that model. openAcpSession switches to it
      // and refuses the run when the agent does not confirm it (never a quiet run on another model).
      const withModel = agentModel && options.model == null ? { ...options, model: agentModel } : options;
      const session = await acpClient.openAcpSession(effortPinned ? { ...withModel, effort: effortPinned } : withModel);
      if (session.effort) { lastEffort = session.effort; try { onStage?.('effort', session.effort); } catch { /* a listener never fails a run */ } }
      try { onStage?.('opened'); } catch { /* a listener never fails a run */ }
      reportedModel ??= session.reportedModel ?? null;
      return {
        get sessionId() { return session.sessionId; },
        get configOptions() { return session.configOptions ?? null; },
        get effort() { return session.effort ?? null; },
        prompt: async (text, o) => {
          if (n.prompts >= caps.prompts) throw cap('prompts', n.prompts, caps.prompts);
          n.prompts += 1;
          const out = await session.prompt(text, o);
          addTokens(tally, out?.tokens ?? null); // Claude's own count for this turn, or one more "not reported"
          return out;
        },
        close: () => session.close(),
        get closed() { return session.closed; },
      };
    },
    // One-shot (the front door, and any call outside a run's scope): the same counted session, opened, prompted once, closed.
    async runAcpSession({ prompt, signal, ...open }) {
      const session = await client.openAcpSession({ ...open, signal });
      try { return await session.prompt(prompt); } finally { session.close(); }
    },
  };
  const inner = new runtime.AcpProvider({ agent, modelId: id, client, timeoutMs: limits?.roundMs ?? ACP_ROUND_MS, env, continuationMatch: 'ids' });
  return {
    name: inner.name,
    // One loop round as the loop sees it (a form repair included), in ms, from the start of the call to its end or
    // failure. The first one carries the agent's cold start. Recorded so the first real run can replace the
    // ACP_ROUND_MS estimate with a measurement. The result's `usage` is Claude's own count for the prompts of THIS
    // call (never the inner provider's estimate).
    async chat(request) {
      n.chats += 1;
      const t0 = Date.now();
      const before = { ...tally };
      try {
        const r = await inner.chat(request);
        return r && typeof r === 'object' ? { ...r, usage: usageOf(diffTokens(tally, before)) } : r;
      } finally { if (roundMs.length < ACP_RUN_MAX_PROMPTS * 2) roundMs.push(Date.now() - t0); }
    },
    acp: {
      /** Tighten to the unattended cap (schedules and autonomous runs: nobody is watching). */
      unattended() { caps.prompts = Math.min(caps.prompts, limits?.unattendedPrompts ?? ACP_UNATTENDED_MAX_PROMPTS); if (!warnings.length) warnings.push(ACP_UNATTENDED_WARNING); },
      stats: () => ({ agent, effort: lastEffort ? { ...lastEffort, asked: effortPinned } : effortPinned ? { asked: effortPinned } : null, sessions: n.sessions, prompts: n.prompts, chats: n.chats, roundMs: [...roundMs], reportedModel, cap: { ...caps }, tokens: usageOf(tally), billing: 'your Claude sign-in; amount not visible', ...(warnings.length ? { warnings: [...warnings] } : {}) }),
      pool: inner.pool,
      /** Pin an effort level for this run's own sessions (null: the agent's own). Called after the door, so the door keeps its default. */
      setEffort(level) { effortPinned = isUnpinnedEffort(level) ? null : String(level); },
      /**
       * 4.3 source B: open a session, read the effort levels the agent offers, close it. No prompt is sent, so no
       * model turn runs. Counted like any session (it takes one of the process slots, and is refused when they are
       * used).
       */
      async probe({ cwd, signal } = {}) {
        if (n.sessions >= caps.sessions) throw cap('agent processes', n.sessions, caps.sessions);
        n.sessions += 1;
        const refuse = async () => { throw Object.assign(new Error('no files here'), { code: -32602 }); };
        const session = await acpClient.openAcpSession({ command: real.command, args: real.args, askMode: real.askMode ?? null, sessionMeta: acpClient.CLAUDE_MODEL_ONLY_META,
          cwd, env: acpClient.agentEnv ? acpClient.agentEnv(env, real) : env, timeoutMs: 20_000, signal, gate: { read: refuse, write: refuse, permission: async () => false } });
        try { return session.effort ?? effortRowOf(session.configOptions); } finally { session.close(); }
      },
      /** `fn('open')` is called when the agent's process starts opening (the harness turns it into a stage event). */
      onStage(fn) { onStage = typeof fn === 'function' ? fn : null; },
    },
  };
}

/**
 * The provider object for one run. `model` is one of modelChoices().models (the route checks it) or null for the
 * provider's own default. The key is read from the keychain at the moment of the run, never cached here.
 * A context window from models.json: Anthropic enforces it itself (its own token count, before generating);
 * Sarvam and an OpenAI-compatible endpoint get the harness's guard (runtime withContextWindow).
 */
export async function makeModelProvider({ runtime, keys, settings, windows = {}, model = null, env = process.env, acpClient = defaultAcpClient, acpLimits = null }) {
  // Decided by the MODEL, before any key is read. No key of any provider is touched, and nothing here can fall through
  // to one: a missing adapter or a failure later ends the run with the acp error (never a quiet switch to Sarvam).
  const wanted = model ?? modelChoices(runtime, settings).chat;
  if (isAcpModel(wanted)) {
    const spec = acpClient.ACP_AGENTS[ACP_MODELS[wanted].agent];
    if (!acpClient.onPath(spec.command, env)) {
      throw new AcpNotReady(wanted + ' needs Claude Code\'s ACP adapter (' + spec.command + ') on PATH, and you signed in to Claude Code on this computer: install it, then run again. Nothing ran, and no other model was tried.');
    }
    return buildAcpProvider({ runtime, acpClient, id: wanted, env, limits: acpLimits, agentModel: typeof settings?.acpModel === 'string' && OFFERED_MODEL_ID.test(settings.acpModel) ? settings.acpModel : null });
  }
  const provider = providerOf(settings);
  const keyName = PROVIDERS[provider].key;
  // noKey: a server that needs none, saved on a computer with no keychain to note that in (connect.mjs). It gets none, whatever
  // key the environment holds: that key is another server's.
  const own = provider === 'openai' ? settings.endpoint : null;
  const apiKey = own?.noKey ? NO_SERVER_KEY : await keys.read(keyName).catch(() => null);
  // The one place where the key of the environment goes into a request. It goes only to the server the person named
  // for it (connect --env-key), whatever else led here: a typed address, an edited settings file, a keychain that
  // stopped working.
  if (own && apiKey && !own.noKey && keys.mode === 'ephemeral' && own.envKeyFor !== originOf(own.baseUrl)) {
    throw new NoModelKey('the key in ' + keyName + ' was not given for ' + hostOf(own.baseUrl) + ', so nothing was sent. If it is that server\'s key: scarloop connect ' + own.baseUrl + ' --env-key');
  }
  if (!apiKey) {
    throw new NoModelKey(keys.mode === 'ephemeral'
      ? 'no ' + keyName + ': this computer has no keychain, so set it as an environment variable and start Scarloop again (scarloop shutdown, then scarloop start), or use your own model server: scarloop connect <url>'
      : 'no ' + keyName + ' in the keychain: run /login (or scarloop login ' + provider + '), or use your own model server: /connect <url>');
  }
  const id = model ?? modelChoices(runtime, settings).chat;
  const window = id && Number.isSafeInteger(windows[id]?.contextWindow) ? windows[id].contextWindow : null;
  if (provider === 'anthropic') {
    const ceiling = runtime.ANTHROPIC_MODELS?.[id]?.contextWindowTokens ?? 200_000;
    return new runtime.AnthropicProvider({ apiKey, ...(id ? { model: id } : {}), ...(window ? { contextWindowTokens: Math.min(window, ceiling) } : {}) });
  }
  const p = provider === 'openai'
    ? new runtime.OpenAICompatibleProvider({ apiKey, baseUrl: settings.endpoint.baseUrl, model: id })
    : new runtime.SarvamProvider({ apiKey, ...(id ? { model: id } : {}), ...(env.SCARLOOP_SARVAM_BASE_URL ? { baseUrl: env.SCARLOOP_SARVAM_BASE_URL } : {}) });
  return window ? runtime.withContextWindow(p, id, window) : p;
}

/** <scarloop home>/models.json (0600): {models: {<id>: {contextWindow}}}. Written whole through a rename and read back. */
export function modelsStore(scarloopHome) {
  const file = join(scarloopHome, 'models.json');
  const load = () => {
    let v = {};
    try { v = JSON.parse(readFileSync(file, 'utf8')); } catch { v = {}; }
    const models = {};
    const raw = v && typeof v === 'object' && v.models && typeof v.models === 'object' && !Array.isArray(v.models) ? v.models : {};
    for (const [id, m] of Object.entries(raw)) {
      const n = m?.contextWindow;
      if (MODEL_ID.test(id) && Number.isSafeInteger(n) && n >= CONTEXT_WINDOW_RANGE[0] && n <= CONTEXT_WINDOW_RANGE[1]) models[id] = { contextWindow: n };
    }
    return { models };
  };
  return {
    file, load,
    /** Sets (a whole number of tokens) or clears (null) one model's window. Returns whether the read-back shows it. */
    setWindow(id, tokens) {
      if (!MODEL_ID.test(String(id))) return false;
      const next = load();
      if (tokens === null) delete next.models[id];
      else next.models[id] = { contextWindow: tokens };
      mkdirSync(scarloopHome, { recursive: true, mode: 0o700 });
      const tmp = file + '.' + process.pid + '.tmp';
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      const back = load().models[id];
      return tokens === null ? back === undefined : back?.contextWindow === tokens;
    },
  };
}

/**
 * /login: store the provider's key and make the provider the one in use. The key goes to the keychain first and is
 * read back and compared there (the comparison result is all that leaves this function); only a confirmed key
 * switches the provider, and the switch is read back too. `key === ''` keeps the key already stored (refused if none);
 * on a computer with no keychain that is the one in the environment. `noKey`: the endpoint needs none. `envKey`: the person
 * said that the key in the environment is this endpoint's (connect --env-key).
 * Returns {provider, label, keyStored, keyConfirmed, settingsConfirmed, model} or throws {message}.
 */
export async function loginProvider({ provider, key, baseUrl, models, noKey = false, envKey = false, keystore, settings, runtime }) {
  if (!PROVIDER_IDS.includes(provider)) throw new Error('choose sarvam, anthropic or openai');
  const keyName = PROVIDERS[provider].key;
  let endpoint;
  if (provider === 'openai') {
    const u = checkEndpointUrl(baseUrl);
    if (u.error) throw new Error(u.error);
    const m = checkModelList(models);
    if (m.error) throw new Error(m.error);
    endpoint = { baseUrl: u.url, models: m.models, ...(noKey ? { noKey: true } : {}) };
    // "keep the key" never moves a key to another server.
    if (!noKey && (key === '' || key === null || key === undefined)) {
      const was = settings.load().endpoint;
      const here = originOf(u.url);
      if (keystore.mode === 'ephemeral') {
        if (!envKey && was?.envKeyFor !== here) throw new Error('the key in ' + keyName + ' was not given for ' + hostOf(u.url) + '; if it is that server\'s key, use scarloop connect <url> --env-key');
        endpoint.envKeyFor = here;
      } else if (was && originOf(was.baseUrl) !== here && await keystore.has(keyName).catch(() => false)) {
        throw new Error('the stored key was given for ' + hostOf(was.baseUrl) + '; type the key for ' + hostOf(u.url));
      }
    }
  }
  let keyStored = false;
  let keyConfirmed;
  if (noKey && endpoint) keyConfirmed = true; // the server has no key: nothing to store or to read back
  else if (key === '' || key === null || key === undefined) {
    keyConfirmed = Boolean(await keystore.read(keyName).catch(() => null));
    if (!keyConfirmed) throw new Error('no key typed, and none is stored for ' + PROVIDERS[provider].label);
  } else {
    if (keystore.mode !== 'keychain') {
      throw new Error('this computer has no keychain, and Scarloop keeps no model key in a file: set ' + keyName + ' as an environment variable, then do this again with the key left empty');
    }
    await keystore.set(keyName, key);
    keyStored = true;
    keyConfirmed = (await keystore.read(keyName)) === key;
    if (!keyConfirmed) throw new Error('the keychain did not give the key back as typed; the provider was not changed');
  }
  const before = settings.load();
  const patch = { provider, ...(endpoint ? { endpoint } : {}) };
  // A saved default model the new provider does not serve would be ignored; keep it out of the way, said plainly.
  const nextChoices = runtime ? modelChoices(runtime, { ...before, ...patch }) : null;
  const dropDefault = Boolean(nextChoices && before.defaultModel && !nextChoices.models.includes(before.defaultModel));
  const settingsConfirmed = settings.save(patch, dropDefault ? ['defaultModel'] : []);
  return { provider, label: PROVIDERS[provider].label, keyStored, ...(noKey ? { noKey: true } : {}), ...(keystore.mode === 'ephemeral' ? { keyInEnv: true } : {}), keyConfirmed, settingsConfirmed, droppedDefault: dropDefault ? before.defaultModel : null,
    model: nextChoices ? (nextChoices.coding ?? nextChoices.chat ?? 'the provider\'s default') : null };
}

/** /settings: the lines that show every setting (never a key: only whether one is stored). */
export function settingsLines({ settings, windows, choices, keyPresent, keyFrom = 'keychain', acpInstalled = null }) {
  const rows = [
    ['provider', choices.label + (choices.provider === 'openai' ? ' · ' + hostOf(settings.endpoint?.baseUrl) : '') + ' · key ' + (keyPresent ? (keyFrom === 'env' ? 'in the environment' : 'stored in the keychain') : choices.provider === 'openai' && settings.endpoint?.noKey ? 'none needed' : 'not stored: /login')],
    ['default model', (choices.savedDefault ?? (choices.coding ?? 'the provider\'s default') + ' (the provider\'s default)')],
    ['models', choices.models.join(', ') || 'none'],
    ['compaction', 'at ' + settings.compactAt + '% of the session\'s context room'],
    ['steps', (settings.steps === 'off' ? 'off' : 'on') + ' (scarloop steps "<task>" and /steps: plans with rules; /settings steps on|off)'],
    ['steps run', (settings.stepsRun === 'off' ? 'off' : 'on') + ' (go carries a PLAN READY plan out, on your Claude, only after you type it; /settings steps run on|off)'],
    ['steps harness', (settings.stepsHarness === 'claude' ? 'claude (one Claude session for the whole job, on acp:claude only)' : 'scarloop (one gated run per step)') + ' (/settings steps harness scarloop|claude)'],
    ['steps memory', (settings.stepsMemory === 'off' ? 'off' : 'on') + ' (after each step, what code observed is saved per project, signed; /settings steps memory on|off)'],
    ['context windows', Object.entries(windows.models).map(([id, m]) => id + ' ' + m.contextWindow.toLocaleString('en-US') + ' tokens').join(', ') || 'none set (models.json)'],
    // Your own Claude as the model. Not a Scarloop provider: no key here, and nothing says what it costs.
    ...(acpInstalled === null ? [] : [['acp:claude', (acpInstalled ? 'adapter found on PATH' : 'adapter ' + defaultAcpClient.ACP_AGENTS.claude.command + ' NOT found on PATH') + (settings.acpModel ? '; model ' + settings.acpModel : '') + '; ' + ACP_BILLING_WORDS]]),
  ];
  return rows;
}

/** Scheme, host and port: what a key belongs to. */
export const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

export function hostOf(url) {
  try { return new URL(url).host; } catch { return 'no endpoint'; }
}

/**
 * One /settings change, shared by the session and `scarloop settings`:
 *   compact <N>                 compact the session's context at N% (10-100; the same setting as /compact at N)
 *   model <id> | model default  the model a task uses when none is chosen with /model (one the provider serves)
 *   context <model> <tokens>    that model's context window in models.json (1,000-10,000,000; off removes it)
 * Returns {ok, line}: the line says what was saved and whether its read-back confirmed it, or why it was refused.
 */
export function applySetting(words, { settings, windows, runtime, compactRange = [10, 100], frontStats = null, env = process.env }) {
  const [what, a, b, ...extra] = words;
  const confirmed = (ok) => (ok ? 'saved, read back confirmed' : 'NOT confirmed by the read-back');
  // front-door on|off is the front door's persisted switch (read on the next request, no restart); with no word it
  // prints the switch and the verdict mix.
  if (what === 'front-door' && a === undefined) return frontStats ? { ok: true, line: frontStats() } : { ok: false, line: 'front-door: the verdict mix is not available here' };
  if (what === 'front-door' && b === undefined && (a === 'on' || a === 'off')) {
    const ok = settings.save({ frontDoor: a });
    return { ok, line: 'front door ' + a + ' (from the next request, every client) · ' + confirmed(ok) };
  }
  if (what === 'front-door') return { ok: false, line: 'settings front-door [on|off]' };
  // rules-line on|off: the quiet "rules:" line under each chat reply (what the front-door rules derived). On by default.
  if (what === 'rules-line' && a === undefined) return { ok: true, line: 'rules line ' + (settings.load().rulesLine === 'off' ? 'off' : 'on') };
  if (what === 'rules-line' && b === undefined && (a === 'on' || a === 'off')) {
    const ok = settings.save({ rulesLine: a });
    return { ok, line: 'rules line ' + a + ' (from the next reply) · ' + confirmed(ok) };
  }
  if (what === 'rules-line') return { ok: false, line: 'settings rules-line [on|off]' };
  // memory-pick on|off: the rules pick which saved notes a message needs. Off = today's requests. On by default.
  if (what === 'memory-pick' && a === undefined) return { ok: true, line: 'memory pick ' + (settings.load().memoryPick === 'off' ? 'off' : 'on') };
  if (what === 'memory-pick' && b === undefined && (a === 'on' || a === 'off')) {
    const ok = settings.save({ memoryPick: a });
    return { ok, line: 'memory pick ' + a + ' (from the next request) · ' + confirmed(ok) };
  }
  if (what === 'memory-pick') return { ok: false, line: 'settings memory-pick [on|off]' };
  // instructions-walk on|off: Off = the project root only. On by default. SCARLOOP_INSTRUCTIONS_WALK outranks the saved
  // value, so the line names it when it is set.
  if (what === 'instructions-walk' && a === undefined) {
    const e = env?.SCARLOOP_INSTRUCTIONS_WALK;
    const saved = settings.load().instructionsWalk === 'off' ? 'off' : 'on';
    return { ok: true, line: 'instructions walk ' + (e === 'on' || e === 'off' ? e + ' (SCARLOOP_INSTRUCTIONS_WALK=' + e + ' is set and decides; saved: ' + saved + ')' : saved) };
  }
  if (what === 'instructions-walk' && b === undefined && (a === 'on' || a === 'off')) {
    const e = env?.SCARLOOP_INSTRUCTIONS_WALK;
    const ok = settings.save({ instructionsWalk: a });
    return { ok, line: 'instructions walk ' + a + ' (from the next task: AGENTS.md, CLAUDE.md, SCARLOOP.md up to the project top and your own AGENTS.md; off reads the project root only) · ' + confirmed(ok)
      + (e === 'on' || e === 'off' ? ' · SCARLOOP_INSTRUCTIONS_WALK=' + e + ' is set and still decides' : '') };
  }
  if (what === 'instructions-walk') return { ok: false, line: 'settings instructions-walk [on|off]' };
  // commands on|off: custom /commands from Markdown files. On by default; SCARLOOP_COMMANDS outranks the saved value.
  if (what === 'commands' && a === undefined) {
    const e = env?.SCARLOOP_COMMANDS;
    const saved = settings.load().commands === 'off' ? 'off' : 'on';
    return { ok: true, line: 'commands ' + (e === 'on' || e === 'off' ? e + ' (SCARLOOP_COMMANDS=' + e + ' is set and decides; saved: ' + saved + ')' : saved) };
  }
  if (what === 'commands' && b === undefined && (a === 'on' || a === 'off')) {
    const e = env?.SCARLOOP_COMMANDS;
    const ok = settings.save({ commands: a });
    return { ok, line: 'commands ' + a + ' (from the next line you type: custom /commands from Markdown files) · ' + confirmed(ok)
      + (e === 'on' || e === 'off' ? ' · SCARLOOP_COMMANDS=' + e + ' is set and still decides' : '') };
  }
  if (what === 'commands') return { ok: false, line: 'settings commands [on|off]' };
  // agent-files on|off: helper agents from Markdown files. On by default; SCARLOOP_AGENT_FILES outranks the saved value.
  if (what === 'agent-files' && a === undefined) {
    const e = env?.SCARLOOP_AGENT_FILES;
    const saved = settings.load().agentFiles === 'off' ? 'off' : 'on';
    return { ok: true, line: 'agent-files ' + (e === 'on' || e === 'off' ? e + ' (SCARLOOP_AGENT_FILES=' + e + ' is set and decides; saved: ' + saved + ')' : saved) };
  }
  if (what === 'agent-files' && b === undefined && (a === 'on' || a === 'off')) {
    const e = env?.SCARLOOP_AGENT_FILES;
    const dot = ' ' + String.fromCharCode(0xb7) + ' ';
    const ok = settings.save({ agentFiles: a });
    return { ok, line: 'agent-files ' + a + ' (from the next task: helper agents from Markdown files in .claude/agents, .opencode/agents, .scarloop/agents and your own agents folder)' + dot + confirmed(ok)
      + (e === 'on' || e === 'off' ? dot + 'SCARLOOP_AGENT_FILES=' + e + ' is set and still decides' : '') };
  }
  if (what === 'agent-files') return { ok: false, line: 'settings agent-files [on|off]' };
  // `steps` (scarloop steps, /steps): the symbolic plan command. On by default: it only plans, it changes nothing.
  if (what === 'steps' && a === 'run' && (b === 'on' || b === 'off')) {
    const ok = settings.save({ stepsRun: b });
    return { ok, line: 'steps run ' + b + (b === 'off' ? ' (a plan can still be made, but go carries nothing out)' : ' (a plan still runs only after you type go)') + ' · ' + confirmed(ok) };
  }
  // Steps harness scarloop|claude. scarloop (the default) is one gated run per step; claude holds one Claude session for
  // the job.
  if (what === 'steps' && a === 'harness' && (b === 'scarloop' || b === 'claude') && !extra.length) {
    const ok = settings.save({ stepsHarness: b });
    return { ok, line: 'steps harness ' + b + (b === 'claude' ? ' (one Claude session for the whole job, on acp:claude only; commands still run through Scarloop)' : ' (one gated run per step)') + ' · ' + confirmed(ok) };
  }
  // Steps memory on|off: after each step the host saves what code observed (an episode and its facts), signed. On by
  // default.
  if (what === 'steps' && a === 'memory' && (b === 'on' || b === 'off') && !extra.length) {
    const ok = settings.save({ stepsMemory: b });
    return { ok, line: 'steps memory ' + b + (b === 'off' ? ' (no episode or fact is saved after a step)' : ' (after each step: what code observed, signed; never the AI\'s words)') + ' · ' + confirmed(ok) };
  }
  if (what === 'steps' && b === undefined && (a === 'on' || a === 'off')) {
    const ok = settings.save({ steps: a });
    return { ok, line: 'steps ' + a + (a === 'off' ? ' (scarloop steps and /steps now refuse)' : '') + ' · ' + confirmed(ok) };
  }
  if (what === 'steps') return { ok: false, line: 'settings steps on|off  ·  settings steps run on|off  ·  settings steps harness scarloop|claude  ·  settings steps memory on|off' };
  // Bell off | asks | asks-and-done (the terminal bell when a step asks you, and when a long turn ends).
  if (what === 'bell' && b === undefined && ['off', 'asks', 'asks-and-done'].includes(a)) {
    const ok = settings.save({ bell: a });
    return { ok, line: 'bell ' + a + ' (from the next task) · ' + confirmed(ok) };
  }
  if (what === 'bell') return { ok: false, line: 'settings bell off|asks|asks-and-done' };
  if (what === 'compact' && a !== undefined && b === undefined) {
    const n = /^\d{1,3}$/.test(a) ? Number(a) : NaN;
    if (!(n >= compactRange[0] && n <= compactRange[1])) return { ok: false, line: 'compaction must be a whole number from ' + compactRange[0] + ' to ' + compactRange[1] };
    const ok = settings.save({ compactAt: n });
    return { ok, line: 'compaction at ' + n + '% · ' + confirmed(ok) };
  }
  if (what === 'model' && a !== undefined && b === undefined) {
    if (a === 'default') {
      const ok = settings.save({}, ['defaultModel']);
      const c = modelChoices(runtime, settings.load());
      return { ok, line: 'default model: the provider\'s own (' + (c.coding ?? 'Sarvam\'s default') + ') · ' + confirmed(ok) };
    }
    const c = modelChoices(runtime, settings.load());
    if (!c.models.includes(a)) return { ok: false, line: c.label + ' does not serve ' + a.slice(0, 80) + ' (its models: ' + (c.models.join(', ') || 'none') + ')' };
    const ok = settings.save({ defaultModel: a });
    return { ok, line: 'default model ' + a + ' (' + c.label + ', for tasks with no /model choice) · ' + confirmed(ok) };
  }
  if (what === 'context' && a !== undefined && b !== undefined && !extra.length) {
    if (!MODEL_ID.test(a)) return { ok: false, line: 'not a model id: ' + a.slice(0, 60) };
    if (b === 'off') {
      const ok = windows.setWindow(a, null);
      return { ok, line: 'context window for ' + a + ' removed from models.json · ' + confirmed(ok) };
    }
    const n = /^\d[\d_,]*$/.test(b) ? Number(b.replace(/[_,]/g, '')) : NaN;
    if (!Number.isSafeInteger(n) || n < CONTEXT_WINDOW_RANGE[0] || n > CONTEXT_WINDOW_RANGE[1]) {
      return { ok: false, line: 'a context window is a whole number of tokens from ' + CONTEXT_WINDOW_RANGE[0].toLocaleString('en-US') + ' to ' + CONTEXT_WINDOW_RANGE[1].toLocaleString('en-US') + ' (or off)' };
    }
    // Anthropic's own models have a ceiling the provider enforces; a window above it would be refused at every run.
    const ceiling = runtime?.ANTHROPIC_MODELS?.[a]?.contextWindowTokens;
    if (ceiling && n > ceiling) return { ok: false, line: a + ' takes at most ' + ceiling.toLocaleString('en-US') + ' tokens' };
    const ok = windows.setWindow(a, n);
    return { ok, line: 'context window for ' + a + ': ' + n.toLocaleString('en-US') + ' tokens (models.json) · ' + confirmed(ok) };
  }
  return { ok: false, line: 'settings: compact <N> · model <id>|default · context <model> <tokens>|off · front-door [on|off] · bell off|asks|asks-and-done' };
}
