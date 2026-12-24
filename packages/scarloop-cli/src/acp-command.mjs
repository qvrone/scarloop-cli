// `scarloop acp list` and `scarloop acp run <agent> [--ask|--auto] [--folder <path>] "<task>"`: the outside coding agents
// (opencode, Claude Code, Codex, Gemini CLI, Antigravity) from the command line. The harness does the work and decides
// every "may I?"; this file only asks it (GET /v1/acp-agents, POST /v1/acp-runs), prints what comes back, carries the
// person's yes or no to POST /v1/agent-runs/answer, and Ctrl-C to POST /v1/agent-runs/cancel.
import { handbackVerdict } from './builder-handback.mjs';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ACP_AGENTS, OFFERED_MODEL_ID, agentMark, agentTag } from './acp-client.mjs';
import { agentBadge, terminalImages } from './agent-logos.mjs';
import { chooseModel, loadAgentList, loadModelTable, onlyFamilies, probeFamily, runTask } from './agent-route.mjs';
import { decideSize, makeFacts, SIZE_ORDER } from './agent-size.mjs';
import { readLedger, resetLedger, routerHomeNote, routerHomeOf } from './agent-ledger.mjs';
import { readMarks, unlimit, usageReport } from './agent-usage.mjs';
import { acpFolder } from './acp-shared.mjs';

const ACP_RUN_TIMEOUT_MS = 30 * 60_000;
export const MAX_TASK_CHARS = 20_000; // the harness refuses more (POST /v1/acp-runs)

// Gemini CLI refuses personal Google accounts since 2026-11 (the note beside ACP_AGENTS.gemini in acp-client.mjs);
// Antigravity is the replacement named there. The note is only shown for agents the client names it for.
const AGENT_NOTES = Object.freeze({ gemini: 'personal Google accounts are refused by Google since 2026-11 (use Antigravity instead)' });

const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const usageText = 'usage: scarloop acp list | scarloop acp run <agent> [--ask|--auto] [--builder] [--folder <path>] [--model <id>] "<task>"';

// Moved to acp-shared.mjs; re-exported here unchanged.
export { acpFolder };

export function parseRun(args) {
  let mode = null; let folder = null; let model = null; let builder = false; const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--ask' || a === '--auto') { const m = a.slice(2); if (mode !== null && mode !== m) return { error: 'choose --ask or --auto, not both' }; mode = m; }
    // §15.7: the builder mark (commands only through Scarloop's scarloop_run).
    else if (a === '--builder') { if (builder) return { error: 'give --builder once' }; builder = true; }
    else if (a === '--folder') { if (folder !== null || typeof args[i + 1] !== 'string') return { error: '--folder takes a folder path' }; folder = args[++i]; }
    else if (a === '--model') {
      if (model !== null) return { error: 'give --model once' };
      const v = args[i + 1];
      if (typeof v !== 'string' || v.startsWith('--')) return { error: '--model takes a model id' };
      if (!OFFERED_MODEL_ID.test(v)) return { error: 'not a model id: ' + plain(v).slice(0, 60) + ' (letters, digits, dot, dash and underscore, at most 100)' };
      model = v; i += 1;
    }
    else if (a.startsWith('--')) return { error: 'unknown option ' + a };
    else rest.push(a);
  }
  if (builder && mode !== 'auto') return { error: '--builder needs --auto' };
  if (builder && rest[0] !== 'claude') return { error: '--builder runs only with claude' };
  if (rest.length !== 2) return { error: 'give the agent name and one task in quotes' };
  return { mode: mode ?? 'ask', folder, model, agent: rest[0], task: rest[1], ...(builder ? { builder: true } : {}) };
}

// The yes/no in the terminal. With no terminal to ask, the answer is no: an unanswered question never allows anything.
export function defaultAsk(deps) {
  return (question) => new Promise((done) => {
    if (!deps.terminal) return done(false);
    const rl = createInterface({ input: deps.terminal.input, output: deps.terminal.output });
    // Answer first, then close: closing the reader fires its 'close' handler at once, which would answer no before this yes.
    rl.question('  ' + question + ' [y/N] ', (a) => { done(/^\s*y(es)?\s*$/i.test(a)); rl.close(); });
    rl.once('close', () => done(false));
  });
}
function defaultInterrupt(fn) { process.once('SIGINT', fn); return () => process.removeListener('SIGINT', fn); }

/**
 * ctx: { socket, harnessRequest, harnessStream, exit: {OK, USAGE, NOT_RUNNING, RUN_NOT_VERIFIED} } from cli.mjs.
 * deps may carry askYesNo(question) -> Promise<boolean> and onInterrupt(fn) -> off() (tests; the defaults use the terminal and SIGINT).
 */
export async function acpCommand(args, deps, ctx) {
  const { socket, harnessRequest, harnessStream, exit } = ctx;
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg + '\n' });
  // The terminal this command prints to: pictures only on a real terminal that speaks an inline-image protocol.
  const view = { env: deps.env ?? process.env, isTTY: Boolean(deps.terminal) };
  const pictures = terminalImages(view.env, view.isTTY) !== null;
  const [sub, ...rest] = args;
  if (sub === 'list' && rest.length === 0) return list();
  if (sub === 'run') return run(rest);
  return fail(exit.USAGE, usageText);

  async function list() {
    const r = await harnessRequest(socket, 'GET', '/v1/acp-agents', undefined, 10_000);
    if (r.status === 0) return fail(exit.NOT_RUNNING, 'the harness is not running: run scarloop start');
    if (r.status !== 200 || !Array.isArray(r.body?.agents)) return fail(exit.RUN_NOT_VERIFIED, 'the harness did not list the agents (' + r.status + ')');
    const lines = r.body.agents.map((a) => {
      const cmd = Object.hasOwn(ACP_AGENTS, a.name) ? ACP_AGENTS[a.name].command : null;
      const note = AGENT_NOTES[a.name];
      // The model menu the harness sends (ACP_AGENTS[..].models). The agent's live list still decides at run time.
      const menu = Array.isArray(a.models) ? a.models.filter((m) => typeof m === 'string') : [];
      // On a terminal that draws pictures: the agent's real logo (agent-logos.mjs). Else its own text symbol from the harness;
      // an older harness sends none, so this CLI's own list names it; else a space.
      const mark = pictures && Object.hasOwn(ACP_AGENTS, a.name) ? agentBadge(a.name, view) + ' '
        : typeof a.mark === 'string' && a.mark ? plain(a.mark) : (Object.hasOwn(ACP_AGENTS, a.name) && ACP_AGENTS[a.name].mark) || ' ';
      return mark + ' ' + plain(a.name).padEnd(12) + (a.installed ? 'installed      ' : 'not installed  ') + plain(a.label)
        + (a.installed ? '' : cmd ? '  (to use it, install "' + cmd + '" so it is found on your PATH)' : '')
        + (note ? '\n' + ''.padEnd(14) + 'note: ' + note : '')
        + (menu.length ? '\n' + ''.padEnd(14) + 'models (--model): ' + menu.slice(0, 40).map(plain).join(', ') : '');
    });
    return { code: exit.OK, stdout: (lines.length ? lines.join('\n') : 'no outside agents are known') + '\nrun one: scarloop acp run <agent> "<task>"\n', stderr: '' };
  }

  async function run(a) {
    const p = parseRun(a);
    if (p.error) return fail(exit.USAGE, p.error + '. ' + usageText);
    if (!p.task.trim()) return fail(exit.USAGE, 'the task is empty');
    if (p.task.length > MAX_TASK_CHARS) return fail(exit.USAGE, 'the task is over ' + MAX_TASK_CHARS + ' characters');
    const dir = acpFolder(p.folder ?? '.', { cwd: deps.cwd, homeDir: deps.homeDir });
    if (!dir) return fail(exit.USAGE, 'the folder must be an existing folder inside your home folder (not the home folder itself)');
    const r = await acpRunOnce({ socket, harnessStream, harnessRequest }, {
      agent: p.agent, model: p.model, mode: p.mode, folder: dir, prompt: p.task, builder: p.builder === true,
      print: deps.print, askYesNo: deps.askYesNo ?? defaultAsk(deps), onInterrupt: deps.onInterrupt ?? defaultInterrupt,
      ...(pictures ? { badge: (n) => agentBadge(n, view) } : {}),
    });
    const interrupted = r.interrupted;
    if (r.status === 0) return fail(exit.NOT_RUNNING, 'the harness is not running, or stopped answering: run scarloop start');
    // Ctrl-C: the harness ends a cancelled run with an error result; the person asked for it, so say so.
    if (interrupted && r.status !== 0) return { code: exit.RUN_NOT_VERIFIED, stdout: 'cancelled (' + plain(p.agent) + '): the run was stopped; files it already changed can be put back with scarloop undo --list\n', stderr: '' };
    if (r.status !== 200) return fail(exit.RUN_NOT_VERIFIED, 'the run was refused (' + r.status + '): ' + plain(r.body?.error));
    const b = r.body;
    const out = [];
    // The model named is the one the agent CONFIRMED (b.model, from the read-back), never just the one asked for.
    out.push((interrupted ? 'cancelled' : b.stopReason === 'end_turn' ? 'finished' : 'ended: ' + plain(b.stopReason)) + ' (' + plain(b.agent) + ', mode ' + p.mode
      + (typeof b.model === 'string' && b.model ? ', model ' + plain(b.model) : '') + '; '
      + (b.permissions ? b.permissions.allowed + ' allowed, ' + b.permissions.refused + ' refused' : 'no questions') + ')');
    const files = b.restorePoint?.files ?? [];
    if (files.length) {
      out.push('files changed:', ...files.map((f) => '  ' + plain(f)));
      out.push('restore point: ' + plain(b.restorePoint.run), 'to put them back: scarloop undo ' + plain(b.restorePoint.run));
    } else out.push('files changed: none');
    if (Array.isArray(b.unasked) && b.unasked.length) out.push('done without asking (no rule decided these): ' + b.unasked.length);
    // A builder run says in words whether it can be used as it is; hostRunUnknown is read first.
    const handback = handbackVerdict(b);
    if (handback) out.push('handback: ' + plain(handback.words));
    return { code: !interrupted && b.stopReason === 'end_turn' ? exit.OK : exit.RUN_NOT_VERIFIED, stdout: out.join('\n') + '\n', stderr: '' };
  }
}

/**
 * The one run path of `scarloop acp run` and of the agent router (3.10.1 (d) and (e)): one POST /v1/acp-runs on the
 * person's own harness. It answers the agent's questions, sends the cancel on Ctrl-C, prints what `scarloop acp run`
 * prints while the run goes, and forwards every stream event (`started` included) to plan.onEvent. ctx {socket,
 * harnessStream, harnessRequest} (harnessRequest(socket, method, path, body, ms)). plan {agent, model?, mode, folder,
 * prompt, onEvent?, onInterrupt?, askYesNo?, print?, terminal?}. Returns the harness result {status, body} plus the
 * facts the router reads: code (the typed code of a refusal), started (every started event seen), text (the agent's
 * text), interrupted. A throw of harnessStream is not caught.
 */
export async function acpRunOnce(ctx, plan) {
  const { socket, harnessStream, harnessRequest } = ctx;
  const prompt = String(plan.prompt ?? '');
  if (prompt.length > MAX_TASK_CHARS) {
    const err = new Error('the task is over ' + MAX_TASK_CHARS + ' characters');
    err.acpCode = 'TASK_TOO_LONG';
    throw err;
  }
  const print = (t) => plan.print?.(t);
  const askYesNo = plan.askYesNo ?? defaultAsk({ terminal: plan.terminal ?? null });
  const model = typeof plan.model === 'string' && plan.model ? plan.model : null;
  let token = null; let interrupted = false; let cancelSent = false; let midLine = false;
  // A live session shows the run itself (outside-view.mjs): what the agent does now, its words, a refusal in plain words.
  const show = plan.show ?? null;
  const answers = [];
  const started = [];
  let text = '';
  const sendCancel = () => { if (token && !cancelSent) { cancelSent = true; answers.push(harnessRequest(socket, 'POST', '/v1/agent-runs/cancel', { cancelToken: token }, 10_000)); } };
  const off = (plan.onInterrupt ?? defaultInterrupt)(() => { interrupted = true; print((midLine ? '\n' : '') + 'cancelling…\n'); midLine = false; sendCancel(); });
  const endLine = () => { if (midLine) { print('\n'); midLine = false; } };
  // The agent's real logo when the caller's terminal draws pictures (plan.badge), else its text mark.
  const mark = typeof plan.badge === 'function' ? plan.badge(plan.agent) : plain(agentMark(plan.agent));
  let r;
  try {
    r = await harnessStream(socket, '/v1/acp-runs', { agent: plan.agent, mode: plan.mode, cwd: plan.folder, prompt, ...(model !== null ? { model } : {}), ...(plan.confine === true ? { confine: true } : {}), ...(plan.attended === true ? { attended: true } : {}), ...(plan.builder === true ? { builder: true } : {}), ...(plan.review === true ? { review: true } : {}) }, (e) => {
      if (e.type === 'run') { token = e.cancelToken; if (interrupted) sendCancel(); }
      else if (e.type === 'started') {
        started.push({ agent: e.agent ?? null, model: e.model ?? null });
        if (show) { show.started(e); plan.onEvent?.(e); return; }
        endLine();
        print((typeof plan.badge === 'function' ? mark + ' ' + plain(ACP_AGENTS[plan.agent]?.label ?? plan.agent) : agentTag(plan.agent)) + ' is working' + (e.model ? ' (' + plain(e.model) + ')' : '') + '\n');
      }
      else if (e.type === 'acp' && e.kind === 'text' && e.text) {
        const t = String(e.text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ');
        text += t; // the returned answer stays raw; only the printed copy carries the mark
        if (show) { show.text(t); plan.onEvent?.(e); return; }
        print((midLine ? '' : mark + ' ') + t.replace(/\n(?=[\s\S])/g, '\n' + mark + ' '));
        midLine = !t.endsWith('\n');
      }
      else if (show && e.type === 'acp' && e.kind === 'thought') show.thought();
      else if (show && e.type === 'acp' && e.kind === 'tool') show.tool(e);
      else if (show && e.type === 'step' && e.state !== 'PENDING') show.step(e);
      else if (e.type === 'step' && e.state !== 'PENDING') { endLine(); print('  ' + mark + ' ' + plain(e.tool) + ' ' + plain(e.state) + (e.ruleId ? ' by ' + plain(e.ruleId) + '@' + plain(e.ruleVersion) : '') + (e.label ? '  ' + plain(e.label).slice(0, 80) : '') + '\n'); }
      else if (e.type === 'ask') {
        endLine();
        const id = e.id; const at = token;
        answers.push((async () => {
          let allow = false;
          try { allow = (await askYesNo(mark + ' ' + plain(e.summary) + '. Allow?', e)) === true; } catch { allow = false; }
          await harnessRequest(socket, 'POST', '/v1/agent-runs/answer', { id, cancelToken: at, allow }, 10_000);
        })());
      }
      plan.onEvent?.(e);
    }, ACP_RUN_TIMEOUT_MS);
  } finally { off?.(); }
  await Promise.all(answers);
  endLine();
  const code = r.status !== 200 && typeof r.body?.code === 'string' ? r.body.code : null;
  return { ...r, code, started, text, interrupted };
}

// ---------------------------------------------------------------- `scarloop agents ...`: the agent router Design: draft
// 10, 3.10.1 steps 1 to 8, (f) unlimit, (g) the router home note and the ledger reset (N4), (h) usage. Every decision
// is a table or a pure function in agent-size.mjs / agent-route.mjs; this only parses the words, reads the router home
// and prints. No model call: the only requests go to the person's own local harness through ctx.

const AGENTS_USAGE = 'usage: scarloop agents run [--folder <path>] [--check "<command>"] [--ask|--auto] [--size small|medium|large] [--resume <id>] "<task>"'
  + ' | scarloop agents route [--size small|medium|large] "<task>" | scarloop agents usage | scarloop agents probe <family>'
  + ' | scarloop agents unlimit <family> | scarloop agents ledger reset';
const AGENTS_EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });
/** deps.families: the agents the person connected (the session gives it); the router may pick only those. */
const NOTHING_CONNECTED = 'the router can pick Claude Code or Antigravity, and neither is connected: /acp connects one';
const PROBE_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 10 * 60_000;
const CHECK_TAIL_CHARS = 4000;
const RESET_QUESTION = 'this starts a new ledger chain and voids all drop evidence; type yes to reset: ';
const ASK_NEEDS_TERMINAL = 'refused: --ask needs a terminal to answer each edit; run it in a terminal, or pass --auto';
const RESET_NEEDS_YES = 'scarloop: ledger reset needs a typed yes at a terminal; nothing was changed';

/** A typed answer at the terminal (the whole line), or '' when there is none. */
function typedAsk(terminal) {
  return (question) => new Promise((done) => {
    if (!terminal || !terminal.input || !terminal.output) return done('');
    const rl = createInterface({ input: terminal.input, output: terminal.output });
    rl.question(question, (a) => { done(String(a ?? '')); rl.close(); });
    rl.once('close', () => done(''));
  });
}

/** The person's list from <router home>/agents.json, or the default list when there is no file. */
function agentListOf(home) {
  let raw = null;
  try { raw = readFileSync(join(home, 'agents.json'), 'utf8'); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  return loadAgentList(raw);
}

// The person's environment without SCARLOOP_ settings (the rule of agentEnv), for the check (3.10.1 (e)).
function checkEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('SCARLOOP_')) env[k] = v;
  return env;
}

// The host's check: the person's own command in the run folder, never the agent's. A timeout has no exit status, so
// it is exitCode 1 (failed) with timedOut true.
function defaultRunCheck(cmd, folder, timeoutMs = CHECK_TIMEOUT_MS) {
  const r = spawnSync('sh', ['-c', cmd], { cwd: folder, encoding: 'utf8', timeout: timeoutMs, env: checkEnv() });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { exitCode: typeof r.status === 'number' ? r.status : 1, tail: out.slice(-CHECK_TAIL_CHARS), timedOut: r.error?.code === 'ETIMEDOUT' };
}

// `git status --porcelain` output, or null when the folder is not a git folder.
function defaultGit(folder, args) {
  const r = spawnSync('git', [...args], { cwd: folder, encoding: 'utf8', shell: false });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null;
}

function parseAgentsFlags(args, { allowRun }) {
  const out = { folder: null, check: null, mode: null, size: null, resume: null, words: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const value = () => {
      const v = args[i + 1];
      if (typeof v !== 'string' || v.startsWith('--')) return null;
      i += 1;
      return v;
    };
    if (a === '--size') {
      const v = value();
      if (v === null || !SIZE_ORDER.includes(v) || out.size !== null) return { error: '--size takes small, medium or large, once' };
      out.size = v;
    } else if (allowRun && (a === '--ask' || a === '--auto')) {
      const m = a.slice(2);
      if (out.mode !== null && out.mode !== m) return { error: 'choose --ask or --auto, not both' };
      out.mode = m;
    } else if (allowRun && (a === '--folder' || a === '--check' || a === '--resume')) {
      const key = a.slice(2);
      const v = value();
      if (v === null || out[key] !== null) return { error: `${a} takes one value, once` };
      out[key] = v;
    } else if (a.startsWith('--')) {
      return { error: 'unknown option ' + a };
    } else {
      out.words.push(a);
    }
  }
  return out;
}

/**
 * `scarloop agents run | route | usage | probe | unlimit | ledger reset`.
 * ctx {socket, harnessStream, harnessRequest} (the unbound harness-client forms). deps: the CLI deps plus env, home
 * (the scarloop home), now (a function returning a Date), zone (IANA), terminal (null = none), askTyped(question), cwd,
 * homeDir. Returns {code, stdout, stderr}.
 */
export async function agentsCommand(args, deps, ctx) {
  const usage = (extra) => ({ code: AGENTS_EXIT.USAGE, stdout: '', stderr: AGENTS_USAGE + '\n' + (extra ? 'scarloop: ' + extra + '\n' : '') });
  const ok = (lines) => ({ code: AGENTS_EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' });
  const failed = (msg, out = []) => ({ code: AGENTS_EXIT.FAILED, stdout: out.length ? out.join('\n') + '\n' : '', stderr: msg + '\n' });
  const env = deps.env ?? {};
  const now = typeof deps.now === 'function' ? deps.now : () => new Date();
  const zone = typeof deps.zone === 'string' && deps.zone !== '' ? deps.zone : 'UTC';
  const home = routerHomeOf({ env, scarloopHome: deps.home });
  const note = routerHomeNote(home, env);
  const request = (method, path, body) => ctx.harnessRequest(ctx.socket, method, path, body, PROBE_TIMEOUT_MS);
  const [sub, ...rest] = Array.isArray(args) ? args : [];

  try {
    if (sub === 'route') return await route(rest);
    if (sub === 'run') return await runIt(rest);
    if (sub === 'usage' && rest.length === 0) {
      return ok([usageReport(readLedger(home).lines, readMarks(home, now), { now: now(), zone })]);
    }
    if (sub === 'unlimit' && rest.length === 1) {
      const family = rest[0];
      const { list } = agentListOf(home);
      if (!Object.hasOwn(ACP_AGENTS, family) || !list.families.includes(family)) return usage(`${plain(family).slice(0, 60)} is not one of your agents (${list.families.join(', ')})`);
      await unlimit(home, family, now);
      return ok([`${family} is no longer marked limited`]);
    }
    if (sub === 'ledger' && rest.length === 1 && rest[0] === 'reset') {
      if (!deps.terminal) return failed(RESET_NEEDS_YES);
      const ask = typeof deps.askTyped === 'function' ? deps.askTyped : typedAsk(deps.terminal);
      const answer = await ask(RESET_QUESTION);
      if (String(answer ?? '').trim() !== 'yes') return failed('scarloop: nothing was changed (only a typed yes resets the ledger)');
      const r = await resetLedger(home, { confirmed: true, now });
      return ok([`the ledger starts a new chain${r.archivedTo ? '; the old one is kept in ' + r.archivedTo : ''}; all drop evidence is void`]);
    }
    if (sub === 'probe' && rest.length === 1) {
      const family = rest[0];
      if (!Object.hasOwn(ACP_AGENTS, family)) return usage(`${plain(family).slice(0, 60)} is not an outside agent`);
      const folder = acpFolder('.', { cwd: deps.cwd, homeDir: deps.homeDir }) ?? deps.cwd ?? null;
      const p = await probeFamily({ family, folder, harnessRequest: request, now });
      if (Array.isArray(p.offered)) return ok([`${family} offers (probe ${p.at}):`, ...p.offered.map((m) => '  ' + plain(m))]);
      return failed(`scarloop: ${family} gave no model list (${plain(p.error)})`);
    }
  } catch (err) {
    return failed('scarloop: ' + plain(err?.message ?? err).slice(0, 400));
  }
  return usage();

  async function probesFor(list, folder) {
    const probes = {};
    for (const f of list.families) {
      try { probes[f] = await probeFamily({ family: f, folder, harnessRequest: request, now }); } catch { /* no probe: skipped with its why */ }
    }
    return probes;
  }

  function sizeOfTask(task, folder, assignee, sizeFlag) {
    const facts = makeFacts({ task, folder, assignee, ledger: readLedger(home).lines });
    return { facts, decision: decideSize(facts, { sizeOverride: sizeFlag ?? undefined }) };
  }

  async function route(a) {
    const p = parseAgentsFlags(a, { allowRun: false });
    if (p.error) return usage(p.error);
    if (p.words.length !== 1 || !p.words[0].trim()) return usage('give one task in quotes');
    const folder = acpFolder('.', { cwd: deps.cwd, homeDir: deps.homeDir });
    if (!folder) return usage('the folder must be an existing folder inside your home folder (not the home folder itself)');
    const assignee = env.USER ?? 'you';
    const { facts, decision } = sizeOfTask(p.words[0], folder, assignee, p.size);
    const out = [];
    if (note) out.push(note);
    const cues = facts.risk_cues.map((c) => c.class + ':' + c.word);
    out.push(`facts: row ${facts.row_id}; ${facts.named_paths} named files${facts.named_path_list.length ? ' (' + facts.named_path_list.join(', ') + ')' : ''}; ${facts.chars} chars; risk cues ${cues.length ? cues.join(', ') : 'none'}; small words ${facts.small_words.length ? facts.small_words.join(', ') : 'none'}; git ${facts.is_git ? 'yes' : 'no'}`);
    out.push(decision.why);
    const { list, note: listNote } = onlyFamilies(agentListOf(home), deps.families);
    if (list.families.length === 0) return failed('scarloop: ' + NOTHING_CONNECTED);
    if (listNote) out.push(listNote);
    const marks = readMarks(home, now);
    const limited = {};
    for (const [f, m] of Object.entries(marks)) limited[f] = m.until;
    const picked = chooseModel({ size: decision.size, assignee, list, table: loadModelTable(), probes: await probesFor(list, folder), limited, now });
    out.push(...picked.whyLines);
    out.push('nothing was run (a dry run)');
    return ok(out);
  }

  async function runIt(a) {
    const p = parseAgentsFlags(a, { allowRun: true });
    if (p.error) return usage(p.error);
    if (p.resume === null && (p.words.length !== 1 || !p.words[0].trim())) return usage('give one task in quotes');
    if (p.resume !== null && p.words.length !== 0) return usage('--resume takes the task id only, not a task');
    if (p.words[0] && p.words[0].length > MAX_TASK_CHARS) return usage('the task is over ' + MAX_TASK_CHARS + ' characters');
    const folder = acpFolder(p.folder ?? '.', { cwd: deps.cwd, homeDir: deps.homeDir });
    if (!folder) return usage('the folder must be an existing folder inside your home folder (not the home folder itself)');
    const mode = p.mode ?? 'ask';
    // ask mode needs someone to answer each edit; with no terminal and no answer function every edit is refused, so
    // refuse here, before any probe, run, ledger line or task file (a resume too)
    if (mode === 'ask' && !deps.terminal && typeof deps.askYesNo !== 'function') return { code: AGENTS_EXIT.USAGE, stdout: '', stderr: ASK_NEEDS_TERMINAL + '\n' };
    const assignee = env.USER ?? 'you';
    const { list, note: listNote } = onlyFamilies(agentListOf(home), deps.families);
    if (list.families.length === 0) return failed('scarloop: ' + NOTHING_CONNECTED);
    const askTyped = typeof deps.askTyped === 'function' ? deps.askTyped : typedAsk(deps.terminal);
    const terminal = deps.terminal ? { ...deps.terminal, isTerminal: true, ask: askTyped } : null;
    const runCtx = { socket: ctx.socket, harnessStream: ctx.harnessStream, harnessRequest: ctx.harnessRequest };
    const out = [];
    if (note) out.push(note);
    if (listNote) out.push(listNote);
    // the same size decision as `route` (with --size it names the row the table would give); a resume shows the stored one
    const sized = p.resume === null ? sizeOfTask(p.words[0], folder, assignee, p.size).decision : true;
    const facts = p.resume === null && typeof deps.onPick === 'function' ? sizeOfTask(p.words[0], folder, assignee, p.size) : null;
    const res = await runTask({
      task: p.words[0], resume: p.resume ?? undefined, assignee, folder, size: p.size ?? undefined, mode, check: p.check ?? undefined,
      sized,
    }, {
      ...(typeof deps.onPick === 'function' ? { onPick: (x) => deps.onPick({ ...x, row: facts?.decision.row ?? null, facts: facts?.facts ?? null }) } : {}),
      runOne: typeof deps.acpRun === 'function' ? deps.acpRun : (plan) => acpRunOnce(runCtx, { ...plan, print: deps.print, askYesNo: deps.askYesNo, onInterrupt: deps.onInterrupt ?? plan.onInterrupt }),
      runCheck: deps.runCheck ?? ((cmd, f) => defaultRunCheck(cmd, f, typeof deps.checkTimeoutMs === 'number' ? deps.checkTimeoutMs : CHECK_TIMEOUT_MS)),
      git: deps.git ?? defaultGit,
      now, zone, home, list,
      modelTable: loadModelTable(),
      probes: await probesFor(list, folder),
      harnessRequest: request,
      onInterrupt: deps.onInterrupt,
      terminal,
      sizeOf: (goal) => sizeOfTask(goal, folder, assignee, null).decision,
      loadSteps: deps.loadSteps,
    });
    out.push(...res.lines);
    out.push(`task ${res.taskId}: ${res.status}${res.outcome ? ' (' + String(res.outcome).replace(/_/g, ' ') + ')' : ''}`);
    const good = res.status === 'passed' || res.outcome === 'unchecked';
    return { code: good ? AGENTS_EXIT.OK : AGENTS_EXIT.FAILED, stdout: out.join('\n') + '\n', stderr: '', result: res };
  }
}
