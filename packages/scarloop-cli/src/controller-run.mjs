// The controller as a run type of the harness, beside agentRun (design section 3.6, row S2 of section 6). This file
// holds what the harness needs to run it and nothing the controller itself decides:
//   - the guard of a desktop run, the check at harness.mjs `H:1743`, now one function with two kinds. Kind 'agent' is
//     today's check exactly (a driven run whose model is the outside driver). Kind 'controller' is the lift, for the
//     controller run type only: a run whose model is a model-only provider and that has no driver. agentRunHeld always
//     passes 'agent' (a literal): no option of a caller can select the lift for any other path.
//   - the model the controller may use: the person's own agent over ACP, run with the agent's own tools removed
//     (the model-only meta, acp-client.mjs CLAUDE_MODEL_ONLY_META). An agent with no such meta is `not_built`, in words.
//   - the glue: tools of the run's gateway -> the controller's hands, the provider -> its model port, a tap file in S0's format.
// The controller (rungs, triggers, plan from words) is TypeScript in libs/agent-runtime; the harness loads it through the
// runtime bundle (`runtime.runDesktopController`, `providerPort`, `gatewayHands`).
import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_NESY_MODEL, MODEL_ONLY_FAMILIES, parseNesyModel } from './team-settings.mjs';

/** The only file a controller run writes to the tap directory (S0's scorer reads it with `--desktop <file>`). */
export const CONTROLLER_TAP_FILE = 'controller-tap.jsonl';
export const CONTROLLER_TAP_ENV = 'SCARLOOP_A68_TAP';

/**
 * Is a run that asks for desktop control refused? `kind` is chosen by the CALLER IN CODE, never by an option:
 *   'agent'      today's check (H:1743): driven, and the model is the outside driver, and the run's own desktop gateway.
 *   'controller' the lift: a model-only provider (opts.modelOnly), the run's own desktop gateway, and NOT driven.
 * A run that does not ask for desktop control is never refused here.
 */
export function desktopRunRefused(opts, kind) {
  const desktopRun = opts.desktop !== undefined && opts.desktop !== null && opts.desktop !== false;
  if (!desktopRun) return false;
  if (kind === 'controller') return opts.desktop !== true || opts.driven === true || opts.modelOnly !== true || !opts.desktopGateway;
  return opts.desktop !== true || opts.driven !== true || opts.provider?.name !== 'driver' || !opts.desktopGateway;
}

/**
 * The model of a controller run: `acp:<agent>:<model>` (the person's `nesyModel` setting, default acp:claude:sonnet) whose
 * agent has a model-only session meta (invariant I20). Anything else is `not_built`, with the reason in words.
 * Returns {ok:true, id, agentModel, family} (`id` is what providerFor takes) or {ok:false, word, words}.
 */
export function controllerModel(pin = DEFAULT_NESY_MODEL) {
  const p = parseNesyModel(pin);
  if (!p) return { ok: false, word: 'not_built', words: `the model "${String(pin).slice(0, 60)}" is not acp:<agent>:<model>; the controller uses the person's own agent and no other` };
  if (!MODEL_ONLY_FAMILIES.includes(p.family)) {
    return { ok: false, word: 'not_built', words: `${p.family} has no model-only session (its own tools cannot be removed, so it could act on its own), so it cannot be the controller's model: not built for it` };
  }
  return { ok: true, id: `acp:${p.family}`, agentModel: p.model, family: p.family, modelOnly: true };
}

/**
 * Sets `provider.modelOnly` from what `controllerModel` found in the agent's own model-only table, and from nothing a caller
 * passes. A refused pick (`ok: false`) or a provider the pick did not describe leaves it false. Returns the provider.
 */
export function markModelOnly(provider, picked) {
  if (provider !== null && typeof provider === 'object') provider.modelOnly = picked?.ok === true && picked.modelOnly === true;
  return provider;
}

/** The options the controller kind of the guard is asked about: `modelOnly` is the provider's own mark, never a literal. */
export const controllerGuardOpts = (provider, desktopGateway) => ({ desktop: true, driven: false, modelOnly: provider?.modelOnly === true, desktopGateway });

/** A provider that was not marked model-only is `not_built`, in words, before any desktop runtime is opened. */
export function controllerProviderCheck(provider) {
  if (provider?.modelOnly === true) return { ok: true };
  return { ok: false, word: 'not_built', words: 'this agent has no model-only session (its own tools cannot be removed), so it cannot be the controller\'s model: not built for it' };
}

/** The tap sink: a line per record into <dir>/controller-tap.jsonl, or no sink when the variable is not set. Never throws. */
export function tapSink(env, log = () => undefined) {
  const dir = env[CONTROLLER_TAP_ENV];
  if (typeof dir !== 'string' || dir === '') return undefined;
  try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch { /* the write below reports it */ }
  return (record) => {
    try { appendFileSync(join(dir, CONTROLLER_TAP_FILE), `${JSON.stringify(record)}\n`); } catch (e) { log(`[a68-tap] not written: ${e?.name ?? 'error'}`); }
  };
}

/**
 * One controller run on a desktop, given what the harness holds. `invoke(tool, args)` is the run's gateway (wrapped with the
 * person's yes); `provider` is the model-only provider; `runtime` is the bundle. The result is the controller's closed words.
 */
export async function executeController({ runtime, invoke, provider, words, app, done = null, installedApps = null, sink, task, run, now = Date.now, wrapHands = null, afterPress = null, memory = null }) {
  // With a device memory (controller-memory.mjs forApp), the state keys come from the app's device subkey, so an edge
  // or a path learned in one run is met again in the next; without one, a fresh key per run, as in S2 (nothing
  // outlives the run).
  const key = randomBytes(32);
  const keyOf = memory !== null ? memory.keyOf : (rows) => createHmac('sha256', key).update(rows).digest('hex');
  let loaded = null;
  let memoryWords = null;
  if (memory !== null) {
    try { loaded = memory.load(words, runtime); } catch (e) { memoryWords = `the device memory could not be read (${String(e?.code ?? e?.message ?? 'error').slice(0, 120)}); this run neither uses nor learns a path`; }
  }
  let portCalls = 0;
  const port = runtime.providerPort(provider, { onCall: () => { portCalls += 1; } });
  const bare = runtime.gatewayHands({ invoke }, { keyOf });
  // -addendum-1 A1b: the harness's derived go holds the shell's facts about each press while it is in the wrapper
  // (controller-autonomy.mjs).
  const hands = typeof wrapHands === 'function' ? wrapHands(bare) : bare;
  const goal = typeof done === 'string' && done.trim() !== '' ? { kind: 'text_equals', text: done.trim(), exceptRoles: ['button'] } : null;
  const result = await runtime.runDesktopController(
    { words, app, installedApps: installedApps ?? [app], goal, ...(task ? { task } : {}), ...(Number.isInteger(run) ? { run } : {}), ...(loaded ? { memory: loaded.memory } : {}) },
    { hands, port, ...(sink ? { sink } : {}), now, ...(typeof afterPress === 'function' ? { afterPress } : {}) },
  );
  // The run's writes to the device memory (a candidate, one use, a retirement, edges), as counts. A failed write never
  // fails the run.
  let learned = null;
  if (loaded && result.learning) {
    try { learned = { outcome: result.learning.outcome, ...memory.record(loaded.held, result.learning, runtime), notLearned: result.learning.notLearned, why: result.learning.why }; } catch (e) {
      learned = { outcome: result.learning.outcome, error: `the device memory could not be written (${String(e?.code ?? e?.message ?? 'error').slice(0, 120)})` };
    }
  } else if (memoryWords !== null) learned = { outcome: 'none', error: memoryWords };
  const { learning: _keyed, ...plain } = result; // the keyed learning record (hashes) stays on this side; the answer carries counts
  return { ...plain, portCalls, ...(learned ? { learned } : {}) };
}

/**
 * The tools a panel-started job may call. Only the read; every other tool, `computer_use.act` first, is refused, so a
 * lying server cannot make the computer press anything. Fail closed: a tool not on this list is refused, not allowed.
 */
export const READ_ONLY_TOOLS = Object.freeze(['computer_use.snapshot']);

/**
 * The run's `invoke` seen through the read-only gate. `state.refused` counts the refused calls; the harness answers it as `pressRefused`,
 * and the job ends `waiting` with `needs: press`, not failed. A refused call returns the gateway's own `blocked` shape, so the hands
 * report it as a refusal and no press is ever sent.
 */
export function readOnlyInvoke(invoke, state) {
  return async (tool, args) => {
    if (!READ_ONLY_TOOLS.includes(tool)) {
      state.refused += 1;
      return { outcome: 'blocked', code: 'READ_ONLY_JOB', error: 'a job started from the panel reads only; a press needs you' };
    }
    return invoke(tool, args);
  };
}

/**
 * The body `scarloop controller run` sends (cli.mjs), from the words and the parsed flags. -addendum-1 A1b (AD11): it
 * says it was started from a terminal (`origin: 'terminal'`) and carries no `ref`; the harness reads presence from
 * that, the live watcher and the run's binding.
 */
export function controllerRunBody(words, f) {
  return { words, app: f.app, origin: 'terminal', ...(f.done ? { done: f.done } : {}), ...(f.model ? { model: f.model } : {}), ...(f.task ? { task: f.task } : {}), ...(f.run ? { run: Number(f.run) } : {}) };
}
