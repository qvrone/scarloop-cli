// One editor per folder; a second ask for the same folder gets the same editor. The login link (?scarloop_key=) goes
// back only to the one who asked: it is never printed, logged or listed.
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { findCodeServer, startCodeWorkspace } from './code-workspace.mjs';

export const EDITOR_NOT_INSTALLED = 'Run `scarloop code` once to install the editor.';

export class CodeEditorError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The folder's real path, if it is an existing folder inside `homeDir` (not home itself). Throws CodeEditorError 400. */
export function editorFolder(folder, homeDir) {
  if (typeof folder !== 'string' || !isAbsolute(folder)) throw new CodeEditorError(400, 'body must be {folder} with an absolute path');
  let real;
  try { real = realpathSync(folder); } catch { throw new CodeEditorError(400, 'that folder does not exist'); }
  if (!statSync(real).isDirectory()) throw new CodeEditorError(400, 'that is a file, not a folder');
  let home = homeDir;
  try { home = realpathSync(homeDir); } catch { /* compare as given */ }
  const inside = relative(home, real);
  if (inside === '' || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
    throw new CodeEditorError(400, 'the folder must be inside your home folder');
  }
  return real;
}

// deps: { scarloopHome, homeDir, env, now, find (findCodeServer), start (startCodeWorkspace), spawn (passed to start) }
export function codeEditors({ scarloopHome, homeDir = homedir(), env = process.env, now = Date.now, find = findCodeServer, start = startCodeWorkspace, spawn }) {
  /** real folder → Promise of { folder, port, startedAt, url, stop } (a promise, so two asks at once start one editor). */
  const editors = new Map();

  function launch(folder) {
    const bin = find(scarloopHome, env);
    if (!bin) throw new CodeEditorError(412, EDITOR_NOT_INSTALLED);
    // Each folder gets its own run folder: startCodeWorkspace removes its socket before it starts.
    const runDir = join(scarloopHome, 'code', 'run', createHash('sha256').update(folder).digest('hex').slice(0, 16));
    const opening = start({ folder, scarloopHome, bin, runDir, ...(spawn ? { spawn } : {}) }).then((w) => {
      const editor = { folder, port: w.port, startedAt: now(), url: w.url, stop: w.stop };
      // The editor closed on its own: forget it (and close its gate), so the next ask starts a fresh one.
      w.done?.then(() => { if (editors.get(folder) === opening) { editors.delete(folder); w.stop().catch(() => {}); } });
      return editor;
    });
    editors.set(folder, opening);
    opening.catch(() => { if (editors.get(folder) === opening) editors.delete(folder); });
    return opening;
  }

  return {
    /** Start or reuse the editor for `folder`: { folder, url }. */
    async open(folder) {
      const real = editorFolder(folder, homeDir);
      const editor = await (editors.get(real) ?? launch(real));
      return { folder: editor.folder, url: editor.url };
    },
    /** The running editors, without their login links. */
    async list() {
      const all = await Promise.allSettled([...editors.values()]);
      return all.filter((r) => r.status === 'fulfilled').map(({ value: { folder, port, startedAt } }) => ({ folder, port, startedAt }));
    },
    /** Stop the editor for `folder`; false when none runs for it. */
    async stop(folder) {
      if (typeof folder !== 'string') throw new CodeEditorError(400, 'body must be {folder}');
      let key = folder;
      if (!editors.has(key)) { try { key = realpathSync(folder); } catch { return false; } }
      const opening = editors.get(key);
      if (!opening) return false;
      editors.delete(key);
      const editor = await opening.catch(() => null);
      if (editor) await editor.stop();
      return true;
    },
    /** Every editor stops (the harness is stopping). */
    async stopAll() {
      const all = [...editors.values()];
      editors.clear();
      await Promise.allSettled(all.map((opening) => opening.then((editor) => editor.stop())));
    },
  };
}
