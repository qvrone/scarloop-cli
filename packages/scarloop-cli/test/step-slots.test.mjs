// The slot values of a step procedure (src/step-slots.mjs). Real: a fixture folder and the finders reading it. No
// model: the values come from code (the folder) or from the person (--slot), never from the AI (P5). Headless.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IDENT, resolveSlots, slotCandidates } from '../src/step-slots.mjs';

const INIT_SQL = 'CREATE TABLE appointments (\n  id uuid PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  starts_at timestamp\n);\nCREATE TABLE notes (id int);\n';

/** The SLOT1 folder: one migration with two tables, a package.json with test and migrate, and one test file. */
function slotFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'step-slots-'));
  const files = {
    'db/migrations/001_init.sql': INIT_SQL,
    'package.json': JSON.stringify({ name: 'tenant-api', type: 'module', scripts: { test: 'node --test', migrate: 'node migrate.mjs' } }),
    'test/a.test.mjs': "import test from 'node:test';\ntest('a', () => {});\n",
  };
  for (const [n, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), t); }
  return dir;
}

/** The slot rows of the shipped ssp-isolation kind file, in its own order (test_file comes before the table it is named after). */
const ROWS = [
  ['test_file', 'new_test_file'], ['table', 'create_table_names'], ['tenant_column', 'table_columns'], ['migrations_dir', 'migrations_dir'],
  ['next_migration', 'next_migration'], ['test_cmd', 'test_cmd'], ['migration_file', 'run_written_migration'], ['migrate_cmd', 'migrate_cmd'],
].map(([name, finder]) => ({ name, from: 'code', finder }));
const HOST = { testCmd: 'npm test', testCmdFrom: 'package.json scripts.test' };
const code = (value) => ({ value, from: 'code', evidence: 'test' });
const values = (cs) => cs.map((c) => c.value);

test('SLOT1: the finders read the folder: migrations_dir, next_migration, the tables, the columns (tenant first), migrate_cmd, the new test file', () => {
  const dir = slotFixture();
  const mig = slotCandidates(dir, 'migrations_dir', {}, HOST);
  assert.deepEqual(mig, [{ value: 'db/migrations', evidence: 'has 1 .sql file' }]);
  const chosen = { migrations_dir: code('db/migrations') };
  assert.deepEqual(slotCandidates(dir, 'next_migration', chosen, HOST), [{ value: '002', evidence: 'after 001_init.sql' }]);
  const tables = slotCandidates(dir, 'create_table_names', chosen, HOST);
  assert.deepEqual(values(tables), ['appointments', 'notes']);
  assert.match(tables[0].evidence, /^CREATE TABLE in db\/migrations\/001_init\.sql$/);
  const cols = slotCandidates(dir, 'table_columns', { ...chosen, table: code('appointments') }, HOST);
  assert.equal(cols[0].value, 'workspace_id', 'a tenant-looking column comes first');
  assert.deepEqual(values(cols).sort(), ['id', 'starts_at', 'workspace_id']);
  assert.match(cols[0].evidence, /^column of appointments in db\/migrations\/001_init\.sql$/);
  assert.deepEqual(slotCandidates(dir, 'migrate_cmd', chosen, HOST), [{ value: 'npm run migrate', evidence: 'package.json scripts.migrate' }]);
  assert.deepEqual(slotCandidates(dir, 'test_cmd', chosen, HOST), [{ value: 'npm test', evidence: 'package.json scripts.test' }]);
  assert.deepEqual(slotCandidates(dir, 'new_test_file', { table: code('appointments') }, HOST),
    [{ value: 'test/tenant-isolation-appointments.test.mjs', evidence: 'next to the other tests' }]);
  assert.deepEqual(slotCandidates(dir, 'run_written_migration', chosen, HOST), [], 'the runner fills it from what the run wrote');
  assert.deepEqual(slotCandidates(dir, 'not_a_finder', chosen, HOST), [], 'the list of finders is closed');
  assert.deepEqual(slotCandidates(dir, 'next_migration', {}, HOST), [], 'no migrations_dir chosen: nothing to count');
});

test('SLOT2 (P4): several candidates ask the person; a typed table is the person\'s; with both typed nothing is asked, and run_written_migration never is', () => {
  const dir = slotFixture();
  const r0 = resolveSlots(dir, ROWS, {}, HOST);
  assert.deepEqual(r0.refused, []);
  const askTable = r0.ask.find((a) => a.name === 'table');
  assert.ok(askTable, 'table is asked');
  assert.deepEqual(values(askTable.candidates), ['appointments', 'notes'], 'with its two candidates');
  assert.equal(r0.slots.migrations_dir.from, 'code', 'one candidate: code fills it');
  assert.equal(r0.slots.table, undefined);

  const r1 = resolveSlots(dir, ROWS, { table: 'appointments' }, HOST);
  assert.deepEqual(r1.slots.table, { value: 'appointments', from: 'person', evidence: 'you typed it' });
  const askCol = r1.ask.find((a) => a.name === 'tenant_column');
  assert.ok(askCol && askCol.candidates.length > 1, 'tenant_column is asked (several columns)');
  assert.ok(!r1.ask.some((a) => a.name === 'table'));

  const r2 = resolveSlots(dir, ROWS, { table: 'appointments', tenant_column: 'workspace_id' }, HOST);
  assert.deepEqual(r2.ask, [], 'nothing is asked');
  assert.deepEqual(r2.refused, []);
  assert.equal(r2.slots.tenant_column.from, 'person');
  assert.deepEqual([r2.slots.migrations_dir.value, r2.slots.next_migration.value, r2.slots.test_cmd.value, r2.slots.migrate_cmd.value, r2.slots.test_file.value],
    ['db/migrations', '002', 'npm test', 'npm run migrate', 'test/tenant-isolation-appointments.test.mjs']);
  for (const n of ['migrations_dir', 'next_migration', 'test_cmd', 'migrate_cmd', 'test_file']) assert.equal(r2.slots[n].from, 'code', n + ' is from code');
  assert.equal(r2.slots.migration_file, undefined, 'run_written_migration is left to the runner');
  assert.ok(!r0.ask.some((a) => a.name === 'migration_file') && !r1.ask.some((a) => a.name === 'migration_file'), 'and never asked');
});

test('SLOT3 (P5): a typed value is checked: a name must be an identifier, a command must be one code found, a path must stay inside', () => {
  const dir = slotFixture();
  assert.ok(!IDENT.test('Robert; DROP'));
  const bad = resolveSlots(dir, ROWS, { table: 'Robert; DROP' }, HOST);
  assert.ok(bad.refused.some((x) => /^table: /.test(x)), bad.refused.join(' | '));
  assert.equal(bad.slots.table, undefined);
  const cmd = resolveSlots(dir, ROWS, { migrate_cmd: 'rm -rf /' }, HOST);
  assert.ok(cmd.refused.some((x) => /^migrate_cmd: /.test(x)), 'a command code did not find is refused');
  assert.equal(cmd.slots.migrate_cmd, undefined);
  const path = resolveSlots(dir, ROWS, { migrations_dir: '../x' }, HOST);
  assert.ok(path.refused.some((x) => /^migrations_dir: /.test(x)), 'a path out of the folder is refused');
  assert.ok(resolveSlots(dir, ROWS, { migrations_dir: '/etc' }, HOST).refused.some((x) => /^migrations_dir: /.test(x)), 'an absolute path too');
  // picking a command code found is allowed, and is the person's
  const pick = resolveSlots(dir, ROWS, { migrate_cmd: 'npm run migrate' }, HOST);
  assert.deepEqual(pick.refused, []);
  assert.equal(pick.slots.migrate_cmd.from, 'person');
  assert.ok(resolveSlots(dir, ROWS, { nope: 'x' }, HOST).refused.some((x) => /^nope: /.test(x)), 'a slot the procedure does not have is refused');
  assert.ok(resolveSlots(dir, ROWS, { migration_file: 'db/migrations/002_x.sql' }, HOST).refused.some((x) => /^migration_file: /.test(x)), 'the run fills migration_file, not the person');
});
