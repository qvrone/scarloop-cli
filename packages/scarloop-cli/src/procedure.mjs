// `scarloop procedure draft|confirm|list|remove|qwen` and the REPL `/procedure` handler.
//
// Builds the AttemptLedger (`data/procedures/attempts.jsonl`), the DraftEnv (FOLDER_CATALOGUE, shipped procedures,
// already-confirmed trial kinds), calls `draftProcedure` from the bundle (`dist/steps.mjs`), writes ready drafts ONLY
// to `pending/`, prints the derived card and confirm screen, and confirms into `user/` only after the person supplies
// the code (S10). Plain words, black and white, no emoji, never Sarvam/DeepSeek/API keys.
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { antigravityChoiceOf, buildFormalizerPorts, exchangesFileOf, qwenControl } from './formalizer-ports.mjs';
import { safe, styler } from './ui.mjs';

export const MAX_PERSON_WORDS_BYTES = 4 * 1024;
export const MAX_RUNBOOK_BYTES = 12 * 1024;

const KNOWLEDGE_DIR = new URL('../dist/steps-knowledge/', import.meta.url).pathname;

export const PROCEDURE_USAGE = [
  'usage: scarloop procedure draft "<words>" [--file <runbook>] [--formalizer acp:claude|antigravity:<model>] [--typer acp:claude|antigravity:<model>]',
  '                                [--reviewer qwen|antigravity|antigravity:<model>] [--single-family] [--start-qwen]',
  '       (a typer not given runs on the formalizer\'s Antigravity model when it has one; models: scarloop acp list)',
  '       scarloop procedure confirm <id> <code>',
  '       scarloop procedure list',
  '       scarloop procedure remove <id>',
  '       scarloop procedure qwen start|stop|status',
].join('\n') + '\n';

export const proceduresRoot = (deps) => join(deps.scarloopHome, 'data', 'procedures');
const loadStepsBundle = (deps) => (deps.loadSteps ?? (() => import('../dist/steps.mjs')))();

function loadShipped(steps, deps) {
  const dir = deps.stepsKnowledgeDir ?? KNOWLEDGE_DIR;
  if (typeof steps.loadStepsKnowledge === 'function') {
    return steps.loadStepsKnowledge({ project: dir, procedures: join(dir, 'procedures') }).proc;
  }
  return steps.loadShippedProcedures();
}

/** Per-day attempt counter backed by `<root>/attempts.jsonl` (mode 0600). */
export function makeAttemptLedger(root, now = () => Date.now()) {
  const file = join(root, 'attempts.jsonl');
  const dayOf = () => new Date(now()).toISOString().slice(0, 10);
  return {
    file,
    count(sourceSha) {
      if (!existsSync(file)) return 0;
      const today = dayOf();
      let n = 0;
      try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line);
            if (row && row.day === today && row.sourceSha === sourceSha) n += 1;
          } catch { /* skip corrupt line */ }
        }
      } catch { return 0; }
      return n;
    },
    record(sourceSha) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      try { chmodSync(root, 0o700); } catch { /* best effort */ }
      const entry = { day: dayOf(), sourceSha, at: new Date(now()).toISOString() };
      appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    },
  };
}

function isInside(baseDir, targetReal) {
  try {
    const baseReal = realpathSync(resolve(baseDir));
    const rel = relative(baseReal, targetReal);
    return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
  } catch {
    return false;
  }
}

/**
 * Read a runbook file for `--file <path>`: must be a regular plain-text file of at most 12 KB
 * inside the working folder or the home folder.
 */
export function readRunbookFile(filePath, { cwd, homeDir } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: '--file needs a path to a runbook file' };
  }
  const baseCwd = cwd ?? process.cwd();
  const baseHome = homeDir ?? homedir();
  const abs = resolve(baseCwd, filePath);
  let real;
  try {
    const lst = lstatSync(abs);
    if (!lst.isFile() && !lst.isSymbolicLink()) {
      return { ok: false, error: 'runbook must be a regular file: ' + safe(filePath) };
    }
    real = realpathSync(abs);
    const st = statSync(real);
    if (!st.isFile()) {
      return { ok: false, error: 'runbook must be a regular file: ' + safe(filePath) };
    }
    if (st.size > MAX_RUNBOOK_BYTES) {
      return { ok: false, error: 'runbook is over ' + MAX_RUNBOOK_BYTES + ' bytes (at most 12 KB)' };
    }
  } catch {
    return { ok: false, error: 'cannot read runbook file: ' + safe(filePath) };
  }
  if (!isInside(baseCwd, real) && !isInside(baseHome, real)) {
    return { ok: false, error: 'runbook file must be inside the working folder or your home folder' };
  }
  let buf;
  try { buf = readFileSync(real); } catch {
    return { ok: false, error: 'cannot read runbook file: ' + safe(filePath) };
  }
  if (buf.length > MAX_RUNBOOK_BYTES) {
    return { ok: false, error: 'runbook is over ' + MAX_RUNBOOK_BYTES + ' bytes (at most 12 KB)' };
  }
  if (buf.includes(0)) {
    return { ok: false, error: 'runbook must be plain text (binary bytes found)' };
  }
  const text = buf.toString('utf8').trim();
  if (!text) return { ok: false, error: 'runbook file is empty' };
  return { ok: true, text, path: real };
}

/** Parse `draft` arguments from an argv array. `formalizer` and `typer` are set only when given. */
export function parseDraftArgs(argv) {
  const out = { words: [], file: null, reviewer: undefined, singleFamily: false, startQwen: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file' || a === '--reviewer' || a === '--formalizer' || a === '--typer') {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return { error: a + ' needs a value' };
      i += 1;
      // An Antigravity model is checked against the menu here; the agent's own live list still decides at run time.
      const ag = antigravityChoiceOf(v);
      if (ag?.error && a !== '--file') return { error: a + ': ' + ag.error };
      if (a === '--file') out.file = v;
      else if (a === '--reviewer') {
        if (v !== 'qwen' && v !== 'antigravity' && !ag) return { error: '--reviewer must be qwen, antigravity or antigravity:<model>' };
        out.reviewer = v;
      } else {
        if (v !== 'acp:claude' && !ag) return { error: a + ' must be acp:claude or antigravity:<model>' };
        out[a.slice(2)] = v;
      }
    } else if (a === '--single-family') out.singleFamily = true;
    else if (a === '--start-qwen') out.startQwen = true;
    else if (a.startsWith('--')) return { error: 'unknown option ' + a };
    else out.words.push(a);
  }
  return out;
}

/** Split a REPL argument string into argv tokens (respects single/double quotes). */
export function splitReplArgs(text) {
  const out = [];
  let cur = '';
  let quote = null;
  let inTok = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) { cur += text[++i]; }
      else cur += ch;
      inTok = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inTok = true;
    } else if (/\s/.test(ch)) {
      if (inTok) { out.push(cur); cur = ''; inTok = false; }
    } else {
      cur += ch;
      inTok = true;
    }
  }
  if (inTok) out.push(cur);
  return out;
}

/**
 * Shared draft runner used by `scarloop procedure draft`, `/procedure draft`, and `/steps`'s none hook.
 * Builds ports, runs `draftProcedure`, saves ready drafts to `pending/` ONLY, and stops any local model it started.
 */
export async function draftWithEnv(deps, { steps: bundle = null, words, sourceKind = 'person_words', hint = null, formalizer = undefined, reviewer = undefined, typer = undefined, singleFamily = false, startQwen = false, id = undefined }) {
  const steps = bundle ?? await loadStepsBundle(deps);
  const root = proceduresRoot(deps);
  const shipped = loadShipped(steps, deps);
  const catalogue = steps.FOLDER_CATALOGUE;
  let trial = [];
  if (existsSync(root) && typeof steps.loadTrialKinds === 'function') {
    const loaded = await steps.loadTrialKinds(root, shipped, catalogue);
    trial = loaded?.kinds ?? [];
  }
  const attempts = makeAttemptLedger(root, deps.now ?? (() => Date.now()));
  const buildPorts = deps.formalizerPorts ?? buildFormalizerPorts;
  let ports;
  try {
    // familyOf: the verifier's own table from the bundle, so a same-family pair is refused before any model call.
    ports = await buildPorts({ deps, reviewer, singleFamily, startQwen,
      ...(formalizer !== undefined ? { formalizer } : {}), ...(typer !== undefined ? { typer } : {}),
      ...(typeof steps.familyOf === 'function' ? { familyOf: steps.familyOf } : {}) });
  } catch (e) {
    return { status: 'unavailable', why: String(e?.message ?? e), note: null };
  }
  try {
    const res = await steps.draftProcedure(
      { ...(id ? { id } : {}), words, sourceKind, hint: hint ?? null },
      { f: ports.f, reviewer: ports.reviewer, typer: ports.typer },
      { catalogue, shipped, trial, attempts },
    );
    if (res.status === 'ready') {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      void nowIso;
      steps.writePending(root, res.pending);
    }
    return { ...res, note: ports.note ?? null, steps, root };
  } finally {
    try { await ports.stopQwen?.(); } catch { /* best effort */ }
  }
}

function readConfirmLine(terminal, promptText) {
  return new Promise((resolvePromise) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolvePromise(v); } };
    const rl = createInterface({ input: terminal.input, output: terminal.output });
    rl.question(promptText, (answer) => {
      finish(String(answer ?? ''));
      rl.close();
    });
    rl.once('close', () => finish(''));
  });
}

export function draftNotAdmittedLines(deps) {
  const file = exchangesFileOf(deps?.scarloopHome);
  const out = ['no procedure was kept (nothing was admitted)'];
  if (file) out.push("the model's raw answers were saved for you to read: " + safe(file));
  return out;
}

function formatRefusalLines(reasons, deps) {
  return [
    'draft refused:',
    ...(Array.isArray(reasons) ? reasons : []).map((r) => '  - ' + safe(r?.text ?? String(r))),
    ...draftNotAdmittedLines(deps),
  ];
}

function formatListLines(items) {
  if (!items.length) return ['no trial procedures yet: draft one with scarloop procedure draft "<words>"'];
  return items.map((x) =>
    safe(x.id).padEnd(20) + safe(x.class).padEnd(18) + 'v' + String(x.version).padEnd(4)
    + (x.revoked ? 'revoked  ' : 'trial    ')
    + safe(String(x.at ?? '')).slice(0, 16).replace('T', ' '));
}

function qwenControlOf(deps) {
  if (deps.qwenControl) return deps.qwenControl(deps);
  return qwenControl({
    scarloopHome: deps.scarloopHome,
    env: deps.env ?? process.env,
    homeDir: deps.homeDir ?? homedir(),
    fetch: deps.fetch ?? globalThis.fetch,
    spawn: deps.spawnQwen,
    kill: deps.killQwen,
    exists: deps.qwenGgufExists,
    now: deps.now ?? (() => Date.now()),
  });
}

/** `scarloop procedure draft|confirm|list|remove|qwen ...`: returns `{ code, stdout, stderr }`. */
export async function procedureCommand(argv, deps, EXIT) {
  const fail = (code, msg) => ({ code, stdout: '', stderr: 'scarloop: ' + msg + (msg.endsWith('\n') ? '' : '\n') });
  const [sub, ...rest] = argv;
  const nowIso = () => new Date(deps.now ? deps.now() : Date.now()).toISOString();

  if (sub === 'draft') {
    const a = parseDraftArgs(rest);
    if (a.error) return fail(EXIT.USAGE, a.error + '\n' + PROCEDURE_USAGE);
    const rawWords = a.words.join(' ').trim();
    if (a.file !== null && rawWords) return fail(EXIT.USAGE, 'give either the words or --file, not both\n' + PROCEDURE_USAGE);
    if (a.file === null && !rawWords) return fail(EXIT.USAGE, PROCEDURE_USAGE);

    let words = rawWords;
    let sourceKind = 'person_words';
    if (a.file !== null) {
      const f = readRunbookFile(a.file, { cwd: deps.cwd, homeDir: deps.homeDir });
      if (!f.ok) return fail(EXIT.USAGE, f.error);
      words = f.text;
      sourceKind = 'runbook';
    } else if (Buffer.byteLength(words, 'utf8') > MAX_PERSON_WORDS_BYTES) {
      return fail(EXIT.USAGE, 'words are over ' + MAX_PERSON_WORDS_BYTES + ' bytes (at most 4 KB)');
    }

    const r = await draftWithEnv(deps, {
      words,
      sourceKind,
      formalizer: a.formalizer,
      reviewer: a.reviewer,
      typer: a.typer,
      singleFamily: a.singleFamily,
      startQwen: a.startQwen,
    });

    if (r.status === 'unavailable') {
      return fail(EXIT.RUN_NOT_VERIFIED, [safe(r.why), ...draftNotAdmittedLines(deps)].join('\n'));
    }
    if (r.status === 'refused') {
      return fail(EXIT.RUN_NOT_VERIFIED, formatRefusalLines(r.reasons, deps).join('\n'));
    }

    const screenLines = (r.screen?.lines ?? []).map((l) => safe(l));
    if (deps.terminal) {
      deps.terminal.output.write(screenLines.join('\n') + '\n');
      const typed = await readConfirmLine(deps.terminal, '  confirm code (enter or anything else declines): ');
      const conf = r.steps.confirmTrial(r.root, r.pending.id, typed.trim() || null, nowIso());
      if (conf.ok) {
        deps.terminal.output.write('kept as a trial procedure for you: ' + safe(r.pending.id) + ' (v' + conf.version + ') — ' + safe(conf.file) + '\n');
        return { code: EXIT.OK, stdout: '', stderr: '' };
      }
      deps.terminal.output.write(safe(conf.text) + '\nnothing was kept\n');
      return { code: conf.rule === 'person.declined' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: '' };
    }

    const out = [
      ...screenLines,
      '',
      'to keep it as a trial for you: scarloop procedure confirm ' + safe(r.pending.id) + ' ' + safe(r.screen?.code ?? r.pending.code),
    ];
    return { code: EXIT.OK, stdout: out.join('\n') + '\n', stderr: '' };
  }

  if (sub === 'confirm') {
    const [id, code, ...extra] = rest;
    if (!id || !code || extra.length) return fail(EXIT.USAGE, 'usage: scarloop procedure confirm <id> <code>');
    const steps = await loadStepsBundle(deps);
    const conf = steps.confirmTrial(proceduresRoot(deps), id, code, nowIso());
    if (conf.ok) {
      return { code: EXIT.OK, stdout: 'confirmed trial procedure ' + safe(id) + ' (v' + conf.version + '): ' + safe(conf.file) + '\n', stderr: '' };
    }
    return fail(EXIT.RUN_NOT_VERIFIED, safe(conf.text));
  }

  if (sub === 'list') {
    if (rest.length) return fail(EXIT.USAGE, 'usage: scarloop procedure list');
    const steps = await loadStepsBundle(deps);
    const root = proceduresRoot(deps);
    const items = existsSync(root) ? steps.listTrial(root) : [];
    return { code: EXIT.OK, stdout: formatListLines(items).join('\n') + '\n', stderr: '' };
  }

  if (sub === 'remove') {
    const [id, ...extra] = rest;
    if (!id || extra.length) return fail(EXIT.USAGE, 'usage: scarloop procedure remove <id>');
    const steps = await loadStepsBundle(deps);
    const r = steps.removeTrial(proceduresRoot(deps), id, nowIso());
    if (r.ok) return { code: EXIT.OK, stdout: safe(r.text) + '\n', stderr: '' };
    return fail(EXIT.RUN_NOT_VERIFIED, safe(r.text));
  }

  if (sub === 'qwen') {
    const [action, ...extra] = rest;
    if (extra.length || !['start', 'stop', 'status'].includes(action)) {
      return fail(EXIT.USAGE, 'usage: scarloop procedure qwen start|stop|status');
    }
    const ctl = qwenControlOf(deps);
    if (action === 'status') {
      const st = await ctl.status();
      const line = st.running
        ? 'local model: running on ' + st.url + (st.owned ? ' (started by Scarloop, process ' + st.pid + ')' : ' (not started by Scarloop)')
        : 'local model: not running on ' + st.url + ' (start it with scarloop procedure qwen start)';
      return { code: st.running ? EXIT.OK : EXIT.NOT_RUNNING, stdout: line + '\n', stderr: '' };
    }
    if (action === 'start') {
      const r = await ctl.start();
      return r.ok ? { code: EXIT.OK, stdout: safe(r.text) + '\n', stderr: '' } : fail(EXIT.RUN_NOT_VERIFIED, safe(r.text));
    }
    const r = await ctl.stop();
    return r.ok ? { code: EXIT.OK, stdout: safe(r.text) + '\n', stderr: '' } : fail(EXIT.RUN_NOT_VERIFIED, safe(r.text));
  }

  return fail(EXIT.USAGE, PROCEDURE_USAGE);
}

/** Shared handler for `/procedure ...` in the REPL. */
export function replProcedure(deps) {
  const nowIso = () => new Date(deps.now ? deps.now() : Date.now()).toISOString();
  return {
    async run(argText, s = styler(false), emit = null) {
      const tokens = splitReplArgs(String(argText ?? '').trim());
      if (!tokens.length || tokens[0] === 'list') {
        const steps = await loadStepsBundle(deps);
        const root = proceduresRoot(deps);
        const items = existsSync(root) ? steps.listTrial(root) : [];
        return { lines: formatListLines(items).map((l) => '  ' + l), pending: null };
      }
      const [sub, ...rest] = tokens;
      if (sub === 'draft') {
        const a = parseDraftArgs(rest);
        if (a.error) return { lines: ['  ' + safe(a.error)], pending: null };
        const rawWords = a.words.join(' ').trim();
        if (a.file !== null && rawWords) return { lines: ['  give either the words or --file, not both'], pending: null };
        if (a.file === null && !rawWords) return { lines: ['  /procedure draft "<words>" [--file <runbook>] [--formalizer acp:claude|antigravity:<model>] [--typer acp:claude|antigravity:<model>] [--reviewer qwen|antigravity|antigravity:<model>] [--single-family] [--start-qwen]'], pending: null };
        let words = rawWords;
        let sourceKind = 'person_words';
        if (a.file !== null) {
          const f = readRunbookFile(a.file, { cwd: deps.cwd, homeDir: deps.homeDir });
          if (!f.ok) return { lines: ['  ' + safe(f.error)], pending: null };
          words = f.text;
          sourceKind = 'runbook';
        } else if (Buffer.byteLength(words, 'utf8') > MAX_PERSON_WORDS_BYTES) {
          return { lines: ['  words are over ' + MAX_PERSON_WORDS_BYTES + ' bytes (at most 4 KB)'], pending: null };
        }
        emit?.(s.dim('  drafting a procedure from your words with ' + (a.formalizer && a.formalizer !== 'acp:claude' ? safe(a.formalizer) : 'your Claude') + ' (nothing runs yet)…') + '\n');
        const r = await draftWithEnv(deps, { words, sourceKind, formalizer: a.formalizer, reviewer: a.reviewer, typer: a.typer, singleFamily: a.singleFamily, startQwen: a.startQwen });
        if (r.status === 'unavailable') return { lines: ['  ' + safe(r.why), ...draftNotAdmittedLines(deps).map((l) => '  ' + l)], pending: null };
        if (r.status === 'refused') return { lines: formatRefusalLines(r.reasons, deps).map((l) => '  ' + l), pending: null };
        const screenLines = (r.screen?.lines ?? []).map((l) => safe(l));
        return {
          lines: [...screenLines, '', s.dim('  type the code above to keep it as a trial for you (anything else declines)')],
          pending: {
            id: r.pending.id,
            async confirm(typed) {
              const t = String(typed ?? '').trim();
              const conf = r.steps.confirmTrial(r.root, r.pending.id, t || null, nowIso());
              if (conf.ok) {
                return { lines: ['  kept as a trial procedure for you: ' + safe(r.pending.id) + ' (v' + conf.version + ')', s.dim('  ' + safe(conf.file))] };
              }
              return { lines: ['  ' + safe(conf.text), s.dim('  nothing was kept')] };
            },
          },
        };
      }
      if (sub === 'confirm') {
        const [id, code, ...extra] = rest;
        if (!id || !code || extra.length) return { lines: ['  /procedure confirm <id> <code>'], pending: null };
        const steps = await loadStepsBundle(deps);
        const conf = steps.confirmTrial(proceduresRoot(deps), id, code, nowIso());
        return {
          lines: [conf.ok ? '  confirmed trial procedure ' + safe(id) + ' (v' + conf.version + '): ' + safe(conf.file) : '  ' + safe(conf.text)],
          pending: null,
        };
      }
      if (sub === 'remove') {
        const [id, ...extra] = rest;
        if (!id || extra.length) return { lines: ['  /procedure remove <id>'], pending: null };
        const steps = await loadStepsBundle(deps);
        const r = steps.removeTrial(proceduresRoot(deps), id, nowIso());
        return { lines: ['  ' + safe(r.text)], pending: null };
      }
      if (sub === 'qwen') {
        const [action, ...extra] = rest;
        if (extra.length || !['start', 'stop', 'status'].includes(action)) {
          return { lines: ['  /procedure qwen start|stop|status'], pending: null };
        }
        const ctl = qwenControlOf(deps);
        if (action === 'status') {
          const st = await ctl.status();
          return {
            lines: [st.running
              ? '  local model: running on ' + st.url + (st.owned ? ' (started by Scarloop, process ' + st.pid + ')' : ' (not started by Scarloop)')
              : '  local model: not running on ' + st.url + ' (start it with /procedure qwen start)'],
            pending: null,
          };
        }
        const r = action === 'start' ? await ctl.start() : await ctl.stop();
        return { lines: ['  ' + safe(r.text)], pending: null };
      }
      return { lines: PROCEDURE_USAGE.trimEnd().split('\n').map((l) => '  ' + l), pending: null };
    },
  };
}
