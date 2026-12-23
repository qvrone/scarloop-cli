// Assigned work needs a real home directory: the harness started by `scarloop start` has no deps.homeDir, and assigned work
// then did join(undefined, ...) and never started a job. The harness must pass the OS home directory instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { world } from './job-helpers.mjs';

function capturing() {
  const seen = [];
  const createAssignedWork = (o) => { seen.push(o); return { tick: async () => undefined, busy: () => false, stop: async () => undefined }; };
  return { seen, createAssignedWork };
}

test('AH-1 a harness booted without deps.homeDir gives assigned work the real home directory, not undefined', async () => {
  const cap = capturing();
  const w = await world({ deps: { homeDir: undefined, createAssignedWork: cap.createAssignedWork } });
  try {
    assert.equal(cap.seen.length, 1);
    assert.equal(cap.seen[0].homeDir, homedir());
    assert.equal(typeof cap.seen[0].homeDir, 'string');
  } finally { await w.stop(); }
});

test('AH-2 a harness booted with deps.homeDir keeps it for assigned work', async () => {
  const cap = capturing();
  const w = await world({ deps: { createAssignedWork: cap.createAssignedWork } });
  try {
    assert.equal(cap.seen[0].homeDir, w.userHome);
  } finally { await w.stop(); }
});
