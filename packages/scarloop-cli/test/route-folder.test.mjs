import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderPort, rlsPattern, scratchDbReady, SCRATCH_PG_BIN } from '../src/route-folder.mjs';
import { slotCandidates } from '../src/step-slots.mjs';
import { readHostFacts } from '../src/steps-host.mjs';

const APPOINTMENTS = 'CREATE TABLE appointments (\n  id uuid PRIMARY KEY,\n  workspace_id uuid NOT NULL,\n  title text,\n  CONSTRAINT x CHECK (title <> \'\')\n);\n';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function appointmentsFolder(t) {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'db/migrations'), { recursive: true });
  writeFileSync(join(dir, 'db/migrations/001_appointments.sql'), APPOINTMENTS);
  return dir;
}

test('RF1 the port reads tables, columns and row security from the migrations by code', (t) => {
  const dir = appointmentsFolder(t);
  const port = folderPort(dir);
  assert.deepEqual(port.migrationsDirs(), ['db/migrations']);
  assert.deepEqual(port.tables('db/migrations'), [{ name: 'appointments', file: 'db/migrations/001_appointments.sql' }]);
  assert.deepEqual(port.columns('db/migrations', 'appointments'), ['id', 'workspace_id', 'title']);
  assert.equal(port.rlsFile('db/migrations', 'appointments'), null);
  assert.equal(port.scratchDb, false);
  writeFileSync(join(dir, 'db/migrations/002_rls.sql'), 'ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;\n');
  assert.equal(port.rlsFile('db/migrations', 'appointments'), 'db/migrations/002_rls.sql');
});

test('RF2 the row-security pattern takes the written forms and only that table', () => {
  const re = rlsPattern('appointments');
  assert.ok(re.test('alter table if exists only public.appointments enable row level security'));
  assert.ok(re.test('ALTER TABLE "appointments" ENABLE ROW LEVEL SECURITY'));
  assert.ok(re.test('ALTER TABLE app.appointments ENABLE ROW LEVEL SECURITY'));
  assert.ok(re.test('ALTER TABLE appointments OWNER TO x, ENABLE ROW LEVEL SECURITY'));
  assert.ok(!re.test('ALTER TABLE appointments_archive ENABLE ROW LEVEL SECURITY'));
  assert.ok(!re.test('ALTER TABLE appointments FORCE ROW LEVEL SECURITY'));
  assert.ok(!re.test('ALTER TABLE appointments OWNER TO x; ALTER TABLE other ENABLE ROW LEVEL SECURITY'));
});

test('RF3 the slot finders are unchanged by the move', (t) => {
  const dir = appointmentsFolder(t);
  assert.deepEqual(slotCandidates(dir, 'create_table_names', { migrations_dir: { value: 'db/migrations' } }), [
    { value: 'appointments', evidence: 'CREATE TABLE in db/migrations/001_appointments.sql' },
  ]);
  const cols = slotCandidates(dir, 'table_columns', { migrations_dir: { value: 'db/migrations' }, table: { value: 'appointments' } });
  assert.deepEqual(cols.map((c) => c.value), ['workspace_id', 'id', 'title']);
  for (const c of cols) assert.equal(c.evidence, 'column of appointments in db/migrations/001_appointments.sql');
});

test('RF4 scratchDbReady', () => {
  assert.equal(scratchDbReady({ platform: 'linux' }), false);
  assert.equal(scratchDbReady({ platform: 'darwin', sandboxBinary: '/sbx', exists: () => true }), true);
  assert.equal(scratchDbReady({ platform: 'darwin', sandboxBinary: '/sbx', exists: (p) => !p.endsWith('/postgres') }), false);
  assert.equal(scratchDbReady({ platform: 'darwin', sandboxBinary: null, exists: () => true }), false);
});

test('RF5 one pattern and one path, pinned to their twins', async () => {
  const steps = await import('../dist/steps.mjs');
  assert.equal((await import('../src/step-slots.mjs')).TENANT_END.source, steps.TENANT_END.source);
  const rt = await import('../dist/runtime.mjs');
  assert.equal(rt.SCRATCH_PG_BIN, SCRATCH_PG_BIN);
});

test('RF6 readHostFacts states scratchDb apart from tools', (t) => {
  const dir = tempDir(t);
  const on = readHostFacts(dir, { scratch: () => true });
  assert.equal(on.scratchDb, true);
  assert.deepEqual(on.tools, ['shell_run']);
  assert.equal(readHostFacts(dir).scratchDb, false);
});
