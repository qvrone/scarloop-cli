// The ONE definition of "the project" for every tool that touches the computer: the git toplevel of the opened folder,
// or the opened folder itself outside git; the home folder, and any folder that contains it, is never a project.
// Scarloop's own control folders are the only paths denied inside it: <project>/.scarloop and ~/.scarloop (and SCARLOOP_HOME
// when set elsewhere). A folder named .scarloop deeper in the tree is ordinary project files. Used by: the sandbox
// request (runtime/coding-tools.ts runnerRequest), the file tools' path check (insideProject), listing and search, the
// change reports, and the checkpoint store (src/checkpoints.mjs). Nothing else may decide this;
// test/project-root-shared.test.mjs fails if a second copy appears.
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

/** macOS (APFS) and Windows are case-insensitive by default, so `.SCARLOOP` IS `.scarloop` there: compare control paths folded to lower case. */
const FOLD = process.platform === 'darwin' || process.platform === 'win32';
const fold = (p) => (FOLD ? p.toLowerCase() : p);

/** The real path with its true letter case (realpath(3) on macOS), or null when the path does not exist. */
export function realOrNull(p) {
  try { return realpathSync.native(p); } catch { return null; }
}

/** Found by walking up to the nearest folder holding a `.git` (a folder, or the FILE of a worktree). */
export function projectTop(root) {
  const real = realOrNull(root);
  if (real === null) return root;
  const home = realOrNull(homedir()) ?? homedir();
  for (let dir = real; ; dir = dirname(dir)) {
    if (dir === home || home.startsWith(dir + sep) || dir === dirname(dir)) return real;
    if (existsSync(join(dir, '.git'))) return dir;
  }
}

/** The control folders for a project whose top is already known. */
export function controlRootsAt(top) {
  const out = [join(top, '.scarloop'), join(homedir(), '.scarloop')];
  const h = process.env.SCARLOOP_HOME;
  if (h && isAbsolute(h)) out.push(resolve(h));
  return [...new Set(out)];
}
export const controlRoots = (root) => controlRootsAt(projectTop(root));

/** Is `abs` one of the control folders, or inside one? Case-folded on macOS. */
export const isControlAt = (roots, abs) => {
  const a = fold(abs);
  return roots.some((c) => { const f = fold(c); return a === f || a.startsWith(f + sep); });
};
export const isControlPath = (root, abs) => isControlAt(controlRoots(root), abs);

/** Is `abs` the project top or inside it (both already real paths)? */
export const insideTop = (top, abs) => abs === top || abs.startsWith(top + sep) || fold(abs) === fold(top) || fold(abs).startsWith(fold(top) + sep);
