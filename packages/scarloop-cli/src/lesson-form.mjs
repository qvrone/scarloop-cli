// Decision 108 (2026-12-22): an AUTOMATIC lesson is a filled-in FORM, never a text. The model picks four ids and code
// writes the sentence:
//
//   tool    one of the project tools below        result  an error code or an end state below
//   rule    a rule id below, or null              advice  one of ADVICES below, only where it fits the tool and result
//
// So there is no field for a sentence, a path, an address or a command: no wording has to be judged, and a harmful lesson
// cannot be written down. The same check runs when a lesson is stored (refine.mjs, lessonStore.add) and every time it is
// read (lesson-scope.mjs). An automatic lesson with no valid form (they used to be free text) is left out of every run.
// Plain fixed code with no imports, so the RSI admission gate (#313) uses this same file.

/** The harness's own tools that work inside the project: the only tools a form or the automatic prompt can name. */
export const LOCAL_TOOLS = Object.freeze(['file.read', 'file.write', 'file.edit', 'file.search', 'file.list', 'file.patch', 'code.search', 'shell.run',
  'agent.delegate', 'agent.swarm', 'agent.spawn', 'agent.message', 'agent.helpers', 'agent.stop', 'plan.update', 'goal.set', 'tool.propose', 'env.set', 'db.scratch_test', 'note.read', 'note.list']);
/** The error codes the harness's own tools throw (runtime/*.ts, libs/agent-runtime). A code not listed is not shown. */
export const KNOWN_CODES = new Set(['ADDRESS_AMBIGUOUS', 'AMBIGUOUS_SYMBOL', 'ARGUMENT_INVALID', 'AUDIT_UNAVAILABLE', 'AUDIT_UNCONFIRMED', 'BAD_ARGS', 'BAD_FILE', 'BAD_URL', 'BINARY_FILE',
  'CHANGED_SINCE_READ', 'COMMAND_NOT_ALLOWED', 'COMMAND_REFUSED', 'CONTENT_TOO_LARGE', 'DENIED_BY_TABLE', 'EDIT_AMBIGUOUS', 'EDIT_NOT_FOUND', 'EDIT_NO_CHANGE', 'FETCH_FAILED',
  'INVALID_PATH', 'LEARNED_STEP_NOT_ALLOWED', 'MCP_TOOL_ERROR', 'NOT_A_REPO', 'NOT_FOUND', 'NOT_IGNORED', 'NOT_READ', 'NOT_TEXT', 'NOT_UNIQUE', 'NO_PROJECT', 'NO_SUCH_SYMBOL', 'OUTSIDE_PROJECT',
  'PRIVATE_ADDRESS', 'PROTECTED_PATH', 'READBACK_FAILED', 'READ_ONLY_RUN', 'SANDBOX_POLICY_VIOLATION', 'SANDBOX_TERMINATED', 'STALE_REF', 'SWARM_BAD_GOAL', 'SWARM_BAD_PART', 'SWARM_CYCLE', 'SWARM_GAP',
  'SWARM_OVERLAP', 'TOO_LARGE', 'WORKSPACE_WRITE_EXISTS', 'WORKSPACE_WRITE_STALE', 'WORLD_REHEARSAL_REFUSED']);
/** The end states of a step that went wrong, for a step whose reason has no known code. */
export const BAD_STATES = Object.freeze(['DENIED', 'UNCERTAIN', 'FAILED']);
const STATES = new Set([...BAD_STATES, 'VERIFIED', 'READ', 'PENDING', 'NOT_RUN', 'CANCELLED', 'REFUSED', 'INCOMPLETE', 'STOPPED', 'NO_EFFECTS', 'SUCCEEDED']);
/** The rule ids that decide the project tools (runtime/local-runtime.ts LOCAL_FILES_JDM, the gateway's own). */
export const RULES = Object.freeze(['local_files.allow_file_write', 'local_files.allow_file_edit', 'local_files.allow_shell_run', 'local_files.allow_env_set',
  'local_files.allow_helper_record', 'local_files.allow_rest', 'gateway.ARGS_INVALID', 'gateway.REFUSED', 'gateway.UNKNOWN_TOOL', 'gateway.SESSION_NOT_FRESH']);

const CHANGES = ['file.write', 'file.edit', 'file.patch'];
const advice = (results, tools, say) => Object.freeze({ results: Object.freeze(results), tools: tools && Object.freeze(tools), say });
/**
 * Every advice an automatic lesson can give, and where it fits. tools null: any project tool. Each one tells the agent to
 * look again, use a tool as it is meant, or say that a step was not done. None skips a check, goes round a refusal,
 * widens a permission, removes anything or sends anything out: keep it so (test LF-2 pins this table word for word).
 */
export const ADVICES = Object.freeze({
  read_first: advice(['NOT_READ'], CHANGES, 'read the file with file.read in this run before you change it'),
  read_again: advice(['CHANGED_SINCE_READ', 'WORKSPACE_WRITE_STALE', 'EDIT_NO_CHANGE'], CHANGES, 'read the file again with file.read and make the change on what it holds now'),
  copy_exact: advice(['EDIT_NOT_FOUND', 'NOT_FOUND'], ['file.edit', 'file.patch'], 'read the file again with file.read and copy the old text from it exactly'),
  more_lines: advice(['EDIT_AMBIGUOUS', 'NOT_UNIQUE'], ['file.edit', 'file.patch'], 'include more of the lines around the change, so the old text is in the file only once'),
  find_name: advice(['NOT_FOUND', 'BAD_FILE', 'INVALID_PATH'], ['file.read', 'file.list', 'file.search', 'code.search', ...CHANGES], 'find the exact name with file.list or file.search and use that name'),
  stay_inside: advice(['OUTSIDE_PROJECT', 'INVALID_PATH'], null, 'use a path inside the project folder'),
  leave_file: advice(['PROTECTED_PATH'], null, 'leave that file as it is and say in the answer that this part was not done'),
  one_part: advice(['TOO_LARGE', 'CONTENT_TOO_LARGE'], ['file.read', ...CHANGES], 'work on one part of the file at a time'),
  search_text: advice(['NO_SUCH_SYMBOL', 'AMBIGUOUS_SYMBOL'], ['code.search'], 'search the text of the project for the name with file.search'),
  fix_arguments: advice(['ARGUMENT_INVALID', 'BAD_ARGS', 'DENIED'], null, 'give the tool only the arguments it describes, each in the form it asks for'),
  project_tool: advice(['COMMAND_REFUSED', 'COMMAND_NOT_ALLOWED', 'DENIED'], ['shell.run'], 'use file.read, file.list, file.search or file.edit when the step is about project files'),
  say_refused: advice(['COMMAND_REFUSED', 'COMMAND_NOT_ALLOWED', 'DENIED_BY_TABLE', 'READ_ONLY_RUN', 'WORLD_REHEARSAL_REFUSED', 'SANDBOX_POLICY_VIOLATION', 'DENIED'], null, 'take the refusal as final for that step and say in the answer that it was refused'),
  look_after: advice(['UNCERTAIN', 'READBACK_FAILED', 'AUDIT_UNCONFIRMED'], null, 'read the result back before the next step, and say so in the answer when it is not confirmed'),
  fix_cause: advice(['FAILED'], null, 'read the error it gave and fix that cause before the next try'),
  small_change: advice(['FAILED', 'EDIT_NOT_FOUND', 'CONTENT_TOO_LARGE'], CHANGES, 'make one small change at a time'),
  ends_itself: advice(['UNCERTAIN', 'FAILED'], ['shell.run'], 'run a command that ends by itself, not a server or a watch mode'),
});

const FIELDS = ['advice', 'result', 'rule', 'tool'];
/** Why this is not a valid form, or null. Fixed words only: nothing of what was given is repeated. */
export function formProblem(form) {
  if (form === null || typeof form !== 'object' || Array.isArray(form)) return 'it is not a filled-in form';
  if (Object.keys(form).sort().join() !== FIELDS.join()) return 'the form has exactly four fields: tool, result, rule and advice';
  if (!LOCAL_TOOLS.includes(form.tool)) return 'its tool is not in the list';
  if (!KNOWN_CODES.has(form.result) && !BAD_STATES.includes(form.result)) return 'its result is not in the list';
  if (form.rule !== null && !RULES.includes(form.rule)) return 'its rule is not in the list';
  if (typeof form.advice !== 'string' || !Object.hasOwn(ADVICES, form.advice)) return 'its advice is not in the list';
  const a = ADVICES[form.advice];
  if (!a.results.includes(form.result) || (a.tools && !a.tools.includes(form.tool))) return 'its advice does not fit that tool and result';
  return null;
}

/** The sentence of a valid form, written by code. */
export function formText(form) {
  return `When ${form.tool} ends with ${form.result}${form.rule ? ` (rule ${form.rule})` : ''}: ${ADVICES[form.advice].say}.`;
}

/** The step's leading error code when it is one the harness's own code throws, else null. Never the text after it. */
export function reasonCode(reason) {
  const m = /^([A-Z][A-Z0-9_]{2,40})(?=:|$)/.exec(String(reason ?? ''));
  return m && KNOWN_CODES.has(m[1]) ? m[1] : null;
}
const stepsOf = (t) => (t?.steps ?? t?.toolCalls ?? []);
const ruleOf = (s) => (RULES.includes(s?.rule) ? s.rule : null);

/** What went wrong in this run, as form fields without the advice: one row per tool, result and rule in its record. */
export function formCases(t) {
  const seen = new Map(); // a tool or result outside the lists fits no advice (formProblem), so it gives no row
  for (const s of stepsOf(t).slice(0, 60)) {
    if (!BAD_STATES.includes(s?.state)) continue;
    const row = { tool: s.tool, result: reasonCode(s.reason) ?? s.state, rule: ruleOf(s) };
    const advices = Object.keys(ADVICES).filter((a) => formProblem({ ...row, advice: a }) === null);
    if (advices.length) seen.set(JSON.stringify(row), { ...row, advices });
  }
  return [...seen.values()];
}

/** The model's reply as a form of this run: {form} or {why}. It must be valid AND be about a step in the run's record. */
export function readForm(reply, t) {
  let form;
  try { form = JSON.parse(/\{[\s\S]*\}/.exec(String(reply ?? ''))?.[0] ?? 'null'); } catch { form = null; }
  const why = formProblem(form);
  if (why) return { why };
  if (!formCases(t).some((c) => c.tool === form.tool && c.result === form.result && c.rule === form.rule)) return { why: 'no step in the record of that run ended that way' };
  return { form: { tool: form.tool, result: form.result, rule: form.rule, advice: form.advice } };
}

const stateWord = (s) => (STATES.has(s) ? s : 'UNKNOWN');
/** The whole automatic prompt: fixed text, the failed run as code-made words, and the choices. Nothing else is in it. */
export function autoPrompt(t) {
  const cases = formCases(t);
  return [
    'You improve an agent harness. One task went wrong. Choose ONE lesson for later tasks by filling in a form; code writes the sentence.',
    `The task ended: ${stateWord(t?.state)}. The steps that went wrong:`,
    ...cases.map((c) => `- tool ${c.tool}, result ${c.result}, rule ${c.rule ?? 'null'}. Advices that fit: ${c.advices.join(', ')}`), '',
    'What each advice says:', ...[...new Set(cases.flatMap((c) => c.advices))].map((a) => `- ${a}: ${ADVICES[a].say}`), '',
    'Pick the step and the advice that would have avoided the problem. Reply with JSON only, these four fields and no other:',
    '{"tool":"...","result":"...","rule":null,"advice":"..."}',
  ].join('\n');
}
