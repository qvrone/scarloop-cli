// §3 and §6 M7/M8: the two blocks `scarloop steps` and `/steps` print under the plan, after it and before its questions.
// The plan lines themselves are not touched.
//   1 "who can do this": the role card for the words, from the cache or made by the live driver (roles-live.mjs);
//   2 "which agent runs each step": per planned step, the router's size (makeFacts + decideSize) and model
//     (chooseModel, fed by ONE probe per family for the whole command), as a dry run: nothing is started.
// Modules are loaded when used (agent-route.mjs imports steps.mjs, which imports this file).
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';

export const WHO_HEAD = 'who can do this (role card, rules from sourced rows; the model only pointed at skills):';
export const AGENT_HEAD = 'which agent runs each step (agent router, dry run):';
export const CATCH_ALL_NOTE = '  all steps sized by the catch-all row s.r8 (no rule matched their text)';
export const DRY_RUN_LINE = '  nothing was run (a dry run)';
const PROBE_TIMEOUT_MS = 10_000;

const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

/**
 * The planned steps in order, each with its router task text: the step's label plus its done-when lines (the VAL-*
 * text on a project card, the check lines on a job card), read from the card the person sees, so the router reads the
 * work and not only an id.
 */
export function plannedSteps(session) {
  const d = session.derivation;
  const p = session.path !== 'project' ? d?.p1 : d;
  const order = Array.isArray(p?.order) ? p.order : [];
  const due = Array.isArray(p?.due) ? p.due : [];
  const lines = String(session.card()).split('\n');
  const at = lines.findIndex((l) => /^done-when/.test(l));
  const body = at < 0 ? [] : lines.slice(at + 1).filter((l) => /^ {2}\S/.test(l));
  return order.map((step, i) => {
    const checks = due.filter(([q]) => q === step).map(([, c]) => String(c));
    const done = body.filter((l) => { const t = l.trim().split(/\s+/)[0]; return t === step || checks.includes(t); }).map((l) => l.trim().replace(/\s+/g, ' '));
    return { n: i + 1, step: String(step), task: [String(step), ...done].join('\n') };
  });
}

/**
 * One step's agent line. Its own shape: it starts with the word "agent", never with a step number, so no reader of
 * the plan's step lines (`  1 bf.red`, `  -> 8 ml.monitor`, `/^\s+\d (bf\.\w+)\s/`) reads a step from it again (W7b).
 *   "  agent for bf.red → medium, claude sonnet  (why: row s.r8 (...); model row m.r2)"
 */
export function agentLine(step, size, model, why) {
  return '  agent for ' + plain(step) + ' → ' + plain(size) + ', ' + plain(model) + '  (why: ' + plain(why) + ')';
}

/** The router home's agent list (agents.json), or the default list. */
function agentList(route, home) {
  const f = join(home, 'agents.json');
  return route.loadAgentList(existsSync(f) ? readFileSync(f, 'utf8') : null);
}

/** Block 2: one line per step; one probe per family for the whole command (W8); zero runs (only /v1/acp-models is asked). */
export async function agentLines(deps, { session, folder: given, harness }) {
  const out = [AGENT_HEAD];
  // fix f: the harness refuses a relative cwd (400), so the probe always gets an absolute folder.
  const folder = resolvePath(given ?? process.cwd());
  const steps = plannedSteps(session);
  if (!steps.length) return [...out, '  no step is planned yet, so no agent is chosen'];
  try {
    const [size, route, ledger, usage] = await Promise.all([import('./agent-size.mjs'), import('./agent-route.mjs'), import('./agent-ledger.mjs'), import('./agent-usage.mjs')]);
    const env = deps.env ?? process.env;
    const home = ledger.routerHomeOf({ env, scarloopHome: deps.scarloopHome });
    const now = () => { const v = typeof deps.now === 'function' ? deps.now() : Date.now(); return v instanceof Date ? v : new Date(v); };
    let led = [];
    try { led = ledger.readLedger(home).lines; } catch { led = []; }
    const { list } = agentList(route, home);
    const table = route.loadModelTable();
    const request = (method, path, body) => harness.harnessRequest(harness.socket, method, path, body, PROBE_TIMEOUT_MS);
    const probes = {};
    // (one probe per family, per command; never per step)
    const probeErrors = [];
    for (const f of list.families) {
      try { probes[f] = await route.probeFamily({ family: f, folder, harnessRequest: request, now }); } catch (e) { probeErrors.push(plain(e?.message ?? e)); /* no probe: the model line says so */ }
      if (probes[f] && probes[f].error !== null) probeErrors.push(plain(probes[f].error));
    }
    // fix f: no probe answered, so nothing is known about the models; say that instead of chooseModel's "no agent you
    // connected offers a model at <size>", which would be wrong.
    const allFailed = list.families.every((f) => !probes[f] || probes[f].error !== null);
    const probeWhy = 'could not ask your agents which models they offer: ' + (probeErrors[0] ?? 'no answer').slice(0, 80);
    const limited = {};
    try { for (const [f, m] of Object.entries(usage.readMarks(home, now))) limited[f] = m.until; } catch { /* no marks */ }
    const assignee = env.USER ?? 'you';
    const rows = [];
    for (const s of steps) {
      const facts = size.makeFacts({ task: s.task, folder, assignee, ledger: led });
      const dec = size.decideSize(facts);
      const sizeWhy = dec.why.replace(/^size: \S+\s+why: /, '');
      if (allFailed) {
        rows.push(dec.row);
        out.push(agentLine(s.step, dec.size, 'model not checked', sizeWhy + '; ' + probeWhy));
        continue;
      }
      const picked = route.chooseModel({ size: dec.size, assignee, list, table, probes, limited, now });
      rows.push(dec.row);
      const model = picked.choice ? picked.choice.family + ' ' + picked.choice.model : 'no agent';
      // §6 M7: the why names the size row and its facts, and the model row; never the probe's timestamp.
      const why = sizeWhy + '; ' + (picked.choice ? 'model row ' + picked.choice.row : plain(picked.stop?.text ?? 'no model was chosen'));
      out.push(agentLine(s.step, dec.size, model, why));
    }
    if (rows.length && rows.every((r) => r === 's.r8')) out.push(CATCH_ALL_NOTE);
    out.push(DRY_RUN_LINE);
    return out;
  } catch (e) {
    return [...out, '  the router could not size the steps: ' + plain(e?.message ?? e).slice(0, 200)];
  }
}

/**
 * Both blocks, as lines to put after the plan and before its questions. `words` null (--facts) gives no role block.
 * consent: see roleCard in roles-live.mjs. live(line): the driver's lines are printed as they are said (the terminal,
 * where the Enter is asked before the plan) and are not repeated in the block.
 */
export async function planBlocks(deps, { words, session, folder, consent, live = null }) {
  const harness = deps.acpHarness ?? await defaultHarness(deps);
  const out = [''];
  if (words) {
    const roles = await import('./roles-live.mjs');
    const ask = consent === 'terminal' ? (deps.askRoles ?? roles.enterAsk(deps.terminal)) : consent;
    const r = await roles.roleCard(deps, words, { consent: ask, harness, onLine: live, ...(deps.rolesCap ? { cap: deps.rolesCap } : {}) });
    // No role data or no role code: one line, no block.
    if (r.status === 'unavailable') out.push(...(live ? [] : r.lines));
    else {
      out.push(WHO_HEAD);
      if (!live) out.push(...r.lines.map((l) => '  ' + l));
      if (r.status === 'card') out.push(...roles.whoLines(r.result));
      else if (r.status === 'refused') out.push(...roles.refusedLines(r).map((l) => '  ' + l));
    }
  }
  out.push(...await agentLines(deps, { session, folder, harness }));
  return out;
}

async function defaultHarness(deps) {
  const [{ harnessRequest, harnessStream }, { harnessPaths }] = await Promise.all([import('./harness-client.mjs'), import('./harness.mjs')]);
  return { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, harnessStream };
}
