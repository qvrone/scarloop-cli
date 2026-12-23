// NeSy item 1: `scarloop rules check`: the decision tables are checked as data and the signed record is replayed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rulesReport } from '../src/cli.mjs';

const runtime = await import('../dist/runtime.mjs');
const jdm = (rules) => ({ nodes: [{ type: 'decisionTableNode', content: { hitPolicy: 'first', inputs: [{ id: 'i1', field: 'toolName' }], outputs: [{ id: 'o1', field: 'allowed' }], rules } }] });

test('RU-1: the shipped tables have no shadowed, conflicting or duplicate rows', () => {
  const r = runtime.checkLocalTables([]);
  assert.ok(r.tables.length >= 10);
  const bad = r.tables.flatMap((t) => t.findings.filter((f) => ['shadowed', 'conflict', 'duplicate'].includes(f.kind)).map((f) => `${t.name}: ${JSON.stringify(f)}`));
  assert.deepEqual(bad, []);
  assert.equal(rulesReport(r).code, 0);
});

test('RU-2: a table edit that silently kills a row is caught, and replay shows the past decisions it changes', () => {
  const tables = [{ name: 'local_files', version: 2, jdm: jdm([
    { _id: 'deny_all_files', i1: '"file.write","file.edit"', o1: 'false' },
    { _id: 'allow_file_write', i1: '"file.write"', o1: 'true' }, // can never fire, and says the opposite
    { _id: 'allow_rest', i1: '', o1: 'true' },
  ]) }];
  const audit = [{ tool: 'file.write', ruleId: 'local_files.allow_file_write' }, { tool: 'shell.run', ruleId: 'local_files.allow_rest' }];
  const r = runtime.checkLocalTables(audit, tables);
  assert.deepEqual(r.tables[0].findings, [{ kind: 'conflict', rule: 'allow_file_write', by: 'deny_all_files' }]);
  assert.deepEqual(r.replay.changed, [{ input: { toolName: 'file.write' }, recorded: 'allow_file_write', now: 'deny_all_files' }]);
  const shown = rulesReport(r);
  assert.notEqual(shown.code, 0);
  assert.match(shown.stdout, /row allow_file_write can never fire and gives a different answer than deny_all_files/);
  assert.match(shown.stdout, /2 past decision\(s\) re-decided with today's tables, 1 would change/);
});

test('RU-3: shadow rule learning: refused unknown commands become candidates with an automatic sandbox check; nothing is applied', async () => {
  const { fileURLToPath } = await import('node:url');
  const runner = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
  // Only the shape is ever kept: the program and its flags, never paths or values.
  assert.deepEqual(runtime.refusedShape({ command: 'cal -y 2026 /private/secret.txt' }, 'Invalid arguments for shell.run: refused: cal: unclassified: cal is not a known command'), { program: 'cal', flags: ['-y'] });
  assert.equal(runtime.refusedShape({ command: 'ls' }, 'refused: network: curl talks to a remote'), null, 'only "unknown" refusals are learned from');
  const shapes = [{ program: 'cal', flags: ['-y'] }, { program: 'cal', flags: ['-y'] }, { program: 'ssh', flags: [] }, { program: 'ssh', flags: [] }, { program: 'tput', flags: [] }];
  const found = await runtime.learnCommandRules(shapes, runner);
  const byProgram = Object.fromEntries(found.map((c) => [c.program, c]));
  assert.equal(byProgram.cal.seen, 2);
  assert.equal(byProgram.cal.check.verdict, 'looks_read_only', JSON.stringify(byProgram.cal.check));
  assert.equal(byProgram.ssh.check.verdict, 'never', 'a network program is never proposed, whatever the evidence');
  assert.equal(byProgram.tput, undefined, 'seen once: not a candidate yet');
  // Shadow: the classifier is unchanged.
  const root = (await import('node:fs')).mkdtempSync((await import('node:os')).tmpdir() + '/ru3-');
  assert.equal(runtime.judgeShell(root, { command: 'cal -y' }).run, false, 'cal is still refused: learning proposes, it does not admit');
});

test('RU-4: a candidate that writes files in an empty folder is marked not read-only; one the sandbox refuses is a failure', async () => {
  const fake = (result) => async () => ({ exit_code: 0, timed_out: false, error: null, stdout: '', stderr: '', files_changed: { created: [], modified: [], deleted: [], truncated: false }, ...result });
  const twice = [{ program: 'cal', flags: [] }, { program: 'cal', flags: [] }];
  const wrote = await runtime.learnCommandRules(twice, '/bin/true', 2, fake({ files_changed: { created: ['out.txt'], modified: [], deleted: [], truncated: false } }));
  assert.equal(wrote[0].check.verdict, 'wrote_files');
  const refused = await runtime.learnCommandRules(twice, '/bin/true', 2, fake({ error: { code: 'sandbox_unavailable' }, exit_code: null }));
  assert.equal(refused[0].check.verdict, 'failed');
  const never = await runtime.learnCommandRules([{ program: 'cargo', flags: [] }, { program: 'cargo', flags: [] }], '/bin/true', 2, fake({}));
  assert.equal(never[0].check.verdict, 'never');
});
