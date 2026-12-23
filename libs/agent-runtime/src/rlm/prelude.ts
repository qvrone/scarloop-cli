/**
 * Host-written REPL prelude. It is trusted code the host writes before each cell; the model's cell code runs after it
 * in the same node process. It holds no secret and no network handle: the sandbox has `--network none` and only
 * `/workspace`.
 *
 * `RLM.context()` reads the context variable. `RLM.sub(id, prompt, context)` only PRINTS a request line; the host
 * reads it from stdout and dispatches it through the ToolGateway. `RLM.results()` reads the results of the previous
 * cell, from a file named for that cell so cells never overwrite each other.
 */
export function replPrelude(cellIndex: number, root = '/workspace'): string {
  // The sandbox's own folder: /workspace in the Docker sandbox, the run's folder in the OS sandbox (scarloop CLI).
  const at = (rel: string) => JSON.stringify(`${root}/rlm/${rel}`);
  return `'use strict';
// A private name: a cell that declares its own fs (models often do) must not collide with it.
const __rlmFs = require('node:fs');
const RLM = {
  context() { return __rlmFs.readFileSync(${at('context.txt')}, 'utf8'); },
  results() {
    try { return JSON.parse(__rlmFs.readFileSync(${at(`results-${cellIndex - 1}.json`)}, 'utf8')).results; }
    catch { return []; }
  },
  sub(id, prompt, context) {
    process.stdout.write('@@RLM-SUBCALL ' + JSON.stringify({ id, prompt, context: context === undefined ? '' : String(context) }) + '\\n');
  },
  rlm(id, question, context) {
    process.stdout.write('@@RLM-SUBCALL ' + JSON.stringify({ id, prompt: question, context: context === undefined ? '' : String(context), recursive: true }) + '\\n');
  },
};
globalThis.RLM = RLM;
`;
}
