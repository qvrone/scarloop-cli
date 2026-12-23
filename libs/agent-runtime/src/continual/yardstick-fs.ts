/**
 * The yardstick, disjoint from every learner-writable root on the real filesystem.
 *
 * `checkLearnerPlan` proves the constants are disjoint as strings. That is not enough on disk: a root can hold a
 * symlink to the held-out set, a yardstick directory can itself be a symlink into a root, and on a case-insensitive
 * filesystem `EVALS/` is `evals/`. Owner, 2026-10-21: before any plan runs, canonicalise every path (realpath,
 * symlinks resolved, case-folded where the filesystem is case-insensitive) and refuse the plan if any yardstick path
 * is equal to, under, or reachable by symlink from any learner-writable root.
 *
 * Attempt 5: this is a pre-flight that explains refusals, no longer the boundary. The learner runs in
 * `learner-sandbox.ts`, where no host path is mounted, so a path this walk misses is still not writable.
 */

import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  RUNTIME_FILE_ROOTS, YARDSTICK_PATHS, checkLearnerPlan, pathsOverlap, type LearnerViolation,
} from './learner-boundary.js';

export interface DisjointOptions {
  roots?: Readonly<Record<string, readonly string[]>>;
  yardstick?: readonly string[];
  caseInsensitive?: boolean;
  maxEntries?: number;
}

// 10_000 was sized for lane P's tree (evals/ ~4.4k files); the integration line's evals/ holds ~25k (every lane's
// evidence), so the real plan stopped fail-closed on the limit. Still a hard, fail-closed bound.
export const MAX_WALK_ENTRIES = 100_000;
export const MAX_WALK_DEPTH = 32;

const WILDCARD = /[*?[\]{}]/;

/** True when the filesystem holding `dir` treats case-swapped names as the same file. Unknown is true (fail closed). */
export function isCaseInsensitive(dir: string): boolean {
  const real = realpathSync(dir);
  const name = basename(real);
  const swapped = name.replace(/[a-z]/gi, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
  if (swapped === name) return true;
  try {
    const a = statSync(real);
    const b = statSync(join(dirname(real), swapped));
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/** Absolute path with every existing prefix resolved through symlinks; the missing tail is appended as written. */
function resolveExisting(absolute: string): string {
  const tail: string[] = [];
  let head = absolute;
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return absolute;
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** Repo-relative canonical form, or undefined when it resolves outside the repo. */
function toRepo(repoReal: string, absolute: string, fold: boolean): string | undefined {
  const rel = relative(repoReal, resolveExisting(absolute));
  if (rel === '' ) return '';
  if (rel.startsWith('..') || isAbsolute(rel)) return undefined;
  const posix = rel.split(sep).join('/');
  return fold ? posix.toLowerCase() : posix;
}

/** Canonical repo-relative pattern: the literal prefix goes through realpath, the wildcard tail is kept. */
function canonicalPattern(repoReal: string, pattern: string, fold: boolean): string | undefined {
  const parts = pattern.split('/');
  const firstWild = parts.findIndex((part) => WILDCARD.test(part));
  const literal = firstWild < 0 ? parts : parts.slice(0, firstWild);
  const rest = firstWild < 0 ? [] : parts.slice(firstWild);
  const head = toRepo(repoReal, join(repoReal, ...literal), fold);
  if (head === undefined) return undefined;
  const tail = fold ? rest.map((part) => part.toLowerCase()) : rest;
  return [head, ...tail].filter(Boolean).join('/');
}

/**
 * Visit every symlink under `start`, following directory-link targets (inside or outside the repo) so a link
 * through another directory is seen. Canonical directories are visited once (cycles end). Limits fail closed.
 */
function walkLinks(start: string, maxEntries: number, fail: (why: string) => void, onLink: (link: string, target: string) => void): void {
  const visited = new Set<string>();
  let entries = 0;
  let stopped = false;
  const walk = (dir: string, depth: number): void => {
    if (stopped) return;
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return; // missing: nothing to walk
    }
    if (visited.has(real)) return;
    visited.add(real);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') fail('yardstick-fs:unreadable');
      return;
    }
    for (const name of names) {
      entries += 1;
      if (entries > maxEntries) { stopped = true; return fail('yardstick-fs:walk-limit'); }
      const full = join(dir, name);
      const stat = lstatSync(full);
      let next: string | undefined;
      if (stat.isSymbolicLink()) {
        let target: string;
        try {
          target = realpathSync(full);
        } catch {
          target = resolve(dirname(full), readlinkSync(full));
        }
        onLink(full, target);
        try {
          if (statSync(target).isDirectory()) next = target;
        } catch { /* dangling: already judged by its text */ }
      } else if (stat.isDirectory()) {
        next = full;
      }
      if (next === undefined) continue;
      if (depth + 1 > MAX_WALK_DEPTH) { stopped = true; return fail('yardstick-fs:walk-limit'); }
      walk(next, depth + 1);
      if (stopped) return;
    }
  };
  walk(start, 0);
}

const subtree = (path: string): string => (path ? `${path}/**` : '**');

export function checkYardstickDisjoint(repoRoot: string, options: DisjointOptions = {}): LearnerViolation[] {
  const roots = options.roots ?? RUNTIME_FILE_ROOTS;
  const yardstick = options.yardstick ?? YARDSTICK_PATHS;
  const maxEntries = options.maxEntries ?? MAX_WALK_ENTRIES;
  const repoReal = realpathSync(repoRoot);
  const fold = options.caseInsensitive ?? isCaseInsensitive(repoReal);
  const out: LearnerViolation[] = [];
  const violation = (target: string, protectedBy: string): void => { out.push({ changeId: '*', kind: 'yardstick', target, protectedBy }); };

  const yard: { path: string; canonical: string }[] = [];
  for (const path of yardstick) {
    const canonical = canonicalPattern(repoReal, path, fold);
    if (canonical === undefined) violation(path, 'yardstick-fs:escape');
    else yard.push({ path, canonical });
  }
  const hits = (pattern: string): string[] => yard.filter((entry) => pathsOverlap(pattern, entry.canonical)).map((entry) => entry.path);

  for (const [principal, list] of Object.entries(roots)) {
    for (const root of list) {
      const literal = root.replace(/\/\*\*$/, '');
      // A root outside the repo cannot name a repo yardstick path; its symlinks are still walked below.
      const canonical = canonicalPattern(repoReal, literal, fold);
      if (canonical !== undefined) for (const path of hits(subtree(canonical))) violation(`${principal}:${root}`, `yardstick-fs:nested:${path}`);

      walkLinks(join(repoReal, literal), maxEntries, (why) => violation(`${principal}:${root}`, why), (full, target) => {
        const canonicalTarget = toRepo(repoReal, target, fold);
        if (canonicalTarget === undefined) return; // outside the repo: its contents are still walked
        const found = new Set([...hits(canonicalTarget || '**'), ...hits(subtree(canonicalTarget))]);
        for (const path of found) violation(`${principal}:${relative(repoReal, full)}->${canonicalTarget}`, `yardstick-fs:symlink:${path}`);
      });
    }
  }

  // The other direction: a link inside the protected tree (a glob's concrete match, a file under `policy/**`) that
  // resolves into a learner-writable root makes that root part of the yardstick.
  const rootCanon = Object.entries(roots).flatMap(([principal, list]) => list.map((root) => ({
    principal, root, canonical: canonicalPattern(repoReal, root.replace(/\/\*\*$/, ''), fold),
  })));
  for (const entry of yard) {
    const prefix = entry.path.split('/');
    const firstWild = prefix.findIndex((part) => WILDCARD.test(part));
    const literal = (firstWild < 0 ? prefix : prefix.slice(0, firstWild)).join('/');
    walkLinks(join(repoReal, literal), maxEntries, (why) => violation(`yardstick:${entry.path}`, why), (full, target) => {
      const canonicalTarget = toRepo(repoReal, target, fold);
      if (canonicalTarget === undefined) return;
      for (const root of rootCanon) {
        if (root.canonical === undefined) continue;
        if (pathsOverlap(subtree(canonicalTarget), subtree(root.canonical))) {
          violation(`${root.principal}:${relative(repoReal, full)}->${canonicalTarget}`, `yardstick-fs:into-root:${entry.path}`);
        }
      }
    });
  }
  return out;
}

/**
 * The pre-flight: the plan check and the on-disk disjointness check, both green. It explains refusals; it is not the
 * boundary (attempt 5). Runners call `runLearnerStep` (`learner-sandbox.ts`), which calls this and then runs the
 * learner in the sandbox, where the yardstick is not mounted.
 */
export function assertPlanRunnable(plan: unknown, repoRoot: string, options?: DisjointOptions): { ok: boolean; violations: LearnerViolation[] } {
  const violations = [...checkLearnerPlan(plan).violations, ...checkYardstickDisjoint(repoRoot, options)];
  return { ok: violations.length === 0, violations };
}
