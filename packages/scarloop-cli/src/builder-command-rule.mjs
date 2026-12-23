// The pinned command rule `local.acp-builder-command`@2 as a pure module. First hit over one ordered array of rows; a
// missing or wrong-typed fact is row B13 "not decided: refused". Pure: no file reads, no side effects at import beyond
// computing the pinned hash, no dependencies.
import { createHash } from 'node:crypto';

export const RULE_ID = 'local.acp-builder-command';
export const RULE_VERSION = 2;

// The lines inside the code fence of the design block, byte for byte, newline-joined, no trailing newline.
export const BUILDER_RULE_TEXT = [
  'rule local.acp-builder-command@2   (first hit; missing fact = deny)',
  'B1  no_runner       run.runner == null OR run.sandboxOn == false                    -> deny  "no sandbox runner on this computer, so no command runs (set SCARLOOP_SANDBOX_BIN to the built scarloop-sandbox, or build crates/scarloop-sandbox)"',
  'B2  not_builder_run run.mode != "auto" OR run.agent != "claude" OR run.flag == false OR run.builder == false -> deny  "scarloop_run is not offered in this run"',
  'B3  folder_bad      folder_ok.isDir == false OR notHome == false OR notContainingHome == false OR overlap == true -> deny  "this run\'s folder cannot hold commands (or another builder round holds an overlapping folder)"',
  'B3b host_run_link   folder_ok.hostRunLink != null                                    -> deny  "the host-run file " + hostRunLink.path + " is " + hostRunLink.kind + ": the coordinator replaces it with a plain file or removes it before the round"',
  'B4  not_fresh       signin.fresh == false                                            -> deny  notFreshWords + " (wait; the sign-in is being renewed)"',
  'B5  pinned_changed  pinned_now.same == false                                         -> deny  "a node_modules link changed during the round; the coordinator must restart it"',
  'B6  budget_spent    line.readOnly == false AND (budget.attempts >= 80 OR budget.ran >= 40 OR budget.seconds >= 1200) -> deny  "this round used its budget (80 attempts, 40 commands, 1200 s): report what you have"',
  'B6b looks_spent     line.readOnly == true AND budget.looks >= 300                    -> deny  "this round used its 300 searches and listings: report what you have"',
  'B7  queue_busy      line.readOnly == false AND lock.waitedMs > 240000                -> deny  "another builder command is running; try again"',
  'B7a tool_calls_open line.readOnly == false AND run.openFileCalls > 0 after 20 s wait -> deny  "a file edit or read of this round is still open; try again"',
  'B8  git             line.hasGit == true                                              -> deny  "git is run by the coordinator, not in a builder round"',
  'B9  irreversible    line.judgeIrreversible == true                                   -> deny  "irreversible step (database change, migration, force): not run in a builder round"',
  'B10 line_refused    line.judgeRun == false                                           -> deny  hint(line.programs[0]) + line.judgeWhy',
  'B11 server_script   line.serverScript == true                                        -> deny  "a server cannot listen here and a watcher never ends: use `vitest run <files>` or `npm test`"',
  'B12 allow           line.judgeRun == true AND line.exec != []                        -> allow',
  'B13 default                                                                          -> deny  "not decided: refused"',
  'hint(npx|npm exec|pnpm dlx|yarn dlx) = "tools are run by name (vitest, tsc, eslint, prettier) or with `npm test` / `npm run <script>`; nothing is downloaded here. "',
  'hint(vitest|tsc|eslint|prettier)      = "the tool must be installed in this folder\'s node_modules (the coordinator prepares dependencies). "',
  'hint(other)                           = "no network and no installs here (the coordinator prepares dependencies). "',
].join('\n');

export const BUILDER_RULE_SHA256 = createHash('sha256').update(BUILDER_RULE_TEXT, 'utf8').digest('hex');

// ---- words (exactly the strings of the block) ----
const HINT_DOWNLOAD = 'tools are run by name (vitest, tsc, eslint, prettier) or with `npm test` / `npm run <script>`; nothing is downloaded here. ';
const HINT_LOCAL = "the tool must be installed in this folder's node_modules (the coordinator prepares dependencies). ";
const HINT_OTHER = 'no network and no installs here (the coordinator prepares dependencies). ';
const DOWNLOAD_NAMES = new Set(['npx', 'npm exec', 'pnpm dlx', 'yarn dlx']);
const LOCAL_NAMES = new Set(['vitest', 'tsc', 'eslint', 'prettier']);

function hint(program) {
  if (DOWNLOAD_NAMES.has(program)) return HINT_DOWNLOAD;
  if (LOCAL_NAMES.has(program)) return HINT_LOCAL;
  return HINT_OTHER;
}

const B13_WORDS = 'not decided: refused';

// ---- the rows, first hit ----
const ROWS = [
  {
    row: 'B1',
    test: (f) => f.run.runner === null || f.run.sandboxOn === false,
    words: () => 'no sandbox runner on this computer, so no command runs (set SCARLOOP_SANDBOX_BIN to the built scarloop-sandbox, or build crates/scarloop-sandbox)',
  },
  {
    row: 'B2',
    test: (f) => f.run.mode !== 'auto' || f.run.agent !== 'claude' || f.run.flag === false || f.run.builder === false,
    words: () => 'scarloop_run is not offered in this run',
  },
  {
    row: 'B3',
    test: (f) => f.folder.isDir === false || f.folder.notHome === false || f.folder.notContainingHome === false
      || f.folder.overlap === true,
    words: () => "this run's folder cannot hold commands (or another builder round holds an overlapping folder)",
  },
  {
    row: 'B3b',
    test: (f) => f.folder.hostRunLink !== null,
    words: (f) => 'the host-run file ' + f.folder.hostRunLink.path + ' is ' + f.folder.hostRunLink.kind
      + ': the coordinator replaces it with a plain file or removes it before the round',
  },
  {
    row: 'B4',
    test: (f) => f.signin.fresh === false,
    words: (f) => f.signin.notFreshWords + ' (wait; the sign-in is being renewed)',
  },
  {
    row: 'B5',
    test: (f) => f.pinned.same === false,
    words: () => 'a node_modules link changed during the round; the coordinator must restart it',
  },
  {
    row: 'B6',
    test: (f) => f.line.readOnly === false
      && (f.budget.attempts >= 80 || f.budget.ran >= 40 || f.budget.seconds >= 1200),
    words: () => 'this round used its budget (80 attempts, 40 commands, 1200 s): report what you have',
  },
  {
    row: 'B6b',
    test: (f) => f.line.readOnly === true && f.budget.looks >= 300,
    words: () => 'this round used its 300 searches and listings: report what you have',
  },
  {
    row: 'B7',
    test: (f) => f.line.readOnly === false && f.lock.waitedMs > 240000,
    words: () => 'another builder command is running; try again',
  },
  {
    row: 'B7a',
    test: (f) => f.line.readOnly === false && f.run.openFileCalls > 0,
    words: () => 'a file edit or read of this round is still open; try again',
  },
  {
    row: 'B8',
    test: (f) => f.line.hasGit === true,
    words: () => 'git is run by the coordinator, not in a builder round',
  },
  {
    row: 'B9',
    test: (f) => f.line.judgeIrreversible === true,
    words: () => 'irreversible step (database change, migration, force): not run in a builder round',
  },
  {
    row: 'B10',
    test: (f) => f.line.judgeRun === false,
    words: (f) => hint(f.line.programs[0]) + f.line.judgeWhy,
  },
  {
    row: 'B11',
    test: (f) => f.line.serverScript === true,
    words: () => 'a server cannot listen here and a watcher never ends: use `vitest run <files>` or `npm test`',
  },
  {
    row: 'B12',
    test: (f) => f.line.judgeRun === true && f.line.exec.length > 0,
    words: () => 'allowed',
  },
  {
    row: 'B13',
    test: () => true,
    words: () => B13_WORDS,
  },
];

// ---- facts check: every field the rows read, with its type ----
const isBool = (v) => typeof v === 'boolean';
const isStr = (v) => typeof v === 'string';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLink = (v) => v === null
  || (isObj(v) && isStr(v.path) && (v.kind === 'a symbolic link' || v.kind === 'hard-linked'));

function factsComplete(f) {
  if (!isObj(f)) return false;
  const { run, folder, signin, pinned, line, budget, lock } = f;
  if (!isObj(run) || !isObj(folder) || !isObj(signin) || !isObj(pinned) || !isObj(line) || !isObj(budget) || !isObj(lock)) {
    return false;
  }
  return isStr(run.mode) && isStr(run.agent) && isBool(run.flag) && isBool(run.builder)
    && (run.runner === null || isStr(run.runner)) && isBool(run.sandboxOn) && isNum(run.openFileCalls)
    && isBool(folder.isDir) && isBool(folder.notHome) && isBool(folder.notContainingHome) && isBool(folder.overlap)
    && isLink(folder.hostRunLink)
    && isBool(signin.fresh) && isStr(signin.notFreshWords)
    && isBool(pinned.same)
    && isBool(line.readOnly) && isBool(line.hasGit) && isBool(line.judgeIrreversible) && isBool(line.judgeRun)
    && isStr(line.judgeWhy) && isBool(line.serverScript) && Array.isArray(line.exec) && Array.isArray(line.programs)
    && isNum(budget.attempts) && isNum(budget.ran) && isNum(budget.seconds) && isNum(budget.looks)
    && isNum(lock.waitedMs);
}

function result(row, words) {
  return { ruleId: RULE_ID, ruleVersion: RULE_VERSION, row, decision: row === 'B12' ? 'allow' : 'deny', words };
}

/**
 * Decide one builder command from its facts. Never throws, never mutates the input, returns a fresh object.
 * @returns {{ruleId: string, ruleVersion: number, row: string, decision: 'allow'|'deny', words: string}}
 */
export function decideBuilderCommand(f) {
  try {
    if (!factsComplete(f)) return result('B13', B13_WORDS);
    for (const r of ROWS) {
      if (r.test(f)) return result(r.row, r.words(f));
    }
    return result('B13', B13_WORDS);
  } catch {
    return result('B13', B13_WORDS);
  }
}
