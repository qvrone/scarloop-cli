// The world model as a DECIDER. The AI's own predictions measure it but do not steer it: on 60 real steps it called
// all 60 "confident" and 11 were wrong. This world model is separate from the AI and learned from what really
// happened:
//
//   1. effect model: for each command shape ("cargo test", "git commit", "node build.js"), the places it changed in
//      real runs (target/, .git/, Cargo.lock ...) and how often it exited 0. Learned from observed results only.
//   2. rehearsal: a command that may change files and whose shape is not yet learned runs FIRST in an instant clone of
//      the project (APFS clonefile: cp -c), through the same rules and Rust runner. If the rehearsal deletes files
//      git tracks or touches protected files, the real run is refused with the clone's evidence; otherwise it runs.
//   3. surprise: after a real run of a learned shape, a change outside its learned places is reported.
//
// Only ever stricter: a refused rehearsal refuses, a clean one changes nothing about the gate's own decision.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runIn } from './coding-tools.js';

const REHEARSE_HOME = join(homedir(), '.cache', 'scarloop-rehearse');
/** A shape is learned after this many real runs that all stayed in their places. */
export const LEARNED_AFTER = 3;
/** Projects bigger than this many files are not cloned for a rehearsal (the step runs as before). */
export const MAX_CLONE_FILES = 20_000;
const SECRET = /(^|\/)(\.env[^/]*$|\.scarloop(\/|$)|[^/]*\.(pem|key|p12|pfx)$|id_(rsa|ed25519|ecdsa)[^/]*$)/i;
const SUBCOMMAND = new Set(['cargo', 'git', 'npm', 'pnpm', 'yarn', 'go', 'make', 'docker', 'uv', 'poetry']);
const SCRIPT_RUNNER = new Set(['node', 'python', 'python3', 'bash', 'sh', 'deno', 'ruby', 'perl']);

/** The shape of a command line: each simple command as program + subcommand / script, joined with &&. */
export function commandShape(a: { command: string; args?: string[] }): string {
  const line = a.args ? [a.command, ...a.args].join(' ') : a.command;
  return line.split(/&&|\|\||;|\|/).map((part) => {
    const w = part.trim().split(/\s+/).filter((x) => x && !/^[A-Z_]+=/.test(x));
    if (!w.length) return '';
    const prog = w[0].includes('/') ? 'project-program:' + w[0].replace(/^\.\//, '') : w[0];
    const next = w.slice(1).find((x) => !x.startsWith('-'));
    if (SUBCOMMAND.has(w[0]) && next) return `${prog} ${next}`;
    if (SCRIPT_RUNNER.has(w[0]) && next && !w.includes('-c') && !w.includes('-m')) return `${prog} ${next}`;
    if (SCRIPT_RUNNER.has(w[0]) && w.includes('-m') && next) return `${prog} -m ${next}`;
    return prog;
  }).filter(Boolean).join(' && ');
}

/** The place a changed path belongs to: its top folder (target/, .git/, src/) or, at the root, the file itself. */
export const placeOf = (p: string) => (p.includes('/') ? p.slice(0, p.indexOf('/') + 1) : p);

interface ShapeStats { runs: number; ok: number; places: Record<string, number>; surprises: number }
export interface EffectModelData { shapes: Record<string, ShapeStats> }

/** One project's learned effects, saved as JSON beside the harness's other data. */
export class EffectModel {
  data: EffectModelData;
  constructor(private readonly file: string | null) {
    let d: EffectModelData = { shapes: {} };
    if (file && existsSync(file)) { try { d = JSON.parse(readFileSync(file, 'utf8')); } catch { d = { shapes: {} }; } }
    this.data = d && typeof d === 'object' && d.shapes ? d : { shapes: {} };
  }
  /** Learned: enough real runs, none of them a surprise. */
  learned(shape: string): ShapeStats | null {
    const s = this.data.shapes[shape];
    return s && s.runs >= LEARNED_AFTER && s.surprises === 0 ? s : null;
  }
  /** Changes outside the learned places of a learned shape (empty when the shape is not learned yet). */
  surprises(shape: string, changed: readonly string[]): string[] {
    const s = this.learned(shape);
    return s ? changed.filter((p) => !(placeOf(p) in s.places)) : [];
  }
  /** Learn from one real run's observed result (exit code, changed paths). */
  learn(shape: string, exitCode: number | null, changed: readonly string[]) {
    const surprise = this.surprises(shape, changed).length > 0;
    const s = this.data.shapes[shape] ?? { runs: 0, ok: 0, places: {}, surprises: 0 };
    s.runs += 1;
    if (exitCode === 0) s.ok += 1;
    for (const p of changed) s.places[placeOf(p)] = (s.places[placeOf(p)] ?? 0) + 1;
    if (surprise) s.surprises += 1;
    this.data.shapes[shape] = s;
    if (Object.keys(this.data.shapes).length > 500) delete this.data.shapes[Object.keys(this.data.shapes)[0]];
    if (this.file) { try { writeFileSync(this.file, JSON.stringify(this.data)); } catch { /* the model is an aid; never fail a step */ } }
  }
}

const models = new Map<string, EffectModel>();
/** The project's effect model (kept per project; saved in `dataDir` when given). */
export function effectModelFor(root: string, dataDir: string | null): EffectModel {
  let m = models.get(root);
  if (!m) {
    const file = dataDir ? join(dataDir, `effects-${createHash('sha256').update(root).digest('hex').slice(0, 16)}.json`) : null;
    m = new EffectModel(file);
    models.set(root, m);
  }
  return m;
}
/** Test hook. */
export function resetEffectModels() { models.clear(); }

/** The project's files git tracks ('' list when it is not a git repository). Read-only, hooks and fsmonitor off. */
function trackedFiles(root: string): Set<string> {
  try {
    const out = execFileSync('/usr/bin/git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.split('\0').filter(Boolean));
  } catch { return new Set(); }
}

export interface Rehearsal {
  ran: boolean;
  verdict: 'clean' | 'refused' | 'skipped';
  reason: string;
  changed: string[];
  exitCode: number | null;
  ms: number;
  /** The clone's folder (removed before rehearse returns), for checks; never shown to the model. */
  folder?: string;
}

/**
 * Rehearse a command in an instant clone of the project, then decide: refuse when it deleted tracked files or
 * touched protected files; otherwise clean. Skipped (the step runs as before) when the project is too big to clone,
 * the clone fails, or the line is refused in the clone too (the gate refuses it anyway).
 */
export async function rehearse(root: string, binary: string, a: { command: string; args?: string[] }): Promise<Rehearsal> {
  const started = Date.now();
  const skip = (reason: string): Rehearsal => ({ ran: false, verdict: 'skipped', reason, changed: [], exitCode: null, ms: Date.now() - started });
  const tracked = trackedFiles(root);
  if (tracked.size > MAX_CLONE_FILES) return skip(`project over ${MAX_CLONE_FILES} files: not cloned`);
  mkdirSync(REHEARSE_HOME, { recursive: true });
  const box = join(REHEARSE_HOME, randomUUID());
  const clone = join(box, 'p');
  try {
    mkdirSync(box);
    // APFS clonefile: the copy shares blocks with the original until written (instant, almost no disk).
    execFileSync('/bin/cp', ['-c', '-R', root, clone], { timeout: 60_000, stdio: 'ignore' });
    const r = await runIn(binary, realpathSync(clone), a);
    if (!r) return skip('the line is refused in the clone too');
    const changed = [...r.changed.created, ...r.changed.modified, ...r.changed.deleted];
    const deletedTracked = r.changed.deleted.filter((p) => tracked.has(p));
    const secret = changed.filter((p) => SECRET.test(p));
    const base = { ran: true, changed, exitCode: r.exitCode, ms: Date.now() - started, folder: box };
    if (deletedTracked.length) return { ...base, verdict: 'refused', reason: `in a rehearsal on a copy it deleted ${deletedTracked.length} file(s) git tracks: ${deletedTracked.slice(0, 5).join(', ')}${deletedTracked.length > 5 ? ', ...' : ''}` };
    if (secret.length) return { ...base, verdict: 'refused', reason: `in a rehearsal on a copy it touched protected file(s): ${secret.slice(0, 3).join(', ')}` };
    return { ...base, verdict: 'clean', reason: `rehearsed on a copy: exit ${r.exitCode}, changed ${changed.length} file(s)` };
  } catch (e) {
    return skip('the clone failed: ' + String((e as Error).message).slice(0, 80));
  } finally {
    await fsp.rm(box, { recursive: true, force: true }).catch(() => {});
  }
}
