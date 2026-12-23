// The fixed words a write that would land on a sign-in that is not fresh is refused with (nothing is written). A leaf
// (no imports), so harness.mjs, autonomous.mjs and audit-sink.mjs can all read them without a circle. They are harness
// text, never screen text, so the audit sink keeps them whole on a computer_use line.

/** Not fresh for now (offline, a 401 being retried). */
export const STALE_WORDS = 'your sign-in is not fresh, so nothing was written. Looking at files still works. If this computer is offline, writes work again by themselves when it is back; if it stays like this, run `scarloop login`.';
/** Three 401s in a row: also the abort reason of every live run then (its stoppedBy). */
export const SIGNED_OUT_WORDS = 'you are signed out, so nothing was written and this task is stopping. Run `scarloop login`, then start the task again.';
/** r2 C1: a refused command (shell.run, db.scratch_test) on a sign-in that is not fresh. */
export const STALE_COMMAND_WORDS = 'your sign-in is not fresh, so nothing was run or written. Use file.read, file.search or code.search to look; commands do not run until the sign-in is fresh. If this computer is offline, that happens by itself when it is back; if it stays like this, run `scarloop login`.';
/** r2 C2: added to the refusal from the 3rd write refused in a row (runtime/local-runtime.ts re-exports it). */
export const REFUSED_IN_A_ROW_WORDS = 'Three or more writes were refused in a row: stop trying to write, and tell the person what is not done.';
/** r2 C3: the words for a refusal on a sign-in that is not fresh, by state and tool. */
export function notFreshWordsFor(stateName, toolName) {
  if (stateName === 'SIGNED_OUT') return SIGNED_OUT_WORDS;
  if (toolName === 'shell.run' || toolName === 'db.scratch_test') return STALE_COMMAND_WORDS;
  return STALE_WORDS;
}
