// `scarloop steps "<task>"` and the REPL's `/steps <task>`.
//
//   your words --(ONE turn on your own Claude over ACP: facts only)--> typed facts from closed lists
//   + facts the FOLDER gives (steps-host.mjs: test command, test files, git), never the model
//   --> the rule engine derives: which procedure applies and why, the steps in a forced order (a proof for every ->),
//       the questions it needs answered, what "done" must mean (written before any work), what moves if one fact changes.
//
// This slice PLANS. It runs no step (the step runner is the next slice). After the card you can answer the ASK lines (yes/no; each
// answer derives again from scratch), `why <line>`, `what if <fact>`. No Sarvam, no DeepSeek, no API key: if acp:claude is not there it
// says so and offers the words-free path: scarloop steps --facts '{...}'.
import { appendFileSync, existsSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { join, resolve as resolvePath } from 'node:path';
import { AcpNotReady, makeModelProvider } from './providers.mjs';
import { settingsStore } from './compact.mjs';
import { readHostFacts } from './steps-host.mjs';
import { providerFactWriter } from './steps-writer.mjs';
import { draftNotAdmittedLines, draftWithEnv, proceduresRoot } from './procedure.mjs';
import { safe, styler } from './ui.mjs';
import { HARNESS_CLAUDE_HEADER, STEPS_RUN_OFF, loadRun, makeJobExecutor, resolveHarness, runModelOf, runPlan, runPlainStep, runDirOf, stepsHarnessOf, stepsRunOn, worldCfgOf, NOT_ACP } from './steps-runner.mjs';
import { planBlocks } from './plan-blocks.mjs';
import { resolveSlots } from './step-slots.mjs';
import { folderPort, scratchDbReady } from './route-folder.mjs';

export const NO_PROCEDURE_OFFER = 'No procedure fits this job. I can draft one from your words with your Claude (nothing runs yet). Draft one? yes / no';
export const TRIAL_CARD_LINE = 'yours: trial for you only, not proven by runs yet';
/** The library's footer still says a project plan cannot run (project-reasoner/steps.ts); since U7 `go` runs every step. */
export const STALE_PROJECT_LINE = '  plan only: no step runs yet (the step runner carries out job plans; an ML project plan has no runner yet)';
export const PROJECT_GO_LINE = '  go runs every step: a step with a sourced how-to is checked by code, the others run and stay yours to confirm';

export const STEPS_USAGE = 'usage: scarloop steps "<task>" [--plain] [--folder <path>] [--yes <fact>]... [--no <fact>]... [--no-ask] [--go] [--slot name=value]... [--step <id>]...\n'
  + '       scarloop steps resume <runId>     carry on a plan that stopped (a refused step is tried again; the rules still decide every call)\n'
  + '       scarloop steps stop <runId>       ask a running plan to stop after the step it is on\n'
  + '       scarloop steps --facts \'{"v":1,"class":"fix_bug","has":["symptom"],"lacks":[],"wants":[]}\'   (no model: facts you write)\n'
  + '       a project: --facts \'{"v":1,"project":"ticket router","kinds":["ml-model"],"has":[],"lacks":[]}\'\n';
const KNOWLEDGE_DIR = new URL('../dist/steps-knowledge/', import.meta.url).pathname;
const MAX_WORDS = 2000;

export const NO_CLAUDE = 'scarloop steps needs your own Claude (acp:claude): install Claude Code\'s ACP adapter (claude-agent-acp) and sign in to Claude Code, then run it again. '
  + 'Nothing ran, and no other model was tried (steps never uses Sarvam, DeepSeek or an API key).\n'
  + 'Without any model you can still try the rules: scarloop steps --facts \'{"v":1,"class":"fix_bug","has":["symptom"],"lacks":[],"wants":[]}\'\n';

/** The switch: `/settings steps on|off`, then SCARLOOP_STEPS=on|off. On unless turned off: the command only plans, it changes nothing. */
export function stepsOn(deps) {
  const e = (deps.env ?? process.env).SCARLOOP_STEPS;
  if (e === 'on' || e === 'off') return e === 'on';
  try { return settingsStore(deps.scarloopHome).load().steps !== 'off'; } catch { return true; }
}
export const STEPS_OFF = 'steps is off. Turn it on with /settings steps on (or scarloop settings steps on).\n';

export const loadSteps = (deps) => (deps.loadSteps ?? (() => import('../dist/steps.mjs')))();

/** One line of the card in the CLI's black and white: the verdict and the section heads are bold, the working notes dim. */
export function paint(line, s) {
  const l = safe(line);
  if (/^(PLAN READY|NEEDS INPUT|BLOCKED|CANNOT|KNOWLEDGE REFUSED|NO PROCEDURE|UNKNOWN|CHOOSE|ESCALATE|ALREADY DONE)\b/.test(l)) return s.bold(l);
  if (/^\s+(ASK|MISSING)\s/.test(l)) return l.replace(/^(\s+)(ASK|MISSING)/, (_, a, b) => a + s.bold(b));
  if (/^(order|done-when|procedures that apply|startable now|sources|how this was worked out|what moved|what if)/.test(l)) return s.bold(l);
  if (/^\s+(the order of the steps|the AI was asked|trace:|plan only|rules:|plan only)/.test(l) || /^plan only/.test(l)) return s.dim(l);
  return l;
}

/** Build the DraftHint from the session's model facts and loaded procedure kinds. */
export function draftHintOf(session, knowledge) {
  if (session?.path !== 'job') return { taskClass: null, taskFacts: [], nearestKinds: [] };
  const f = session.derivation?.facts;
  const taskClass = typeof f?.task_class === 'string' ? f.task_class : null;
  const taskFacts = [...new Set([...(f?.has ?? []), ...(f?.lacks ?? []), ...(f?.want_stated ?? [])])].sort();
  const nearestKinds = [];
  const kindFiles = knowledge?.proc?.kinds ?? [];
  if (kindFiles.length) {
    const factSet = new Set(taskFacts);
    const scored = kindFiles.map((kf) => {
      let score = 0;
      for (const r of kf.facts ?? []) {
        if (r.rel === 'serves' && taskClass && String(r.args[1]) === taskClass) score += 10;
        if (r.rel === 'fact_key' && factSet.has(String(r.args[0]))) score += 1;
        else if ((r.rel === 'needs' || r.rel === 'makes') && factSet.has(String(r.args[1]))) score += 1;
      }
      return { kind: kf.kind, score };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.kind.localeCompare(b.kind));
    for (const x of scored.slice(0, 3)) nearestKinds.push(x.kind);
  }
  return { taskClass, taskFacts, nearestKinds };
}

const projectRows = (project) => (project?.kinds ?? []).flatMap((k) => k.facts ?? []);
/** The checks a project step owns (its `check(step, check)` rows), in row order, each once. */
export function plainChecksOf(project, step) {
  return [...new Set(projectRows(project).filter((r) => r.rel === 'check' && String(r.args?.[0]) === step).map((r) => String(r.args[1])))];
}
const cut200 = (t) => (t.length > 200 ? t.slice(0, 200) + '…' : t);

/** The brief of a project step with no sourced how-to: the step's words and what done looks like (the person confirms each). */
export function plainBrief({ words, step, project, host }) {
  const kinds = project?.kinds ?? [];
  const says = kinds.map((k) => k.texts?.says?.[step]).find((t) => t !== undefined) ?? step;
  const behaviourOf = (c) => kinds.map((k) => k.check_def?.[c]?.behaviour).find((t) => typeof t === 'string') ?? c;
  const checks = plainChecksOf(project, step);
  const shown = checks.slice(0, 12).map((c) => '  - ' + cut200(String(behaviourOf(c)).replace(/\s+/g, ' ').trim()));
  if (checks.length > 12) shown.push('  … and ' + (checks.length - 12) + ' more');
  if (!shown.length) shown.push('  - (this step names no check: do the step as its words say)');
  return [
    'You are doing ONE step of a project plan, in the folder you were opened in. Do this step fully, then stop.',
    'Project: ' + words,
    'Step ' + step + ': ' + says + '.',
    'What done looks like (a person will confirm each one afterwards; do the work that makes each true):',
    ...shown,
    ...(host?.testCmd ? ['The folder\'s test command is `' + host.testCmd + '` (found by code).'] : []),
    'Every action you take goes through the usual rules, which decide each call. If a call is refused, stop and say so plainly.',
    'Finish with one or two plain sentences on what you did.',
  ].join('\n');
}

/** The first line of a run of words that fit no procedure and no project kind (`--go` under `steps harness claude`). */
/** The fixed job facts of `--plain` (shape J, no class, nothing had or lacking): no model turn classifies the words. */
export const NO_FIT_FACTS = '{"v":1,"class":null,"has":[],"lacks":[],"wants":[]}';
export const ANY_TASK_LINE = '  no sourced how-to fits this task: one autonomous run on Claude\'s own harness (nothing here is proven by code; you check the result)';
/** Does `--go` on words that fit nothing run them as one plain step? Only under `steps harness claude` on acp:claude. */
export const anyTaskRuns = (deps) => stepsHarnessOf(deps) === 'claude' && runModelOf(deps) === 'acp:claude';

/** The brief of "any task" (plainBrief-style): the person's words, the folder's test command when code found one, the rules line. */
export function anyTaskBrief({ words, host }) {
  return [
    'You are doing this task in the folder you were opened in. Do it fully, then stop.',
    'Task: ' + words,
    ...(host?.testCmd ? ['The folder\'s test command is `' + host.testCmd + '` (found by code).'] : []),
    'Every action you take goes through the usual rules, which decide each call. If a call is refused, stop and say so plainly.',
    'Finish with one or two plain sentences on what you did.',
  ].join('\n');
}

/** A running plan: the lib's session plus the little grammar the person types after the card (shared by the command and the REPL). */
export class StepsRun {
  constructor(session, s, ctx = null) {
    this.session = session;
    this.s = s;
    this.ctx = ctx;
    this.closed = false;
    this.running = false;
    this.result = null;
    this.pendingDraft = null;
    this.draftState = this.isNoProcedure ? 'offered' : 'idle';
    /** The who-can-do-this and which-agent blocks (plan-blocks.mjs), printed once, after the plan and before its questions. */
    this.blocks = [];
  }
  paint(lines) {
    const project = this.session.path === 'project';
    return lines.flatMap((l) => String(l).split('\n')).map((l) => paint(project && l === STALE_PROJECT_LINE ? PROJECT_GO_LINE : l, this.s));
  }
  get question() { return this.session.questions()[0] ?? null; }
  get isNoProcedure() {
    const d = this.session.derivation;
    return this.session.path === 'job' && d?.verdict === 'none' && (d?.rule0 === 'p0.r3.no_class' || d?.rule0 === 'p0.r10.no_match');
  }
  get awaitingCode() { return this.draftState === 'awaiting_code'; }
  usesTrialKind() {
    if (this.session.path !== 'job') return false;
    const chosen = this.session.derivation?.chosen ?? [];
    const set = this.ctx?.trialKinds;
    return Boolean(set && set.size > 0 && chosen.some((k) => set.has(k)));
  }
  cardLines() {
    const lines = this.session.card().split('\n');
    if (this.usesTrialKind()) {
      const at = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
      lines.splice(at, 0, '  ' + TRIAL_CARD_LINE);
    }
    return lines;
  }
  trialNotesLines() {
    const notes = this.ctx?.trialNotes ?? [];
    return notes.length ? [...notes.map((l) => this.s.dim(safe(l))), ''] : [];
  }
  offerLines({ interactive = true } = {}) {
    if (!this.isNoProcedure) return [];
    if (interactive) return ['', NO_PROCEDURE_OFFER];
    const w = this.ctx?.words && this.ctx.words !== '(your facts)' ? ' "' + safe(this.ctx.words).replace(/"/g, '\\"') + '"' : ' "<your words>"';
    return ['', NO_PROCEDURE_OFFER, '  to draft one: scarloop procedure draft' + w];
  }
  questionLines() {
    const q = this.question;
    if (!q) return [];
    return ['', this.s.bold('  ? ') + safe(q.text) + this.s.dim('   (' + safe(q.why) + ')'), this.s.dim(q.free ? '    a few words answer it · skip · why <line> · what if <fact> · card · done' : '    yes / no · skip · why <line> · what if <fact> · card · done')];
  }
  /** What routeTask decided, printed under the plan's footer (nothing for job, project and invalid; a plain "no fit" the card already says). */
  routeLines() {
    const r = this.ctx?.route;
    if (!r || r.route === 'job' || r.route === 'project' || r.route === 'invalid') return [];
    if (r.route === 'plain' && r.reason === 'no procedure fit: the model chose none') return [];
    if (r.route === 'step') {
      return ['', safe('  the AI picked ' + r.proc + '; code checked it against the folder: ' + Object.entries(r.slots).map(([n, v]) => n + ' ' + v.value + ' (' + v.evidence + ')').join('; '))];
    }
    if (r.route === 'ask') {
      return ['', safe('  routed to ' + r.proc + ', but code needs one value first:'), safe('  ASK ' + r.ask.slot + ': ' + r.ask.text),
        ...r.ask.candidates.slice(0, 5).map((x) => safe('    - ' + x.value + '  (' + x.evidence + ')'))];
    }
    if (r.route === 'plain') return ['', safe('  ' + r.reason)];
    return [];
  }
  introLines({ asks = true } = {}) {
    const notes = this.trialNotesLines();
    const offer = this.offerLines({ interactive: asks });
    return [...notes, ...this.paint(this.cardLines()), '', ...this.paint(this.session.footer()), ...this.routeLines(), ...this.blocks.map((l) => safe(l)), ...(asks ? this.questionLines() : []), ...offer];
  }
  endLines() {
    this.closed = true;
    if (this.draftState === 'awaiting_code') {
      this.pendingDraft = null;
      this.draftState = 'declined';
      return [this.s.dim('  declined: nothing was kept.')];
    }
    return this.question ? [this.s.dim('  left with ' + this.session.questions().length + ' question(s) open: the plan above is what the rules derive from what you have said so far.')] : [];
  }
  /** Is this line part of the plan's own little grammar? (yes/no only while a question is open or a draft is offered.) Anything else is a new task, not ours. */
  recognises(raw) {
    const low = String(raw ?? '').trim().toLowerCase();
    if (this.draftState === 'awaiting_code') return true;
    if (/^(y|yes|n|no)$/.test(low)) return this.question !== null || this.draftState === 'offered';
    if (low && this.question?.free) return true; // a few words answer a question that is not yes or no
    return /^(done|quit|exit|q|stop|skip|card|plan|how|footer|go)$/.test(low) || /^why\b/.test(low) || /^what[\s-]*if\b/.test(low);
  }
  /** Draft a trial procedure from the person's own words when `/steps` hit NO PROCEDURE and they answered yes. */
  async startDraft(emit = null) {
    const c = this.ctx;
    if (!c?.deps) {
      this.draftState = 'declined';
      this.closed = true;
      return { lines: [this.s.dim('  drafting is not available here.')], done: true };
    }
    const words = typeof c.words === 'string' && c.words.trim() && c.words !== '(your facts)' ? c.words.trim() : null;
    if (!words) {
      this.draftState = 'declined';
      this.closed = true;
      return { lines: ['  cannot draft without your words: run scarloop procedure draft "<words>"'], done: true };
    }
    emit?.(this.s.dim('  drafting a procedure from your words with your Claude (nothing runs yet)…') + '\n');
    const r = await draftWithEnv(c.deps, {
      steps: c.steps,
      words,
      sourceKind: 'person_words',
      hint: draftHintOf(this.session, c.knowledge),
    });
    if (r.status === 'unavailable') {
      this.draftState = 'declined';
      this.closed = true;
      return { lines: ['  ' + safe(r.why), ...draftNotAdmittedLines(c.deps).map((l) => '  ' + l)], done: true };
    }
    if (r.status === 'refused') {
      this.draftState = 'declined';
      this.closed = true;
      return {
        lines: [
          '  draft refused:',
          ...(r.reasons ?? []).map((x) => '  - ' + safe(x?.text ?? String(x))),
          ...draftNotAdmittedLines(c.deps).map((l) => '  ' + l),
        ],
        done: true,
      };
    }
    this.pendingDraft = r.pending;
    this.draftState = 'awaiting_code';
    const screenLines = (r.screen?.lines ?? []).map((l) => safe(l));
    return {
      lines: ['', ...screenLines, '', this.s.dim('  type the code above to keep it as a trial for you (anything else declines, done leaves)')],
      done: false,
    };
  }
  /**
   * `go`: carry out the plan. Only a PLAN READY job plan runs, only when running is on, only on your own Claude, and only because you typed it.
   * `emit(text)` prints as the run goes (a run takes minutes); without it the lines are returned.
   */
  async go(emit = null) {
    const c = this.ctx;
    const say = (l) => ({ lines: this.paint(l), done: false });
    if (!c) return say(['  go is not available here']);
    if (!stepsRunOn(c.deps)) return say(['  ' + STEPS_RUN_OFF.trim()]);
    if (this.session.path === 'step') return this.goStep(emit);
    const input = this.session.runInput();
    if (!input && this.session.path === 'project') return this.goProject(emit);
    if (!input) return say(['  a machine-learning project plan has no runner yet: go carries out job plans (for example: fix the failing test)']);
    if (!input.ready) return say(['  not ready: the plan is ' + input.verdict + '. A plan runs only when it is PLAN READY: answer what is asked first (or type card to see it).']);
    const refusal = this.runRefusal(c);
    if (refusal) return say([refusal]);
    return this.carryOut(c, emit, { knowledge: c.knowledge, input });
  }

  /**
   * `--go` on words that fit NO procedure and NO project kind, under `steps harness claude`: the words run as ONE
   * plain step (runPlainStep opens a held Claude job for it and closes it). Nothing is proven by code; the person
   * checks the result.
   */
  async goAnyTask(emit = null) {
    const c = this.ctx;
    const say = (l) => ({ lines: this.paint(l), done: false });
    if (!c) return say(['  go is not available here']);
    if (!stepsRunOn(c.deps)) return say(['  ' + STEPS_RUN_OFF.trim()]);
    const refusal = this.runRefusal(c);
    if (refusal) return say([refusal]);
    const out = [];
    const put = (lines) => { const l = this.paint(lines); if (emit) emit(l.join('\n') + '\n'); else out.push(...l); };
    const folder = resolvePath(c.folder ?? '.');
    const host = this.session.host;
    put(['', ANY_TASK_LINE]);
    this.running = true;
    let r;
    try {
      r = await runPlainStep({ deps: c.deps, steps: c.steps, folder, step: 'task', brief: anyTaskBrief({ words: c.words, host }), s: this.s, emit: put, hold: c.hold, cfg: worldCfgOf(c.steps, host, folder), job: c.runId });
    } catch (e) {
      put(['  ' + this.s.bold('✗') + ' ' + safe(String(e?.message ?? e)).slice(0, 300)]);
      r = { kind: 'error' };
    } finally { this.running = false; }
    this.result = { kind: r.kind, step: 'task', verdict: r.kind, why: '', lines: [] };
    this.closed = true;
    return { lines: out, done: true };
  }

  /** The guards every run shares after `go`'s own (running on, a plan that can run): one run at a time, only on the person's own agent over ACP. */
  runRefusal(c) {
    if (this.running) return '  a run is already going';
    if (!/^acp:/.test(runModelOf(c.deps))) return '  ' + NOT_ACP(runModelOf(c.deps)).trim();
    return null;
  }

  /** Carry the run out: `pre` lines print first, then the run streams through `emit` (or is returned when there is none). */
  async carryOut(c, emit, { knowledge, input, jobExec = null }, pre = []) {
    this.running = true;
    const out = [];
    const em = (lines) => { const l = this.paint(lines); if (emit) emit(l.join('\n') + '\n'); else out.push(...l); };
    try {
      if (pre.length) em(pre);
      em(['', this.s.bold('go: carrying out the plan'), this.s.dim('  each step is one normal run on ' + runModelOf(c.deps) + '; the rules decide every call, every call is signed, every write is read back; code measures the result')]);
      // seam: a test sees what the run is given (the knowledge sets must stay apart)
      const r = await (c.deps.stepsRunPlan ?? runPlan)({ deps: c.deps, steps: c.steps, knowledge, input, runId: c.runId, folder: c.folder, s: this.s, emit: em, hold: c.hold, jobExec: jobExec ?? c.jobExec ?? null });
      this.result = r.stop;
    } catch (e) {
      em(['  ' + this.s.bold('✗') + ' ' + safe(String(e?.message ?? e)).slice(0, 300)]);
      this.result = { kind: 'error' };
    } finally { this.running = false; }
    this.closed = true;
    return { lines: out, done: true };
  }

  /**
   * `go` on a project plan runs EVERY step of the derived order (or only the `--step` ones), in plan order. This
   * REPLACES design row P12 ("starts exactly one job"): the owner, 2026-11-25, wants it to perform any task. a step
   * with a sourced step procedure runs it (code checks each action); its slots are filled by code from the folder or
   * typed by the person (--slot); a missing or refused value SKIPS that step (P4: it never starts) and the plan goes
   * on; every other step runs as one normal autonomous run (runPlainStep); its checks stay the person's to confirm.
   * The plan stops (later steps do not start) when a step ends error or denied, or a procedure run ends in anything
   * but done.
   */
  async goProject(emit) {
    const c = this.ctx;
    const say = (l) => ({ lines: this.paint(l), done: false });
    const refusal = this.runRefusal(c);
    if (refusal) return say([refusal]);
    const steps = c.steps;
    const sks = steps.loadShippedStepProcedures();
    const order = (this.session.derivation?.order ?? []).map(String);
    const only = c.onlySteps ?? [];
    const unknown = only.filter((id) => !order.includes(id));
    if (unknown.length) return say(unknown.map((id) => '  refused: ' + id + ' is not a step of this plan'));
    const todo = only.length ? order.filter((p) => only.includes(p)) : order;
    if (!todo.length) return say(['  this plan has no step to run']);
    const out = [];
    const put = (lines) => { const l = this.paint(lines); if (emit) emit(l.join('\n') + '\n'); else out.push(...l); };
    const host = this.session.host;
    const folder = resolvePath(c.folder ?? '.');
    const project = c.knowledge?.project ?? null;
    const status = Object.fromEntries(todo.map((p) => [p, 'did not run']));
    let toConfirm = 0;
    let last = null;
    let stoppedAt = null;
    let procRuns = 0;
    put(['  plan order: ' + order.join(' -> ') + (only.length ? '   (running only: ' + todo.join(', ') + ')' : '')]);
    // Under `steps harness claude`, ALL steps of this go share ONE held Claude job: opened here once, passed down to
    // every step (procedure runs and plain runs alike), closed at the end however the go ends.
    const model = runModelOf(c.deps);
    const job = resolveHarness(c.deps, model, put) === 'claude'
      ? makeJobExecutor({ deps: c.deps, folder, steps, cfg: worldCfgOf(steps, host, folder), s: this.s, emit: put, model, hold: c.hold })
      : null;
    try {
    if (job) { put([this.s.dim(HARNESS_CLAUDE_HEADER)]); await job.open(); }
    for (const step of todo) {
      const proc = steps.stepProcedureFor(sks, step);
      if (proc) {
        // the first procedure run keeps the plan's run id; a later one gets its own (each has its own ledger to resume)
        const res = await this.runStepProcedure(c, emit, put, { sks, proc, label: step, folder, host, givenSlots: c.givenSlots ?? {}, job, nextRunId: () => (procRuns++ === 0 ? c.runId : String(c.runId).replace(/-[0-9a-f]{4}$/, '-' + randomBytes(2).toString('hex'))) });
        if (res.skipped) { status[step] = res.status; continue; }
        if (!emit) out.push(...res.lines);
        last = this.result;
        if (res.done) status[step] = 'proven by code';
        else { status[step] = res.status; stoppedAt = step; break; }
      } else {
        put(['', '  ── ' + step + ': no sourced how-to yet; one normal run (its checks stay yours to confirm)']);
        const checks = project ? plainChecksOf(project, step) : [];
        const brief = plainBrief({ words: c.words, step, project, host });
        this.running = true;
        let r;
        try {
          r = await runPlainStep({ deps: c.deps, steps, folder, step, brief, s: this.s, emit: put, hold: c.hold, cfg: worldCfgOf(steps, host, folder), exec: job });
        } catch (e) {
          put(['  ' + this.s.bold('✗') + ' ' + safe(String(e?.message ?? e)).slice(0, 300)]);
          r = { kind: 'error' };
        } finally { this.running = false; }
        last = { kind: r.kind, step, verdict: r.kind, why: '', lines: [] };
        if (r.kind === 'ran') { status[step] = 'ran, to confirm'; toConfirm += checks.length; }
        else { status[step] = 'stopped (' + r.kind + ')'; stoppedAt = step; break; }
      }
    }
    } finally { if (job) await job.close(); }
    if (stoppedAt && todo.indexOf(stoppedAt) < todo.length - 1) put(['', '  ' + this.s.bold('plan stopped at ' + stoppedAt) + ': later steps did not start']);
    put(['', this.s.bold('  the plan, step by step:'), ...todo.map((p) => '  ' + p + ': ' + status[p]),
      '  ' + toConfirm + ' check' + (toConfirm === 1 ? '' : 's') + ' to confirm (the checks of the steps that ran with no sourced how-to)']);
    this.result = last;
    this.closed = true;
    return { lines: out, done: true };
  }

  /**
   * One sourced step procedure: its slots resolved (by code from the folder, or typed by the person), then carried
   * out. A missing or refused value skips it (it never starts). Shared by goProject (one plan step) and goStep.
   */
  async runStepProcedure(c, emit, put, { sks, proc, label, folder, host, givenSlots, codeSlots = {}, job, nextRunId }) {
    const steps = c.steps;
    const lines = ['', '  ' + label + ': runs its sourced procedure ' + proc + ' (code checks each action)'];
    const facts = sks.kinds.find((k) => k.kind === proc)?.facts ?? [];
    const rows = facts.filter((r) => r.rel === 'slot').map((r) => ({ name: String(r.args[0]), from: String(r.args[1]), finder: String(r.args[2]) }));
    const serves = facts.find((r) => r.rel === 'serves' && String(r.args[0]) === proc);
    if (!serves) {
      put([...lines, '  refused: the procedure ' + proc + ' names no task class it serves']);
      return { skipped: true, status: 'skipped: the procedure names no task class' };
    }
    const r = resolveSlots(folder, rows, givenSlots, host);
    // A value routeTask's checks filled by code keeps code's own evidence (resolveSlots marks every given value as
    // typed)
    for (const [name, v] of Object.entries(codeSlots)) if (r.slots[name] && !Object.prototype.hasOwnProperty.call(c.givenSlots ?? {}, name)) r.slots[name] = { ...v };
    if (r.refused.length || r.ask.length) {
      put([...lines, ...r.refused.map((x) => '  refused: ' + x), ...r.ask.flatMap((q) => ['  ASK ' + q.name + ': pick one with --slot ' + q.name + '=<value>',
        ...(q.candidates.length ? q.candidates.slice(0, 5).map((x) => '    - ' + x.value + '  (' + x.evidence + ')') : ['    (code found no value in the folder)'])]),
      this.s.dim('  ' + label + ' is skipped: it does not start without these values')]);
      return { skipped: true, status: 'skipped: values missing' };
    }
    const base = { ...steps.emptyProcFacts(), task_class: String(serves.args[1]) };
    const input = { base, knowledge: sks, host: { ...host, slots: r.slots }, words: c.words + ' — step ' + label, ready: true, verdict: 'plan_ready' };
    const runId = nextRunId();
    const ran = await this.carryOut({ ...c, runId }, emit,
      // : the step run is given the step set only, never a merge (isStepProcedure is some())
      { knowledge: { ...c.knowledge, proc: sks }, input, jobExec: job }, lines);
    const done = this.result?.kind === 'done';
    return { skipped: false, done, status: done ? 'proven by code' : 'stopped (' + (this.result?.kind ?? 'error') + ')', lines: ran.lines };
  }

  /** `go` on a step route (routeTask picked a step procedure and code checked the folder): run that one procedure. */
  async goStep(emit) {
    const c = this.ctx;
    const say = (l) => ({ lines: this.paint(l), done: false });
    const r = c?.route;
    if (!c) return say(['  go is not available here']);
    if (r?.route === 'ask') return say(['  not ready: code needs ' + r.ask.slot + ' first: ' + safe(r.ask.text)]);
    if (r?.route !== 'step') return say(['  this plan has no step procedure to run']);
    const refusal = this.runRefusal(c);
    if (refusal) return say([refusal]);
    const steps = c.steps;
    const sks = c.knowledge?.step ?? steps.loadShippedStepProcedures();
    const out = [];
    const put = (lines) => { const l = this.paint(lines); if (emit) emit(l.join('\n') + '\n'); else out.push(...l); };
    const folder = resolvePath(c.folder ?? '.');
    const host = this.session.host;
    const model = runModelOf(c.deps);
    // ctx.jobExec is a held job its owner opened and closes (an assigned run)
    const own = !c.jobExec;
    const job = c.jobExec ?? (resolveHarness(c.deps, model, put) === 'claude'
      ? makeJobExecutor({ deps: c.deps, folder, steps, cfg: worldCfgOf(steps, host, folder), s: this.s, emit: put, model, hold: c.hold })
      : null);
    const values = Object.fromEntries(Object.entries(r.slots).map(([n, v]) => [n, v.value]));
    let res;
    try {
      if (job && own) { put([this.s.dim(HARNESS_CLAUDE_HEADER)]); await job.open(); }
      res = await this.runStepProcedure(c, emit, put, { sks, proc: r.proc, label: r.proc, folder, host, givenSlots: { ...values, ...(c.givenSlots ?? {}) }, codeSlots: r.slots, job, nextRunId: () => c.runId });
    } finally { if (job && own) await job.close(); }
    if (!res.skipped && !emit) out.push(...res.lines);
    this.closed = true;
    return { lines: out, done: true };
  }

  /** One line the person typed. Returns the lines to print and whether the plan is finished. */
  async handle(raw, said = null, { emit = null } = {}) {
    const t = String(raw ?? '').trim();
    const low = t.toLowerCase();
    if (this.draftState === 'awaiting_code') {
      const pending = this.pendingDraft;
      this.pendingDraft = null;
      if (/^(done|quit|exit|q|stop)$/.test(low)) {
        this.draftState = 'declined';
        this.closed = true;
        return { lines: [this.s.dim('  declined: nothing was kept.')], done: true };
      }
      const c = this.ctx;
      const root = proceduresRoot(c.deps);
      const nowIso = new Date(c.deps.now ? c.deps.now() : Date.now()).toISOString();
      const conf = c.steps.confirmTrial(root, pending.id, t || null, nowIso);
      if (conf.ok) {
        this.draftState = 'confirmed';
        this.closed = true;
        return {
          lines: ['  kept as a trial procedure for you: ' + safe(pending.id) + ' (v' + conf.version + ')', this.s.dim('  ' + safe(conf.file) + ' · a later /steps of this class will use it')],
          done: true,
        };
      }
      this.draftState = 'declined';
      this.closed = true;
      return { lines: ['  ' + safe(conf.text), this.s.dim('  nothing was kept.')], done: true };
    }
    if (!t) return { lines: [], done: false };
    if (low === 'go') return this.go(emit);
    if (/^(done|quit|exit|q|stop)$/.test(low)) return { lines: this.endLines(), done: true };
    if (/^(y|yes|n|no)$/.test(low)) {
      if (this.draftState === 'offered' && !this.question) {
        if (/^(n|no)$/.test(low)) {
          this.draftState = 'declined';
          this.closed = true;
          return { lines: [this.s.dim('  okay, nothing was drafted and nothing ran.')], done: true };
        }
        return this.startDraft(emit);
      }
      const q = this.question;
      if (!q) return { lines: [this.s.dim('  nothing is being asked. why <line>, what if <fact>, card, done.')], done: false };
      const yes = low[0] === 'y';
      const r = await this.session.answer(q.key, yes);
      const lines = ['  you said ' + (said ? '"' + said + '" (recorded as: you have ' + safe(q.key) + '; the words themselves feed no rule)' : (yes ? 'yes' : 'no') + ': ' + safe(q.key)) + (r.flipped ? this.s.dim('  (changed from your earlier answer)') : ''), this.s.bold('what moved (derived again from scratch, no AI):'), ...(r.moved.length ? r.moved : ['  nothing moved']), '', ...this.cardLines()];
      const next = this.questionLines();
      let offer = [];
      if (!next.length && this.isNoProcedure && this.draftState === 'idle') {
        this.draftState = 'offered';
        offer = this.offerLines({ interactive: true });
      }
      return { lines: [...this.paint(lines), ...(next.length ? next : ['', ...this.paint(this.session.footer()), ...(offer.length ? offer : [this.s.dim('  no more questions: why <line>, what if <fact>, or done')])])], done: false };
    }
    if (low === 'skip') {
      const q = this.question;
      if (q) this.session.skip(q.key);
      const next = this.questionLines();
      return { lines: next.length ? next : [this.s.dim('  no more questions: why <line>, what if <fact>, or done')], done: false };
    }
    if (/^confirm[\s_-]*kinds$/.test(low)) { await this.session.confirmKinds(); return { lines: this.paint(this.cardLines()), done: false }; }
    if (/^why\b/.test(low)) return { lines: this.paint(this.session.why(t)), done: false };
    if (/^what[\s-]*if\b/.test(low)) return { lines: this.paint((await this.session.whatIf(t)).lines), done: false };
    if (/^(card|plan)$/.test(low)) return { lines: this.paint(this.cardLines()), done: false };
    if (/^(how|footer)$/.test(low)) return { lines: this.paint(this.session.footer()), done: false };
    const free = this.question;
    if (free?.free) return this.handle('yes', safe(t).slice(0, 120));
    return { lines: [this.s.dim('  yes or no answers the question; why <line>, what if <fact>, card, how, skip, done. (To give a new task, type done first.)')], done: false };
  }
}

async function loadKnowledgeWithTrials(steps, deps) {
  let knowledge = steps.loadStepsKnowledge({ project: deps.stepsKnowledgeDir ?? KNOWLEDGE_DIR, procedures: join(deps.stepsKnowledgeDir ?? KNOWLEDGE_DIR, 'procedures') });
  const trialKinds = new Set();
  const trialNotes = [];
  if (deps.scarloopHome && typeof steps.loadTrialKinds === 'function' && typeof steps.withTrialKinds === 'function') {
    const procRoot = proceduresRoot(deps);
    if (existsSync(procRoot)) {
      const catalogue = steps.FOLDER_CATALOGUE ?? { capabilityWords: ['shell_run', 'code.search'], tools: [] };
      const loaded = await steps.loadTrialKinds(procRoot, knowledge.proc, catalogue);
      if (loaded?.kinds?.length) {
        knowledge = steps.withTrialKinds(knowledge, loaded.kinds);
        for (const item of loaded.loaded ?? []) trialKinds.add(item.id);
        for (const kf of loaded.kinds) if (kf?.kind) trialKinds.add(kf.kind);
      }
      for (const bad of loaded?.refused ?? []) {
        trialNotes.push('skipped trial procedure ' + safe(bad.id) + ': ' + safe(bad.text));
      }
    }
  }
  return { knowledge, trialKinds, trialNotes };
}

/** The shipped knowledge `scarloop steps` uses (no trial procedures), for assigned runs. */
export async function loadShippedStepsKnowledge(deps) { const steps = await loadSteps(deps); return { steps, knowledge: steps.loadStepsKnowledge({ project: deps.stepsKnowledgeDir ?? KNOWLEDGE_DIR, procedures: join(deps.stepsKnowledgeDir ?? KNOWLEDGE_DIR, 'procedures') }) }; }

/**
 * Open a plan: gather the folder's facts by code, then get the typed facts (one turn on acp:claude, or `factsJson` with no model), then derive.
 * Returns {ok:true, run} or {ok:false, code, message}. `deps.stepsWriter(steps, knowledge)` is the test seam for the model turn.
 */
export async function openSteps(deps, { words = null, factsJson = null, folder, yes = [], no = [], s, slots = {}, only = [] }) {
  const steps = await loadSteps(deps);
  const { knowledge, trialKinds, trialNotes } = await loadKnowledgeWithTrials(steps, deps);
  const host = (deps.readHostFacts ?? readHostFacts)(folder, { scratch: () => scratchDbReady({ env: deps.env ?? process.env, scarloopHome: deps.scarloopHome ?? null, sandboxBinary: deps.sandboxBinary }) });
  const runId = 'steps-' + new Date(deps.now ? deps.now() : Date.now()).toISOString().replace(/[-:]/g, '').slice(0, 15) + '-' + randomBytes(2).toString('hex');
  let model;
  let route = null;
  let calls = 0;
  let writer = null;
  if (factsJson !== null) {
    const r = steps.stepsFromFactsJson(factsJson, knowledge);
    if (!r.ok) return { ok: false, code: 'refused', message: 'those facts are refused:\n' + r.refused.map((x) => '  - ' + x).join('\n') + '\n' };
    route = steps.routeFacts(r, words ?? '', knowledge, { folder: folderPort(folder, host), given: slots ?? {} });
    model = route.model;
  } else {
    if (deps.stepsWriter) writer = await deps.stepsWriter(steps, knowledge);
    else {
      let provider;
      try {
        provider = await makeModelProvider({ runtime: await (deps.loadRuntime ?? (() => import('../dist/runtime.mjs')))(), keys: null, settings: settingsStore(deps.scarloopHome).load(), model: 'acp:claude', env: deps.env ?? process.env });
      } catch (e) {
        if (e instanceof AcpNotReady || /ACP|acp/.test(String(e?.message))) return { ok: false, code: 'no_claude', message: NO_CLAUDE };
        throw e;
      }
      if (provider.name !== 'acp') return { ok: false, code: 'no_claude', message: NO_CLAUDE };
      writer = Object.assign(providerFactWriter({ provider, steps, knowledge }), { provider });
    }
    const got = await steps.routeTask(words, knowledge, { writer, folder: folderPort(folder, host), given: slots ?? {} }).catch((e) => ({ route: 'invalid', refused: [String(e?.message ?? e)], calls: writer.calls ?? 0 }));
    calls = got.calls ?? writer.calls ?? 0;
    const home = deps.scarloopHome;
    if (home && writer.usage) {
      try {
        const dir = join(home, 'data', 'steps');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        appendFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ at: new Date().toISOString(), runId, provider: 'acp:claude', model: writer.model ?? null, calls, words: String(words).length, usage: writer.usage, sessions: writer.provider?.acp?.stats?.().sessions ?? null, ok: got.route !== 'invalid', route: got.route }) + '\n', { mode: 0o600 });
      } catch { /* the usage note is best effort; the plan does not depend on it */ }
    }
    if (got.route === 'invalid') return { ok: false, code: 'refused', message: 'the AI\'s facts were refused, so nothing is planned (' + calls + ' call' + (calls === 1 ? '' : 's') + '):\n' + got.refused.map((x) => '  - ' + safe(x)).join('\n') + '\n' };
    route = got;
    model = got.model;
  }
  let tracePath = null;
  let traceJob = null;
  let traceProject = null;
  if (deps.scarloopHome) {
    try {
      const dir = join(deps.scarloopHome, 'data', 'steps');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { chmodSync(dir, 0o700); } catch { /* not ours to change */ }
      tracePath = join(dir, runId + '.jsonl');
      if (model.path !== 'project') traceJob = new steps.ProcFileSink(tracePath); else traceProject = new steps.FileSink(tracePath);
    } catch { tracePath = null; }
  }
  const session = await steps.StepsSession.open(knowledge, host, model, { runId, words: words ?? '(your facts)', calls, traceJob, traceProject, tracePath });
  for (const [list, v] of [[yes, true], [no, false]]) for (const key of list) await session.answer(key, v);
  const hold = { token: null, cancelled: false };
  return { ok: true, run: new StepsRun(session, s ?? styler(false), { deps, steps, knowledge, runId, folder, hold, trialKinds, trialNotes, words: words ?? '(your facts)', givenSlots: slots ?? {}, onlySteps: only ?? [], route }), runId, tracePath, trialNotes };
}

function parseArgs(argv) {
  const out = { words: [], yes: [], no: [], folder: null, facts: null, ask: true, go: false, plain: false, yesRoles: false, slots: {}, only: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--facts' || a === '--folder' || a === '--yes' || a === '--no' || a === '--slot' || a === '--step') {
      const v = argv[i + 1];
      if (v === undefined) return { error: a + ' needs a value' };
      i += 1;
      if (a === '--slot') {
        // A slot value the person types (step-slots.mjs checks it before any step starts)
        const m = /^([a-z_][a-z0-9_]*)=(.+)$/s.exec(v);
        if (!m) return { error: '--slot needs name=value' };
        out.slots[m[1]] = m[2];
      } else if (a === '--step') {
        // Run only these steps of a project plan (repeatable; they still run in plan order)
        if (!out.only.includes(v)) out.only.push(v);
      } else if (a === '--facts') out.facts = v; else if (a === '--folder') out.folder = v; else if (a === '--yes') out.yes.push(v); else out.no.push(v);
    } else if (a === '--no-ask') out.ask = false;
    else if (a === '--go') out.go = true;
    else if (a === '--plain') out.plain = true;
    else if (a === '--yes-roles') out.yesRoles = true;
    else if (a.startsWith('--')) return { error: 'unknown option ' + a };
    else out.words.push(a);
  }
  return out;
}

/** `scarloop steps ...`: returns {code, stdout, stderr}. With a terminal it asks the ASK lines one at a time and reads your answers. */
export async function stepsCommand(argv, deps, EXIT) {
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg });
  if (!stepsOn(deps)) return fail(EXIT.USAGE, STEPS_OFF);
  if (argv[0] === 'resume' || argv[0] === 'stop') return stepsRunCommand(argv, deps, EXIT);
  const a = parseArgs(argv);
  if (a.error) return fail(EXIT.USAGE, a.error + '\n' + STEPS_USAGE);
  const words = a.words.join(' ').trim();
  if (a.facts === null && !words) return fail(EXIT.USAGE, STEPS_USAGE);
  if (a.facts !== null && words) return fail(EXIT.USAGE, 'give either the words or --facts, not both\n' + STEPS_USAGE);
  if (words.length > MAX_WORDS) return fail(EXIT.USAGE, 'the task is over ' + MAX_WORDS + ' characters; say it shorter\n');
  const s = styler(Boolean(deps.pretty?.color));
  const interactive = Boolean(deps.terminal) && a.ask;
  // Only on a terminal that may ask does a step that needs the person's yes get a way to ask for it. It reads one line
  // from the same input (the steps> prompt's own readline, so the line is not also taken as a command); only "yes" is
  // yes.
  let rl = null;
  const stepConfirm = ({ text }) => (rl === null ? Promise.resolve(false)
    : new Promise((done) => rl.question('  ' + safe(text) + '. Type yes to go ahead: ', (line) => done(String(line).trim() === 'yes'))));
  const runDeps = interactive ? { ...deps, stepConfirm } : deps;
  // `--plain --go`: the words run as ONE autonomous step on Claude's own harness, with no planning and no model turn
  // to classify them (so a task is never widened into a whole project plan). Only under `steps harness claude`.
  if (a.plain) {
    if (!a.go || !words) return fail(EXIT.USAGE, '--plain needs --go and the task words\n' + STEPS_USAGE);
    if (!anyTaskRuns(deps)) return fail(EXIT.USAGE, '--plain runs only under `steps harness claude` on acp:claude\n');
    const pr = await openSteps(runDeps, { words: null, factsJson: NO_FIT_FACTS, folder: a.folder ?? deps.cwd ?? process.cwd(), yes: [], no: [], s });
    if (!pr.ok) return fail(EXIT.USAGE, pr.message);
    pr.run.ctx.words = words;
    const lines = [];
    const h = await pr.run.goAnyTask((t) => lines.push(...t.split('\n').filter((l, i, all) => !(l === '' && i === all.length - 1))));
    lines.push(...h.lines);
    return { code: pr.run.result?.kind === 'ran' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: lines.join('\n') + '\n', stderr: '' };
  }
  const r = await openSteps(runDeps, { words: a.facts === null ? words : null, factsJson: a.facts, folder: a.folder ?? deps.cwd ?? process.cwd(), yes: a.yes, no: a.no, s, slots: a.slots, only: a.only });
  if (!r.ok) return fail(r.code === 'no_claude' ? EXIT.RUN_NOT_VERIFIED : r.code === 'refused' ? EXIT.RUN_NOT_VERIFIED : EXIT.USAGE, r.message);
  const out = [];
  const emit = (lines) => { if (interactive) deps.terminal.output.write(lines.join('\n') + '\n'); else out.push(...lines); };
  // §6 M8: the two blocks, made before the plan is shown, so the role card's one Enter comes BEFORE the steps> prompt.
  if (deps.planBlocks !== false) {
    // fix f: the model probe needs an absolute folder (the harness refuses `cwd: "."` with a 400).
    const folder = resolvePath(a.folder ?? deps.cwd ?? process.cwd());
    // §8: steps never asks about roles; a miss says how to make the card (scarloop roles), a hit prints it.
    const consent = a.yesRoles ? 'yes' : 'here';
    const live = interactive ? (l) => deps.terminal.output.write('  ' + safe(l) + '\n') : null;
    r.run.blocks = await planBlocks(deps, { words: a.facts === null ? words : null, session: r.run.session, folder, consent, live });
  }
  emit(r.run.introLines({ asks: interactive }));
  if (interactive) {
    if (!r.run.question && !r.run.isNoProcedure) emit([r.run.s.dim('  no questions open: why <line>, what if <fact>, or done')]);
    rl = createInterface({ input: deps.terminal.input, output: deps.terminal.output, prompt: '  steps> ' });
    rl.prompt();
    await new Promise((resolve) => {
      let busy = Promise.resolve();
      rl.on('line', (line) => {
        busy = busy.then(async () => {
          const h = await r.run.handle(line, null, { emit: (t) => deps.terminal.output.write(t) });
          emit(h.lines);
          if (h.done) rl.close(); else rl.prompt();
        });
      });
      rl.once('close', () => { busy.then(resolve); });
    });
    if (!r.run.closed) emit(r.run.endLines());
  } else if (a.go) {
    // --go is you typing go: the same gates as the typed word (a plan that is not PLAN READY does not run)
    const goEmit = (t) => out.push(...t.split('\n').filter((l, i, all) => !(l === '' && i === all.length - 1)));
    // Words that fit nothing, under `steps harness claude`: one plain run of the words (otherwise go says why it
    // cannot run)
    const h = r.run.isNoProcedure && a.facts === null && anyTaskRuns(deps) ? await r.run.goAnyTask(goEmit) : await r.run.handle('go', null, { emit: goEmit });
    out.push(...h.lines);
  } else if (r.run.question) {
    emit(['', ...r.run.session.questions().map((q) => '  ? ' + safe(q.text) + '   (answer: scarloop steps ... --yes ' + q.key + '  or  --no ' + q.key + ')')]);
  }
  if (r.tracePath) emit(['', s.dim('  trace: ' + r.tracePath)]);
  const ran = r.run.result;
  // A project step with no sourced how-to ends `ran` (it ran; its checks are the person's to confirm), which is not a
  // failure
  return { code: a.go && !(ran?.kind === 'done' || ran?.kind === 'ran') ? EXIT.RUN_NOT_VERIFIED : EXIT.OK, stdout: interactive ? '' : out.join('\n') + '\n', stderr: '' };
}

/** `scarloop steps resume <runId>` and `scarloop steps stop <runId>`. */
async function stepsRunCommand(argv, deps, EXIT) {
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg });
  const [verb, runId, ...rest] = argv;
  if (!runId || rest.length) return fail(EXIT.USAGE, STEPS_USAGE);
  const saved = loadRun(deps, runId);
  if (!saved) return fail(EXIT.USAGE, 'no saved run "' + runId + '" under ' + join(deps.scarloopHome, 'data', 'steps') + '\n');
  if (verb === 'stop') {
    writeFileSync(join(saved.dir, 'STOP'), 'stop ' + new Date().toISOString() + '\n', { mode: 0o600 });
    return { code: EXIT.OK, stdout: 'stop requested for ' + runId + ': the run stops after the step it is on (nothing is cancelled mid-step)\n', stderr: '' };
  }
  if (!stepsRunOn(deps)) return fail(EXIT.USAGE, STEPS_RUN_OFF);
  if (!/^acp:/.test(runModelOf(deps))) return fail(EXIT.USAGE, NOT_ACP(runModelOf(deps)));
  const steps = await loadSteps(deps);
  const loaded = await loadKnowledgeWithTrials(steps, deps);
  // A step-procedure run (plan.json stepProcedure) resumes on the shipped step procedures, never on the job set.
  const knowledge = saved.plan.stepProcedure === true ? { ...loaded.knowledge, proc: steps.loadShippedStepProcedures() } : loaded.knowledge;
  const s = styler(Boolean(deps.pretty?.color));
  const out = [];
  const state = saved.state;
  const lifted = state.ledger.denied ?? [];
  state.ledger.denied = [];
  out.push(s.bold('resuming ' + runId) + s.dim('  (' + safe(saved.plan.words).slice(0, 80) + ')'));
  if (lifted.length) out.push(s.dim('  you decided to try again: the rules refused a call of ' + lifted.join(', ') + '; they will decide its new calls themselves'));
  const emit = (lines) => { if (deps.terminal) deps.terminal.output.write(lines.join('\n') + '\n'); else out.push(...lines); };
  const r = await runPlan({ deps, steps, knowledge, input: null, plan: saved.plan, runId, folder: saved.plan.folder, s, emit, resumeState: state });
  return { code: r.stop.kind === 'done' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: deps.terminal ? '' : out.join('\n') + '\n', stderr: '' };
}

/** The REPL's side: `/steps <task>` opens a plan; the REPL keeps the run and feeds it your next lines until `done`. */
export function replSteps(deps) {
  return {
    on: () => stepsOn(deps),
    async open(task, s) {
      const folder = deps.cwd ?? process.cwd();
      const r = await openSteps(deps, { words: task, folder, s });
      if (!r.ok) return { ok: false, lines: String(r.message).trimEnd().split('\n') };
      // The blocks on /steps too. The role card is not asked for inside the session (its input is the session's): a
      // cached card prints at no cost; otherwise the block says to make it once with scarloop roles.
      if (deps.planBlocks !== false) r.run.blocks = await planBlocks(deps, { words: task, session: r.run.session, folder: resolvePath(folder), consent: 'here' });
      return { ok: true, run: r.run, lines: r.run.introLines() };
    },
  };
}
