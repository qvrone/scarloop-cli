// Test helper: automatic lessons are forms (src/lesson-form.mjs, decision 108).
import { ADVICES, LOCAL_TOOLS, RULES, formProblem, formText } from '../src/lesson-form.mjs';

export const FORM = Object.freeze({ tool: 'shell.run', result: 'DENIED', rule: null, advice: 'project_tool' });
export const FORM_TEXT = formText(FORM);
/** Every form there is with no rule, in a fixed order. */
export const ALL_FORMS = Object.freeze(Object.entries(ADVICES).flatMap(([advice, a]) => a.results.flatMap((result) => LOCAL_TOOLS.map((tool) => ({ tool, result, rule: null, advice })))).filter((f) => formProblem(f) === null));
export const EVERY_FORM = Object.freeze(ALL_FORMS.flatMap((f) => [f, ...RULES.map((rule) => ({ ...f, rule }))]));
/** What a well-behaved model answers: the first case of the prompt with an advice that fits it. */
export function pickForm(prompt) {
  const m = /- tool (\S+), result (\S+), rule (\S+)\. Advices that fit: ([a-z_]+)/.exec(prompt);
  return JSON.stringify({ tool: m[1], result: m[2], rule: m[3] === 'null' ? null : m[3], advice: m[4] });
}
