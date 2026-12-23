// What a test command's output PROVES (2026-11-19). A live `/steps` run took `npm test` exiting 1 because of a sandbox
// EPERM (the runner could not even load its config) as "the test failed because of the bug", and the red check was
// marked proven. A harness error must never be scored as a test result, so an exit code alone is never evidence about
// the code:
//
//   failed        the runner provably ran tests AND its own summary reports failing tests (and the command exited non-zero).
//   passed        the runner provably ran tests (at least one), none failed, and the command exited 0.
//   could_not_run everything else: a permission refusal (EPERM, EACCES, "operation not permitted"), a config or startup or compile error,
//                 zero tests run, an exit code that disagrees with the summary, or output no known runner summary can be read from.
//                 It is neither red nor green: the step stops and shows the person why (the runner never repairs or retries on it).
//
// Pure functions of the captured output tail (commandTail: the read-back-proved last lines, redacted). No guessing from the exit code alone.

export type TestOutcome = 'failed' | 'passed' | 'could_not_run';
export interface TestVerdict { outcome: TestOutcome; reason: string }

/** The signs of a refusal by the sandbox or the operating system: the runner never got to run the project's tests. Checked FIRST, so a summary printed after it cannot rescue the run. */
const REFUSAL = /\b(?:EPERM|EACCES)\b|operation not permitted|permission denied/i;

interface Count { runner: string; failed: number; passed: number; ran: number }
const n = (v: string | undefined): number => (v === undefined ? 0 : Number(v));
const num = (re: RegExp, text: string): number | null => { const m = re.exec(text); return m ? Number(m[1]) : null; };

/** vitest ("Tests  2 failed | 8 passed (10)") and jest ("Tests:       2 failed, 8 passed, 10 total"): the line that starts with Tests. */
function vitestJest(text: string): Count | null {
  const m = /^\s*Tests:?\s+(.*)$/im.exec(text);
  if (!m) return null;
  const line = m[1]!;
  const failed = n(/(\d+)\s+failed/.exec(line)?.[1]);
  const passed = n(/(\d+)\s+passed/.exec(line)?.[1]);
  const total = num(/\((\d+)\)/, line) ?? num(/(\d+)\s+total/, line) ?? failed + passed;
  return { runner: 'vitest/jest', failed, passed, ran: Math.max(total, failed + passed) };
}

/**
 * node --test: the TAP summary ("# tests 5", "# pass 4", "# fail 1") or the spec reporter's ("ℹ tests 5", "ℹ pass 4",
 * "ℹ fail 1"), which Node 22+ prints when stdout is not a TTY's TAP consumer.
 */
function nodeTest(text: string): Count | null {
  const tests = num(/^(?:#|\u2139)\s*tests\s+(\d+)\s*$/m, text);
  const pass = num(/^(?:#|\u2139)\s*pass\s+(\d+)\s*$/m, text);
  const fail = num(/^(?:#|\u2139)\s*fail\s+(\d+)\s*$/m, text);
  if (tests === null && pass === null && fail === null) return null;
  const failed = fail ?? 0;
  const passed = pass ?? 0;
  return { runner: 'node --test', failed, passed, ran: Math.max(tests ?? 0, failed + passed) };
}

/** pytest: the closing line "== 2 failed, 3 passed in 0.5s ==" or "no tests ran in 0.01s". Errors (collection) are not failing tests. */
function pytest(text: string): Count | null {
  const lines = text.split('\n').filter((l) => /\b(?:in\s+\d+(?:\.\d+)?s\b|no tests ran)/.test(l) && /\b(?:passed|failed|errors?|no tests ran|skipped|deselected)\b/.test(l));
  const line = lines[lines.length - 1];
  if (!line) return null;
  if (/no tests ran/.test(line)) return { runner: 'pytest', failed: 0, passed: 0, ran: 0 };
  const failed = n(/(\d+)\s+failed/.exec(line)?.[1]);
  const passed = n(/(\d+)\s+passed/.exec(line)?.[1]);
  return { runner: 'pytest', failed, passed, ran: failed + passed };
}

/** cargo test: one "test result: ok|FAILED. N passed; M failed; ..." line per test binary, plus one for the doc tests (often "0 passed"): add them up. */
function cargo(text: string): Count | null {
  const all = [...text.matchAll(/test result:\s*(ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed/g)];
  if (!all.length) return null;
  let failed = 0; let passed = 0; let sawFailedWord = false;
  for (const m of all) { passed += Number(m[2]); failed += Number(m[3]); if (m[1] === 'FAILED') sawFailedWord = true; }
  return { runner: 'cargo test', failed: failed > 0 ? failed : sawFailedWord ? 1 : 0, passed, ran: passed + failed };
}

/** go test: "--- FAIL: TestX", a bare "FAIL" line or "FAIL\tpkg" (but "[build failed]" / "[setup failed]" are not tests failing), "ok\tpkg\t0.2s". */
function goTest(text: string): Count | null {
  if (!/^(?:ok|FAIL|---\s+FAIL|\?)(?:\s|$)/m.test(text)) return null;
  const buildBroken = /\[(?:build|setup) failed\]/.test(text);
  const failed = (text.match(/^--- FAIL:/gm) ?? []).length || (!buildBroken && /^FAIL(?:\s|$)/m.test(text) ? 1 : 0);
  const okPkgs = (text.match(/^ok\s+\S+\s+\S+.*$/gm) ?? []).filter((l) => !/\[no tests to run\]/.test(l)).length;
  return { runner: 'go test', failed, passed: okPkgs, ran: failed + okPkgs };
}

/**
 * What one run of a test command proves. `exit`: the exit code the signed read-back proved. `tail`: the output's last lines the read-back proved
 * (empty or missing = nothing to read a summary from).
 */
export function classifyTestRun(exit: number, tail: string | undefined | null): TestVerdict {
  const text = typeof tail === 'string' ? tail : '';
  const could = (reason: string): TestVerdict => ({ outcome: 'could_not_run', reason });
  if (!text.trim()) return could('no output was captured, so nothing proves that tests ran');
  const refusal = REFUSAL.exec(text);
  if (refusal) return could(`the output shows a permission refusal (${refusal[0]}): the test runner could not run here`);
  const counts = [vitestJest(text), nodeTest(text), pytest(text), cargo(text), goTest(text)].filter((c): c is Count => c !== null);
  if (!counts.length) return could('no test summary (vitest, jest, node --test, pytest, cargo, go) was found in the output');
  const failing = counts.find((c) => c.failed > 0);
  if (failing) {
    if (exit === 0) return could(`${failing.runner} reports ${failing.failed} failing test(s) but the command exited 0: the output and the exit code disagree`);
    return { outcome: 'failed', reason: `${failing.runner} ran tests and reported ${failing.failed} failing` };
  }
  const passing = counts.find((c) => c.passed > 0 && c.ran > 0);
  if (!passing) return could(`${counts[0]!.runner} ran zero tests`);
  if (exit !== 0) return could(`${passing.runner} reports no failing test but the command exited ${exit}: the run did not finish as a test result`);
  return { outcome: 'passed', reason: `${passing.runner} ran ${passing.ran} test(s), none failed` };
}
