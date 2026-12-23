// The meter.
//
// What it does: when SCARLOOP_SPINE_TRACE is set (or a test passes deps.spine), the harness hands each run to one object from
// createSpineRun(). It WATCHES: the request a stateless provider would receive at every model call (size by part, a token
// ESTIMATE of characters/4, the prefix shared with the previous request), the tool call and result at every gateway call, the
// real token split an ACP provider reports per call, and the characters each labelled block adds to the run prompt. A finished
// run is one JSON record. With `replay`, the same object also supplies the two stand-ins (a provider that answers from the
// record, door call included, and a gateway that returns the recorded tool results and executes nothing).
//
// What it never does: change a request, a reply, a tool result or the run (O11), or let its own fault out (O12): every call
// into the meter from the harness goes through guard(), which records the fault in the run's record and carries on.
// With the flag off the harness never creates this object, so nothing here runs.
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const TRACE_FLAG = 'SCARLOOP_SPINE_TRACE';
/** A record file over this size keeps counts and digests and drops the tool-result bodies (a replay of it refuses, naming the cap). */
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;
/** Record files in a trace folder older than this are removed when the next one is written. */
export const RETENTION_MS = 7 * 86_400_000;
const OFF = /^(0|off|false|no)$/i;
const ON = /^(1|on|true|yes)$/i;

/** null when the meter is off; else { dir } (dir null: the harness picks its own data folder). A test seam (deps.spine) beats the environment. */
export function traceMode(env = {}, deps = {}) {
  if (deps && deps.spine && typeof deps.spine === 'object') return { dir: typeof deps.spine.dir === 'string' ? deps.spine.dir : null };
  const v = String(env?.[TRACE_FLAG] ?? '').trim();
  if (v === '' || OFF.test(v)) return null;
  if (ON.test(v)) return { dir: null };
  return { dir: v };
}

/** ESTIMATE: characters over four, rounded up. Always carries its label (the real counts come from a provider's own report). */
export function estimateTokens(chars) {
  return { value: Math.ceil(Math.max(0, Number(chars) || 0) / 4), label: 'ESTIMATE' };
}

export function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
/** 16 hex characters of the sha-256 of the canonical JSON: a digest, never the content. */
export const digestOf = (v) => createHash('sha256').update(canonicalJson(v)).digest('hex').slice(0, 16);

/**
 * The tools whose URL arguments and results are stored with their query VALUES masked (names kept). The model writes
 * these addresses and pages echo them, so a value in a query (a token, an email, an id) must not sit in a record file
 * that keeps for 7 days. `argsDigest` stays over the UNMASKED arguments (below), so a replay still tells one call
 * from another; a replay that reaches a masked call stops and says so (it cannot return a result the record does not
 * hold), as one over the size cap does.
 */
export const MASKED_URL_TOOLS = Object.freeze(['browse.read', 'browse.navigate', 'browse.follow', 'web.read']);
const URL_IN_TEXT = /https?:\/\/[^\s"'<>\\]+/g;
const maskPairs = (part) => part.split('&').map((pair) => { const i = pair.indexOf('='); return i === -1 ? pair : `${pair.slice(0, i)}=<masked>`; }).join('&');
/** One address with its query values and fragment values masked: `https://a.test/p?token=abc&x=1#k=v` -> `https://a.test/p?token=<masked>&x=<masked>#k=<masked>`. */
export function maskUrlValues(text) {
  if (typeof text !== 'string') return text;
  return text.replace(URL_IN_TEXT, (url) => {
    const h = url.indexOf('#');
    const frag = h === -1 ? '' : url.slice(h);
    const head = h === -1 ? url : url.slice(0, h);
    const q = head.indexOf('?');
    const base = q === -1 ? head : head.slice(0, q);
    const query = q === -1 ? '' : `?${maskPairs(head.slice(q + 1))}`;
    return base + query + (frag.includes('=') ? `#${maskPairs(frag.slice(1))}` : frag);
  });
}

/** What a stateless provider receives, as one string: the tools, then each message. The prefix of two of these is what a cache could reuse. */
export function requestText(request) {
  const tools = (request?.tools ?? []).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  return JSON.stringify(tools) + '\n' + (request?.messages ?? []).map((m) => JSON.stringify(m)).join('\n');
}

export function sharedPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

// A whole message from a closed list (O13's rule for the talk table, here only a COUNT): every word from the list and at least one core word.
const ACK_CORE = new Set(['thanks', 'thank', 'thx', 'ty', 'ok', 'okay', 'yes', 'yep', 'yeah', 'cool', 'perfect', 'great', 'nice', 'awesome', 'noted', 'understood', 'alright', 'sure', 'fine']);
const ACK_FILL = new Set(['you', 'so', 'much', 'very', 'a', 'lot', 'got', 'it', 'sounds', 'good', 'that', 'works', 'will', 'do', 'then', 'again']);
export function isAcknowledgement(text) {
  if (typeof text !== 'string') return false;
  const words = text.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  if (!words.every((w) => ACK_CORE.has(w) || ACK_FILL.has(w))) return false;
  return words.some((w) => ACK_CORE.has(w)) || (words[0] === 'got' && words[1] === 'it');
}

/** A divergence of a replay: the stand-in was asked for something with no recorded answer. */
export class ReplayDiverged extends Error {
  constructor(detail) {
    super('replay diverged at ' + detail.stage + (detail.kind ? ' ' + detail.kind : '') + ' position ' + detail.position + (detail.tool ? ' (' + detail.tool + ')' : '') + ': ' + (detail.why ?? ''));
    this.name = 'ReplayDiverged';
    this.detail = detail;
  }
}

/** Run `fn`; a throw is swallowed and returns undefined. For callers with no run object (the harness uses run.guard so the fault is recorded). */
export function guarded(fn, _stage) {
  try { return fn(); } catch { return undefined; }
}

/**
 * Tools that only keep this run's own in-memory state (goal.set, plan.update: riskClass read, no file, no shell, no connector). A replay
 * RUNS them, because the next request's turn note (the plan, the goal's derived steps, the goal send-back) is built from that state and
 * the request size would be wrong without it. They are counted apart (counters.runStateTools); every other call is answered from the record.
 */
export const RUN_STATE_TOOLS = Object.freeze(['goal.set', 'plan.update']);
const KIND = new AsyncLocalStorage();
/** True while the layer below the run monitor forwards a call: the patched invokeResolved then lets it through (counted) instead of recording it a second time. */
const LAYER = new AsyncLocalStorage();
const GATEWAY = Symbol.for('scarloop.spine.gateway');
let FILE_SEQ = 0;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** The ACP split a provider reported for ONE call (providers.mjs usageOf over diffTokens), or null. */
function splitOf(usage) {
  if (!usage || typeof usage !== 'object') return { usage: null, usageSource: 'not_split', usageTotals: null };
  const totals = Object.fromEntries(Object.entries(usage).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)));
  if (usage.source === 'not_reported') return { usage: null, usageSource: 'not_reported', usageTotals: totals };
  const split = ['input', 'cachedRead', 'cachedWrite', 'output'].every((k) => Number.isFinite(usage[k]));
  if (split) return { usage: { input: usage.input, cachedRead: usage.cachedRead, cachedWrite: usage.cachedWrite, output: usage.output, source: usage.source ?? null }, usageSource: 'reported', usageTotals: totals };
  return { usage: null, usageSource: 'not_split', usageTotals: totals };
}

/**
 * One run's meter.
 * opts: measure(request) -> prompt parts (the harness passes agent-runtime's measurePromptParts); prompt, task, entry; project (a path or
 * a list of paths, replaced by <PROJECT> in everything recorded); riskOf(toolName) -> risk class; sink(record); dir (a folder to write
 * the record file in); onFault(fault); replay (a recording: the stand-ins answer from it).
 */
export function createSpineRun(opts = {}) {
  // The project can be reached by two spellings (the path as given and its realpath, e.g. /tmp and /private/tmp): each gets its own
  // placeholder, so a replayed result is put back in the spelling it was recorded in and has the recorded length.
  const given = [].concat(opts.project ?? []).filter((p) => typeof p === 'string' && p.length > 1);
  const spellings = [...new Set(given)].slice(0, 2).map((path, i) => ({ path, tag: i === 0 ? '<PROJECT>' : '<PROJECT_REAL>' }));
  const norm = (s) => [...spellings].sort((a, b) => b.path.length - a.path.length).reduce((t, p) => t.split(p.path).join(p.tag), s);
  const denorm = (s) => spellings.reduce((t, p) => t.split(p.tag).join(p.path), s);
  const normValue = (v) => (v === undefined ? undefined : JSON.parse(norm(JSON.stringify(v))));
  /** The value as stored for tool `name`: URL values masked for the tools above. Second item: whether masking changed anything. */
  const storedFor = (name, v, always = false) => {
    const plain = normValue(v);
    if (plain === undefined || (!always && !MASKED_URL_TOOLS.includes(name))) return [plain, false];
    const text = JSON.stringify(plain);
    const masked = maskUrlValues(text);
    return masked === text ? [plain, false] : [JSON.parse(masked), true];
  };
  const replay = opts.replay && typeof opts.replay === 'object' ? opts.replay : null;
  const faults = [];
  const calls = [];
  const gateway = [];
  const sections = [];
  const durations = {};
  const counters = { realGateway: 0, runStateTools: 0 };
  const pos = { door: 0, run: 0, gateway: 0 };
  const state = { detach: null, diverged: null, lastText: { run: '', door: '', nested: '' }, sectionLen: 0, lastRunTools: null, finished: false };

  const fault = (stage, error) => {
    const f = { stage, message: String(error?.message ?? error).slice(0, 200) };
    faults.push(f);
    try { opts.onFault?.(f); } catch { /* a fault hook never fails the meter */ }
  };
  /** Runs fn; a throw becomes a recorded fault and the result is undefined. */
  const guard = (fn, stage) => { try { return fn(); } catch (error) { fault(stage, error); return undefined; } };
  const measure = (request) => (opts.measure ? opts.measure(request) : undefined);
  const diverge = (detail) => {
    if (!state.diverged) state.diverged = detail;
    throw new ReplayDiverged(state.diverged);
  };
  const riskOf = (name) => { try { return opts.riskOf?.(name); } catch { return undefined; } };

  // ---- the model calls ----
  function recordCall(kind, request, reply, ms, errorText) {
    const text = requestText(request);
    const parts = guard(() => measure(request), 'measure');
    const total = text.length;
    const prev = state.lastText[kind];
    const prefix = prev === '' ? 0 : sharedPrefix(prev, text);
    state.lastText[kind] = text;
    const toolCalls = (reply?.toolCalls ?? []).map((c) => {
      const [args, masked] = storedFor(c.name, c.args ?? {});
      return { id: c.id, name: c.name, args, ...(masked ? { masked: true } : {}) };
    });
    // The model's own words and the person's typed line may carry an address with values too (the same masking, any run).
    const [content, contentMasked] = storedFor('', reply?.content ?? null, true);
    const split = splitOf(reply?.usage);
    const entry = {
      i: calls.length, kind, position: calls.filter((c) => c.kind === kind).length,
      ...(parts ? { promptParts: parts } : {}),
      messages: request?.messages?.length ?? 0, tools: request?.tools?.length ?? 0,
      totalChars: total, tokensEstimate: estimateTokens(total), prefixChars: prefix, cacheEligibleShare: total > 0 ? prefix / total : 0,
      ...split,
      replyDigest: digestOf({ content: reply?.content ?? null, toolCalls: reply?.toolCalls ?? [] }),
      toolNames: toolCalls.map((c) => c.name),
      afterReadOnly: kind === 'run' && state.lastRunTools !== null && state.lastRunTools.length > 0 && state.lastRunTools.every((n) => riskOf(n) === 'read'),
      ms: Math.round(ms),
      ...(errorText ? { error: errorText } : {}),
      reply: reply ? { content: reply.content === undefined ? null : content, ...(contentMasked ? { contentMasked: true } : {}), toolCalls, wantsTools: Boolean(reply.wantsTools ?? toolCalls.length > 0), finishReason: reply.finishReason ?? null, model: reply.model ?? null, usage: clone(reply.usage ?? null) } : null,
    };
    if (kind === 'run') state.lastRunTools = toolCalls.map((c) => c.name);
    calls.push(entry);
  }

  function wrapProvider(inner, kindNow) {
    return Object.create(inner, {
      chat: { enumerable: true, writable: true, configurable: true, value: async (request, ...rest) => {
        // A call made inside a tool call (the layer is forwarding) is the tool's own model call: counted, but never part of the run's sequence.
        const kind = guard(() => kindNow?.(), 'kind') === 'door' ? 'door' : LAYER.getStore() ? 'nested' : 'run';
        const t0 = performance.now();
        let reply;
        try {
          reply = await KIND.run(kind, () => inner.chat(request, ...rest));
        } catch (error) {
          guard(() => recordCall(kind, request, null, performance.now() - t0, String(error?.message ?? error).slice(0, 200)), 'call');
          throw error;
        }
        guard(() => recordCall(kind, request, reply, performance.now() - t0, null), 'call');
        return reply;
      } },
    });
  }

  /** The provider stand-in of a replay: answers from the recording, by kind and position; never a real call. */
  function standInProvider() {
    return {
      name: replay?.provider ?? 'replay',
      async chat() {
        if (state.diverged) throw new ReplayDiverged(state.diverged);
        const kind = KIND.getStore() === 'door' ? 'door' : 'run';
        const list = (replay?.calls ?? []).filter((c) => c.kind === kind);
        const at = pos[kind];
        const rec = list[at];
        if (!rec || !rec.reply) diverge({ stage: 'provider', kind, position: at, why: 'no recorded reply at this position' });
        pos[kind] += 1;
        const r = rec.reply;
        if (r.contentMasked === true || (r.toolCalls ?? []).some((c) => c.masked === true)) diverge({ stage: 'provider', kind, position: at, why: 'a recorded reply or tool call has masked URL values: the record cannot be replayed past it' });
        return { content: r.content === null || r.content === undefined ? null : typeof r.content === 'string' ? denorm(r.content) : r.content,
          toolCalls: r.toolCalls.map((c) => ({ id: c.id, name: c.name, args: JSON.parse(denorm(JSON.stringify(c.args ?? {}))) })),
          wantsTools: r.wantsTools, finishReason: r.finishReason ?? (r.toolCalls.length ? 'tool_calls' : 'stop'), usage: clone(r.usage) ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, model: r.model ?? 'replay' };
      },
    };
  }

  // ---- the gateway ----
  /**
   * One tool call, from either of its two doors: the layer below the run monitor (every call a model run makes: what the layers above see
   * is what the model reads) or the patched invokeResolved (the harness's own reads, e.g. the instruction files). `call` runs what is below.
   * Recording: run it, list the result. Replay: answer from the record; nothing below runs (no rehearsal, no ask, no checkpoint, no sandbox).
   */
  async function handle(call, viaLayer, toolName, args, ...rest) {
    // The slot is taken when the call STARTS: calls running at the same time are listed in the order a replay will ask for them.
    const at = gateway.length;
    gateway.push(null);
    const argsDigest = guard(() => digestOf(normValue(args)), 'digest') ?? 'unknown';
    const below = () => (viaLayer ? LAYER.run(true, () => call(toolName, args, ...rest)) : call(toolName, args, ...rest));
    if (replay) {
      if (state.diverged) throw new ReplayDiverged(state.diverged);
      const rec = replay.gateway?.[pos.gateway];
      if (!rec) diverge({ stage: 'gateway', position: pos.gateway, tool: toolName, why: 'no recorded call at this position' });
      if (rec.tool !== toolName || rec.argsDigest !== argsDigest) diverge({ stage: 'gateway', position: pos.gateway, tool: toolName, expectedTool: rec.tool, expected: rec.argsDigest, got: argsDigest, why: 'the call differs from the recorded one' });
      if (rec.masked === true && !RUN_STATE_TOOLS.includes(toolName)) diverge({ stage: 'gateway', position: pos.gateway, tool: toolName, why: 'the recorded call has masked URL values: the record cannot answer it' });
      pos.gateway += 1;
      gateway[at] = { i: at, tool: toolName, argsDigest, resultDigest: rec.resultDigest, state: rec.state ?? null };
      if (RUN_STATE_TOOLS.includes(toolName)) return below();
      if (rec.result === undefined && rec.state !== 'THREW') diverge({ stage: 'gateway', position: pos.gateway - 1, tool: toolName, why: 'the recorded result was dropped (the record file went over the size cap)' });
      if (rec.state === 'THREW') throw new Error(denorm(String(rec.result?.threw ?? 'the recorded call threw')));
      return JSON.parse(denorm(JSON.stringify(rec.result)));
    }
    let result;
    try {
      result = await below();
    } catch (error) {
      guard(() => {
        const thrown = norm(String(error?.message ?? error).slice(0, 4000));
        const text = MASKED_URL_TOOLS.includes(toolName) ? maskUrlValues(thrown) : thrown;
        gateway[at] = { i: at, tool: toolName, argsDigest, resultDigest: digestOf(text), state: 'THREW', result: { threw: text }, ...(text !== thrown ? { masked: true } : {}) };
      }, 'gateway');
      throw error;
    }
    guard(() => {
      const [stored, maskedResult] = storedFor(toolName, result);
      const [, maskedArgs] = storedFor(toolName, args);
      gateway[at] = { i: at, tool: toolName, argsDigest, resultDigest: digestOf(stored), state: stored?.state ?? stored?.outcome ?? null, result: stored,
        ...(maskedResult || maskedArgs ? { masked: true } : {}) };
    }, 'gateway');
    return result;
  }
  const onGatewayCall = (real, toolName, args, ...rest) => handle(real, false, toolName, args, ...rest);
  const onToolCall = (inner, toolName, args, ...rest) => handle(inner, true, toolName, args, ...rest);

  /** Install (once per gateway) the patch that routes invokeResolved through the current run's meter; a call with no current run goes straight to the real one. */
  function attachGateway(gw) {
    let st = gw[GATEWAY];
    if (!st) {
      if (typeof gw.invokeResolved !== 'function') throw new Error('the gateway has no invokeResolved to meter');
      const original = gw.invokeResolved.bind(gw);
      // Every path to the real gateway goes through here, so the count cannot be missed by a code path that forgets to add to it.
      const counted = (toolName, ...a) => { st.current?.countReal(toolName); return original(toolName, ...a); };
      st = { current: null, real: counted };
      gw.invokeResolved = function spineInvokeResolved(toolName, args, ...rest) {
        const cur = st.current;
        if (LAYER.getStore()) return st.real(toolName, args, ...rest); // forwarded by the layer, which has recorded or stood in for it
        return cur ? cur.onGatewayCall(st.real, toolName, args, ...rest) : st.real(toolName, args, ...rest);
      };
      gw[GATEWAY] = st;
    }
    st.current = api;
    state.detach = () => { if (st.current === api) st.current = null; };
  }

  // ---- the prompt's labelled sections ----
  /** The run prompt now reads `text`; whatever it grew by since the last mark is the section `label`. */
  function grew(label, text) {
    guard(() => {
      const len = String(text).length;
      const added = len - state.sectionLen;
      state.sectionLen = len;
      if (added > 0) sections.push({ label, chars: added });
    }, 'sections');
  }
  const noteDuration = (label, ms) => guard(() => { opts.onDuration?.(label, ms); durations[label] = (durations[label] ?? 0) + Math.round(ms); }, 'duration');

  // ---- the finished record ----
  function finish(extra = {}) {
    state.finished = true;
    guard(() => state.detach?.(), 'detach');
    const done = gateway.filter(Boolean).map((g, i) => ({ ...g, i }));
    const runCalls = calls.filter((c) => c.kind === 'run');
    const doorCalls = calls.filter((c) => c.kind === 'door');
    // `served`: every recorded ask was answered in order. `completed` adds that nothing else was asked. A run that proves less in a
    // replay (a goal that reads a file the stand-in did not write) can be sent back for one more round than was recorded: served, not completed.
    const served = pos.run === (replay?.calls ?? []).filter((c) => c.kind === 'run').length
      && pos.door === (replay?.calls ?? []).filter((c) => c.kind === 'door').length && pos.gateway === (replay?.gateway ?? []).length;
    const replayInfo = replay ? { completed: !state.diverged && served, served, diverged: state.diverged, learningOff: true, positions: { ...pos } } : null;
    const rec = {
      v: 1, kind: 'a58.spine.run',
      request: { prompt: maskUrlValues(norm(String(opts.prompt ?? ''))), task: opts.task === undefined || opts.task === null ? null : maskUrlValues(norm(String(opts.task))), entry: opts.entry ?? null, frontOff: opts.frontOff === true, project: '<PROJECT>' },
      provider: opts.providerName ?? null,
      acknowledgement: isAcknowledgement(String(opts.task ?? opts.prompt ?? '')),
      calls, gateway: done, sections, sectionChars: sections.reduce((n, s) => n + s.chars, 0),
      durations, faults, counters,
      totals: { runCalls: runCalls.length, doorCalls: doorCalls.length, gatewayCalls: done.length },
      ...(replayInfo ? { replay: replayInfo } : {}),
      ...extra,
    };
    guard(() => opts.sink?.(rec), 'sink');
    if (opts.dir) {
      guard(() => {
        mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
        for (const f of readdirSync(opts.dir)) { // retention: a record file is kept RETENTION_MS, then removed with the next write
          if (!/^spine-\d+-.*\.json$/.test(f)) continue;
          try { if (Date.now() - statSync(join(opts.dir, f)).mtimeMs > RETENTION_MS) unlinkSync(join(opts.dir, f)); } catch { /* best effort */ }
        }
        let text = JSON.stringify(rec) + '\n';
        if (text.length > MAX_RECORD_BYTES) { // over the cap: counts and digests stay, result bodies go
          text = JSON.stringify({ ...rec, truncated: true, gateway: rec.gateway.map(({ result, ...g }) => g) }) + '\n';
        }
        FILE_SEQ += 1;
        writeFileSync(join(opts.dir, 'spine-' + String(FILE_SEQ).padStart(4, '0') + '-' + randomUUID().slice(0, 8) + '.json'), text, { mode: 0o600 });
      }, 'write');
    }
    return rec;
  }

  const countReal = (toolName) => { if (replay && RUN_STATE_TOOLS.includes(toolName)) counters.runStateTools += 1; else counters.realGateway += 1; };
  const api = { countReal, onToolCall, wrapProvider, standInProvider, attachGateway, onGatewayCall, grew, noteDuration, finish, guard, fault, replay: Boolean(replay), counters, get diverged() { return state.diverged; } };
  return api;
}

/**
 * The wrapper the harness installs (createLocalGateway's spineLayer) directly BELOW the run monitor: the monitor, the team and secret
 * boundaries and the sign-in guard above it see every result exactly as they did when it was recorded, and in a replay nothing below runs.
 * With no current run it hands the call straight down.
 */
export function spineLayer(currentRun) {
  return async (tools) => ({
    ...tools,
    invoke: (toolName, args, context, options) => {
      const run = currentRun();
      return run && !LAYER.getStore() ? run.onToolCall((n, a, ...r) => tools.invoke(n, a, ...r), toolName, args, context, options) : tools.invoke(toolName, args, context, options);
    },
  });
}

/** The counts the design asks for (section 6, "Plus counts"), from one record. */
export function countsOf(rec) {
  const run = (rec.calls ?? []).filter((c) => c.kind === 'run');
  const names = (c) => c.toolNames ?? [];
  return {
    modelRounds: run.length,
    doorCalls: (rec.calls ?? []).filter((c) => c.kind === 'door').length,
    nestedCalls: (rec.calls ?? []).filter((c) => c.kind === 'nested').length,
    gatewayCalls: (rec.gateway ?? []).length,
    firstRoundGoalOnly: run.length > 0 && names(run[0]).length === 1 && names(run[0])[0] === 'goal.set',
    toolSearchOnlyRounds: run.filter((c) => names(c).length > 0 && names(c).every((n) => n === 'tool_search')).length,
    roundsAfterReadOnly: run.filter((c) => c.afterReadOnly).length,
    acknowledgement: rec.acknowledgement === true,
    learnMs: { ...(rec.durations ?? {}) },
    frontOff: rec.request?.frontOff === true,
  };
}
