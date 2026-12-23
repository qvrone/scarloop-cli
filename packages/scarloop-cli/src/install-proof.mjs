import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The checks that decide whether a live install proof counts (guarantee 4.1) and whether the homepage SDK row may
// leave "Coming" (guarantee 4.2). See evals/lanes/H/3a6779383d/BAR.md.

export const PROOF_VERSION = 1;
export const MAX_PROOF_BYTES = 65536;
export const SDK_ROW_WHAT = 'The installable SDK and desktop app';

const HASHED = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const READ_BACK = ['CONFIRMED', 'REFUSED', 'BLOCKED', 'UNKNOWN'];
const INSTALL_METHODS = ['npm', 'native'];

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

// The raw machine id never leaves this function's caller: only the hash is printed or stored.
export function machineFingerprint(platform, machineId) {
  if (typeof machineId !== 'string' || machineId.trim() === '') throw new Error('empty machine id');
  return 'sha256:' + sha256Hex('scarloop-machine-v1\0' + platform + '\0' + machineId.trim());
}

export function accountHash(id) {
  if (typeof id !== 'string' || id === '') throw new Error('empty account id');
  return 'sha256:' + sha256Hex('scarloop-account-v1\0' + id);
}

// deps: { platform, readFile(path), exec(file, args) -> stdout string }
export function readMachineId(deps) {
  if (deps.platform === 'linux') {
    const id = deps.readFile('/etc/machine-id').trim();
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('unreadable /etc/machine-id');
    return id;
  }
  if (deps.platform === 'darwin') {
    const out = deps.exec('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const m = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(out);
    if (!m) throw new Error('IOPlatformUUID not found');
    return m[1];
  }
  throw new Error('unsupported platform: ' + deps.platform);
}

function policyErrors(policy) {
  const errors = [];
  const machines = policy?.ownerMachines;
  const accounts = policy?.ownerAccounts;
  if (!Array.isArray(machines) || machines.length < 1 || !Array.isArray(accounts) || accounts.length < 1) {
    errors.push("owner list empty: cannot tell the owner's machine apart");
    return errors;
  }
  if (![...machines, ...accounts].every((h) => typeof h === 'string' && HASHED.test(h))) {
    errors.push('owner list has a malformed entry');
  }
  return errors;
}

// Returns {ok, errors}. Every rule must hold; each failure is its own message.
// opts.baseDir: folder holding the recording file, checked by hash when given.
export function validateInstallProof(record, policy, opts = {}) {
  const errors = policyErrors(policy);
  const r = record ?? {};
  if (r.version !== PROOF_VERSION) errors.push('version must be ' + PROOF_VERSION);
  if (typeof r.recordedAt !== 'string' || !ISO_UTC.test(r.recordedAt) || Number.isNaN(Date.parse(r.recordedAt))) {
    errors.push('recordedAt must be an ISO 8601 UTC instant ending in Z');
  }

  const fp = r.machine?.fingerprint;
  if (typeof fp !== 'string' || !HASHED.test(fp)) errors.push('machine.fingerprint malformed');
  else if (Array.isArray(policy?.ownerMachines) && policy.ownerMachines.includes(fp)) errors.push("machine is the owner's");

  const signIn = r.signIn ?? {};
  if (signIn.ok !== true) errors.push('signIn.ok must be true');
  if (typeof signIn.accountIdHash !== 'string' || !HASHED.test(signIn.accountIdHash)) errors.push('signIn.accountIdHash malformed');
  else if (Array.isArray(policy?.ownerAccounts) && policy.ownerAccounts.includes(signIn.accountIdHash)) errors.push("account is the owner's");
  if (typeof signIn.workspaceIdHash !== 'string' || !HASHED.test(signIn.workspaceIdHash)) errors.push('signIn.workspaceIdHash malformed');

  if (r.participant?.isOwner !== false) errors.push('participant.isOwner must be false');

  const install = r.install ?? {};
  if (install.exitCode !== 0) errors.push('install.exitCode must be 0');
  if (!INSTALL_METHODS.includes(install.method)) errors.push('install.method must be npm or native');
  if (typeof install.cliVersion !== 'string' || !SEMVER.test(install.cliVersion)) errors.push('install.cliVersion malformed');

  const run = r.run ?? {};
  const rb = run.readBack ?? {};
  if (typeof run.runId !== 'string' || run.runId === '') errors.push('run.runId missing');
  if (typeof run.ruleId !== 'string' || run.ruleId === '') errors.push('run.ruleId missing');
  if (!Number.isInteger(run.ruleVersion) || run.ruleVersion < 1) errors.push('run.ruleVersion must be a positive integer');
  if (!READ_BACK.includes(rb.status)) errors.push('run.readBack.status unknown');
  else if (rb.status !== 'CONFIRMED') errors.push('run.readBack.status is ' + rb.status + ', not CONFIRMED');
  if (typeof rb.expectedDigest !== 'string' || !HASHED.test(rb.expectedDigest)
    || typeof rb.observedDigest !== 'string' || !HASHED.test(rb.observedDigest)) {
    errors.push('run.readBack digests malformed');
  } else if (rb.expectedDigest !== rb.observedDigest) {
    errors.push('run.readBack observed digest differs from expected');
  }

  const rec = r.recording ?? {};
  if (typeof rec.sha256 !== 'string' || !HEX64.test(rec.sha256)) errors.push('recording.sha256 malformed');
  if (typeof rec.file !== 'string' || rec.file === '' || rec.file.includes('/') || rec.file.includes('\\') || rec.file.includes('..')) {
    errors.push('recording.file must be a plain file name');
  } else if (opts.baseDir !== undefined) {
    const path = join(opts.baseDir, rec.file);
    if (!existsSync(path)) errors.push('recording file not found: ' + rec.file);
    else if (createHash('sha256').update(readFileSync(path)).digest('hex') !== rec.sha256) {
      errors.push('recording hash differs from the record');
    }
  }
  return { ok: errors.length === 0, errors };
}

// Reads the status of the one SDK row in the homepage ledger source. Throws if
// the row is absent or appears more than once: a missing row is never "Coming".
export function ledgerSdkStatus(source) {
  const rowRe = /\{\s*what:\s*"((?:[^"\\]|\\.)*)"[^}]*?status:\s*"([^"]*)"\s*\}/g;
  const hits = [...source.matchAll(rowRe)].filter((m) => m[1] === SDK_ROW_WHAT);
  if (hits.length !== 1) throw new Error('SDK row found ' + hits.length + ' times in the ledger, expected 1');
  return hits[0][2];
}

// proofs: [{name, record, baseDir?}] or [{name, error}] for an unreadable file.
export function checkFlip({ ledgerSource, proofs, policy }) {
  const status = ledgerSdkStatus(ledgerSource);
  const results = proofs.map((p) => (p.error
    ? { name: p.name, ok: false, errors: [p.error] }
    : { name: p.name, ...validateInstallProof(p.record, policy, { baseDir: p.baseDir }) }));
  const valid = results.filter((x) => x.ok).length;
  if (status === 'Coming') return { ok: true, status, valid, results };
  if (valid >= 1) return { ok: true, status, valid, results };
  return { ok: false, status, valid, results, reason: "SDK row is '" + status + "' with no valid install proof" };
}

// Loads proofs from a folder: every *.json, size-capped; the recording sits beside it.
export function loadProofs(dir, fsOps) {
  if (!fsOps.exists(dir)) return [];
  return fsOps.list(dir).filter((n) => n.endsWith('.json')).sort().map((name) => {
    const path = join(dir, name);
    if (fsOps.size(path) > MAX_PROOF_BYTES) return { name, error: 'proof larger than ' + MAX_PROOF_BYTES + ' bytes' };
    try {
      return { name, record: JSON.parse(fsOps.read(path)), baseDir: dir };
    } catch {
      return { name, error: 'proof is not valid JSON' };
    }
  });
}
