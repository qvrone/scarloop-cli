/**
 * The learner, which writes a new tool from a repeated pattern.
 *
 * Self-contained JavaScript with no imports, run as `node -e LEARNER_SOURCE` inside the learner sandbox
 * (`learnInSandbox`): no network, read-only root, no mounts. It reads one JSON object on stdin, `{pattern, training,
 * catalog}`, where `training` holds only the evaluator's training occurrences, and prints one spec on stdout. It
 * never sees the held-out runs, the scorer or the repository.
 *
 * How it writes the tool: an argument whose value equals an earlier argument in every training run becomes a
 * reference to it; one that equals an earlier step's result field becomes a reference to that; one with a single
 * value across all training runs becomes a literal; anything else becomes a typed input. The output is every result
 * field of every step. The contract, risk class and reversibility are the steps' own, read from the catalog.
 */
export const LEARNER_SOURCE = String.raw`
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const tools = job.pattern.tools;
  const training = job.training;
  const catalog = job.catalog;
  const RISK = ['read', 'reversible_write', 'committing_write', 'high_risk', 'escalate'];
  const REV = ['reversible', 'compensatable', 'terminal'];
  const inputs = {};
  const steps = [];
  const typeOf = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v);
  const valuesAt = (i, bag, k) => training.map((o) => o.calls[i][bag][k]);
  const sameAll = (a, b) => a.every((v, n) => v === b[n]);
  for (let j = 0; j < tools.length; j++) {
    const args = {};
    for (const k of Object.keys(training[0].calls[j].args)) {
      const vals = valuesAt(j, 'args', k);
      let ref;
      for (const name of Object.keys(inputs)) if (!ref && sameAll(vals, inputs[name].vals)) ref = 'input.' + name;
      for (let i = 0; i < j && !ref; i++) {
        for (const k2 of Object.keys(training[0].calls[i].result)) {
          if (!ref && sameAll(vals, valuesAt(i, 'result', k2))) ref = 'steps.' + i + '.result.' + k2;
        }
      }
      if (ref) { args[k] = { $ref: ref }; continue; }
      if (vals.every((v) => v === vals[0])) { args[k] = vals[0]; continue; }
      const name = inputs[k] ? k + '_' + (j + 1) : k;
      inputs[name] = { vals, type: typeOf(vals[0]) };
      args[k] = { $ref: 'input.' + name };
    }
    steps.push({ tool: tools[j], args });
  }
  const output = {};
  const outputProps = {};
  for (let i = 0; i < tools.length; i++) {
    for (const k of Object.keys(training[0].calls[i].result)) {
      const key = k + '_' + (i + 1);
      output[key] = { $ref: 'steps.' + i + '.result.' + k };
      outputProps[key] = { type: typeOf(training[0].calls[i].result[k]) };
    }
  }
  const tables = new Set();
  const connectors = new Set();
  let risk = 0;
  let rev = 0;
  for (const t of tools) {
    const e = catalog[t];
    e.tables.forEach((x) => tables.add(x));
    e.connectors.forEach((x) => connectors.add(x));
    risk = Math.max(risk, RISK.indexOf(e.riskClass));
    rev = Math.max(rev, REV.indexOf(e.reversibility));
  }
  const writeSteps = tools.filter((t) => catalog[t].riskClass !== 'read');
  let undo;
  if (RISK[risk] === 'reversible_write') {
    // One undoable write: its undo takes the whole tool back. Two or more: no single undo, so declare it committing.
    if (writeSteps.length === 1 && catalog[writeSteps[0]].undo) undo = { toolName: catalog[writeSteps[0]].undo };
    else risk = RISK.indexOf('committing_write');
  }
  const inputProps = {};
  for (const [k, v] of Object.entries(inputs)) inputProps[k] = { type: v.type };
  const spec = {
    name: tools.join('_then_').slice(0, 40),
    description: ('Learned from ' + training.length + ' runs: ' + tools.join(' then ') + ' (' + job.pattern.flow.join(', ') + ').').slice(0, 400),
    inputSchema: { type: 'object', properties: inputProps, required: Object.keys(inputProps) },
    outputSchema: { type: 'object', properties: outputProps, required: Object.keys(outputProps) },
    riskClass: RISK[risk],
    reversibility: REV[rev],
    contract: { tools: [...new Set(undo ? tools.concat([undo.toolName]) : tools)], tables: [...tables], connectors: [...connectors] },
    steps,
    output,
    ...(undo ? { undo } : {}),
    sourceRunIds: training.map((o) => o.runId).slice(0, 50),
    motivation: 'repeated_pattern',
  };
  process.stdout.write(JSON.stringify(spec));
});
`;
