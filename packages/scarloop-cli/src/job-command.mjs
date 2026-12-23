// `scarloop job ...`: approve a job once, list it and its runs, stop it, let it run again, verify a run. create asks for
// a code typed at a TERMINAL (C1): the card is printed from the canonical form through safeText, and the code is the
// first 8 hex of the envelope's hash. `job stop` makes the STOP file ITSELF (L3, a plain file under your own home)
// before it asks the harness, so it works with the harness down or hung. The harness trusts nothing from here: it
// lints the envelope again and compares the hash (jobs.mjs create).
import { createHash, createPublicKey } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { canonical } from './audit.mjs';
import { createIo } from './job-files.mjs';
import { lintSpec } from './job-lint.mjs';
import { verifyJobRun } from './job-verify.mjs';
import { safeText } from './safe-text.mjs';
import { formatIn, intervalText, parseInterval, parseWhen, utcOf } from './schedules.mjs';
import { loadIdentity } from './local-identity.mjs';

const USAGE = [
  'usage:',
  '  scarloop job create <envelope.json>   approve one job once: shows what it may read, write and use; you type the code it prints',
  '  scarloop job list                     the jobs, their runs and what needs your attention',
  '  scarloop job stop <id> | --all        stop a job (or every job) now; it works with Scarloop not running',
  '  scarloop job start <id> | --all       let a stopped job run again',
  '  scarloop job verify <id> <slot>       re-check one run against the signed chain (slot: the number `job list` shows)',
].join('\n');
const sha = (d) => createHash('sha256').update(d).digest('hex');
const slotName = (slotAt) => String(slotAt).padStart(15, '0');

/** ctx: {socket, harnessRequest, exit: EXIT, harnessPaths, projectDirOf}. Returns {code, stdout, stderr}. */
export async function jobCommand(args, deps, ctx) {
  const { socket, harnessRequest, exit } = ctx;
  const fail = (code, text) => ({ code, stdout: '', stderr: 'scarloop: ' + text + '\n' });
  const usage = (text) => fail(exit.USAGE, text ? text + '\n' + USAGE : USAGE);
  const notRunning = () => fail(exit.NOT_RUNNING, 'Scarloop is not running on this computer: scarloop start --background');
  const jobsDir = join(deps.scarloopHome, 'data', 'jobs');
  const idsOnDisk = () => { try { return readdirSync(jobsDir).filter((n) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(n) && existsSync(join(jobsDir, n, 'spec.json'))); } catch { return []; } };
  const resolveId = (given) => {
    const hits = typeof given === 'string' && /^[0-9a-f-]{4,36}$/.test(given) ? idsOnDisk().filter((x) => x.startsWith(given)) : [];
    if (hits.length === 0) return { error: 'no job ' + safeText(given ?? '').slice(0, 40) + ' (scarloop job list shows them)' };
    if (hits.length > 1) return { error: safeText(given) + ' matches ' + hits.length + ' jobs; give more characters' };
    return { id: hits[0] };
  };
  const [sub, ...rest] = args;

  if (sub === 'list' && rest.length === 0) {
    const r = await harnessRequest(socket, 'GET', '/v1/jobs', undefined, 10_000);
    if (r.status === 0) return notRunning();
    if (r.status !== 200) return fail(exit.RUN_NOT_VERIFIED, 'the jobs could not be listed (' + r.status + '): ' + safeText(r.body?.error));
    const out = [];
    const jobs = r.body.jobs ?? [];
    if (!jobs.length) out.push('no jobs: scarloop job create <envelope.json> approves one');
    for (const j of jobs) {
      out.push(safeText('job ' + j.id.slice(0, 8) + '  ' + j.name + '  ' + j.state + (j.stopped ? ' (STOPPED)' : '') + (j.nextLocal ? '  next ' + j.nextLocal + ' (' + j.nextUtc + ')' : '')));
      for (const run of j.runs ?? []) out.push(safeText('  run ' + run.slotAt + '  ' + run.slotLocal + '  ' + (run.outcome ?? run.state) + (run.reason ? ' (' + run.reason + ')' : '') + '  turns ' + run.turns));
    }
    if ((r.body.health ?? []).length) { out.push('', 'needs your attention:'); for (const h of r.body.health) out.push('  ' + safeText(h)); }
    return { code: exit.OK, stdout: out.join('\n') + '\n', stderr: '' };
  }

  if (sub === 'stop') {
    const all = rest.length === 1 && rest[0] === '--all';
    if (!all && rest.length !== 1) return usage('job stop takes a job id, or --all');
    let ids;
    if (all) ids = idsOnDisk();
    else { const r = resolveId(rest[0]); if (r.error) return fail(exit.USAGE, r.error); ids = [r.id]; }
    // The STOP files are made HERE, first: a plain file under your own home, so the stop is real with the harness down or hung.
    const io = createIo();
    const body = Buffer.from(JSON.stringify({ at: deps.now(), by: 'job stop (cli)' }) + '\n');
    if (all) await io.createOnce('file.stop', join(jobsDir, 'STOP-ALL'), body, {});
    for (const id of ids) await io.createOnce('file.stop', join(jobsDir, id, 'STOP'), body, { job: id });
    const r = await harnessRequest(socket, 'POST', '/v1/jobs/stop', all ? { all: true } : { id: ids[0] }, 60_000);
    if (r.status === 0) return { code: exit.OK, stdout: 'the STOP file is made (' + (all ? 'every job' : 'job ' + ids[0].slice(0, 8)) + '); Scarloop is not running, and it will not run ' + (all ? 'any job' : 'this job') + ' when it starts. scarloop job start lets it run again\n', stderr: '' };
    if (r.status !== 200) return fail(exit.RUN_NOT_VERIFIED, 'the STOP file is made, but the harness answered ' + r.status + ': ' + safeText(r.body?.error));
    const runs = (r.body.runs ?? []).map((x) => '  run ' + x.slotAt + ' of job ' + String(x.job).slice(0, 8) + ': ' + safeText(x.state));
    return { code: exit.OK, stdout: 'stopped ' + (all ? 'every job' : 'job ' + ids[0].slice(0, 8)) + '\n' + runs.join('\n') + (runs.length ? '\n' : '') + (r.body.note ? safeText(r.body.note) + '\n' : ''), stderr: '' };
  }

  if (sub === 'start') {
    const all = rest.length === 1 && rest[0] === '--all';
    if (!all && rest.length !== 1) return usage('job start takes a job id, or --all');
    let id = null;
    if (!all) { const r = resolveId(rest[0]); if (r.error) return fail(exit.USAGE, r.error); id = r.id; }
    const r = await harnessRequest(socket, 'POST', '/v1/jobs/start', all ? { all: true } : { id }, 60_000);
    if (r.status === 0) return notRunning();
    if (r.status !== 200) return fail(r.status === 409 ? exit.BUSY : exit.RUN_NOT_VERIFIED, 'the job was not started (' + r.status + '): ' + safeText(r.body?.error));
    return { code: exit.OK, stdout: (all ? 'STOP-ALL removed: jobs with their own STOP file stay stopped' : 'job ' + id.slice(0, 8) + ' may run again') + '\n', stderr: '' };
  }

  if (sub === 'verify') {
    if (rest.length !== 2 || !/^\d{1,15}$/.test(rest[1])) return usage('job verify takes a job id and a slot number');
    const r = resolveId(rest[0]);
    if (r.error) return fail(exit.USAGE, r.error);
    const runDir = join(jobsDir, r.id, 'runs', slotName(Number(rest[1])));
    if (!existsSync(runDir)) return fail(exit.USAGE, 'job ' + r.id.slice(0, 8) + ' has no run at slot ' + rest[1] + ' (scarloop job list shows them)');
    let publicKey;
    try { publicKey = createPublicKey((await loadIdentity(deps)).privateKey); } catch (error) { return fail(exit.NOT_SIGNED_IN, 'the device key could not be read: ' + safeText(error?.message ?? error)); }
    const v = verifyJobRun({ runDir, auditFile: ctx.harnessPaths(deps.scarloopHome).audit, publicKey });
    if (v.ok) return { code: exit.OK, stdout: 'verified: run ' + rest[1] + ' of job ' + r.id.slice(0, 8) + ' matches the signed chain (' + v.chainLines + ' lines checked, ' + v.steps + ' steps)\n', stderr: '' };
    return { code: exit.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: NOT verified: run ' + rest[1] + ' of job ' + r.id.slice(0, 8) + '\n' + v.failures.map((f) => '  ' + safeText(f.check) + ': ' + safeText(f.detail)).join('\n') + '\n' };
  }

  if (sub === 'create') {
    if (rest.length !== 1) return usage('job create takes one envelope file');
    // C1: the code is typed by a person at a terminal; with none (a pipe, a script) nothing is created.
    if (!deps.terminal) return fail(exit.USAGE, 'job create needs a terminal: you type the code that approves the envelope (nothing was posted, nothing was created)');
    let spec;
    try { spec = JSON.parse(readFileSync(rest[0], 'utf8')); } catch (error) { return fail(exit.USAGE, 'the envelope file could not be read as JSON: ' + safeText(error?.message ?? error).slice(0, 200)); }
    const runtime = await import('../dist/runtime.mjs');
    const lint = lintSpec(spec, { projectDirOf: (p) => ctx.projectDirOf(p, deps.homeDir, deps.scarloopHome), insideProject: runtime.insideProject });
    if (!lint.ok) {
      const lines = lint.errors.slice(0, 12).map((e) => '  - ' + safeText(e.message) + (e.value !== undefined ? '   [shown with hidden characters as escapes: ' + safeText(e.value) + ']' : ''));
      return fail(exit.USAGE, 'the envelope is refused (nothing was created):\n' + lines.join('\n'));
    }
    const hash = sha(canonical(spec));
    const code = hash.slice(0, 8);
    const out = deps.terminal.output;
    const say = (text) => out.write(text + '\n');
    const s = spec.schedule;
    let when;
    if (s.kind === 'once') { const w = parseWhen(s.when, { localZone: s.zone }); when = 'once at ' + formatIn(w.atMs, s.zone) + ' (' + utcOf(w.atMs, s.zone) + ')'; } else when = intervalText(parseInterval(s.every)) + ' (' + s.zone + '; the first run one interval after you approve)';
    const c = spec.caps;
    say('Approve this job. Scarloop will run it on its own, with nobody asking you again, inside exactly this envelope:');
    say('  name:      ' + safeText(spec.name));
    say('  task:      ' + safeText(spec.task));
    say('  schedule:  ' + safeText(when));
    say('  project:   ' + JSON.stringify(safeText(spec.project)));
    say('  reads:     ' + (spec.inputs.length ? spec.inputs.map((i) => JSON.stringify(safeText(i.path))).join(', ') : '(no files)'));
    say('  writes in: ' + spec.writeScope.map((p) => JSON.stringify(safeText(p))).join(', '));
    say('  overwrite: ' + (spec.overwrite ? 'yes: a step may replace a file that exists' : 'no: a step may only create a file that does not exist yet'));
    say('  limits:    at most ' + c.maxSteps + ' steps; ' + c.maxFileChars + ' characters in one file; ' + c.maxBytes + ' bytes in all; ' + c.maxTurns + ' model turns per run, ' + c.maxTurnsPerDay + ' per day; ' + Math.round(c.maxWallMs / 1000) + ' seconds of running time');
    say('  model:     your Claude over ACP; Scarloop\'s own model is never used');
    say('  privacy:   the text of these inputs is sent to Anthropic through your Claude account');
    say('  code:      ' + code);
    const typed = await new Promise((resolve) => {
      const rl = createInterface({ input: deps.terminal.input, output: out });
      rl.question('Type the code to approve it (anything else cancels): ', (a) => { resolve(String(a).trim()); rl.close(); });
      rl.once('close', () => resolve(null));
    });
    if (typed !== code) return fail(exit.USAGE, 'not approved: the code did not match, so nothing was created');
    const r = await harnessRequest(socket, 'POST', '/v1/jobs', { spec, approvedHash: hash }, 60_000);
    if (r.status === 0) return notRunning();
    if (r.status !== 200) return fail(r.status === 409 || r.status === 400 || r.status === 412 ? exit.USAGE : exit.RUN_NOT_VERIFIED, 'the job was not created (' + r.status + '): ' + safeText(r.body?.error).slice(0, 400));
    const j = r.body.job;
    return { code: exit.OK, stdout: 'job ' + j.id + ' created: ' + safeText(j.name) + '\n  it runs on its schedule while Scarloop is running (scarloop start --background); an offline or sleeping computer runs nothing\n  scarloop job list shows it; scarloop job stop ' + j.id.slice(0, 8) + ' stops it\n', stderr: '' };
  }
  return usage(sub ? 'unknown job command ' + safeText(sub).slice(0, 40) : null);
}
