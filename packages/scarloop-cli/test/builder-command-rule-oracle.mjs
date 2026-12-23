// The second evaluator of the pinned command rule `local.acp-builder-command`@2, test-only. Deliberately imports
// nothing (not the module, not the design file): one direct boolean expression per row, in row order, typed by hand
// from the design text. The sweep test compares it with production decideBuilderCommand on every combination of the
// rule's inputs; if they ever disagree, one of them is wrong.

const isBool = (v) => typeof v === 'boolean';
const isStr = (v) => typeof v === 'string';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** True when every fact the rows read is present with its right type ("missing fact = deny"). */
function complete(f) {
  if (!isObj(f)) return false;
  const { run, folder, signin, pinned, line, budget, lock } = f;
  if (!isObj(run) || !isObj(folder) || !isObj(signin) || !isObj(pinned) || !isObj(line) || !isObj(budget) || !isObj(lock)) {
    return false;
  }
  if (!isStr(run.mode) || !isStr(run.agent) || !isBool(run.flag) || !isBool(run.builder)) return false;
  if (!(run.runner === null || isStr(run.runner)) || !isBool(run.sandboxOn) || !isNum(run.openFileCalls)) return false;
  if (!isBool(folder.isDir) || !isBool(folder.notHome) || !isBool(folder.notContainingHome) || !isBool(folder.overlap)) {
    return false;
  }
  const link = folder.hostRunLink;
  if (!(link === null
    || (isObj(link) && isStr(link.path) && (link.kind === 'a symbolic link' || link.kind === 'hard-linked')))) {
    return false;
  }
  if (!isBool(signin.fresh) || !isStr(signin.notFreshWords)) return false;
  if (!isBool(pinned.same)) return false;
  if (!isBool(line.readOnly) || !isBool(line.hasGit) || !isBool(line.judgeIrreversible) || !isBool(line.judgeRun)) {
    return false;
  }
  if (!isStr(line.judgeWhy) || !isBool(line.serverScript) || !Array.isArray(line.exec) || !Array.isArray(line.programs)) {
    return false;
  }
  if (!isNum(budget.attempts) || !isNum(budget.ran) || !isNum(budget.seconds) || !isNum(budget.looks)) return false;
  if (!isNum(lock.waitedMs)) return false;
  return true;
}

/** The row id the rule must give for these facts: first hit in row order, a missing fact is B13. */
export function oracleRow(f) {
  if (!complete(f)) return 'B13';
  const { run, folder, signin, pinned, line, budget, lock } = f;
  if (run.runner === null || run.sandboxOn === false) return 'B1';
  if (run.mode !== 'auto' || run.agent !== 'claude' || run.flag === false || run.builder === false) return 'B2';
  if (folder.isDir === false || folder.notHome === false || folder.notContainingHome === false || folder.overlap === true) {
    return 'B3';
  }
  if (folder.hostRunLink !== null) return 'B3b';
  if (signin.fresh === false) return 'B4';
  if (pinned.same === false) return 'B5';
  if (line.readOnly === false && (budget.attempts >= 80 || budget.ran >= 40 || budget.seconds >= 1200)) return 'B6';
  if (line.readOnly === true && budget.looks >= 300) return 'B6b';
  if (line.readOnly === false && lock.waitedMs > 240000) return 'B7';
  if (line.readOnly === false && run.openFileCalls > 0) return 'B7a';
  if (line.hasGit === true) return 'B8';
  if (line.judgeIrreversible === true) return 'B9';
  if (line.judgeRun === false) return 'B10';
  if (line.serverScript === true) return 'B11';
  if (line.judgeRun === true && line.exec.length > 0) return 'B12';
  return 'B13';
}
