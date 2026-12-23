import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { findScarloopInstalls, doctorReport } from '../src/doctor.mjs';
import { isExecutable } from '../src/deps.mjs';

function fakeInstall(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'scarloop');
  writeFileSync(file, '#!/bin/sh\necho fake\n');
  chmodSync(file, 0o755);
  return dir;
}
const fsOps = { realpath: realpathSync, isExecutable };

test('doctor lists two separately installed scarloop executables and warns', () => {
  const root = mkdtempSync(join(tmpdir(), 'scarloop-doctor-'));
  try {
    const a = fakeInstall(root, 'a');
    const b = fakeInstall(root, 'b');
    const report = doctorReport(findScarloopInstalls([a, b].join(delimiter), fsOps));
    assert.equal(report.ok, false);
    assert.deepEqual(report.installs, [join(a, 'scarloop'), join(b, 'scarloop')]);
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0], /2 scarloop installs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('doctor counts one install reached through two PATH entries (same real file) once', () => {
  const root = mkdtempSync(join(tmpdir(), 'scarloop-doctor-'));
  try {
    const a = fakeInstall(root, 'a');
    const link = join(root, 'link');
    mkdirSync(link);
    symlinkSync(join(a, 'scarloop'), join(link, 'scarloop'));
    const report = doctorReport(findScarloopInstalls([a, link].join(delimiter), fsOps));
    assert.equal(report.ok, true);
    assert.equal(report.installs.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
