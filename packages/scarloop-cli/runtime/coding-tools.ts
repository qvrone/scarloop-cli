// Coding tools for the local harness (2026-11-11): read, list, search, write and edit files, and run commands, all
// inside ONE project folder (the folder `scarloop` was started in). Every call goes through the same ToolGateway and
// ZEN tables as the notes; every write and edit is read back (sha256) before it counts.
//
// Boundaries, decided here in code, never by the model:
//   - paths: relative to the opened folder; the PROJECT is the git toplevel of it (src/project-root.mjs, shared with the shell's sandbox); after resolving symlinks they must stay inside the project. Secrets and the repo's own
//     machinery are refused: .git/, .env*, *.pem, *.key, id_rsa*, Scarloop's own control folder (<project>/.scarloop, ~/.scarloop). Listing and search never follow a symlink.
//   - commands: the same secrets are denied to the command by the runner itself on macOS (read and write; .git/ is
//     read-only); on Linux the runner cannot deny inside an allowed folder, so a run that changed one is a failure.
//   - commands: an argv, or a command line split into its simple commands (&& ||; | newline), each one
//     classified by the server's own command classifier (libs/agent-runtime/src/tools/sandbox-command-policy.ts) plus a
//     short CLI-side list of harmless commands (whoami, date, uname …). `safe` runs. File changers (rm, mv, cp, mkdir,
//     touch …) and redirects run only when every path they name stays inside the project. `network` and `unclassified`
//     are refused, and so is any shell syntax the parser does not model ($, backticks, subshells): in full auto nobody
//     is asked, so what cannot be judged does not run. A line runs as /bin/bash -c on a script rebuilt from what was
//     judged (every word quoted), so bash cannot read it differently.
//   - a command runs ONLY through the Rust sandbox runner (crates/scarloop-sandbox, rule RS5-SANDBOX-ROUTE-1): OS
//     isolation (sandbox-exec on macOS, Landlock+seccomp on Linux), no network, writes only inside the project, a 60 s
//     limit and a minimal environment (no model keys). No runner, no command: there is no other way to execute one.
import { createHash, randomBytes } from 'node:crypto';
import { promises as fsp, chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, existsSync, rmSync, statSync, lstatSync, writeFileSync, createReadStream, openSync, readSync, closeSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { classifySandboxCommand, classifySandboxCommandShape, type SandboxCommandClassification } from '../../../libs/agent-runtime/src/tools/sandbox-command-policy.js';
import { runSandboxed, SANDBOX_FLAG } from '../../../libs/agent-runtime/src/guard/sandbox-runner.js';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import { findCredential, redactCredentialText } from '../../../libs/agent-runtime/src/computer-use/redact.js';
// The ONE definition of the project and of Scarloop's control folders, shared with the sandbox request, the checkpoint store and the file tools.
import { projectTop, controlRoots, controlRootsAt, isControlAt, isControlPath, insideTop, realOrNull } from '../src/project-root.mjs';
export { projectTop, controlRoots, isControlPath };

export const CODE_FILES_TABLE = 'local_files';
export const MAX_FILE_BYTES = 512 * 1024;
/**
 * A file over MAX_FILE_BYTES can still be read by line range and changed by file.edit, up to this size.
 */
export const MAX_EDIT_BYTES = 8 * 1024 * 1024;
export const MAX_READ_CHARS = 60_000;
export const MAX_OUTPUT_CHARS = 20_000;
export const COMMAND_TIMEOUT_MS = 60_000;
const MAX_LIST = 300;
/**
 * How much of a result the model sees whole, 2026-11-11 tinykv run: past the agent's default of 4,000 characters a
 * result becomes a short preview readable only with read_spill, and read_spill is offered only when fewer than 8
 * tools are shown. A coding run shows exactly 8, so a 10 KB src/lib.rs was never readable: the model read it 28 times
 * in a row. The tool's own caps (MAX_READ_CHARS, MAX_OUTPUT_CHARS) plus the JSON around them.
 */
const READ_RESULT_BUDGET = MAX_READ_CHARS + 4_000;
const OUTPUT_RESULT_BUDGET = MAX_OUTPUT_CHARS + 4_000;
/**
 * Past OUTPUT_RESULT_BUDGET the agent shows the model only the start of a result, so the coverage line, the stop and
 * the continue call were lost. A file.search / file.list page is sized so the WHOLE result as the agent wraps it (`{
 * ok: true, outcome: 'success', value }`) stays at or under this many characters (a 1,000-character margin).
 */
export const PAGE_CHARS = OUTPUT_RESULT_BUDGET - 1_000;
/** The length of a result as the agent hands it on (agent.ts -> spillIfLarge). */
const wrappedChars = (value: unknown): number => JSON.stringify({ ok: true, outcome: 'success', value }).length;
/**
 * Fit a page: start with `n` items; while the built result is over PAGE_CHARS, drop items from the end (at least the
 * characters it is over by) and build again. Always keeps at least one item, so a chain of continuations progresses
 * (even when the fixed part alone, coverage line, stop and continue call, is already over PAGE_CHARS: LP-37). Each
 * turn drops at least one item, so it takes at most n - 1 turns; past the starting n + 1 turns (only a regression,
 * e.g. the outer `n > 1` lost) it fails safe with FIT_PAGE_BOUND instead of looping forever (LP-38).
 */
export function fitPage<T>(n: number, build: (n: number) => T, itemChars: (i: number) => number): T {
  const maxTurns = n + 1;
  let turns = 0;
  let r = build(n);
  for (let size = wrappedChars(r); size > PAGE_CHARS && n > 1; size = wrappedChars(r)) {
    if (++turns > maxTurns) throw new Error('FIT_PAGE_BOUND: the page could not be fitted');
    let over = size - PAGE_CHARS;
    while (over > 0 && n > 1) { n--; over -= itemChars(n) + 1; }
    r = build(n);
  }
  return r;
}
const MAX_HITS = 100;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.venv', '__pycache__']);
// `.scarloop` is NOT here: it is Scarloop's own control folder only at the top of the project and in the home folder
// (controlRoots below); a folder of that name deeper in the tree (a tracked test fixture) is ordinary project files.
const SECRET = /(^|\/)(\.git(\/|$)|\.env[^/]*$|[^/]*\.(pem|key|p12|pfx)$|id_(rsa|ed25519|ecdsa)[^/]*$)/i;

/** Commands that change files: allowed only when every path they name stays inside the project. */
const IN_PROJECT_CHANGERS = new Set(['rm', 'rmdir', 'mv', 'cp', 'mkdir', 'touch', 'ln', 'unlink', 'chmod', 'truncate', 'tee']);

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };
const args = (shape: Record<string, z.ZodType>) => z.object({ ...shape, ...SCOPED }).strict() as unknown as ToolDefinition['argsSchema'];
/**
 * The same object schema, plus a boundary check at PARSE time: a call the code would refuse is invalid arguments, so
 * the gate records it as DENIED before any intent is written (refusing later, in the handler, would leave an
 * "outcome unknown" line for a step that never ran). The handlers keep their own checks as well.
 */
const bounded = (shape: Record<string, z.ZodType>, check: (a: any) => string | null) =>
  (z.object({ ...shape, ...SCOPED }).strict().superRefine((a, ctx) => {
    let why: string | null = null;
    try { why = check(a); } catch (e) { why = (e as Error).message; }
    if (why) ctx.addIssue({ code: 'custom', message: why });
  }) as unknown as ToolDefinition['argsSchema']);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const relPath = z.string().min(1).max(400);
/**
 * A continuation's `after`: it is a path the walk printed, which can be longer than a path a model types (a review
 * ran a printed continue with an `after` of 910 characters and its own schema refused it).
 */
const afterPath = z.string().min(1).max(4096);
/**
 * The agent's prediction of a step, stated before it runs (src/world.mjs compares it with what was observed after).
 * Optional, so a call without one still runs; it is part of the arguments, so the signed action digest carries it.
 * confidence 0-1: below 0.6 it is recorded but never shown back to the agent (selective foresight).
 */
const expectation = (shape: Record<string, z.ZodType>) => z.object({ confidence: z.number().min(0).max(1), ...shape }).strict().optional()
  .describe('What you expect this step to do, stated before it runs: confidence 0-1 and the fields you can predict. Compared with what is observed after.');

export class ProjectBoundaryError extends Error {
  constructor(readonly code: 'NO_PROJECT' | 'OUTSIDE_PROJECT' | 'PROTECTED_PATH' | 'TOO_LARGE' | 'NOT_FOUND' | 'NOT_UNIQUE' | 'COMMAND_REFUSED' | 'NOT_READ' | 'CHANGED_SINCE_READ', message: string) {
    super(`${code}: ${message}`);
    this.name = 'ProjectBoundaryError';
  }
  /** What the runner observed, kept on a PROTECTED_PATH error so a failed command still records its changes and time. */
  ran?: { filesChanged: { created: string[]; modified: string[]; deleted: string[]; truncated: boolean }; durationMs: number | null };
}

/** The project root for the current run (set by the harness per run), or null when no project is open. */
export type RootSource = () => string | null;

function rootOf(getRoot: RootSource): string {
  const root = getRoot();
  if (!root) throw new ProjectBoundaryError('NO_PROJECT', 'no project folder is open: start scarloop inside the folder to work in');
  return realpathSync.native(root);
}

/**
 * Resolve `p` inside the PROJECT: the git toplevel of the opened folder `root` (src/project-root.mjs, the same
 * function the sandbox request uses), or the opened folder itself outside git. Relative paths start at `root`; the
 * returned `rel` is relative to `root` too (so it may begin with `../` for a file above the opened folder, still
 * inside the project). Refused: anything whose REAL path (symlinks resolved, true letter case) is outside the
 * project, secrets and `.git`, and Scarloop's own control folders. A symlink that leaves the project is refused for
 * reads as well as writes: the shell's sandbox resolves a link and checks the real path, so the file tools follow the
 * same rule, and a link can never be used to reach what the shell cannot.
 */
export function insideProject(root: string, p: string): { abs: string; rel: string } {
  const base = realOrNull(root) ?? root;
  const top = projectTop(base);
  const abs = resolve(base, p);
  // Resolve the deepest existing ancestor, so a symlinked folder cannot point outside.
  let probe = abs;
  while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
  const real = existsSync(probe) ? (realOrNull(probe) ?? probe) : probe;
  const realAbs = join(real, relative(probe, abs));
  if (!insideTop(top, realAbs)) throw new ProjectBoundaryError('OUTSIDE_PROJECT', `${p} is outside the project folder`);
  const norm = relative(base, realAbs).split(sep).join('/');
  const fromTop = relative(top, realAbs).split(sep).join('/');
  if (fromTop !== '' && (SECRET.test(fromTop) || isControlAt(controlRootsAt(top), realAbs))) throw new ProjectBoundaryError('PROTECTED_PATH', `${norm} is protected (git internals, env files, keys, Scarloop's own folder)`);
  return { abs: realAbs, rel: norm || '.' };
}

/** Plain code-unit order of two names (never localeCompare: the order must be the same on every computer). */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * F1 (large projects): the order walkProject lists entries in, for two project-relative paths: segment by segment, each
 * segment in plain code-unit order, a trailing `/` ignored, a path that is a prefix of the other first (a folder right
 * before its contents). A test can sort any list with it and get exactly the walk's order.
 */
export function compareProjectPaths(a: string, b: string): number {
  const sa = a.replace(/\/+$/, '').split('/');
  const sb = b.replace(/\/+$/, '').split('/');
  const n = Math.min(sa.length, sb.length);
  for (let i = 0; i < n; i++) {
    const c = byCodeUnit(sa[i], sb[i]);
    if (c !== 0) return c;
  }
  return sa.length === sb.length ? 0 : sa.length < sb.length ? -1 : 1;
}

export interface ProjectWalk {
  /** Project-relative paths in walk order; folders end with `/`. */
  entries: string[];
  /** Files left out as secrets or Scarloop's own control folders (a control folder counts as one; it is never entered). */
  protected: number;
  /**
   * Per protected entry, how many entries were listed before it (it sorts between entries[p-1] and entries[p]). A page
   * that ends at entries[j] counts exactly those with p <= j; the continuation after entries[j] counts the rest.
   */
  protectedAt: number[];
  /** False when the walk was stopped by the deadline or the entry limit. */
  complete: boolean;
  /** Why the walk stopped (absent when complete): the deadline, or WALK_MAX_ENTRIES (`maxEntries`). */
  limit?: 'time' | 'entries';
  /** Folders whose contents could not be listed (any readdir error but ENOENT): the count and the first 5, each ending `/`. */
  unreadableDirs: { count: number; first: string[] };
  /** Every such folder with its place: `at` = the index of its own entry (or of the last entry before it; -1: none). */
  unreadableAt: { at: number; path: string }[];
}

/**
 * The most entries one walk lists (measured: 110,110 entries took +37 MiB resident). At the limit the walk stops,
 * says so (`limit: 'entries'`), and a continuation after its last entry goes on.
 */
export const WALK_MAX_ENTRIES = 300_000;

type DirentList = import('node:fs').Dirent[];

/**
 * F1 (2026-12-01, measured on a 44,819-file checkout: the old walk stopped at 5,000 entries, last folder first, and
 * file.search answered "no hits" for a string that was there). ONE complete walk for file.search, file.list and the
 * RLM's folder text: no silent entry cap, pre-order, a folder's entries in plain code-unit order
 * (compareProjectPaths), a folder listed right before its contents. Never followed or listed: symlinks. Never
 * entered: SKIP_DIRS. Left out and counted as `protected` (count only, never the name): secrets (SECRET) and Scarloop's
 * control folders. `after`: only entries that sort strictly after it (a folder that sorts wholly before it is not
 * read). `deadline` (with `now`, default Date.now): the walk stops when now() >= deadline and says so (`complete`
 * false); checked only before an entry that sorts after `after`, and only once at least one entry is listed (always
 * progress). `maxEntries` (default WALK_MAX_ENTRIES): the walk stops once that many entries are listed (`limit:
 * 'entries'`). A folder whose contents cannot be listed (permission, a path over the OS limit, … every readdir error
 * but ENOENT, which means it was removed meanwhile) is recorded in `unreadableDirs`, never skipped without a word. It
 * is not recorded again when it is re-entered as `after` itself: the call that listed it already tried, and said so.
 * `readdir` (tests only): replaces fsp.readdir(dir, { withFileTypes: true }).
 */
export async function walkProject(root: string, start: string, opts: { after?: string; deadline?: number; now?: () => number;
  maxEntries?: number; readdir?: (dir: string) => Promise<DirentList> } = {}): Promise<ProjectWalk> {
  const control = controlRoots(root);
  const now = opts.now ?? Date.now;
  const read = opts.readdir ?? ((dir: string) => fsp.readdir(dir, { withFileTypes: true }));
  const max = Math.max(1, opts.maxEntries ?? WALK_MAX_ENTRIES);
  const after = opts.after === undefined ? undefined : opts.after.replace(/\/+$/, '');
  const entries: string[] = [];
  const protectedAt: number[] = [];
  const unreadableAt: { at: number; path: string }[] = [];
  // An object, not a `let`: it is set inside `visit`, and TypeScript does not see assignments made in a closure.
  const state: { stopped: 'time' | 'entries' | null } = { stopped: null };
  /** Sorts strictly after `after`. */
  const later = (rel: string) => after === undefined || compareProjectPaths(rel, after) > 0;
  const visit = async (dir: string, dirRel: string): Promise<void> => {
    let list: DirentList;
    try { list = await read(dir); } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 'ENOENT' && after !== dirRel) unreadableAt.push({ at: entries.length - 1, path: (dirRel || '.') + '/' });
      return;
    }
    list.sort((a, b) => byCodeUnit(a.name, b.name));
    for (const e of list) {
      if (state.stopped) return;
      const full = join(dir, e.name);
      const rel = relative(root, full).split(sep).join('/');
      // Progress: the deadline and the entry limit are never checked before this call has listed one entry, so every
      // continuation moves forward and a chain of them always ends. That one clause is enough: entries come in walk
      // order and only what sorts after `after` is listed, so once one entry is listed every entry visited after it
      // sorts after `after` too; skipping what an earlier call covered never uses up the time.
      if (entries.length > 0 && entries.length >= max) { state.stopped = 'entries'; return; }
      if (opts.deadline !== undefined && entries.length > 0 && now() >= opts.deadline) { state.stopped = 'time'; return; }
      // A symlink is never followed or listed: it can point anywhere on the computer. No check is needed for it:
      // readdir describes the link itself, which is neither a folder nor a regular file, so it falls through to the
      // `continue` below (LP-7 proves a link to a folder and its contents never appear).
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (isControlAt(control, full)) { if (later(rel)) protectedAt.push(entries.length); continue; }
        if (later(rel)) entries.push(rel + '/');
        // A folder that sorts before `after` is entered only when `after` is inside it, or is the folder itself (a
        // continuation after "a/": the folder was listed, its contents were not).
        else if (after !== rel && !after!.startsWith(rel + '/')) continue;
        await visit(full, rel);
        continue;
      }
      if (!e.isFile() || !later(rel)) continue;
      if (SECRET.test(rel) || isControlAt(control, full)) { protectedAt.push(entries.length); continue; }
      entries.push(rel);
    }
  };
  await visit(start, relative(root, start).split(sep).join('/'));
  const stopped = state.stopped;
  return { entries, protected: protectedAt.length, protectedAt, complete: stopped === null, ...(stopped ? { limit: stopped } : {}),
    unreadableDirs: { count: unreadableAt.length, first: unreadableAt.slice(0, 5).map((u) => u.path) }, unreadableAt };
}

/** The part of a walk a page covers when it ends at entries[j] (j = Infinity: all of it): protected count, unreadable folders. */
function walkPart(w: ProjectWalk | null, j: number): { protected: number; dirs: string[] } {
  if (!w) return { protected: 0, dirs: [] };
  return { protected: w.protectedAt.filter((p) => p <= j).length, dirs: w.unreadableAt.filter((d) => d.at <= j).map((d) => d.path) };
}

/**
 * A hit-cap continuation names the file it stopped in (`after`, `afterLine`); that file is searched again only when the
 * walk of `scopeAbs` would list it: inside the scope, no symlink on the way, no skipped folder, a regular file, not
 * protected. (It still passes insideProject per file, like every other file searched.)
 */
function resumesIn(root: string, scopeAbs: string, after: string): boolean {
  const abs = resolve(root, after);
  if (!abs.startsWith(scopeAbs + sep)) return false;
  const segs = relative(scopeAbs, abs).split(sep);
  if (segs.some((s) => s === '..' || SKIP_DIRS.has(s))) return false;
  let p = scopeAbs;
  for (const s of segs) {
    p = join(p, s);
    try { if (lstatSync(p).isSymbolicLink()) return false; } catch { return false; }
  }
  try { if (!lstatSync(abs).isFile()) return false; } catch { return false; }
  return !SECRET.test(relative(root, abs).split(sep).join('/')) && !isControlAt(controlRoots(root), abs);
}

/** file.search's budgets for one call (the walk included): time, bytes read (sum of the sizes of the files read). */
export const SEARCH_TIME_MS = 20_000;
export const SEARCH_READ_BYTES = 268_435_456;
/** file.list's time limit for counting the whole scope. */
export const LIST_TIME_MS = 10_000;
/**
 * What the walk never searches, said with every file.search and file.list result. Built from SKIP_DIRS (in the set's
 * order), so the sentence can never drift from what the walk does.
 */
export const SEARCH_SCOPE = ((names: string[]) => `walk: ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are not searched`)(['symlinks', ...SKIP_DIRS]);

export interface SearchStop {
  /** `listing`: the walk's entry limit (WALK_MAX_ENTRIES). `hits`: 100 hits, or the page's PAGE_CHARS. */
  limit: 'hits' | 'time' | 'bytes' | 'listing';
  /** The last file fully searched (for a hit-cap stop: the file of the last hit); null when no file was reached. */
  after: string | null;
  afterLine?: number;
  continue: { tool: 'file.search'; args: { text: string; path?: string; after?: string; afterLine?: number } };
}
/** `utf16`: files starting with a UTF-16 byte-order mark (not searched). `folders`: folders that could not be listed. */
export interface SearchSkipped { tooLarge: number; binary: number; protected: number; unreadable: number; utf16?: number; folders?: number }

const scopeWords = (path: string | undefined, after: string | undefined) => (path ?? '.') + (after !== undefined ? ` after "${after}"` : '');
/** The first 5 names, then how many more. */
const namedFirst = (paths: string[], n: number) => `${paths.slice(0, 5).join(', ')}${n > 5 ? `, … and ${n - 5} more` : ''}`;
/** The clause for folders whose contents could not be listed (file.search, file.list, the RLM's folder text). */
const foldersClause = (n: number, first: string[]) => `; skipped ${n} folders that could not be read (${namedFirst(first, n)})`;

/** F1: the one line that says what a file.search call covered, and, when it stopped, where and how to continue. */
export function searchCoverage(r: { hits: number; complete: boolean; searched: number; files: number | null; skipped: SearchSkipped;
  tooLargePaths: string[]; utf16Paths?: string[]; folderPaths?: string[]; stopped?: SearchStop; path?: string; after?: string },
  budget: { ms: number; bytes: number; entries?: number } = { ms: SEARCH_TIME_MS, bytes: SEARCH_READ_BYTES }): string {
  const h = r.hits;
  const lead = (h === 0 ? 'no hits' : h === 1 ? '1 hit' : `${h} hits`) + (r.complete ? '' : ' in the part searched');
  const P = scopeWords(r.path, r.after);
  const sk = r.skipped;
  const utf16 = sk.utf16 ?? 0;
  const folders = sk.folders ?? 0;
  const skippedTotal = sk.tooLarge + sk.binary + sk.protected + sk.unreadable + utf16;
  let body: string;
  if (!r.stopped) body = `searched all ${r.files ?? r.searched + skippedTotal} files in ${P}`;
  else if (r.files !== null) body = `searched ${r.searched} of ${r.files} files in ${P}`;
  else body = `searched ${r.searched} files in ${P} (the listing stopped before every file was counted)`;
  let out = `${lead}: ${body}`;
  if (sk.tooLarge > 0) out += `; skipped ${sk.tooLarge} over 512 KiB (${namedFirst(r.tooLargePaths, sk.tooLarge)})`;
  if (sk.binary > 0) out += `; skipped ${sk.binary} binary`;
  if (sk.protected > 0) out += `; skipped ${sk.protected} protected`;
  if (sk.unreadable > 0) out += `; ${sk.unreadable} unreadable`;
  if (utf16 > 0) out += `; skipped ${utf16} UTF-16 (not searched: ${namedFirst(r.utf16Paths ?? [], utf16)})`;
  if (folders > 0) out += foldersClause(folders, r.folderPaths ?? []);
  if (r.stopped) {
    const s = r.stopped;
    const limit = s.limit === 'hits' ? (h >= MAX_HITS ? `hit limit (${MAX_HITS} hits)` : `hit limit (${MAX_HITS} hits or ${PAGE_CHARS} characters)`)
      : s.limit === 'time' ? `time limit (${budget.ms / 1000} s)`
      : s.limit === 'listing' ? `listing limit (${budget.entries ?? WALK_MAX_ENTRIES} entries)`
      : `read limit (${budget.bytes} bytes)`;
    const where = s.after === null ? 'before the first file' : `after "${s.after}"${s.afterLine !== undefined ? ` line ${s.afterLine}` : ''}`;
    const left = r.files === null ? 'more' : String(Math.max(0, r.files - r.searched - skippedTotal));
    out += `; STOPPED at the ${limit} ${where}: ${left} files not searched; continue with file.search ${JSON.stringify(s.continue.args)}`;
  }
  return out;
}

/** `entries`: the page (MAX_LIST entries or PAGE_CHARS characters). `listing`: the walk's entry limit (WALK_MAX_ENTRIES). */
export interface ListStop { limit: 'entries' | 'time' | 'listing'; after: string | null; continue: { tool: 'file.list'; args: { path?: string; after?: string } } }

/**
 * F1: the one line that says what a file.list call listed, and, when there is more, how to continue. Round 4: never
 * "listed all" when a folder could not be listed (named), and protected entries left out are counted.
 */
export function listCoverage(r: { listed: number; total: number | null; stopped?: ListStop; path?: string; after?: string;
  protected?: number; unreadableDirs?: { count: number; first: string[] } }, ms: number = LIST_TIME_MS, walkMax: number = WALK_MAX_ENTRIES): string {
  const P = scopeWords(r.path, r.after);
  const s = r.stopped;
  const dirs = r.unreadableDirs?.count ?? 0;
  const prot = r.protected ?? 0;
  const skips = (dirs > 0 ? foldersClause(dirs, r.unreadableDirs!.first) : '') + (prot > 0 ? `; ${prot} protected not listed` : '');
  if (!s) return (dirs > 0 ? `listed ${r.listed} entries in ${P}` : `listed all ${r.listed} entries in ${P}`) + skips;
  const where = s.after === null ? 'before the first entry' : `after "${s.after}"`;
  const next = `continue with file.list ${JSON.stringify(s.continue.args)}`;
  if (s.limit === 'entries') {
    // Fewer than MAX_LIST entries on an `entries` stop: the page was cut by its size in characters.
    const limit = r.listed >= MAX_LIST ? `${MAX_LIST}-entry limit` : `page limit (${MAX_LIST} entries or ${PAGE_CHARS} characters)`;
    return r.total !== null
      ? `listed ${r.listed} of ${r.total} entries in ${P}${skips}; STOPPED at the ${limit} ${where}; ${next}`
      : `listed ${r.listed} entries in ${P}${skips}; STOPPED at the ${limit} ${where}: more entries exist; ${next}`;
  }
  const limit = s.limit === 'listing' ? `listing limit (${walkMax} entries)` : `time limit (${ms / 1000} s) while listing,`;
  return `listed ${r.listed} entries in ${P}${skips}; STOPPED at the ${limit} ${where}: more entries exist; ${next}`;
}

/** The runner's changed-file lists, kept to paths inside the project (as the runner reported them). */
function projectChanges(root: string, f: { created: string[]; modified: string[]; deleted: string[]; truncated: boolean }) {
  // The project is the git toplevel (src/project-root.mjs), not only the opened folder: a file the command changed above it counts.
  const top = projectTop(root);
  const inside = (p: string) => { const a = resolve(root, p); return a !== top && insideTop(top, a); };
  return { created: f.created.filter(inside), modified: f.modified.filter(inside), deleted: f.deleted.filter(inside), truncated: f.truncated };
}

/** The RLM's limit on one tree's text (libs/agent-runtime/src/rlm RLM_LIMITS.contextBytes). */
export const RLM_CONTEXT_BYTES = 2 * 1024 * 1024;

/** How long a folder question's walk may take (the same limit as file.list's count). */
export const RLM_FOLDER_WALK_MS = 10_000;
/** Minor 11: how long a folder question may spend reading its files (after the walk). */
export const RLM_FOLDER_READ_MS = 20_000;
/**
 * The ONE binary rule of the RLM's folder read (git's rule): a file is binary when a NUL byte is in its first this-many
 * bytes; it is not read further. A NUL later in the file does not make it binary: it is read as text.
 */
const BINARY_PROBE_BYTES = 8 * 1024;

/** The extensions code.search's index parses (crates/scarloop-index/src/lib.rs), and the most bytes it parses of a file (MAX_PARSE_BYTES). */
export const INDEXED_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.mts', '.cts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go']);
export const INDEX_PARSE_BYTES = 1024 * 1024;

/**
 * The text RLM reads for a project path. Kept for callers that want only the text: projectSource below.
 */
export async function projectText(root: string, path: string): Promise<string> {
  return (await projectSource(root, path)).text;
}

/**
 * F2 (2026-12-01): the text RLM reads for a project path, and ONE line saying what of it was read (`coverage`).
 *   - `file#L<from>-<to>` (1-based, inclusive; an empty `to` = to the end): the file is STREAMED and reading stops once
 *     line `to` is passed, so a range works on a file of any size. Lines are numbered as file.read numbers them (split
 *     on `\n` only, `\r` kept). Over RLM_CONTEXT_BYTES: TOO_LARGE, with the next step.
 *   - a file: up to RLM_CONTEXT_BYTES (its size is checked before it is read); over it: TOO_LARGE, naming a line range.
 *   - a folder: its text files in walk order (walkProject: no symlinks, no build folders, no secrets), each after a
 *     "=== path ===" line, up to RLM_CONTEXT_BYTES; at the first file that does not fit the read STOPS (never skipping
 *     ahead to smaller ones), so the text is always a clean prefix of the folder; one trailer line says what was not read.
 * Read with the same boundary as file.read. A ProjectBoundaryError's message is meant for the model: it says why and
 * what to ask instead.
 */
export async function projectSource(root: string, path: string, opts: { now?: () => number; walkMaxEntries?: number } = {}): Promise<{ text: string; coverage: string }> {
  const LIMIT = RLM_CONTEXT_BYTES;
  const range = /^(.*)#L(\d+)-(\d*)$/.exec(path);
  if (range) {
    const { abs, rel } = insideProject(root, range[1]);
    if (!existsSync(abs)) throw new ProjectBoundaryError('NOT_FOUND', `${rel} does not exist`);
    if (!statSync(abs).isFile()) throw new ProjectBoundaryError('NOT_FOUND', `${rel} is not a file: a line range needs a file`);
    const from = Math.max(1, Number(range[2]));
    const want = range[3] === '' ? Infinity : Number(range[3]);
    const kept: string[] = [];
    let bytes = 0;
    let n = 0;
    let last = 0;
    let done = false;
    // Lines are numbered exactly as file.read numbers them (`body.split('\n')`): split on `\n` only, a `\r` kept as
    // text, a final line after the last `\n` (empty when the file ends with one). node:readline also broke at a lone
    // `\r` and dropped the `\r` of `\r\n`, so the two tools named different lines by the same number. The current
    // line: its text while it may still be kept (`cur`), and its size in bytes (`curBytes`). A line before `from` is
    // only counted; a line past the limit is only measured: neither is held in memory.
    let cur = '';
    let curBytes = 0;
    let curWhole = true;
    const add = (s: string) => {
      if (s === '' || n + 1 < from) return;
      const b = Buffer.byteLength(s);
      if (curWhole && bytes + curBytes + b <= LIMIT) cur += s;
      else { curWhole = false; cur = ''; }
      curBytes += b;
    };
    const endLine = () => {
      n++;
      if (n > want) done = true;
      else if (n >= from) {
        bytes += curBytes + (n > from ? 1 : 0);
        last = n;
        // Past the limit the lines are only counted (the message says how big the range is), never kept.
        if (curWhole && bytes <= LIMIT) kept.push(cur);
        if (n === want) done = true;
      }
      cur = '';
      curBytes = 0;
      curWhole = true;
    };
    const stream = createReadStream(abs, { highWaterMark: 64 * 1024 });
    // A UTF-8 character split across two chunks stays whole: the decoder holds its first bytes until the rest arrive.
    const decoder = new StringDecoder('utf8');
    try {
      for await (const chunk of stream) {
        const s = decoder.write(chunk as Buffer);
        let start = 0;
        for (let nl = s.indexOf('\n'); nl !== -1 && !done; nl = s.indexOf('\n', start)) {
          add(s.slice(start, nl));
          endLine();
          start = nl + 1;
        }
        // Reading stops once line `to` is passed.
        if (done) break;
        add(s.slice(start));
      }
      if (!done) { add(decoder.end()); endLine(); }
    } finally {
      stream.destroy();
    }
    if (last === 0) throw new ProjectBoundaryError('NOT_FOUND', `${rel} has no lines ${from}-${want === Infinity ? n : Math.min(n, want)}`);
    if (bytes > LIMIT) {
      throw new ProjectBoundaryError('TOO_LARGE', `${rel} lines ${from}-${last} are ${bytes} bytes, over the RLM's 2 MiB limit (${LIMIT} bytes): ask about a smaller line range (fromLine, toLine)`);
    }
    return { text: kept.join('\n'), coverage: `read lines ${from}-${last} of ${rel} (${bytes} bytes)` };
  }
  const { abs, rel } = insideProject(root, path);
  if (!existsSync(abs)) throw new ProjectBoundaryError('NOT_FOUND', `${rel} does not exist`);
  const st = statSync(abs);
  if (st.isFile()) {
    // Minor 4: the call is built with JSON.stringify, so a path holding a `"` still gives valid JSON.
    // Minor 5: `decoded` = the size of the text as the RLM measures it (each byte that is not UTF-8 becomes 3).
    const tooLarge = (size: number, decoded?: number) => new ProjectBoundaryError('TOO_LARGE', `${rel} is ${size} bytes`
      + `${decoded !== undefined ? ` (${decoded} bytes as text)` : ''}, over the RLM's 2 MiB limit (${LIMIT} bytes): `
      + `ask about a line range: file.read ${JSON.stringify({ path: rel, fromLine: 1, toLine: 20000, question: '…' })}`);
    if (st.size > LIMIT) throw tooLarge(st.size);
    const body = await fsp.readFile(abs);
    // The file may have grown since the size check.
    if (body.length > LIMIT) throw tooLarge(body.length);
    const text = body.toString('utf8');
    const decoded = Buffer.byteLength(text);
    if (decoded > LIMIT) throw tooLarge(body.length, decoded);
    return { text, coverage: `read all of ${rel} (${body.length} bytes)` };
  }
  const now = opts.now ?? Date.now;
  const walkMax = opts.walkMaxEntries ?? WALK_MAX_ENTRIES;
  const walk = await walkProject(root, abs, { deadline: now() + RLM_FOLDER_WALK_MS, now, maxEntries: walkMax });
  const files = walk.entries.filter((f) => !f.endsWith('/'));
  /** Per file looked at, in walk order: read (with its part), or why not. */
  type Seen = { i: number; kind: 'read'; part: string; bytes: number } | { i: number; kind: 'big' | 'binary' | 'protected' | 'unreadable'; path: string };
  const seen: Seen[] = [];
  let bytes = 0;
  /** Index of the first file not read because of the size limit; files.length = none. */
  let stop = files.length;
  /** Minor 11: index of the first file not read because of the time limit (RLM_FOLDER_READ_MS); files.length = none. */
  let timeStop = files.length;
  const readDeadline = now() + RLM_FOLDER_READ_MS;
  for (let i = 0; i < files.length; i++) {
    // Checked only once a file was looked at, so every question makes progress.
    if (i > 0 && now() >= readDeadline) { timeStop = i; break; }
    const f = files[i];
    let full: string;
    try { full = insideProject(root, f).abs; } catch { seen.push({ i, kind: 'protected', path: f }); continue; }
    let body: Buffer;
    try {
      if (statSync(full).size > MAX_FILE_BYTES) { seen.push({ i, kind: 'big', path: f }); continue; }
      // Minor 11: the first 8 KiB first. The one binary rule (git's): a NUL byte in the first 8 KiB = a binary file,
      // never read further. There is no second check after the read: a NUL later in the file is read as text (RLL-20).
      const fh = await fsp.open(full, 'r');
      let head: Buffer;
      try {
        const probe = Buffer.alloc(BINARY_PROBE_BYTES);
        const { bytesRead } = await fh.read(probe, 0, BINARY_PROBE_BYTES, 0);
        head = probe.subarray(0, bytesRead);
      } finally { await fh.close(); }
      if (head.includes(0)) { seen.push({ i, kind: 'binary', path: f }); continue; }
      // The size is checked BEFORE the read (a big file is never read into memory for nothing). A file that grew
      // between the check and the read is still bounded by the 2 MiB total below.
      body = await fsp.readFile(full);
    } catch { seen.push({ i, kind: 'unreadable', path: f }); continue; }
    const part = `=== ${f} ===\n${body.toString('utf8')}\n`;
    const b = Buffer.byteLength(part);
    if (bytes + b > LIMIT) { stop = i; break; }
    seen.push({ i, kind: 'read', part, bytes: b });
    bytes += b;
  }
  const count = (k: Seen['kind']) => seen.filter((s) => s.kind === k).length;
  /** Where the read ended early: the 2 MiB limit (also after the trailer moved the stop back), else the time limit. */
  const ended = (): { at: number; why: '2 MiB' | 'time' } | null =>
    stop < timeStop ? { at: stop, why: '2 MiB' } : timeStop < files.length ? { at: timeStop, why: 'time' } : null;
  const trailerOf = (): string => {
    const e = ended();
    const U = e ? files.length - e.at : 0;
    const K = count('big');
    const B = count('binary');
    const clauses = [
      ...(e && U > 0 ? [`${U} files from "${files[e.at]}" on (${e.why === '2 MiB' ? 'the 2 MiB limit' : 'the time limit'})`] : []),
      ...(K > 0 ? [`${K} over 512 KiB`] : []),
      ...(B > 0 ? [`${B} binary`] : []),
    ];
    return clauses.length ? `=== not read: ${clauses.join('; ')} ===\n` : '';
  };
  // The trailer counts inside the limit: drop read files from the end (the text stays a clean prefix) until it fits.
  let trailer = trailerOf();
  while (bytes + Buffer.byteLength(trailer) > LIMIT && seen.some((s) => s.kind === 'read')) {
    let s: Seen | undefined;
    do { s = seen.pop(); } while (s && s.kind !== 'read');
    if (!s) break;
    bytes -= (s as { bytes: number }).bytes;
    stop = s.i;
    trailer = trailerOf();
  }
  const parts = seen.filter((s): s is Extract<Seen, { kind: 'read' }> => s.kind === 'read').map((s) => s.part);
  const bigPaths = seen.filter((s) => s.kind === 'big').map((s) => (s as { path: string }).path);
  const named = (paths: string[]) => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? `, … and ${paths.length - 5} more` : ''}`;
  const timeClause = (at: number) => `STOPPED at the time limit (${RLM_FOLDER_READ_MS / 1000} s) before "${files[at]}": ${files.length - at} files not read; ask about a sub-folder`;
  const K = count('big');
  const B = count('binary');
  const Q = walk.protected + count('protected');
  const X = count('unreadable');
  const D = walk.unreadableDirs.count;
  const lastListed = walk.entries.length ? `after "${walk.entries[walk.entries.length - 1]}"` : 'before the first entry';
  /** The coverage's clause for a listing stopped at its entry limit. */
  const listingClause = `; STOPPED at the listing limit (${walkMax} entries) ${lastListed}: ask about a sub-folder`;
  if (parts.length === 0) {
    const e = ended();
    if (e && e.why === 'time') throw new ProjectBoundaryError('NOT_FOUND', `${rel}: no text file read; ${timeClause(e.at)}`);
    // Minor 3: a folder of only big files has text: each of them can be asked about by line range.
    if (bigPaths.length > 0) {
      throw new ProjectBoundaryError('NOT_FOUND', `${rel} has no text file under 512 KiB: ${bigPaths.length} over 512 KiB (${named(bigPaths)}); `
        + `ask about each by line range: file.read ${JSON.stringify({ path: bigPaths[0], fromLine: 1, toLine: 20000, question: '…' })}`);
    }
    // "has no text files" only when the folder was looked at whole and nothing was skipped. A folder that could not be
    // listed, a listing that stopped, or files left out say so, with the coverage's clauses.
    let why = '';
    if (B > 0) why += `; skipped ${B} binary`;
    if (Q > 0) why += `; skipped ${Q} protected`;
    if (X > 0) why += `; ${X} unreadable`;
    if (D > 0) why += foldersClause(D, walk.unreadableDirs.first);
    if (walk.limit === 'entries') why += listingClause;
    // The walk's own time stop has no clause in the coverage (its lead says the listing stopped); here it is the reason.
    else if (walk.limit === 'time') why += `; STOPPED at the listing time limit (${RLM_FOLDER_WALK_MS / 1000} s) ${lastListed}: ask about a sub-folder`;
    if (why) throw new ProjectBoundaryError('NOT_FOUND', `${rel}: no text file read${why}`);
    throw new ProjectBoundaryError('NOT_FOUND', `${rel} has no text files`);
  }
  const text = parts.join('') + trailer;
  const total = Buffer.byteLength(text);
  const M = files.length;
  const end = ended();
  const U = end && end.why === '2 MiB' ? M - end.at : 0;
  const T = end && end.why === 'time' ? end.at : -1;
  if (parts.length === M && walk.complete && Q === 0 && D === 0) return { text, coverage: `read all ${M} files in ${rel} (${total} bytes)` };
  let coverage = `read ${parts.length} of ${M} files in ${rel}${walk.complete ? '' : ' (the listing stopped before every file was counted)'} (${total} bytes)`;
  if (K > 0) coverage += `; skipped ${K} over 512 KiB (${named(bigPaths)})`;
  if (B > 0) coverage += `; skipped ${B} binary`;
  if (Q > 0) coverage += `; skipped ${Q} protected`;
  if (X > 0) coverage += `; ${X} unreadable`;
  if (D > 0) coverage += foldersClause(D, walk.unreadableDirs.first);
  if (walk.limit === 'entries') coverage += listingClause;
  if (U > 0) coverage += `; STOPPED at the 2 MiB limit before "${files[stop]}": ${U} files not read; ask about a sub-folder or a line range`;
  if (T >= 0) coverage += `; ${timeClause(T)}`;
  return { text, coverage };
}

/** The RLM over a project path, when the run has one (rlm-local.ts); null = file.read questions are refused. */
export type RlmSource = () => ((path: string, question: string, context: any, signal: AbortSignal) => Promise<{ answer: string; coverage: string; spend: { tokens: number }; allowance: { tokens: number }; treeId: string }>) | null;

/**
 * The checkpointed write (src/checkpoints.mjs, passed in by the harness): the file's bytes before and after are kept
 * in the project's shadow history outside the project, then the file is replaced atomically. Returns the digests of
 * the read-back. Absent (no history configured), the plain atomic write below runs.
 */
export type CheckpointWriter = (root: string, rel: string, content: string | Buffer, meta: { run: string | null; tool: string }) =>
  { seq: number | null; expectedDigest: string; readbackDigest: string | null; match: boolean };
export type CheckpointWriterSource = () => CheckpointWriter | null;

/** One write's checkpoint: the writer, the project root, the file's path in it, and who wrote it. */
type WriteCheckpoint = { writer: CheckpointWriter; root: string; rel: string; meta: { run: string | null; tool: string } };

/** file.patch: at most this many files in one call. */
export const MAX_PATCH_FILES = 20;
/** The writer file.patch uses: writeVerified; a test may replace it to make one write fail mid-patch. */
let patchWriter = (abs: string, content: string, limit: number, checkpoint?: WriteCheckpoint) => writeVerified(abs, content, limit, checkpoint);
export function setPatchWriterForTest(w: typeof patchWriter | null): void { patchWriter = w ?? ((abs, content, limit, checkpoint) => writeVerified(abs, content, limit, checkpoint)); }

async function writeVerified(abs: string, content: string, limit: number = MAX_FILE_BYTES, checkpoint?: WriteCheckpoint) {
  if (Buffer.byteLength(content) > limit) throw new ProjectBoundaryError('TOO_LARGE', `over ${limit} bytes`);
  if (checkpoint) {
    const w = checkpoint.writer(checkpoint.root, checkpoint.rel, content, checkpoint.meta);
    return { expectedDigest: w.expectedDigest, readbackDigest: w.readbackDigest, match: w.match, ...(w.seq !== null ? { checkpoint: w.seq } : {}),
      ...(w.match ? { verification: { status: 'confirmed', proof: 'sha256:' + w.readbackDigest } } : {}) };
  }
  await fsp.mkdir(resolve(abs, '..'), { recursive: true });
  // A unique temp name beside the file, removed if anything fails before the rename: never a half file at `abs`.
  const tmp = join(dirname(abs), '.' + abs.split(sep).pop() + '.' + createHash('sha256').update(abs + Date.now() + Math.random()).digest('hex').slice(0, 12) + '.scarloop-tmp');
  try {
    await fsp.writeFile(tmp, content, { flag: 'wx' });
    await fsp.rename(tmp, abs);
  } catch (error) {
    await fsp.unlink(tmp).catch(() => undefined);
    throw error;
  }
  const expectedDigest = sha(Buffer.from(content, 'utf8'));
  let readbackDigest: string | null = null;
  try { readbackDigest = sha(await fsp.readFile(abs)); } catch { readbackDigest = null; }
  const match = readbackDigest === expectedDigest;
  return { expectedDigest, readbackDigest, match, ...(match ? { verification: { status: 'confirmed', proof: 'sha256:' + readbackDigest } } : {}) };
}

/**
 * Harmless commands the server's classifier does not list (it is shared and stays strict), allowed here on the CLI
 * side only, each with its own argument check. They print facts about this computer and change nothing. Never
 * `printenv` or `env`: the environment can hold secrets.
 */
const CLI_SAFE: Readonly<Record<string, (argv: readonly string[]) => boolean>> = {
  whoami: (a) => a.length === 0,
  // `date` with a +FORMAT or -u/-R only (never -s, which would set the clock).
  date: (a) => a.every((x) => x === '-u' || x === '-R') || (a.length >= 1 && a.slice(0, -1).every((x) => x === '-u' || x === '-R') && a[a.length - 1].startsWith('+')),
  uname: (a) => a.every((x) => /^-[asrmnpvo]+$/.test(x)),
  // With no argument only: `hostname NAME` sets the name.
  hostname: (a) => a.length === 0,
  id: (a) => a.every((x) => /^-[ugnG]+$/.test(x)) && a.length <= 2,
};

// ---- Rust and git (2026-11-11: "build a project that uses git, Rust and Python") -------------------------------------
//
// cargo: the build/test/run family runs (offline: the runner has no network and CARGO_NET_OFFLINE is set); anything that
// publishes, logs in, installs or changes dependencies is refused. `cargo new/init` need `--vcs none` (the git step is
// the agent's own, through git below) and a folder inside the project. rustc: every path it names stays in the project.
//
// git writes: a SHORT list of local subcommands with a strict option list each (no force, no hard reset, no clean, no
// config, no remote). They run with hooks and fsmonitor switched off and no global or system config, and only they may
// write under .git/ (the runner's allow_git_writes). A line gets that grant only when EVERY command in it is git, so a
// program in the same line can never write a hook.
const CARGO_RUN = new Set(['build', 'b', 'test', 't', 'run', 'r', 'check', 'c', 'clippy', 'doc', 'bench', 'fmt', 'tree', 'metadata', 'clean']);
const CARGO_NEW = new Set(['new', 'init']);

function judgeCargo(root: string, argv: readonly string[], cwd: string): { run: boolean; why: string } {
  const sub = argv[0];
  if (sub === '--version' || sub === '-V' || sub === 'version') return { run: true, why: 'cargo version only prints' };
  if (sub === undefined || sub.startsWith('-')) return { run: false, why: 'cargo needs its subcommand first (options after it)' };
  if (CARGO_RUN.has(sub)) return { run: true, why: `cargo ${sub} builds or checks this project, offline, inside the sandbox` };
  if (CARGO_NEW.has(sub)) {
    const rest = argv.slice(1);
    const vcs = rest.findIndex((x) => x === '--vcs');
    if (!(vcs >= 0 && rest[vcs + 1] === 'none') && !rest.includes('--vcs=none')) return { run: false, why: `cargo ${sub} needs --vcs none (make the git repository with git init)` };
    const VALUE = new Set(['--vcs', '--name', '--edition']);
    const paths = rest.filter((x, i) => !x.startsWith('-') && !(i > 0 && VALUE.has(rest[i - 1])));
    for (const p of paths) {
      try { insideProject(root, fromCwd(cwd, p)); } catch (e) { return { run: false, why: (e as Error).message }; }
    }
    return { run: true, why: `cargo ${sub} makes a Rust package inside the project` };
  }
  return { run: false, why: `cargo ${sub} is refused (only build, test, run, check, clippy, doc, bench, fmt, tree, metadata, clean, new, init)` };
}

function judgeRustc(root: string, argv: readonly string[], cwd: string): { run: boolean; why: string } {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V')) return { run: true, why: 'rustc version only prints' };
  if (!argv.some((x) => x.endsWith('.rs'))) return { run: false, why: 'rustc compiles a .rs file in the project' };
  for (const x of argv) {
    if (x.startsWith('-') || !/[./]/.test(x)) continue;
    try { insideProject(root, fromCwd(cwd, x)); } catch (e) { return { run: false, why: `rustc ${x}: ${(e as Error).message}` }; }
  }
  return { run: true, why: 'rustc compiles project files inside the sandbox' };
}

type GitSpec = { flags: readonly string[]; values?: readonly string[]; positionals: 'none' | 'paths' | 'refs'; max?: number };
const REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,100}$/;
/** The local git writes the agent may run, each with every option it may use. Anything else is refused. */
const GIT_WRITE: Readonly<Record<string, GitSpec>> = {
  init: { flags: ['-q', '--quiet'], values: ['-b', '--initial-branch'], positionals: 'none' },
  add: { flags: ['-A', '--all', '-u', '--update', '-v', '--verbose', '-n', '--dry-run', '--intent-to-add', '-N'], positionals: 'paths' },
  commit: { flags: ['-a', '--all', '-q', '--quiet', '--allow-empty', '--amend', '--no-edit', '-v'], values: ['-m', '--message'], positionals: 'paths' },
  branch: { flags: ['-d', '--delete', '-m', '--move', '-v', '-vv', '-a', '--all', '-l', '--list', '--show-current', '--merged', '--no-merged'], positionals: 'refs', max: 2 },
  switch: { flags: ['-c', '--create', '-q', '--quiet'], positionals: 'refs', max: 2 },
  merge: { flags: ['--no-ff', '--ff-only', '--ff', '--no-edit', '--squash', '--abort', '--continue', '-q', '--quiet', '--no-commit'], values: ['-m', '--message'], positionals: 'refs', max: 1 },
  tag: { flags: ['-a', '--annotate', '-l', '--list', '-n'], values: ['-m', '--message'], positionals: 'refs', max: 2 },
  rm: { flags: ['--cached', '-q', '--quiet', '-r'], positionals: 'paths' },
  mv: { flags: ['-v'], positionals: 'paths', max: 2 },
};

/** A git command the server classifier refuses as `destructive` but that is a normal local step: judged here, strictly. */
function judgeGitWrite(root: string, argv: readonly string[], cwd: string): { run: boolean; why: string } | null {
  const sub = argv[0];
  if (sub === undefined || !Object.prototype.hasOwnProperty.call(GIT_WRITE, sub)) return null;
  const spec = GIT_WRITE[sub];
  const pos: string[] = [];
  let ended = false;
  for (let i = 1; i < argv.length; i++) {
    const x = argv[i];
    if (!ended && x === '--') { ended = true; continue; }
    if (!ended && x.startsWith('-')) {
      const eq = x.startsWith('--') ? x.indexOf('=') : -1;
      const name = eq > 0 ? x.slice(0, eq) : x;
      if (spec.values?.includes(name)) {
        if (eq < 0) { i++; if (i >= argv.length) return { run: false, why: `git ${sub} ${name} needs a value` }; }
        continue;
      }
      if (eq < 0 && spec.flags.includes(x)) continue;
      return { run: false, why: `git ${sub} ${x} is not allowed (force, reset and other options that can lose work are refused)` };
    }
    pos.push(x);
  }
  if (spec.positionals === 'none' && pos.length) return { run: false, why: `git ${sub} takes no path here (run it in the project)` };
  if (spec.max !== undefined && pos.length > spec.max) return { run: false, why: `git ${sub} takes at most ${spec.max} names` };
  for (const p of pos) {
    if (spec.positionals === 'refs') { if (!REF.test(p)) return { run: false, why: `git ${sub}: ${p} is not a plain branch or tag name` }; continue; }
    try {
      const { rel } = insideProject(root, fromCwd(cwd, p));
      if (sub === 'rm' && rel === '.') return { run: false, why: 'git rm on the whole project is refused' };
    } catch (e) { return { run: false, why: `git ${sub} ${p}: ${(e as Error).message}` }; }
  }
  return { run: true, why: `git ${sub} is a local repository step (hooks off, no config, no remote)` };
}

/**
 * A program the project itself holds (./target/debug/tinykv, ./scripts/check.sh): it runs like `node file.js` or
 * `cargo run`, inside the sandbox with no network and writes only in the project. It must be a regular executable file
 * inside the project (symlinks resolved), never a path outside it. 2026-11-11: the tinykv agent could build its own
 * tool but not run it except through cargo run.
 */
function judgeProjectProgram(root: string, command: string, cwd: string): { run: boolean; why: string } {
  let abs: string;
  try { abs = insideProject(root, fromCwd(cwd, command)).abs; } catch (e) { return { run: false, why: (e as Error).message }; }
  try {
    const st = statSync(abs);
    if (!st.isFile() || (st.mode & 0o111) === 0) return { run: false, why: `${command} is not an executable file in the project` };
  } catch { return { run: false, why: `${command} does not exist in the project` }; }
  return { run: true, why: `${command} is a program inside the project, run in the sandbox` };
}

/** The absolute path a judged program runs from: a project path as itself, a bare name from PATH. */
function programPath(root: string, command: string, cwd: string): string | null {
  if (!command.includes('/')) return onPath(command);
  try { return insideProject(root, fromCwd(cwd, command)).abs; } catch { return null; }
}

/** Options every git run gets first: no hooks, no fsmonitor program, no pager or external diff program from config. */
// Signing would run the repository's gpg.program: off for commits, tags and log display. These are booleans, so unlike
// an empty program name they cannot make git fail.
export const GIT_SAFE_PREFIX = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat',
  '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', 'log.showSignature=false']);
/**
 * Options put right after a git subcommand that can show a diff, so no external diff program (diff.external, a diff
 * driver's command) and no textconv filter the repository's config names runs. Not covered (no git off-switch):
 * filter.<x>.clean/smudge on diff/add/commit/switch and merge.<x>.driver on merge; they need a hostile .git/config,
 * which the agent cannot write (config is refused, .git is protected) and a clone does not carry, and they run inside
 * the same sandbox as any project program. Replaces `-c diff.external=`,
 * which made git try to run an empty program name: every `git diff` with changes failed, exit 128 (found 2026-11-11 by
 * a real run on tinykv); and textconv was never covered by it.
 */
export const GIT_NO_PROGRAMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  diff: ['--no-ext-diff', '--no-textconv'], show: ['--no-ext-diff', '--no-textconv'], log: ['--no-ext-diff', '--no-textconv'],
  blame: ['--no-textconv'],
});
/** The safe argv of a judged git command: the global safety settings, the subcommand, its no-program options, the rest. */
export function gitSafeArgs(argv: readonly string[]): string[] {
  const extra = argv.length ? GIT_NO_PROGRAMS[argv[0]] ?? [] : [];
  return [...GIT_SAFE_PREFIX, ...(argv.length ? [argv[0], ...extra, ...argv.slice(1)] : [])];
}

/** `p` as seen from `cwd` (relative to the root), for insideProject. */
const fromCwd = (cwd: string, p: string) => (cwd === '.' || isAbsolute(p) ? p : join(cwd, p));

/** The verdict on one command in full auto, before anything runs. `cwd` is where it runs, relative to the root. */
/**
 * Programs the classifier allows that RUN code or scripts (so they can write): never "read-only", whatever the
 * classifier's class. Used by the ask-vs-act table (NeSy 4) only; the gate itself is unchanged.
 */
const RUNS_CODE = new Set(['node', 'python', 'python3', 'npm', 'pnpm', 'yarn', 'npx', 'deno', 'bun', 'bash', 'sh', 'zsh', 'make', 'cargo', 'rustc', 'go', 'ruby', 'perl', 'php', 'java']);

/**
 * A command's verdict. `irreversible` = it would run a statement that cannot be undone (DROP, TRUNCATE, an
 * unconditioned DELETE/UPDATE, GRANT/REVOKE, a SQL file, a migration). It never runs on its own and is never
 * remembered; `approvable` = the line would otherwise run, so a person may approve that ONE call (ask mode).
 */
export interface CommandVerdict { run: boolean; why: string; gitWrite?: boolean; readOnly?: boolean; irreversible?: boolean; approvable?: boolean;
  /** Builder rows only: what runs directly (judgeShell and judgeLine turn it into the exec); never in a shell.run result. */
  builderExec?: BuilderExec }

// ----: the builder rows. Only when opts.builder is given; nobody else sees any of this ----
//
// A builder run (not yet turned on) may run vitest, tsc, eslint and prettier from the project's OWN node_modules (found
// from the command's folder up to the opened folder, never above it), as `node <real script> <args>`, never the .bin
// shim and never a program from PATH; read a range of lines with `sed -n N,Mp <file>` (local_sed_range); and is refused
// cargo and rustc. tsx and npx keep today's verdicts.

/** Options for the judge. `builder`: a builder run with its pinned dependency roots; absent = today's verdicts. */
export interface JudgeOptions { builder?: { pinnedRoots: readonly string[] } }

export const BUILDER_LOCAL_TOOLS: readonly string[] = Object.freeze(['vitest', 'tsc', 'eslint', 'prettier']);
const BUILDER_CARGO_WHY = 'cargo and rustc do not run in the builder sandbox yet; report that the check could not run';
const BUILDER_SED_WHY = '`sed` runs here only as `sed -n N,Mp <file>` (no pipe, no other flag); to read part of a file use Read with offset and limit';
/** N or N,M then p; each a line number from 1, at most 7 digits. */
const SED_RANGE = /^[1-9]\d{0,6}(,[1-9]\d{0,6})?p$/;
const VITEST_SUBS = new Set(['run', 'list', 'bench', 'typecheck']);
const NODE_SCRIPT_EXT = new Set(['.js', '.mjs', '.cjs']);

/** What a builder row runs: the program (from PATH), fixed words, then each argument as an index into argv (kept as typed) or an added word. */
interface BuilderExec { program: 'node' | 'sed'; head: string[]; keep: (number | string)[] }

/** A flag's name for the rows: lower case, no leading dashes, cut at the first `=` or `.`, no dashes (--pass-with-no-tests = passwithnotests). */
const flagName = (x: string) => x.toLowerCase().replace(/^-+/, '').split(/[=.]/)[0].replace(/-/g, '');

/** A node script: .js/.mjs/.cjs, or no extension and a first line `#!...node...` (typescript/bin/tsc). */
function isNodeScript(file: string): boolean {
  const ext = extname(file);
  if (NODE_SCRIPT_EXT.has(ext)) return true;
  if (ext !== '') return false;
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(256);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString('utf8').split('\n')[0];
    if (!first.startsWith('#!')) return false;
    // The interpreter is node: `#!/x/node ...`, or `#!/x/env node ...`; nothing else.
    const words = first.slice(2).trim().split(/\s+/);
    if (words[0] === undefined || words[0] === '') return false;
    const interp = basename(words[0]);
    return interp === 'node' || (interp === 'env' && words[1] === 'node');
  } catch { return false; } finally { if (fd !== null) closeSync(fd); }
}

/** The version in the package.json next to the script (its folder, then that folder's parent; the first one that exists), or null. */
function packageVersion(script: string): string | null {
  for (const dir of [dirname(script), dirname(dirname(script))]) {
    const p = join(dir, 'package.json');
    if (!existsSync(p)) continue;
    try { const v = JSON.parse(readFileSync(p, 'utf8'))?.version; return typeof v === 'string' ? v : null; } catch { return null; }
  }
  return null;
}

/**
 * A local tool for a builder: node_modules/.bin/<name> from the command's folder (root + cwd) up to root, never above. The
 * first one found decides: it must be a symbolic link whose real path is a regular file inside root or inside one of the
 * pinned roots, and a node script. Returns the real script and its package version, or why not.
 */
export function resolveLocalTool(root: string, name: string, cwd: string, pinnedRoots: readonly string[]): { script: string; version: string | null } | { why: string } {
  const notInstalled = { why: `${name} is not installed in this folder; the coordinator prepares dependencies` };
  const top = realOrNull(root) ?? root;
  const start = resolve(top, cwd);
  for (let dir = realOrNull(start) ?? start; insideTop(top, dir); dir = dirname(dir)) {
    const bin = join(dir, 'node_modules', '.bin', name);
    let link: import('node:fs').Stats | null = null;
    try { link = lstatSync(bin); } catch { /* none in this folder */ }
    if (link) {
      if (!link.isSymbolicLink()) return notInstalled;
      let script: string;
      try { script = realpathSync.native(bin); if (!statSync(script).isFile()) return notInstalled; } catch { return notInstalled; }
      const pinned = pinnedRoots.map((p) => realOrNull(p) ?? p);
      if (!insideTop(top, script) && !pinned.some((p) => insideTop(p, script))) return { why: `${name} resolves outside this project and the linked dependency roots: not run` };
      if (!isNodeScript(script)) return notInstalled;
      return { script, version: packageVersion(script) };
    }
    if (dir === top || dir === dirname(dir)) break;
  }
  return notInstalled;
}

/** vitest's argument rows: a refusal, or the arguments to run (`--configLoader runner` exactly once, right after the subcommand). */
function vitestArgs(argv: readonly string[]): { keep: (number | string)[] } | { why: string } {
  const drop = new Set<number>();
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (!x.startsWith('-')) continue;
    // m7: one dash (not '--') and a lower-case w before the first '=' (-w, -uw, -u1w, -_w, -u-w, -uw=1) is read by vitest as watch.
    if (!x.startsWith('--') && x.split('=')[0].includes('w')) return { why: `\`${x}\` never ends (a watcher or a server): use \`vitest run <files>\`` };
    const n = flagName(x);
    if (n === 'changed') return { why: '`vitest --changed` asks git, which is not in the sandbox (it would find no test files and pass): name the test files' };
    if (n === 'passwithnotests') return { why: '`--passWithNoTests` turns "No test files found" into a pass: name test files that exist' };
    if ((n === 'w' && !x.includes('W')) || n === 'watch' || n === 'ui' || n === 'api' || n === 'browser') return { why: `\`${n === 'w' ? '-w' : '--' + n}\` never ends (a watcher or a server): use \`vitest run <files>\`` };
    if (n.startsWith('inspect')) return { why: '`--inspect` listens on a port for a debugger: not run' };
    if (n === 'configloader') {
      drop.add(i);
      const eq = x.indexOf('=');
      let value: string | undefined;
      if (eq >= 0) value = x.slice(eq + 1);
      else { value = argv[i + 1]; if (value !== undefined) drop.add(++i); }
      if (value !== 'runner') return { why: '`--configLoader` may only be `runner` here (the builder runs vitest with --configLoader runner)' };
    }
  }
  let sub = -1;
  for (let i = 0; i < argv.length; i++) if (!drop.has(i) && !argv[i].startsWith('-')) { sub = i; break; }
  if (sub < 0 || !VITEST_SUBS.has(argv[sub])) return { why: 'use `vitest run <files>`; a watcher never ends' };
  const keep: (number | string)[] = [];
  for (let i = 0; i < sub; i++) if (!drop.has(i)) keep.push(i);
  keep.push(sub, '--configLoader', 'runner');
  for (let i = sub + 1; i < argv.length; i++) if (!drop.has(i)) keep.push(i);
  return { keep };
}

/** local_sed_range: exactly `sed -n N,Mp <file>`, the file a regular file inside the project; a look (readOnly). */
function judgeSedRange(root: string, argv: readonly string[], cwd: string): CommandVerdict {
  const no: CommandVerdict = { run: false, why: BUILDER_SED_WHY };
  if (argv.length !== 3 || argv[0] !== '-n' || !SED_RANGE.test(argv[1]) || argv[2].startsWith('-')) return no;
  let abs: string;
  try { abs = insideProject(root, fromCwd(cwd, argv[2])).abs; if (!statSync(abs).isFile()) return no; } catch { return no; }
  return { run: true, readOnly: true, why: 'sed -n prints a range of lines of one project file', builderExec: { program: 'sed', head: ['-n', argv[1], abs], keep: [] } };
}

/** The builder rows for one command, or null when none applies (then today's judge decides). */
function judgeBuilder(root: string, command: string, argv: readonly string[], cwd: string, b: NonNullable<JudgeOptions['builder']>): CommandVerdict | null {
  if (command === 'cargo' || command === 'rustc') return { run: false, why: BUILDER_CARGO_WHY };
  if (command === 'sed') return judgeSedRange(root, argv, cwd);
  if (!BUILDER_LOCAL_TOOLS.includes(command)) return null;
  const tool = resolveLocalTool(root, command, cwd, b.pinnedRoots);
  if ('why' in tool) return { run: false, why: tool.why };
  let keep: (number | string)[] = argv.map((_, i) => i);
  if (command === 'vitest') {
    const r = vitestArgs(argv);
    if ('why' in r) return { run: false, why: r.why };
    // --configLoader exists from vitest 3.1.0: x.y.z (a pre-release suffix ignored for the numbers), compared as numbers.
    const m = tool.version === null ? null : /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(tool.version);
    const major = m ? Number(m[1]) : NaN;
    const minor = m ? Number(m[2]) : NaN;
    if (!m || !(major > 3 || (major === 3 && minor >= 1))) return { run: false, why: `vitest ${tool.version || '<unknown>'} has no --configLoader; the coordinator runs this check` };
    keep = r.keep;
  }
  if (command === 'tsc' && argv.some((x) => x.startsWith('-') && (flagName(x) === 'w' || flagName(x) === 'watch'))) {
    return { run: false, why: '`tsc --watch` never ends: run `tsc` once (for example `tsc --noEmit`)' };
  }
  return { run: true, why: `${command} runs from this folder's own node_modules inside the sandbox`, builderExec: { program: 'node', head: [tool.script], keep } };
}
/** A builder row's program: sed is /usr/bin/sed when that file exists (a sed earlier on PATH is never used), else the one on PATH; node from PATH. */
function builderProgram(root: string, program: BuilderExec['program'], cwd: string): string | null {
  if (program === 'sed') { try { if (statSync('/usr/bin/sed').isFile()) return '/usr/bin/sed'; } catch { /* not here: PATH */ } }
  return programPath(root, program, cwd);
}
// ---- end of the builder rows -----------------------------------------------------------------------------------

export function judgeCommand(root: string, command: string, argv: readonly string[], cwd = '.', opts: JudgeOptions = {}): CommandVerdict {
  // A builder's own rows first (cargo/rustc, the local tools, local_sed_range); anything else is judged as today.
  if (opts.builder) {
    const b = judgeBuilder(root, command, argv, cwd, opts.builder);
    if (b) return b;
  }
  // CS-3 review finding 2: the irreversible classifier decides FIRST, for every command, so a path program
  // (./node_modules/.bin/prisma, ./scripts/db-reset.sh), cargo and rustc are asked too, not only bare names.
  const c = classifySandboxCommand({ command, args: argv });
  if (c.commandClass === 'irreversible') {
    const inner = judgeShape(root, command, argv, cwd, classifySandboxCommandShape({ command, args: argv }));
    return inner.run
      ? { run: false, irreversible: true, approvable: true, why: `irreversible: ${c.reason}`, ...(inner.gitWrite ? { gitWrite: true } : {}) }
      : { run: false, irreversible: true, approvable: false, why: `irreversible: ${c.reason} (and refused anyway: ${inner.why})` };
  }
  return judgeShape(root, command, argv, cwd, c);
}

/** The verdict on a command's shape, given its class (never `irreversible`: judgeCommand handles that first). */
function judgeShape(root: string, command: string, argv: readonly string[], cwd: string, c: SandboxCommandClassification): CommandVerdict {
  if (command.includes('/')) return judgeProjectProgram(root, command, cwd);
  if (command === 'cargo') return judgeCargo(root, argv, cwd);
  if (command === 'rustc') return judgeRustc(root, argv, cwd);
  if (c.commandClass === 'safe') return { run: true, why: c.reason, ...(RUNS_CODE.has(command) ? {} : { readOnly: true }) };
  if (command === 'git' && c.commandClass === 'destructive') {
    const g = judgeGitWrite(root, argv, cwd);
    if (g) return g.run ? { ...g, gitWrite: true } : g;
  }
  if (c.commandClass === 'unclassified' && Object.prototype.hasOwnProperty.call(CLI_SAFE, command) && CLI_SAFE[command](argv)) {
    return { run: true, why: `${command} only prints facts about this computer`, readOnly: true };
  }
  if (IN_PROJECT_CHANGERS.has(command)) {
    const paths = argv.filter((a) => !a.startsWith('-'));
    if (paths.length === 0) return { run: false, why: `${command} names no file` };
    for (const p of paths) {
      try {
        const { rel } = insideProject(root, fromCwd(cwd, p));
        if (rel === '.' && (command === 'rm' || command === 'rmdir' || command === 'chmod')) return { run: false, why: `${command} on the whole project is refused` };
      } catch (e) {
        return { run: false, why: (e as Error).message };
      }
    }
    return { run: true, why: `${command} changes only files inside the project` };
  }
  return { run: false, why: `${c.commandClass}: ${c.reason}` };
}

// ----: a shell command line, judged command by command, run as /bin/bash -c inside the runner ----------------
//
// The line is parsed here into simple commands joined by && ||; | (or a newline), with their redirects. Anything this
// parser does not model is refused, never passed through: $ (variables, $() and $(())), backticks, subshells, &
// (background), heredocs, process substitution, a leading ~ and VAR=value prefixes. Each simple command is judged by
// judgeCommand like an argv call. What bash runs is then REBUILT from the parsed words, every character single-quoted
// except an unquoted glob character (* ? [ ]), and each program replaced by its absolute path, so bash cannot read the
// line any other way than it was judged: no expansion, no keyword, no alias, nothing the classifier did not see.

export const MAX_COMMAND_LINE = 4000;
const MAX_LINE_COMMANDS = 20;
type Op = '&&' | '||' | ';' | '|';
/** One word as typed: its text and, per character, whether it was an unquoted glob character. */
interface Word { text: string; glob: boolean[] }
interface Redirect { op: string; fd: string; target: Word | null }
interface SimpleCommand { words: Word[]; redirects: Redirect[] }
export interface ParsedLine { commands: SimpleCommand[]; ops: Op[] }

class LineRefused extends Error {}
const refuse = (why: string): never => { throw new LineRefused(why); };

/** Parse a command line into simple commands, or throw LineRefused naming the first thing it will not run. */
export function parseCommandLine(line: string): ParsedLine {
  if (/[\u0000\r]/.test(line)) refuse('control characters in the command line');
  const commands: SimpleCommand[] = [];
  const ops: Op[] = [];
  let cur: SimpleCommand = { words: [], redirects: [] };
  let word: Word | null = null;
  let pendingRedirect: Redirect | null = null;
  let i = 0;
  const startWord = () => { if (!word) word = { text: '', glob: [] }; return word; };
  const add = (ch: string, glob = false) => { const w = startWord(); w.text += ch; w.glob.push(glob); };
  const endWord = () => {
    if (!word) return;
    const w = word;
    word = null;
    if (pendingRedirect) { pendingRedirect.target = w; cur.redirects.push(pendingRedirect); pendingRedirect = null; return; }
    if (cur.words.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text) && !w.glob.some(Boolean)) refuse('a VAR=value prefix is not run');
    cur.words.push(w);
  };
  const endCommand = (op: Op | null) => {
    endWord();
    if (pendingRedirect) refuse(`${pendingRedirect.op} names no file`);
    if (cur.words.length === 0) {
      if (cur.redirects.length) refuse('a redirect without a command');
      // Blank space around; or a newline is fine (a trailing; included); an empty command next to && || | is not.
      const prev = ops.length ? ops[ops.length - 1] : commands.length ? null : 'start';
      if ((op === ';' || op === null) && (prev === ';' || prev === 'start')) { if (op === null && prev === ';') ops.pop(); return; }
      refuse('an empty command in the line');
    }
    commands.push(cur);
    if (op) ops.push(op);
    cur = { words: [], redirects: [] };
    if (commands.length > MAX_LINE_COMMANDS) refuse(`more than ${MAX_LINE_COMMANDS} commands in one line`);
  };
  const redirect = (op: string, fd: string) => {
    endWord();
    if (pendingRedirect) refuse(`${pendingRedirect.op} names no file`);
    pendingRedirect = { op, fd, target: null };
  };
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === ' ' || ch === '\t') { endWord(); i += 1; continue; }
    if (ch === '\n') { endCommand(';'); i += 1; continue; }
    if (ch === '#' && !word) { while (i < line.length && line[i] !== '\n') i += 1; continue; }
    if (ch === '\'') {
      const close = line.indexOf('\'', i + 1);
      if (close < 0) refuse('an unclosed quote');
      startWord();
      for (const c of line.slice(i + 1, close)) add(c);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      startWord();
      i += 1;
      for (;;) {
        if (i >= line.length) refuse('an unclosed quote');
        const c = line[i];
        if (c === '"') { i += 1; break; }
        if (c === '$' || c === '`') refuse('variables and command substitution ($, `) are not run');
        if (c === '\\' && i + 1 < line.length && '$`"\\\n'.includes(line[i + 1])) {
          if (line[i + 1] !== '\n') add(line[i + 1]);
          i += 2;
          continue;
        }
        add(c);
        i += 1;
      }
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= line.length) refuse('a trailing backslash');
      if (next !== '\n') add(next);
      i += 2;
      continue;
    }
    if (ch === '$' || ch === '`') refuse('variables and command substitution ($, `) are not run');
    if (ch === '(' || ch === ')') refuse('subshells and grouping ( ) are not run');
    if (ch === '~' && !word) refuse('~ names the home folder: use a path inside the project');
    if (ch === '&') {
      if (next === '&') { endCommand('&&'); i += 2; continue; }
      if (next === '>') { const append = line[i + 2] === '>'; redirect(append ? '&>>' : '&>', ''); i += append ? 3 : 2; continue; }
      refuse('& (running in the background) is not run');
    }
    if (ch === '|') {
      if (next === '|') { endCommand('||'); i += 2; continue; }
      if (next === '&') refuse('|& is not run');
      endCommand('|');
      i += 1;
      continue;
    }
    if (ch === ';') {
      if (next === ';') refuse(';; is not run');
      endCommand(';');
      i += 1;
      continue;
    }
    if (ch === '<' || ch === '>') {
      // An fd number typed right before the operator (2>) belongs to it, not to the command's words.
      let fd = '';
      if (word && /^\d$/.test((word as Word).text) && !(word as Word).glob.some(Boolean)) { fd = (word as Word).text; word = null; }
      if (ch === '<') {
        if (next === '<' || next === '&' || next === '>' || next === '(') refuse('heredocs, <&, <> and <( ) are not run');
        redirect('<', fd);
        i += 1;
        continue;
      }
      if (next === '(' || next === '|') refuse('>( ) and >| are not run');
      if (next === '&') {
        // >&N duplicates a stream; no file.
        const m = /^(\d)/.exec(line.slice(i + 2));
        if (!m) refuse('>& must name a stream number (2>&1)');
        endWord();
        if (pendingRedirect) refuse(`${(pendingRedirect as Redirect).op} names no file`);
        cur.redirects.push({ op: '>&', fd, target: { text: m![1], glob: [false] } });
        i += 3;
        continue;
      }
      const append = next === '>';
      redirect(append ? '>>' : '>', fd);
      i += append ? 2 : 1;
      continue;
    }
    add(ch, ch === '*' || ch === '?' || ch === '[' || ch === ']');
    i += 1;
  }
  endCommand(null);
  if (commands.length === 0) refuse('the command line is empty');
  return { commands, ops };
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** A word for bash: every character quoted, except an unquoted glob character. */
function quoteWord(w: Word): string {
  let out = '';
  let lit = '';
  w.text.split('').forEach((c, k) => {
    if (w.glob[k]) { if (lit) { out += q(lit); lit = ''; } out += c; } else lit += c;
  });
  if (lit || out === '') out += q(lit);
  return out;
}

/** `exec`: a line of ONE simple command, no redirect, run directly by a builder row (no shell). */
export interface JudgedLine { run: boolean; why: string; script?: string; gitWrite?: boolean; readOnly?: boolean; irreversible?: boolean; approvable?: boolean; exec?: string[] }

/** The verdict on a whole command line: every simple command and every redirect must pass, or nothing runs. */
export function judgeLine(root: string, line: string, opts: JudgeOptions = {}): JudgedLine {
  let parsed: ParsedLine;
  try { parsed = parseCommandLine(line); } catch (e) {
    if (e instanceof LineRefused) return { run: false, why: e.message };
    throw e;
  }
  const { commands, ops } = parsed;
  const pureChain = ops.every((o) => o === '&&');
  let cwd = '.';
  const parts: string[] = [];
  const whys: string[] = [];
  let gitWrite = false;
  let allGit = true;
  // Read-only (NeSy 4): every command only looks, and nothing is redirected into a file.
  let readOnly = true;
  // The first irreversible command of the line. The line is still built (a person may approve it as a whole), but it
  // never runs on its own; any other refusal in the line refuses it outright.
  let irreversible: string | null = null;
  // The direct exec of a one-command line run by a builder row (no shell).
  let direct: string[] | null = null;
  for (const cmd of commands) {
    const [head, ...rest] = cmd.words;
    if (head.glob.some(Boolean)) return { run: false, why: 'a program name cannot be a pattern' };
    const name = head.text;
    const globbed = rest.some((w) => w.glob.some(Boolean));
    // A pattern that starts with a glob character is run as ./pattern, so no file it matches can read as an option.
    const words = rest.map((w) => (w.glob[0] ? { text: './' + w.text, glob: [false, false, ...w.glob] } : w));
    const argv = words.map((w) => w.text);
    if (name === 'cd') {
      // cd only in a chain of && (each step runs only if the one before it worked), so where each command runs is known.
      if (!pureChain) return { run: false, why: 'cd is run only in a chain joined by &&' };
      if (argv.length !== 1 || globbed || argv[0] === '-' || cmd.redirects.length) return { run: false, why: 'cd takes exactly one folder inside the project' };
      try { cwd = insideProject(root, fromCwd(cwd, argv[0])).rel; } catch (e) { return { run: false, why: (e as Error).message }; }
      parts.push('cd ' + q(cwd === '.' ? root : join(root, cwd)));
      whys.push('cd inside the project');
      continue;
    }
    // A builder's sed runs only as the whole line (no pipe, no chain, no redirect, no pattern).
    if (opts.builder && name === 'sed' && (commands.length > 1 || cmd.redirects.length > 0 || globbed)) return { run: false, why: `${name}: ${BUILDER_SED_WHY}` };
    const v = judgeCommand(root, name, argv, cwd, opts);
    if (!v.run && !(v.irreversible && v.approvable)) return { run: false, why: `${name}: ${v.why}`, ...(v.irreversible ? { irreversible: true, approvable: false } : {}) };
    if (!v.run) irreversible ??= `${name}: ${v.why}`;
    if (v.gitWrite) gitWrite = true;
    if (name !== 'git') allGit = false;
    if (v.readOnly !== true) readOnly = false;
    if (globbed && IN_PROJECT_CHANGERS.has(name)) return { run: false, why: `${name} with a pattern (* ? [ ]): name the files` };
    // A builder row runs its own program (node with the real script, or sed), never the name from PATH.
    const bx = v.builderExec;
    const bin = bx ? builderProgram(root, bx.program, cwd) : programPath(root, name, cwd);
    if (!bin) return { run: false, why: `${bx ? bx.program : name} is not installed on this computer` };
    if (bx && commands.length === 1 && cmd.redirects.length === 0 && !globbed) direct = [bin, ...bx.head, ...bx.keep.map((k) => (typeof k === 'number' ? argv[k] : k))];
    whys.push(v.why);
    const redirects: string[] = [];
    for (const r of cmd.redirects) {
      if (r.op === '>&') { redirects.push(`${r.fd}>&${r.target!.text}`); continue; }
      const t = r.target!;
      if (t.glob.some(Boolean)) return { run: false, why: `${r.op} to a pattern is not run` };
      if (t.text === '/dev/null') { redirects.push(`${r.fd}${r.op}/dev/null`); continue; }
      try { insideProject(root, fromCwd(cwd, t.text)); } catch (e) { return { run: false, why: `${r.op} ${t.text}: ${(e as Error).message}` }; }
      if (r.op !== '<') readOnly = false; // writing into a file
      redirects.push(`${r.fd}${r.op}${q(t.text)}`);
    }
    const gitExtra = name === 'git' && words.length ? (GIT_NO_PROGRAMS[words[0].text] ?? []) : [];
    const shown = bx ? [...bx.head.map(q), ...bx.keep.map((k) => (typeof k === 'number' ? quoteWord(words[k]) : q(k)))]
      : name === 'git' && words.length ? [quoteWord(words[0]), ...gitExtra.map(q), ...words.slice(1).map(quoteWord)] : words.map(quoteWord);
    parts.push([q(bin), ...(name === 'git' ? GIT_SAFE_PREFIX.map(q) : []), ...shown, ...redirects].join(' '));
  }
  // The .git write grant covers the whole line, so only a line of git commands gets it.
  if (gitWrite && !allGit) return { run: false, why: 'git add, commit, branch, switch or merge runs in a line of git commands only (run other commands in their own step)' };
  const script = parts.map((p, k) => (k < ops.length ? `${p} ${ops[k]} ` : p)).join('');
  if (irreversible) return { run: false, irreversible: true, approvable: true, why: irreversible.slice(0, 300), script, gitWrite };
  return { run: true, why: whys.join('; ').slice(0, 300), script, gitWrite, ...(readOnly && !gitWrite ? { readOnly: true } : {}), ...(direct ? { exec: direct } : {}) };
}

/**
 * Read-only places a toolchain lives (node, python, git); the project itself is added per run. Read at each run (HOME
 * decides where ~/.cargo is). Rust: only the parts of ~/.cargo a build reads (the rustup proxies, the crate caches),
 * never ~/.cargo itself, which holds credentials.toml (the crates.io token) and config.toml.
 */
const toolchainRead = () => ['/opt/homebrew', '/usr/local', '/usr', '/bin', '/Library/Developer', '/Applications/Xcode.app',
  // Rust through rustup, and the TLS config file the toolchain's libraries open at start.
  ...['bin', 'registry', 'git'].map((d) => join(homedir(), '.cargo', d)), join(homedir(), '.rustup'), '/private/etc/ssl',
  // python.org's installer puts python3 here (a framework the binary loads at start).
  '/Library/Frameworks/Python.framework'];
/**
 * 2026-11-12, found in a driven run: node installed outside the usual places (nvm, volta, ~/.hermes/node) could not
 * read its own npm, and a project whose node_modules is a link (a worktree sharing another checkout's install) could
 * not read its dependencies. Both are added READ-ONLY: node's install prefix (the folder holding bin/node and
 * lib/node_modules), and the real folder a project-root node_modules link points to, only when that folder is itself
 * named node_modules. Never the home folder or the file system root.
 */
export function runtimeReadRoots(root: string, node: string | null = onPath('node')): string[] {
  const out = nodePrefixRoots(node);
  out.push(...linkedModuleRoots(projectTop(root)).filter((real) => !out.includes(real)));
  return out;
}

/** node's install prefix (the folder holding bin/node and lib/node_modules), as a list of zero or one; never home or `/`. */
function nodePrefixRoots(node: string | null): string[] {
  if (!node) return [];
  try {
    const prefix = dirname(dirname(realpathSync(node)));
    if (prefix !== homedir() && prefix !== '/' && existsSync(join(prefix, 'lib', 'node_modules'))) return [prefix];
  } catch { /* no node: nothing to add */ }
  return [];
}

/**
 * Real folders of the project's linked node_modules (a worktree sharing another checkout's install): at the root and in
 * workspace packages (libs/x, packages/y, apps/z), up to 3 folders deep, never inside skipped folders, at most
 * MAX_LINKED_MODULES. Only a link whose target is itself named node_modules, and never the home folder.
 */
export function linkedModuleRoots(root: string): string[] {
  const out: string[] = [];
  const home = homedir();
  const linkAt = (dir: string): void => {
    try {
      const linked = join(dir, 'node_modules');
      if (!lstatSync(linked).isSymbolicLink()) return;
      const real = realpathSync(linked);
      if (basename(real) === 'node_modules' && real !== home && !out.includes(real)) out.push(real);
    } catch { /* no node_modules link here */ }
  };
  const scan = (dir: string, depth: number): void => {
    linkAt(dir);
    if (depth === 0 || out.length >= MAX_LINKED_MODULES) return;
    let entries: import('node:fs').Dirent[] = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) scan(join(dir, e.name), depth - 1);
  };
  scan(root, 3);
  return out;
}
const MAX_LINKED_MODULES = 50;

/**
 * 2026-11-19, found by a real `/steps` run: `npm test` (vitest) exited 1 through the runner and 0 outside. Vite bundles
 * vitest.config.ts to <nearest node_modules>/.vite-temp/ and imports it; with a LINKED node_modules that folder is
 * outside the project (the OS follows the link), the write was refused (EPERM, Vite only handles EACCES), the config did
 * not load. The one write added: the `.vite-temp` folder inside each linked node_modules, a folder Vite makes for a
 * file it deletes right after. Not the node_modules folder, not the cache (`.vite`), not anything else in it.
 */
export const LINKED_MODULES_WRITABLE = ['.vite-temp'] as const;
export const linkedModuleWriteRoots = (root: string): string[] => linkedModuleRoots(projectTop(root)).flatMap((real) => LINKED_MODULES_WRITABLE.map((d) => join(real, d)));
/**
 * The runner refuses a run whose allow_write path does not exist, so the harness (not the command) makes these empty
 * folders before the run. A folder it cannot make is left out: the command then fails as it did before, never the line.
 */
export function prepareLinkedModuleWriteRoots(root: string): string[] {
  return linkedModuleWriteRoots(root).filter((d) => { try { mkdirSync(d, { recursive: true }); return true; } catch { return false; } });
}

/** Writable places outside the project a build needs: cargo's own home (registry cache) and a temp folder. */
const BUILD_CACHE = join(homedir(), '.cache', 'scarloop-build');
const CARGO_BIN = join(homedir(), '.cargo', 'bin');

/** The command's absolute path on this computer's PATH (the runner itself only searches /usr/bin:/bin). */
function onPath(command: string): string | null {
  for (const dir of [...(process.env.PATH ?? '/usr/bin:/bin').split(':'), CARGO_BIN]) {
    const full = join(dir, command);
    try { if (statSync(full).isFile()) return full; } catch { /* next */ }
  }
  return null;
}

/** A program's absolute path on this computer's PATH (or ~/.cargo/bin), or null. */
export const programOnPath = (command: string): string | null => onPath(command);

/** The bash every command line runs in (inside the runner, like any other program). */
export const LINE_SHELL = '/bin/bash';

/**
 * shell.run's verdict, for both forms: `args` given = one program and its argv (as before); no `args` = `command` is
 * a command line, judged command by command and run as /bin/bash -c with the rebuilt script.
 */
export interface ShellVerdict extends CommandVerdict { exec?: string[] }

/**
 * shell.run's verdict. `run` true: it runs. `irreversible` with `exec` (approvable) = it runs only with a person's
 * yes to this one call (PersonApprovals); without `exec` it is refused whatever anyone says.
 */
export function judgeShell(root: string, a: { command: string; args?: string[] }, opts: JudgeOptions = {}): ShellVerdict {
  if (a.args !== undefined) {
    if (a.command.length > 100) return { run: false, why: 'with args, command is one program name' };
    const v = judgeCommand(root, a.command, a.args, '.', opts);
    if (!v.run && !(v.irreversible && v.approvable)) return v;
    // A builder row runs directly: [node, real script, ...args] or [sed, -n, N,Mp, absolute file].
    if (v.builderExec) {
      const { builderExec: bx, ...rest } = v;
      const prog = builderProgram(root, bx.program, '.');
      if (!prog) return { run: false, why: `${bx.program} is not installed on this computer` };
      const args = a.args;
      return { ...rest, exec: [prog, ...bx.head, ...bx.keep.map((k) => (typeof k === 'number' ? args[k] : k))] };
    }
    const abs = programPath(root, a.command, '.');
    if (!abs) return { run: false, why: `${a.command} is not installed on this computer` };
    return { ...v, exec: [abs, ...(a.command === 'git' ? gitSafeArgs(a.args) : a.args)] };
  }
  const v = judgeLine(root, a.command, opts);
  if (!v.run && !(v.irreversible && v.approvable)) return { run: false, why: v.why, ...(v.irreversible ? { irreversible: true, approvable: false } : {}) };
  // A one-command line run by a builder row runs directly, without bash.
  if (v.run && v.exec) return { run: true, why: v.why, exec: v.exec, ...(v.readOnly ? { readOnly: true } : {}) };
  if (!existsSync(LINE_SHELL)) return { run: false, why: `${LINE_SHELL} is not on this computer` };
  // pipefail: `cargo test | tail` must not report success when the tests failed (bash's default is the last command).
  return { run: v.run, why: v.why, exec: [LINE_SHELL, '-o', 'pipefail', '-c', v.script!], ...(v.gitWrite ? { gitWrite: true } : {}), ...(v.readOnly ? { readOnly: true } : {}),
    ...(v.irreversible ? { irreversible: true, approvable: true } : {}) };
}

/** The child's environment: no model keys; tools found on a fixed PATH; git with no user or system config. */
export function runnerEnv(root: string): Record<string, string> {
  return {
    LANG: process.env.LANG ?? 'en_US.UTF-8', CI: '1', NO_COLOR: '1',
    PATH: [CARGO_BIN, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    RUSTUP_HOME: join(homedir(), '.rustup'), CARGO_HOME: join(BUILD_CACHE, 'cargo'), CARGO_NET_OFFLINE: 'true',
    TMPDIR: join(BUILD_CACHE, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_EDITOR: 'true',
    GIT_CEILING_DIRECTORIES: dirname(projectTop(root)),
    GIT_AUTHOR_NAME: 'Scarloop Agent', GIT_AUTHOR_EMAIL: 'agent@scarloop.local', GIT_COMMITTER_NAME: 'Scarloop Agent', GIT_COMMITTER_EMAIL: 'agent@scarloop.local',
  };
}

/**
 * A project that is a git worktree has a `.git` FILE ("gitdir: <main>/.git/worktrees/<name>"); git then reads the main
 * repository's .git (objects, refs, config) outside the project, which the runner did not allow, so every git command
 * failed (exit 128). Returns the worktree's own git folder and the shared one, or null for a normal project. Checked:
 * the git folder must sit at <common>/worktrees/<name> and name this project back in its `gitdir` file.
 */
export function worktreeGitDirs(root: string): { gitdir: string; common: string } | null {
  try {
    const dotGit = join(root, '.git');
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    const gitdir = realpathSync(resolve(root, m[1]));
    const commonRel = existsSync(join(gitdir, 'commondir')) ? readFileSync(join(gitdir, 'commondir'), 'utf8').trim() : '..';
    const common = realpathSync(resolve(gitdir, commonRel));
    if (dirname(gitdir) !== join(common, 'worktrees')) return null;
    const back = readFileSync(join(gitdir, 'gitdir'), 'utf8').trim();
    if (realpathSync(dirname(resolve(gitdir, back))) !== realpathSync(root)) return null;
    return { gitdir, common };
  } catch { return null; }
}

/** The runner request for one judged line (exported so tests can check exactly what a worktree line may touch). */
export function runnerRequest(root: string, exec: readonly string[], gitWrite = false) {
  // A worktree: git may read the shared repository; a judged git-only line may also write this worktree's own git
  // folder and the shared objects, refs and logs. Never the shared hooks or config (nothing can plant a hook there).
  const top = projectTop(root);
  const wt = worktreeGitDirs(top);
  const wtRead = wt ? [wt.common] : [];
  const wtWrite = wt && gitWrite ? [wt.gitdir, ...['objects', 'refs', 'logs'].map((d) => join(wt.common, d)).filter((d) => existsSync(d))] : [];
  return {
    // The sandbox covers the whole git project, the command still starts in the opened folder. Nothing outside the
    // project becomes readable or writable; Scarloop's own control folders stay denied even inside it (deny_paths + the
    // top-level .scarloop rule).
    command: [...exec], cwd: root,
    allow_read: [top, ...wtRead, ...toolchainRead().filter((d) => existsSync(d)), ...runtimeReadRoots(root)], allow_write: [top, BUILD_CACHE, ...linkedModuleWriteRoots(root).filter((d) => existsSync(d)), ...wtWrite], network: false,
    env: runnerEnv(root),
    // The runner itself denies reading or writing secrets and writing .git/ inside the project (macOS profile); a line
    // of judged git commands (judgeGitWrite) is the one thing that may write .git/.
    protect_secrets: true,
    deny_paths: controlRoots(root),
    ...(gitWrite ? { allow_git_writes: true } : {}),
    limits: { wall_ms: COMMAND_TIMEOUT_MS, stdout_bytes: MAX_OUTPUT_CHARS, stderr_bytes: MAX_OUTPUT_CHARS },
  };
}

// ----: the builder runner request ---------------------------------------
//
// A builder round (acp run claude --auto, not yet turned on) runs commands with this request, never runnerRequest: write only
// the round's folder and a private scratch under the harness's own home; read the project top, the toolchain, node's prefix and
// the linked node_modules PINNED at run start (never recomputed from anything a command can create); denied: the host-run
// names at the top of the folder, the control folders, the home's keys, the main .git, every sibling worktree (re-read per
// request) and every secret file the pin's bounded walk found. No network, no unix sockets.

/** The walks' bounds: directory entries visited, and milliseconds. */
export const BUILDER_WALK_MAX_ENTRIES = 100_000;
export const BUILDER_WALK_MS = 2_000;
/** Never entered by the builder walks (D4a): dependencies, git internals, cargo output. */
const BUILDER_WALK_SKIP = new Set(['node_modules', '.git', 'target']);
/** SECRET without its .git branch, for a file NAME (the walk never enters .git). */
const SECRET_FILE = /(^|\/)(\.env[^/]*$|[^/]*\.(pem|key|p12|pfx)$|id_(rsa|ed25519|ecdsa)[^/]*$)/i;
export const BUILDER_LIMITS = Object.freeze({ wall_ms: 180_000, cpu_s: 600, memory_bytes: 2 * 1024 * 1024 * 1024, stdout_bytes: 512 * 1024, stderr_bytes: 512 * 1024 });
export const BUILDER_TOO_MANY_FILES = 'too many files to fence; run in a smaller folder';

type WalkBounds = { maxFiles?: number; maxMs?: number };
/**
 * Walk `root` without following a link (readdir describes the link itself) and without entering BUILDER_WALK_SKIP; `visit`
 * gets every entry (path relative to root, '/'-separated) and returns true to stop. Returns true when a bound was hit first.
 */
function boundedWalk(root: string, b: WalkBounds, visit: (abs: string, rel: string, e: import('node:fs').Dirent) => boolean): boolean {
  const max = b.maxFiles ?? BUILDER_WALK_MAX_ENTRIES;
  const deadline = Date.now() + (b.maxMs ?? BUILDER_WALK_MS);
  let seen = 0;
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let list: import('node:fs').Dirent[];
    try { list = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true }); } catch { continue; }
    list.sort((x, y) => byCodeUnit(x.name, y.name));
    const dirs: string[] = [];
    for (const e of list) {
      if (++seen > max || Date.now() >= deadline) return true;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (visit(join(root, r), r, e)) return false;
      if (e.isDirectory() && !BUILDER_WALK_SKIP.has(e.name)) dirs.push(r);
    }
    stack.push(...dirs.reverse());
  }
  return false;
}

/** D4a: every secret file (by name, SECRET's pattern) under `root`, as absolute paths; `over` when a bound was hit. */
export function findSecretFiles(root: string, b: WalkBounds = {}): { files: string[]; over: boolean } {
  const files: string[] = [];
  const over = boundedWalk(root, b, (abs, _rel, e) => { if (!e.isDirectory() && SECRET_FILE.test(e.name)) files.push(abs); return false; });
  return { files, over };
}

/**
 * §15.2: the first path at or under a host-run entry (`hostRunEntryOf`, case-folded, any depth outside the skipped
 * folders) that is a symbolic link, or a regular file with more than one hard link. `over`: a bound was hit (what was
 * found so far is returned).
 */
export function findHostRunLink(folder: string, hostRunEntryOf: (rel: string) => string | null, b: WalkBounds = {}):
  { link: { path: string; kind: 'a symbolic link' | 'hard-linked' } | null; over: boolean } {
  let link: { path: string; kind: 'a symbolic link' | 'hard-linked' } | null = null;
  const over = boundedWalk(folder, b, (abs, rel, e) => {
    if (hostRunEntryOf(rel) === null) return false;
    if (e.isSymbolicLink()) link = { path: rel, kind: 'a symbolic link' };
    else if (e.isFile()) { try { if (lstatSync(abs).nlink > 1) link = { path: rel, kind: 'hard-linked' }; } catch { /* gone */ } }
    return link !== null;
  });
  return { link, over };
}

/** The facts of a builder run, pinned once before the agent starts (D4). */
export interface BuilderRun {
  folder: string; top: string; homeDir: string; scarloopHome: string | null;
  linkedRoots: string[]; secrets: string[]; secretsOver: boolean;
  hostRunLink: { path: string; kind: 'a symbolic link' | 'hard-linked' } | null;
}

/**
 * Pin a builder run: the folder (real path), its project top, the linked node_modules of the top, the secret files under the
 * top, the host-run link fact of the folder. `hostRunEntryOf` (and the list it reads) live in src/acp-client.mjs and are passed in.
 */
export function pinBuilderRun(o: { folder: string; homeDir: string; hostRunEntryOf: (rel: string) => string | null; hostRunPaths?: readonly string[];
  scarloopHome?: string | null; maxFiles?: number; maxMs?: number }): BuilderRun {
  const folder = realOrNull(o.folder) ?? resolve(o.folder);
  const top = projectTop(folder);
  const bounds = { maxFiles: o.maxFiles, maxMs: o.maxMs };
  const secrets = findSecretFiles(top, bounds);
  const link = findHostRunLink(folder, o.hostRunEntryOf, bounds);
  return { folder, top, homeDir: resolve(o.homeDir), scarloopHome: o.scarloopHome ? resolve(o.scarloopHome) : null,
    linkedRoots: linkedModuleRoots(top), secrets: secrets.files, secretsOver: secrets.over || link.over, hostRunLink: link.link };
}

/** The other worktrees of `top`'s repository (from <common>/worktrees/*\/gitdir), never top itself; [] for a plain project. */
export function builderSiblings(top: string): string[] {
  const wt = worktreeGitDirs(top);
  if (!wt) return [];
  const self = realOrNull(top) ?? top;
  const dir = join(wt.common, 'worktrees');
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: string[] = [];
  for (const n of names) {
    try {
      const at = dirname(resolve(dir, n, readFileSync(join(dir, n, 'gitdir'), 'utf8').trim()));
      const real = realOrNull(at) ?? at;
      if (real !== self && !out.includes(real)) out.push(real);
    } catch { /* not a worktree entry */ }
  }
  return out.sort();
}

/** The scratch of one builder run: private (0700), under the harness's own home, deleted at run end. */
export interface BuilderScratch { dir: string; tmp: string; home: string; npm: string }
const BUILDER_STARTED = Date.now();
/** This process's harness instance, written in each scratch's .owner. */
export const BUILDER_INSTANCE = `${process.pid}-${BUILDER_STARTED}-${randomBytes(6).toString('hex')}`;
const builderScratchRoot = (homeDir: string) => join(resolve(homeDir), '.cache', 'scarloop-build', 'builder');

export function makeBuilderScratch(homeDir: string, runId: string, instance: string = BUILDER_INSTANCE): BuilderScratch {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(runId)) throw new Error(`not a run id: ${runId}`);
  const root = builderScratchRoot(homeDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = join(root, `run-${runId}`);
  mkdirSync(dir, { mode: 0o700 }); // fails when it exists: a scratch always starts empty
  chmodSync(dir, 0o700);
  const s = { dir, tmp: join(dir, 'tmp'), home: join(dir, 'home'), npm: join(dir, 'npm') };
  for (const d of [s.tmp, s.home, s.npm]) mkdirSync(d, { mode: 0o700 });
  writeFileSync(join(dir, '.owner'), JSON.stringify({ pid: process.pid, instance, startedAt: BUILDER_STARTED }), { mode: 0o600, flag: 'wx' });
  return s;
}

export function removeBuilderScratch(s: BuilderScratch): void {
  if (basename(s.dir).startsWith('run-')) rmSync(s.dir, { recursive: true, force: true });
}

/** True only when `pid` is a process number that no longer exists (ESRCH); anything else keeps the folder. */
function pidGone(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try { process.kill(pid as number, 0); return false; } catch (e) { return (e as { code?: unknown }).code === 'ESRCH'; }
}

/**
 * Remove the run-* scratch folders under `<homeDir>/.cache/scarloop-build/builder` whose .owner names `instance` or a dead
 * pid. A folder with no readable .owner, a live other owner, or anything outside that folder is kept. Returns the names removed.
 */
export function sweepBuilderScratch(homeDir: string, instance: string): string[] {
  const root = builderScratchRoot(homeDir);
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const removed: string[] = [];
  for (const n of names) {
    if (!n.startsWith('run-')) continue;
    const dir = join(root, n);
    let owner: { pid?: unknown; instance?: unknown };
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      // m3: only a regular file (not a link, FIFO or device) of at most 4096 bytes is read; anything else keeps the folder.
      const o = lstatSync(join(dir, '.owner'));
      if (!o.isFile() || o.size > 4096) continue;
      owner = JSON.parse(readFileSync(join(dir, '.owner'), 'utf8'));
    } catch { continue; }
    if (owner?.instance !== instance && !pidGone(owner?.pid)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(n);
  }
  return removed;
}

/**
 * D4: the runner request for one builder command. Grants come from the PIN only; siblings and the main .git are re-read
 * here. Refused (throws) when the pin's walk hit its bound: what was not walked cannot be fenced.
 */
export function builderRequest(run: BuilderRun, exec: readonly string[], o: { scratch: BuilderScratch; hostRunPaths: readonly string[] }) {
  if (run.secretsOver) throw new Error(BUILDER_TOO_MANY_FILES);
  const { folder, top, homeDir } = run;
  const node = onPath('node');
  const prefix = nodePrefixRoots(node);
  const wt = worktreeGitDirs(top);
  const deny = [
    ...o.hostRunPaths.map((e) => join(folder, e.replace(/\/$/, ''))),
    join(top, '.scarloop'), join(homeDir, '.scarloop'), ...(run.scarloopHome ? [run.scarloopHome] : []),
    ...['.ssh', join('Library', 'Keychains'), '.aws', '.config', '.npmrc'].map((d) => join(homeDir, d)),
    // m4: node's global npmrc (it may hold registry tokens).
    ...prefix.map((d) => join(d, 'etc', 'npmrc')),
    wt ? wt.common : join(top, '.git'), ...builderSiblings(top), ...run.secrets,
  ];
  return {
    command: [...exec], cwd: folder,
    allow_read: [top, ...toolchainRead().filter((d) => existsSync(d)), ...prefix, ...run.linkedRoots.filter((r) => !prefix.includes(r))],
    allow_write: [folder, o.scratch.dir], network: false,
    env: {
      LANG: process.env.LANG ?? 'en_US.UTF-8', CI: '1', NO_COLOR: '1', PATH: [...(node ? [dirname(node)] : []), '/usr/bin', '/bin'].join(':'),
      TMPDIR: o.scratch.tmp, HOME: o.scratch.home, npm_config_cache: o.scratch.npm, npm_config_offline: 'true', npm_config_update_notifier: 'false',
    },
    protect_secrets: true,
    deny_paths: [...new Set(deny)],
    // Every host-run name is also denied for WRITING at any depth and in any letter case, and no link is made from
    // inside (a hard link reaches a file the path rules never name). deny_paths above stays (it also stops a read and
    // a removed link entry). An entry with a slash cannot be one segment: it stays a deny_paths entry only (none
    // today).
    deny_write_names: [...new Set(o.hostRunPaths.map((e) => e.replace(/\/$/, '')).filter((n) => n !== '' && !n.includes('/')))],
    deny_links: true,
    limits: { ...BUILDER_LIMITS },
  };
}

/**
 * D15 (d), §7 R11: the changed paths this computer would run or obey later (package files, *.config.* scripts, make and
 * lock files, anything under a scripts/ or .github/ folder), at any depth, case-folded; sorted, unique.
 */
const HOST_RUN_FILES = new Set(['package.json', 'makefile', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'cargo.lock']);
const HOST_RUN_DIRS = new Set(['scripts', '.github']);
export function hostRunTouched(paths: readonly string[]): string[] {
  const hit = (p: string) => {
    const segs = p.toLowerCase().split(/[\\/]/);
    const name = segs.pop() ?? '';
    return HOST_RUN_FILES.has(name) || /^.+\.config\.[cm]?[jt]s$/.test(name) || segs.some((s) => HOST_RUN_DIRS.has(s));
  };
  return [...new Set(paths.filter(hit))].sort();
}

// ----: the builder's command ---------------------------------------------------
//
// The facts and the run of ONE builder command. The decision is the rule (src/builder-command-rule.mjs) over these facts; the
// order of the steps, the locks, the signed lines and the budget are the harness's (src/builder-command.mjs). Nothing here
// decides anything and nothing here is reachable except through runBuilderCommand's own request: builderRequest, never runnerRequest.

/** D7a: a look (search or listing) has no write grant at all and a short wall. */
export const BUILDER_LOOK_WALL_MS = 10_000;
/** What is kept of a command's output: both streams at their caps (BUILDER_LIMITS), 1 MiB at most; the proof digests all of it. */
const BUILDER_KEPT_MAX = 2 * 512 * 1024;

/** B5 (D4, I7): the linked node_modules roots recomputed now equal the pinned ones (a belt: grants never come from the recomputed set). */
export function builderPinSame(run: BuilderRun): boolean {
  const now = [...linkedModuleRoots(run.top)].sort();
  const pinned = [...run.linkedRoots].sort();
  return now.length === pinned.length && now.every((p, i) => p === pinned[i]);
}

/**
 * What a builder is shown of a command's output, redacted PER LINE: a line that looks like a credential becomes a
 * placeholder and its neighbours stay (the function the harness uses on a whole string blanks all of it). A PEM
 * private key spans lines and only its header looks like a credential, so every line from a `BEGIN ... PRIVATE KEY`
 * header to its `END` line (or to the end of the text) is replaced too. Applied to the raw output BEFORE the head and
 * tail are cut and before anything is signed, so a secret cut across the head/tail edge cannot leave a readable half.
 */
export function redactShownLines(text: string): string {
  const lines = String(text ?? '').split('\n');
  const PLACEHOLDER = '[REDACTED:credential_pattern]';
  const hide = lines.map(() => false);
  let inBlock = false; // a PEM or PGP private key block: header to END
  let afterLabel = 0; // lines still to look at for a value on the line after its label (a blank line does not use one up)
  lines.forEach((line, i) => {
    if (inBlock) { hide[i] = true; if (PRIVATE_KEY_END.test(line)) inBlock = false; return; }
    if (PRIVATE_KEY_BEGIN.test(line)) { hide[i] = true; inBlock = !PRIVATE_KEY_END.test(line); return; }
    if (afterLabel > 0 && line.trim() !== '') { hide[i] = true; afterLabel = 0; return; }
    if (afterLabel > 0) afterLabel -= 1;
    if (HEADER_SECRET.test(line) || BEARER_SECRET.test(line) || QUOTED_BEARER.test(line)) hide[i] = true;
    if (VALUE_LABEL_AT_END.test(line)) afterLabel = 3;
  });
  // A token cut across two lines: the first line ends in a token that is still too short, or the last word of one line joined to
  // the first word of the next is a credential. Both lines go.
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const tail = /\S+$/.exec(lines[i])?.[0] ?? '';
    const head = /^\s*(\S+)/.exec(lines[i + 1])?.[1] ?? '';
    if (tail === '' || head === '') continue;
    const kind = findCredential(tail + head);
    if (PARTIAL_TOKEN.test(tail) || (kind !== null && kind !== 'high_entropy' && kind !== 'card_number' && findCredential(tail) === null)) { hide[i] = true; hide[i + 1] = true; }
  }
  return lines.map((line, i) => (hide[i] ? PLACEHOLDER : redactCredentialText(line.replace(URL_PASSWORD, `$1:${PLACEHOLDER}@`)))).join('\n');
}
// Shapes the runtime's own detector does not know (a line-based pass over a command's output).
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/;
const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY( BLOCK)?-----/;
/** `scheme://user:password@host`: the password is blanked (the user and host stay); an empty user (`redis://:pw@h`) and an `@` inside the password are covered. */
const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^\s/@:]*):[^\s/]*@/gi;
/** An Authorization, Cookie or Set-Cookie header with a value. */
const HEADER_SECRET = /\bauthorization\s*[:=]\s*\S|(?:^|[\s<>])(?:set-)?cookie\s*:\s*\S/i;
/** `Bearer` and a token that is not a plain word, or any token after a quote opened just before `Bearer`. */
const BEARER_SECRET = /\bbearer\s+["'`]?(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{2,}/i;
const QUOTED_BEARER = /["'`]\s*bearer\s+[^\s"'`]+/i;
/** A line that ends at a label whose value is on the next line. */
const VALUE_LABEL_AT_END = /(?:\b(?:authorization|(?:access|auth|api|secret|refresh|bearer|private)[ _-]?(?:token|key)|token|secret|password|passwd|cookie)\s*[:=]\s*|\bbearer\s*[:=]?\s*)$/i;
/** A GitHub token that ends the line before it is complete (a full one is 36 characters after the prefix; a fine-grained one is longer). */
const PARTIAL_TOKEN = /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{0,35}|github_pat_[A-Za-z0-9_]{0,81})$/;

/** D4a, §15.2 again under the lock: the secret files under the top and the host-run link of the folder, with the same bounds as the pin. */
export function rewalkBuilder(run: BuilderRun, hostRunEntryOf: (rel: string) => string | null, b: WalkBounds = {}):
  { secrets: string[]; hostRunLink: BuilderRun['hostRunLink']; over: boolean } {
  const s = findSecretFiles(run.top, b);
  const l = findHostRunLink(run.folder, hostRunEntryOf, b);
  return { secrets: s.files, hostRunLink: l.link, over: s.over || l.over };
}

export interface BuilderLineFacts {
  readOnly: boolean; hasGit: boolean; judgeIrreversible: boolean; judgeRun: boolean; judgeWhy: string; serverScript: boolean; exec: string[]; programs: string[];
}
const SERVER_SCRIPT = /(^|:)(dev|start|serve|watch|preview|storybook)$/;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** The program of a simple command as the rule names it: `npm exec` and `pnpm dlx` are programs of their own (the download hint). */
const programOf = (words: string[]): string => {
  const base = basename(words[0] ?? '');
  return (base === 'npm' || base === 'pnpm' || base === 'yarn') && (words[1] === 'exec' || words[1] === 'dlx') ? `${base} ${words[1]}` : base;
};

/**
 * §3.1 `line(id, n)`: the judge's own verdict on one command (a builder run's judge: opts.builder with the PINNED roots) and the
 * facts the rule reads that the judge does not state: any git among the commands, a server or watcher script, the programs.
 */
export function builderLineFacts(run: BuilderRun, a: { command: string; args?: string[] }): BuilderLineFacts {
  const v = judgeShell(run.folder, a, { builder: { pinnedRoots: run.linkedRoots } });
  const simple: string[][] = [];
  if (a.args !== undefined) simple.push([a.command, ...a.args]);
  else {
    try { for (const c of parseCommandLine(a.command).commands) simple.push(c.words.map((w) => w.text)); } catch { /* the judge refused the line already */ }
  }
  const server = simple.some((w) => PACKAGE_MANAGERS.has(basename(w[0] ?? '')) && (SERVER_SCRIPT.test(w[1] ?? '') && w[1] !== 'run' ? true : w[1] === 'run' && SERVER_SCRIPT.test(w[2] ?? '')));
  return {
    readOnly: v.readOnly === true, hasGit: simple.some((w) => basename(w[0] ?? '') === 'git'), judgeIrreversible: v.irreversible === true,
    judgeRun: v.run === true, judgeWhy: String(v.why ?? ''), serverScript: server, exec: v.exec ? [...v.exec] : [], programs: simple.map(programOf),
  };
}

/**
 * D8 step (5) and D10: run one judged command through the sandbox with the builder profile (builderRequest, never runnerRequest)
 * and finish it with the SAME function as the shell.run handler (finishCommand). `look` (D7a): no write grant, a short wall.
 * `limits` overrides single limits (a test seam: the harness passes deps.builderLimits). `signal` stops the run: the runner's whole
 * group is killed. Throws ProjectBoundaryError('COMMAND_REFUSED') when the sandbox could not run it (never a quiet success) and
 * ProjectBoundaryError('PROTECTED_PATH') when the command changed a protected file. Returns the shared result plus the counts.
 */
export async function runBuilderCommand(run: BuilderRun, exec: readonly string[], o: { scratch: BuilderScratch; hostRunPaths: readonly string[]; binary: string;
  command: string; args: string[]; why: string; look?: boolean; signal?: AbortSignal; limits?: Partial<typeof BUILDER_LIMITS> }) {
  const req = builderRequest(run, exec, { scratch: o.scratch, hostRunPaths: o.hostRunPaths });
  const request = { ...req, ...(o.look ? { allow_write: [] as string[] } : {}),
    limits: { ...req.limits, ...(o.look ? { wall_ms: BUILDER_LOOK_WALL_MS } : {}), ...(o.limits ?? {}) } };
  const r = await runSandboxed(request, { binary: o.binary, ...(o.signal ? { signal: o.signal } : {}), env: { [SANDBOX_FLAG]: process.env[SANDBOX_FLAG] === 'false' ? 'false' : 'true' } });
  if (r.error) throw new ProjectBoundaryError('COMMAND_REFUSED', `the sandbox did not run it: ${r.error.code}`);
  const value = finishCommand(run.folder, r, { command: o.command, args: o.args, why: o.why, maxChars: BUILDER_KEPT_MAX, denyLinks: request.deny_links === true });
  return { value, durationMs: r.duration_ms, signal: r.signal, stdoutBytes: r.stdout_bytes, stderrBytes: r.stderr_bytes, truncated: r.stdout_truncated || r.stderr_truncated };
}
// ---- end -----------------------------------------------------------------------------------------------------

async function runInRunner(binary: string, root: string, exec: readonly string[], gitWrite = false) {
  prepareLinkedModuleWriteRoots(root);
  await fsp.mkdir(join(BUILD_CACHE, 'cargo'), { recursive: true });
  await fsp.mkdir(join(BUILD_CACHE, 'tmp'), { recursive: true });
  // The CLI's rule: the runner is on unless switched off with exactly "false" (sandbox.mjs sandboxEnabled).
  return runSandboxed(runnerRequest(root, exec, gitWrite), { binary, env: { [SANDBOX_FLAG]: process.env[SANDBOX_FLAG] === 'false' ? 'false' : 'true' } });
}

/**
 * An owner-reviewed executable skill (skill-tools.ts), through the same runner and the same request as shell.run. A
 * skill reviewed as a READ gets no write access to the project at all (the OS denies it, not this code); `extraRead`
 * is the person's own skills folder, where a user skill's program lives. Returns the result, the project changes, and
 * the first protected path the run changed (Linux cannot deny inside an allowed folder), or null.
 */
export async function runSkillInRunner(binary: string, root: string, exec: readonly string[], o: { readOnly: boolean; extraRead: readonly string[] }) {
  await fsp.mkdir(join(BUILD_CACHE, 'cargo'), { recursive: true });
  await fsp.mkdir(join(BUILD_CACHE, 'tmp'), { recursive: true });
  const req = runnerRequest(root, exec, false);
  const request = { ...req, allow_read: [...req.allow_read, ...o.extraRead], allow_write: o.readOnly ? [BUILD_CACHE] : req.allow_write };
  const r = await runSandboxed(request, { binary, env: { [SANDBOX_FLAG]: process.env[SANDBOX_FLAG] === 'false' ? 'false' : 'true' } });
  const changes = projectChanges(root, r.files_changed);
  const touched = [...changes.created, ...changes.modified, ...changes.deleted].map((f) => relative(root, resolve(root, f)).split(sep).join('/'));
  return { r, changes, touched, protectedHit: touched.find((f) => SECRET.test(f) || isControlPath(root, resolve(root, f))) ?? null };
}

/**
 * Rehearsal (world model, 2026-11-11): judge and run a shell.run's arguments in ANOTHER folder (a clone of the
 * project), through the same rules and the same runner. The line is judged again for that folder, so every path in
 * the rebuilt script points into the clone; the runner may write only there. Returns null when the line is refused
 * there (then nothing ran).
 */
export async function runIn(binary: string, folder: string, a: { command: string; args?: string[] }) {
  const v = judgeShell(folder, a);
  if (!v.run || !v.exec) return null;
  const r = await runInRunner(binary, folder, v.exec, v.gitWrite === true);
  // Project-relative, like git's paths (the runner reports absolute ones).
  const rel = (list: string[]) => list.map((p) => relative(folder, resolve(folder, p)).split(sep).join('/'));
  const c = projectChanges(folder, r.files_changed);
  return { exitCode: r.exit_code, timedOut: r.timed_out, error: r.error, changed: { created: rel(c.created), modified: rel(c.modified), deleted: rel(c.deleted), truncated: c.truncated } };
}

/**
 * Everything the `shell.run` handler does AFTER the runner answered, in ONE function that the handler and the
 * builder's `runBuilderCommand` both call, so the two can never disagree about what a result means: the
 * protected-path check (a run that changed a protected path is a failure, never "done"), the output, the proof
 * (`sha256("exit:N\n" + output)`, observed only: a timeout has none) and the project's own changed files.
 * `repeated(resultKey, changed)` tells whether this exact command already gave this exact result in this run (the
 * handler's repeat note); a caller with no such tracker passes nothing. `maxChars` cuts the output (default
 * MAX_OUTPUT_CHARS). Throws ProjectBoundaryError('PROTECTED_PATH') when the command changed a protected file.
 */
export function finishCommand(root: string, r: { exit_code: number | null; timed_out: boolean; stdout: string; stderr: string; duration_ms?: number;
  files_changed: { created: string[]; modified: string[]; deleted: string[]; truncated: boolean }; sandbox: unknown },
  o: { command: string; args: string[]; why: string; gitWrite?: boolean; approved?: boolean; maxChars?: number; denyLinks?: boolean;
    repeated?: (resultKey: string, changed: boolean) => boolean }) {
  // Belt and braces where the OS cannot deny inside an allowed folder (Linux Landlock): a run that changed a
  // protected path is reported as a failure, never as done.
  const touched = [...r.files_changed.created, ...r.files_changed.modified, ...r.files_changed.deleted].map((f) => relative(root, resolve(root, f)).split(sep).join('/'));
  const hit = touched.find((f) => (SECRET.test(f) || isControlPath(root, resolve(root, f))) && !(o.gitWrite && /^(.*\/)?\.git(\/|$)/.test(f)));
  if (hit) {
    const err = new ProjectBoundaryError('PROTECTED_PATH', `the command changed a protected file (${hit}); not counted as done`);
    err.ran = { filesChanged: projectChanges(root, r.files_changed), durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null };
    throw err;
  }
  const raw = (r.stdout + (r.stderr ? (r.stdout ? '\n' : '') + r.stderr : '')).slice(0, o.maxChars ?? MAX_OUTPUT_CHARS);
  // Under deny_links a failed link call (npm install makes symlinks) says why, in one closed sentence. The exit status
  // is the runner's.
  const linkRefused = o.denyLinks === true && r.exit_code !== null && r.exit_code !== 0 && !r.timed_out
    && /EPERM|Operation not permitted/i.test(raw) && /symlink|\blink\b|\bln:/i.test(raw);
  const output = linkRefused ? `${raw}${raw.endsWith('\n') || raw === '' ? '' : '\n'}${LINKS_REFUSED_HINT}` : raw;
  // What the command did is observed, not claimed: the runner's exit code and output are the evidence, and only
  // an observed exit (not a timeout) is a confirmed verification. The proof digests the exit code with the output.
  const observed = r.exit_code !== null && !r.timed_out;
  const repeated = o.repeated ? o.repeated(`${r.exit_code}\n${output}`, touched.length > 0) : false;
  return {
    ran: true, command: o.command, args: o.args, exitCode: r.exit_code, timedOut: r.timed_out, output, why: o.why,
    ...(o.approved ? { irreversible: true, approvedBy: 'person' } : {}),
    ...(repeated ? { note: REPEAT_NOTE } : {}),
    // Only the project's files count as the command's changes; the runner also reports its other writable
    // folders (the build cache), which other runs share.
    filesChanged: projectChanges(root, r.files_changed), sandbox: r.sandbox,
    ...(observed ? { verification: { status: 'confirmed', proof: 'sha256:' + sha(`exit:${r.exit_code}\n${output}`) } } : {}),
  };
}

/** The closed words added to a builder command that failed on a link call. */
export const LINKS_REFUSED_HINT = 'links are refused in builder runs';

/** Where the sandbox runner binary is, or null (then no command runs). */
export type RunnerSource = () => string | null;

/**
 * A repeat nudge for commands (2026-11-11, tinykv run): weaker models re-ran `cat Cargo.toml`, `ls -a` and `git log`
 * dozens of times. The agent's own loop-stop covers read tools only, and shell.run is a write. So, per run: when the
 * same command comes again, nothing in the project changed since (no file.write/edit, no command that changed files),
 * and its output is the same, the result says so. It still runs every time (never replayed); this only tells the model.
 */
export const REPEAT_NOTE = 'You already ran this exact command in this run and nothing in the project changed since: same output. Use it and take the next step.';
function repeatTracker() {
  const runs = new Map<string, { gen: number; seen: Map<string, string> }>();
  const runOf = (ctx: unknown) => {
    const key = (ctx as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
    if (typeof key !== 'string') return null;
    const id = key.replace(/:[^:]*$/, '');
    let r = runs.get(id);
    if (!r) {
      r = { gen: 0, seen: new Map() };
      runs.set(id, r);
      if (runs.size > 20) runs.delete(runs.keys().next().value!);
    }
    return r;
  };
  return {
    changed(ctx: unknown) { const r = runOf(ctx); if (r) r.gen++; },
    /** true when this exact command, at this project state, gave this exact result before in the run. */
    repeated(ctx: unknown, command: string, result: string, changedFiles: boolean): boolean {
      const r = runOf(ctx);
      if (!r) return false;
      const was = r.seen.get(command);
      const now = `${r.gen}:${sha(result)}`;
      if (changedFiles) { r.gen++; r.seen.delete(command); return false; }
      if (r.seen.size > 200) r.seen.clear();
      r.seen.set(command, now);
      return was === now;
    },
  };
}

/**
 * HD-2 read-before-edit, in code (harness-design papers 2609.00006 / 2609.20804: a rule written only in the prompt is
 * a wish; one coding agent's edit tool claimed this check and its code had none). Per run: file.edit, and file.write
 * over an existing file, need a file.read of that file in this run, and the file must still be exactly what was read
 * (sha-256 of the whole file). A command or another step that changed it since means: read it again. file.write and
 * file.edit record what they wrote. Creating a new file needs no read. A call with no run key (the harness's own
 * reads) is not tracked and not checked.
 */
/**
 * The run's own key from a tool call's idempotency key. The gateway hands each handler `${runKey}:${digest16}`
 * (gateway.ts intentKeyFor); harness-design.test.mjs pins this against intentKeyFor, so a format change goes red.
 */
export function runKeyOf(ctx: unknown): string | null {
  const key = (ctx as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
  return typeof key === 'string' ? key.replace(/:[^:]*$/, '') : null;
}

function readTracker() {
  const runs = new Map<string, Map<string, { sha: string; full: boolean }>>();
  const runOf = (ctx: unknown) => {
    const id = runKeyOf(ctx);
    if (id === null) return null;
    let r = runs.get(id);
    if (!r) {
      r = new Map();
      runs.set(id, r);
      if (runs.size > 20) runs.delete(runs.keys().next().value!);
    }
    return r;
  };
  return {
    /** The run has seen this exact content of `rel`: all of it (`full`), or only some lines of it. */
    saw(ctx: unknown, rel: string, content: Uint8Array | string, full: boolean) {
      const r = runOf(ctx);
      if (!r) return;
      if (r.size > 2000) r.clear();
      const was = r.get(rel);
      const s = sha(content);
      // A partial read after a full one of the same content keeps "full".
      r.set(rel, { sha: s, full: full || (was !== undefined && was.sha === s && was.full) });
    },
    /**
     * Throws unless the run read `rel` and it has not changed since; a file that does not exist passes (it is new).
     * Replacing the whole file (`needFull`) needs a read of all of it; an edit of an exact, unique text needs only
     * the lines it quotes.
     */
    async check(ctx: unknown, rel: string, abs: string, needFull = false) {
      const r = runOf(ctx);
      if (!r || !existsSync(abs)) return;
      const was = r.get(rel);
      if (was === undefined) throw new ProjectBoundaryError('NOT_READ', `read ${rel} with file.read in this run before changing it (look before you change)`);
      if (sha(await fsp.readFile(abs)) !== was.sha) throw new ProjectBoundaryError('CHANGED_SINCE_READ', `${rel} changed since you read it (a command or another step changed it): read it again with file.read, then change it`);
      if (needFull && !was.full) throw new ProjectBoundaryError('NOT_READ', `read all of ${rel} with file.read (no line range) before replacing the whole file, or change part of it with file.edit`);
    },
  };
}

/**
 * A person's yes to ONE irreversible shell.run call (ask mode). The ask wrapper (local-runtime askBeforeChanges)
 * opens it right before that call reaches the gateway and withdraws it when the call returns; the shell.run handler
 * takes it. One yes = one run of that exact line in that project. Never stored, never remembered, never in the
 * model's arguments: only the wrapper, which holds the person's answer, can open one.
 */
export interface PersonApprovals {
  allow(root: string, a: { command?: unknown; args?: unknown }): object;
  has(root: string, a: { command?: unknown; args?: unknown }): boolean;
  take(root: string, a: { command?: unknown; args?: unknown }): boolean;
  release(token: object): void;
}
export function personApprovals(): PersonApprovals {
  const open = new Map<string, Set<object>>();
  const keyOf = (root: string, a: { command?: unknown; args?: unknown }) =>
    JSON.stringify([root, String(a?.command ?? ''), Array.isArray(a?.args) ? a.args.map(String) : null]);
  const drop = (key: string, token: object) => {
    const set = open.get(key);
    if (!set) return;
    set.delete(token);
    if (set.size === 0) open.delete(key);
  };
  const keys = new WeakMap<object, string>();
  return {
    allow(root, a) {
      const key = keyOf(root, a);
      const token = {};
      keys.set(token, key);
      open.set(key, (open.get(key) ?? new Set()).add(token));
      return token;
    },
    has: (root, a) => (open.get(keyOf(root, a))?.size ?? 0) > 0,
    take(root, a) {
      const key = keyOf(root, a);
      const token = open.get(key)?.values().next().value;
      if (token === undefined) return false;
      drop(key, token);
      return true;
    },
    release(token) { const key = keys.get(token); if (key !== undefined) drop(key, token); },
  };
}

/** Said with an irreversible refusal: why nothing ran and how a person approves it. */
export const IRREVERSIBLE_HOW = '. Nothing ran: a command that cannot be undone needs a person\'s yes every time, and it is never remembered. '
  + 'In full auto nobody is asked: switch to ask mode (Shift+Tab) and approve it there, or run it yourself';

export function codingTools(getRoot: RootSource, getRunner: RunnerSource = () => null, getRlm: RlmSource = () => null, getCheckpoints: CheckpointWriterSource = () => null,
  approvals: PersonApprovals | null = null, opts: { scratchDb?: boolean; searchBudget?: { ms?: number; bytes?: number; now?: () => number };
    listBudget?: { ms?: number; now?: () => number }; walkMaxEntries?: number } = {}): ToolDefinition<any>[] {
  /** The walk's entry limit for file.search and file.list (tests pass a small one). */
  const walkMax = opts.walkMaxEntries ?? WALK_MAX_ENTRIES;
  /** The checkpointed write for this project, when the harness keeps a shadow history. */
  const checkpointOf = (root: string, rel: string, context: unknown, tool: string) => {
    const writer = getCheckpoints();
    return writer ? { writer, root, rel, meta: { run: runKeyOf(context), tool } } : undefined;
  };
  const repeats = repeatTracker();
  const reads = readTracker();
  const tools: ToolDefinition<any>[] = [
    {
      name: 'file.read',
      description: 'Read a text file in the project folder. Optional line range (1-based). '
        + 'For a file too big to read whole, or a whole folder, pass a question instead: it is answered by RLM (the text stays '
        + 'out of your context, is searched with code in a sandbox and with bounded helper questions) and you get the answer. '
        + 'A question covers up to 2 MiB of text; a folder over that is read in a fixed order up to the limit and the answer says where it stopped. '
        + 'A folder question skips and counts binary files (binary = a NUL byte in its first 8 KiB). '
        + 'A question with a line range works on a file of any size.',
      // Parse-time boundary check, the same one file.write has: a refused read is DENIED gateway.ARGS_INVALID with the
      // reason, not a READ line.
      argsSchema: bounded({ path: relPath, fromLine: z.number().int().min(1).optional(), toLine: z.number().int().min(1).optional(),
        question: z.string().min(1).max(4000).optional() }, (a) => { insideProject(rootOf(getRoot), a.path); return null; }),
      vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 180_000, resultBudgetChars: READ_RESULT_BUDGET,
      handler: async ({ args: a, context, signal }: { args: { path: string; fromLine?: number; toLine?: number; question?: string }; context?: any; signal?: AbortSignal }) => {
        if (a.question !== undefined) {
          // RLM: the question about a large file or folder. The text never comes back; the answer does.
          const ask = getRlm();
          if (!ask) throw new ProjectBoundaryError('NOT_FOUND', 'questions about large text need the RLM (a project folder and the sandbox runner)');
          const root = rootOf(getRoot);
          const { rel } = insideProject(root, a.path);
          // A line range narrows the text the question is about (2026-11-11: it was ignored, so a question about
          // lines 4004-8005 was answered about the whole file). The range is passed as part of the source ref.
          const ranged = a.fromLine !== undefined || a.toLine !== undefined;
          const ref = ranged ? `${rel}#L${a.fromLine ?? 1}-${a.toLine ?? ''}` : rel;
          const r = await ask(ref, a.question, context, signal ?? new AbortController().signal);
          // F2: what of the text the answer is about (all of it, a line range, or a folder up to where it stopped).
          return { path: rel, question: a.question, answer: r.answer, coverage: r.coverage, rlm: { treeId: r.treeId, tokens: r.spend.tokens, allowance: r.allowance.tokens } };
        }
        const { abs, rel } = insideProject(rootOf(getRoot), a.path);
        if (!existsSync(abs)) throw new ProjectBoundaryError('NOT_FOUND', `${rel} does not exist`);
        // Over MAX_FILE_BYTES: only a line range, and only up to MAX_EDIT_BYTES (the whole file never comes back).
        const size = statSync(abs).size;
        const ranged = a.fromLine !== undefined || a.toLine !== undefined;
        if (size > MAX_FILE_BYTES && (!ranged || size > MAX_EDIT_BYTES)) {
          // F4: the ways forward, each as a call that works as written (JSON.stringify keeps a path with quotes
          // valid).
          const call = (tool: string, args: object) => `${tool} ${JSON.stringify(args)}`;
          const ranged20k = call('file.read', { path: rel, fromLine: 1, toLine: 20000, question: '…' });
          const questionLimit = `(a question covers at most ${RLM_CONTEXT_BYTES} bytes of text)`;
          // code.search only for a file the index parses (its extension, at most INDEX_PARSE_BYTES).
          const indexed = INDEXED_EXTENSIONS.has(extname(rel).toLowerCase()) && size <= INDEX_PARSE_BYTES;
          const findName = indexed ? `; find a name in it: ${call('code.search', { kind: 'definition', query: '…' })} (the index holds the first 200 symbols of each file)` : '';
          // Minor 6: over the RLM's limit a whole-file question would be refused, so the ranged one is printed.
          const ask = size > RLM_CONTEXT_BYTES
            ? `ask about part of it: ${ranged20k} ${questionLimit}`
            : `ask a question about it: ${call('file.read', { path: rel, question: '…' })}`;
          throw new ProjectBoundaryError('TOO_LARGE', size > MAX_EDIT_BYTES
            ? `${rel} is over ${MAX_EDIT_BYTES} bytes: questions only: file.read returns none of its lines; `
              + `ask about it or a line range of it: ${ranged20k} ${questionLimit}${findName}; the file is ${size} bytes`
            : `${rel} is over ${MAX_FILE_BYTES} bytes: read a line range: ${call('file.read', { path: rel, fromLine: 1, toLine: 2000 })} `
              + `(a read returns at most ${MAX_READ_CHARS} characters and says where it stopped); ${ask}${findName}; the file is ${size} bytes`);
        }
        const body = await fsp.readFile(abs);
        const lines = body.toString('utf8').split('\n');
        const from = a.fromLine ?? 1;
        const asked = Math.min(a.toLine ?? lines.length, lines.length);
        // A read over MAX_READ_CHARS ends at the last WHOLE line that fits, says so, and names the call that goes on.
        let to = asked;
        let length = 0;
        let fits = from - 1;
        for (let i = from - 1; i < asked; i++) {
          const add = lines[i].length + (i > from - 1 ? 1 : 0);
          if (length + add > MAX_READ_CHARS) break;
          length += add;
          fits = i + 1;
        }
        let text: string;
        let coverage: string;
        let next: { tool: 'file.read'; args: { path: string; fromLine: number; toLine: number } } | undefined;
        const cut = asked >= from && fits < asked;
        if (from > lines.length) {
          // A read from past the last line said "returned lines 7000-6502"; it says what is there.
          text = '';
          coverage = `the file has ${lines.length} lines: nothing at line ${from} or after`;
        } else if (!cut) {
          text = lines.slice(from - 1, to).join('\n');
          coverage = `returned lines ${from}-${to}`;
        } else if (fits === from - 1) {
          // One line alone is over the limit: its first MAX_READ_CHARS characters, and a question about it.
          to = from;
          text = lines[from - 1].slice(0, MAX_READ_CHARS);
          if (to < asked) next = { tool: 'file.read', args: { path: rel, fromLine: to + 1, toLine: asked } };
          // The call that goes on is in the coverage too, not only in `next`.
          coverage = `line ${to} is over ${MAX_READ_CHARS} characters: returned its first ${MAX_READ_CHARS}; ask a question about it: `
            + `file.read ${JSON.stringify({ path: rel, fromLine: to, toLine: to, question: '…' })}`
            + (next ? `; continue with file.read ${JSON.stringify(next.args)}` : '');
        } else {
          to = fits;
          text = lines.slice(from - 1, to).join('\n');
          next = { tool: 'file.read', args: { path: rel, fromLine: to + 1, toLine: asked } };
          coverage = `returned lines ${from}-${to} of the ${from}-${asked} asked (the ${MAX_READ_CHARS}-character limit); continue with file.read ${JSON.stringify(next.args)}`;
        }
        reads.saw(context, rel, body, from === 1 && to === lines.length && !cut);
        return { coverage, path: rel, lines: lines.length, fromLine: from, toLine: to, text, truncated: cut, ...(next ? { next } : {}) };
      },
    },
    {
      name: 'file.list',
      description: 'List files and folders in the project (recursive; skips node_modules, .git, build output). '
        + 'At most 300 entries (and about 23,000 characters) per call; a longer listing says how many there are and how to continue.',
      argsSchema: bounded({ path: relPath.optional(), after: afterPath.optional() }, (a) => { if (a.path !== undefined) insideProject(rootOf(getRoot), a.path); return null; }),
      // The count walk may take LIST_TIME_MS; the call gets a margin over it so the walk's own stop is what reports.
      vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: LIST_TIME_MS + 5_000, resultBudgetChars: OUTPUT_RESULT_BUDGET,
      handler: async ({ args: a }: { args: { path?: string; after?: string } }) => {
        const root = rootOf(getRoot);
        const { abs, rel } = insideProject(root, a.path ?? '.');
        // F1: one walk lists the first MAX_LIST entries and counts the whole scope, under a time limit.
        const ms = opts.listBudget?.ms ?? LIST_TIME_MS;
        const now = opts.listBudget?.now ?? Date.now;
        const w = await walkProject(root, abs, { after: a.after, deadline: now() + ms, now, maxEntries: walkMax });
        const total = w.complete ? w.entries.length : null;
        // A page of the first n entries. What the model must not lose (coverage, the stop, the continue call) comes
        // FIRST and the entries LAST, and the page is sized (fitPage) so the whole result is never cut.
        const build = (n: number) => {
          const files = w.entries.slice(0, n);
          const cut = n < w.entries.length;
          const last = files.length ? files[files.length - 1] : (a.after ?? null);
          const stopped: ListStop | undefined = !cut && w.complete ? undefined : {
            limit: cut ? 'entries' : w.limit === 'entries' ? 'listing' : 'time', after: last,
            continue: { tool: 'file.list', args: { ...(a.path !== undefined ? { path: a.path } : {}), ...(last !== null ? { after: last } : {}) } },
          };
          // What this page covers of the protected entries and unreadable folders: up to its last entry (the rest is the continuation's).
          const part = walkPart(w, stopped ? n - 1 : Infinity);
          const unreadableDirs = { count: part.dirs.length, first: part.dirs.slice(0, 5) };
          const complete = !stopped && part.dirs.length === 0;
          const coverage = listCoverage({ listed: n, total, stopped, path: a.path, after: a.after, protected: part.protected, unreadableDirs }, ms, walkMax);
          return { coverage, truncated: Boolean(stopped), complete, ...(stopped ? { stopped } : {}), path: rel, listed: n, total,
            protected: part.protected, ...(part.dirs.length ? { unreadableDirs } : {}), scope: SEARCH_SCOPE, files };
        };
        return fitPage(Math.min(MAX_LIST, w.entries.length), build, (i) => JSON.stringify(w.entries[i]).length);
      },
    },
    {
      name: 'file.search',
      description: 'Search the project files for a plain text string (case-insensitive). Returns path:line: text. '
        + 'It searches every file in scope in a fixed order; a stop is reported with where it stopped and the exact call to continue.',
      argsSchema: bounded({ text: z.string().min(1).max(200), path: relPath.optional(), after: afterPath.optional(), afterLine: z.number().int().min(1).optional() }, (a) => {
        if (a.path !== undefined) insideProject(rootOf(getRoot), a.path);
        if (a.afterLine !== undefined && a.after === undefined) return 'afterLine needs after (the file it is a line of)';
        return null;
      }),
      vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 30_000, resultBudgetChars: OUTPUT_RESULT_BUDGET,
      handler: async ({ args: a }: { args: { text: string; path?: string; after?: string; afterLine?: number } }) => {
        const root = rootOf(getRoot);
        const ms = opts.searchBudget?.ms ?? SEARCH_TIME_MS;
        const maxBytes = opts.searchBudget?.bytes ?? SEARCH_READ_BYTES;
        const now = opts.searchBudget?.now ?? Date.now;
        const deadline = now() + ms;
        const { abs, rel } = insideProject(root, a.path ?? '.');
        const after = a.after?.replace(/\/+$/, '');
        // The file a hit-cap stop ended in is searched again from afterLine+1; the walk lists only what sorts after it.
        const resumeLine = after !== undefined && a.afterLine !== undefined ? a.afterLine : undefined;
        const list: string[] = [];
        /** Per file in `list`: its index in the walk's entries (-1: not listed by the walk: a file path, or the resumed file). */
        const at: number[] = [];
        let walk: ProjectWalk | null = null;
        const st = statSync(abs);
        if (st.isFile()) {
          // A file as the path searches that one file (2026-11-12, found in a driven run: it silently found nothing).
          const one = relative(root, abs).split(sep).join('/');
          if (after === undefined || compareProjectPaths(one, after) > 0 || (resumeLine !== undefined && one === after)) { list.push(one); at.push(-1); }
        } else if (!st.isDirectory()) {
          // A FIFO, socket or device.
          throw new ProjectBoundaryError('NOT_FOUND', `${rel} is not a regular file or folder`);
        } else {
          // The walk gets at most half the time, so a stopped listing still leaves time to search what it listed.
          walk = await walkProject(root, abs, { after, deadline: deadline - Math.ceil(ms / 2), now, maxEntries: walkMax });
          walk.entries.forEach((e, i) => { if (!e.endsWith('/')) { list.push(e); at.push(i); } });
          if (resumeLine !== undefined && resumesIn(root, abs, after!)) { list.unshift(after!); at.unshift(-1); }
        }
        const listedAll = walk === null || walk.complete;
        /** The walk's last entry (a folder or a file); where a continuation starts when the walk itself stopped. */
        const lastWalked = walk && walk.entries.length ? walk.entries[walk.entries.length - 1] : null;
        const needle = a.text.toLowerCase();
        const hits: string[] = [];
        /** Files done without being searched, by why (protected ones are the walk's, counted per page below). */
        const sk = { tooLarge: 0, binary: 0, unreadable: 0, utf16: 0 };
        const tooLargePaths: string[] = [];
        const utf16Paths: string[] = [];
        let searched = 0;
        let readBytes = 0;
        // Where a continuation starts: the last file done (searched or skipped), with the line when it is the resumed
        // file not yet done; `j` = its index in the walk's entries (-1: none), for what of the walk this page covers.
        type Mark = { after: string | null; afterLine?: number; j: number };
        let mark: Mark = after === undefined ? { after: null, j: -1 } : { after, ...(resumeLine !== undefined ? { afterLine: resumeLine } : {}), j: -1 };
        /** At each hit: the state a page ending at that hit reports. */
        const snaps: { mark: Mark; searched: number; sk: typeof sk; tl: number; u16: number }[] = [];
        let limit: SearchStop['limit'] | null = null;
        // `done`: files this call has finished (searched or skipped). The time and read-budget stops apply only once
        // it is at least 1: a call always moves `after` forward, so a chain of continuations always ends.
        let done = 0;
        for (let k = 0; k < list.length; k++, done++) {
          const f = list[k];
          if (k > 0 && k % 200 === 0) await new Promise((r) => setImmediate(r));
          if (done > 0 && now() >= deadline) { limit = 'time'; break; }
          // Each file passes the same boundary as file.read before it is opened. This per-file check is what stops a read
          // outside the project when a folder was swapped for a symlink between the walk and the read (LP-32).
          let full: string;
          let size: number;
          try { full = insideProject(root, f).abs; size = statSync(full).size; } catch { sk.unreadable++; mark = { after: f, j: at[k] }; continue; }
          if (size > MAX_FILE_BYTES) { sk.tooLarge++; if (tooLargePaths.length < 5) tooLargePaths.push(f); mark = { after: f, j: at[k] }; continue; }
          if (done > 0 && readBytes + size > maxBytes) { limit = 'bytes'; break; }
          let buf: Buffer;
          try { buf = readFileSync(full); } catch { sk.unreadable++; mark = { after: f, j: at[k] }; continue; }
          readBytes += size;
          // A UTF-16 byte-order mark (FF FE or FE FF): text this search cannot read as UTF-8, said as such (not as binary).
          if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
            sk.utf16++; if (utf16Paths.length < 5) utf16Paths.push(f); mark = { after: f, j: at[k] }; continue;
          }
          if (buf.includes(0)) { sk.binary++; mark = { after: f, j: at[k] }; continue; }
          searched++;
          const body = buf.toString('utf8');
          if (body.toLowerCase().includes(needle)) {
            const lines = body.split('\n');
            const from = resumeLine !== undefined && k === 0 && f === after ? resumeLine : 0;
            for (let i = from; i < lines.length; i++) {
              const line = lines[i];
              if (!line.toLowerCase().includes(needle)) continue;
              // A line cut at 200 characters is marked as cut.
              hits.push(`${f}:${i + 1}: ${line.length > 200 ? line.slice(0, 200) + '…' : line}`);
              const here: Mark = { after: f, afterLine: i + 1, j: at[k] };
              snaps.push({ mark: here, searched, sk: { ...sk }, tl: tooLargePaths.length, u16: utf16Paths.length });
              if (hits.length >= MAX_HITS) { limit = 'hits'; mark = here; break; }
            }
            if (limit) break;
          }
          mark = { after: f, j: at[k] };
        }
        // The listing stopped (its deadline or its entry limit): whatever was listed is searched, the rest is for the
        // continuation. Every listed file is done, so the continuation starts after the walk's last entry (it may be a
        // folder whose contents were not listed: then no file was searched, and `after` still moves forward).
        if (!limit && !listedAll) {
          limit = walk!.limit === 'entries' ? 'listing' : 'time';
          if (lastWalked !== null) mark = { after: lastWalked, j: walk!.entries.length - 1 };
        }
        const files = listedAll ? list.length + (walk?.protected ?? 0) : null;
        // A page of the first n hits. n below hits.length: the page was cut by its size, so it is a `hits` stop at hit n,
        // reporting the counts as they were at that hit. What the model must not lose comes FIRST, the hits LAST.
        const build = (n: number) => {
          const s = n < hits.length ? snaps[n - 1] : null;
          const m = s ? s.mark : mark;
          const lim = s ? 'hits' as const : limit;
          const cnt = s ? s.sk : sk;
          const nSearched = s ? s.searched : searched;
          const tl = s ? tooLargePaths.slice(0, s.tl) : tooLargePaths;
          const u16 = s ? utf16Paths.slice(0, s.u16) : utf16Paths;
          // Protected files and unreadable folders are counted only for the part this page covers (up to where it
          // stopped), so page 1's "N files not searched" equals what the continuation counts as its files.
          const part = walkPart(walk, lim === null ? Infinity : m.j);
          const skipped: SearchSkipped = { tooLarge: cnt.tooLarge, binary: cnt.binary, protected: part.protected, unreadable: cnt.unreadable,
            utf16: cnt.utf16, folders: part.dirs.length };
          const stopped: SearchStop | undefined = lim === null ? undefined : {
            limit: lim, after: m.after, ...(m.afterLine !== undefined ? { afterLine: m.afterLine } : {}),
            continue: { tool: 'file.search', args: { text: a.text, ...(a.path !== undefined ? { path: a.path } : {}),
              ...(m.after !== null ? { after: m.after } : {}), ...(m.afterLine !== undefined ? { afterLine: m.afterLine } : {}) } },
          };
          // Complete only when nothing that could hold text was stopped or skipped (protected and binary do not count).
          const complete = !stopped && cnt.tooLarge === 0 && cnt.unreadable === 0 && cnt.utf16 === 0 && part.dirs.length === 0;
          const folderPaths = part.dirs.slice(0, 5);
          const coverage = searchCoverage({ hits: n, complete, searched: nSearched, files, skipped, tooLargePaths: tl, utf16Paths: u16, folderPaths,
            stopped, path: a.path, after }, { ms, bytes: maxBytes, entries: walkMax });
          return { coverage, truncated: Boolean(stopped), complete, ...(stopped ? { stopped } : {}), text: a.text, searched: nSearched, files, skipped,
            tooLargePaths: tl, ...(u16.length ? { utf16Paths: u16 } : {}), ...(folderPaths.length ? { unreadableFolders: folderPaths } : {}),
            scope: SEARCH_SCOPE, hits: hits.slice(0, n) };
        };
        return fitPage(hits.length, build, (i) => JSON.stringify(hits[i]).length);
      },
    },
    {
      name: 'file.write',
      description: 'Create or replace a text file in the project folder with the full content given. It is read back after writing.',
      argsSchema: bounded({ path: relPath, content: z.string().max(MAX_FILE_BYTES), expect: expectation({ created: z.boolean().optional() }) }, (a) => { insideProject(rootOf(getRoot), a.path); return null; }),
      vendor: 'scarloop', riskClass: 'reversible_write', reversibility: 'reversible', governedBy: CODE_FILES_TABLE, timeoutMs: 10_000,
      undo: { toolName: 'file.write' },
      handler: async ({ args: a, context }: { args: { path: string; content: string }; context?: unknown }) => {
        const { abs, rel } = insideProject(rootOf(getRoot), a.path);
        await reads.check(context, rel, abs, true);
        repeats.changed(context);
        const existed = existsSync(abs);
        const written = await writeVerified(abs, a.content, MAX_FILE_BYTES, checkpointOf(rootOf(getRoot), rel, context, 'file.write'));
        reads.saw(context, rel, a.content, true);
        return { path: rel, created: !existed, bytes: Buffer.byteLength(a.content), ...written };
      },
    },
    {
      name: 'file.edit',
      description: 'Replace one exact piece of text in a project file with new text. The old text must appear exactly once. Read back after.',
      argsSchema: bounded({ path: relPath, oldText: z.string().min(1).max(MAX_FILE_BYTES), newText: z.string().max(MAX_FILE_BYTES), expect: expectation({}) }, (a) => { insideProject(rootOf(getRoot), a.path); return null; }),
      vendor: 'scarloop', riskClass: 'reversible_write', reversibility: 'reversible', governedBy: CODE_FILES_TABLE, timeoutMs: 10_000,
      undo: { toolName: 'file.write' },
      handler: async ({ args: a, context }: { args: { path: string; oldText: string; newText: string }; context?: unknown }) => {
        const { abs, rel } = insideProject(rootOf(getRoot), a.path);
        repeats.changed(context);
        if (!existsSync(abs)) throw new ProjectBoundaryError('NOT_FOUND', `${rel} does not exist`);
        if (statSync(abs).size > MAX_EDIT_BYTES) throw new ProjectBoundaryError('TOO_LARGE', `${rel} is over ${MAX_EDIT_BYTES} bytes`);
        await reads.check(context, rel, abs);
        const before = await fsp.readFile(abs, 'utf8');
        const count = before.split(a.oldText).length - 1;
        if (count !== 1) throw new ProjectBoundaryError(count === 0 ? 'NOT_FOUND' : 'NOT_UNIQUE', `the old text appears ${count} times in ${rel}; it must appear exactly once`);
        const after = before.replace(a.oldText, () => a.newText);
        const written = await writeVerified(abs, after, MAX_EDIT_BYTES, checkpointOf(rootOf(getRoot), rel, context, 'file.edit'));
        reads.saw(context, rel, after, true);
        return { path: rel, ...written };
      },
    },
    {
      // Several files in one step, all or nothing. Every new content is computed first (an edit whose old text is not
      // there exactly once changes nothing), then each file is written and read back. A failed write or read-back puts
      // every file already changed back as it was and removes new files.
      name: 'file.patch',
      description: 'Change several project files in one step, all or nothing. Each change is {path, content} (create or '
        + 'replace the whole file) or {path, oldText, newText} (replace text that appears exactly once). Every file is read '
        + 'back; if one fails, every file already changed is put back and new files are removed.',
      argsSchema: bounded({ changes: z.array(z.object({ path: relPath, content: z.string().max(MAX_FILE_BYTES).optional(),
        oldText: z.string().min(1).max(MAX_FILE_BYTES).optional(), newText: z.string().max(MAX_FILE_BYTES).optional() }).strict())
        .min(1).max(MAX_PATCH_FILES), expect: expectation({}) }, (a) => {
        const root = rootOf(getRoot);
        const seen = new Set<string>();
        for (const c of a.changes) {
          const { rel } = insideProject(root, c.path);
          if (seen.has(rel)) return `${rel} appears twice: put both changes to one file in one change`;
          seen.add(rel);
          const whole = typeof c.content === 'string';
          const edit = typeof c.oldText === 'string' && typeof c.newText === 'string';
          if (whole === edit || (whole && (c.oldText !== undefined || c.newText !== undefined))) return `${rel}: give either content, or oldText and newText`;
        }
        return null;
      }),
      vendor: 'scarloop', riskClass: 'reversible_write', reversibility: 'reversible', governedBy: CODE_FILES_TABLE, timeoutMs: 30_000,
      // A patch is undone by a patch that writes every file's old content back (and removes the files it created).
      undo: { toolName: 'file.patch' },
      handler: async ({ args: a, context }: { args: { changes: { path: string; content?: string; oldText?: string; newText?: string }[] }; context?: unknown }) => {
        const root = rootOf(getRoot);
        repeats.changed(context);
        // Plan every change before touching any file.
        const plan: { rel: string; abs: string; before: Buffer | null; after: string; limit: number }[] = [];
        for (const c of a.changes) {
          const { abs, rel } = insideProject(root, c.path);
          const existed = existsSync(abs);
          if (typeof c.content === 'string') {
            await reads.check(context, rel, abs, true);
            plan.push({ rel, abs, before: existed ? await fsp.readFile(abs) : null, after: c.content, limit: MAX_FILE_BYTES });
            continue;
          }
          if (!existed) throw new ProjectBoundaryError('NOT_FOUND', `${rel} does not exist`);
          if (statSync(abs).size > MAX_EDIT_BYTES) throw new ProjectBoundaryError('TOO_LARGE', `${rel} is over ${MAX_EDIT_BYTES} bytes`);
          await reads.check(context, rel, abs);
          const before = await fsp.readFile(abs);
          const text = before.toString('utf8');
          const count = text.split(c.oldText!).length - 1;
          if (count !== 1) throw new ProjectBoundaryError(count === 0 ? 'NOT_FOUND' : 'NOT_UNIQUE', `the old text appears ${count} times in ${rel}; it must appear exactly once (nothing was changed)`);
          plan.push({ rel, abs, before, after: text.replace(c.oldText!, () => c.newText!), limit: MAX_EDIT_BYTES });
        }
        // Write and read back each file (through the CS-2 history when one is kept); on the first failure, undo every
        // file already written.
        const done: { rel: string; abs: string; before: Buffer | null }[] = [];
        const files: { path: string; created: boolean; expectedDigest: string; readbackDigest: string | null }[] = [];
        try {
          for (const p of plan) {
            done.push(p);
            const w = await patchWriter(p.abs, p.after, p.limit, checkpointOf(root, p.rel, context, 'file.patch'));
            if (!w.match) throw new ProjectBoundaryError('CHANGED_SINCE_READ', `${p.rel} did not read back as written`);
            files.push({ path: p.rel, created: p.before === null, expectedDigest: w.expectedDigest, readbackDigest: w.readbackDigest });
          }
        } catch (e) {
          const undone: string[] = [];
          for (const d of done.reverse()) {
            try {
              if (d.before === null) await fsp.rm(d.abs, { force: true });
              else {
                // A file the history recorded is put back THROUGH the history, so /checkpoints shows the rollback as
                // its own entry and never lists a write that is no longer on disk. (A created file is removed without
                // an entry: the history writer has no removal yet.)
                const back = checkpointOf(root, d.rel, context, 'file.patch.rollback');
                if (back) {
                  const r = back.writer(back.root, back.rel, d.before, back.meta);
                  if (!r.match) throw new Error(`${d.rel} did not read back as put back`);
                } else { await fsp.writeFile(d.abs + '.scarloop-tmp', d.before); await fsp.rename(d.abs + '.scarloop-tmp', d.abs); }
              }
              undone.push(d.rel);
            } catch { /* reported below: a file that could not be put back is named */ }
          }
          const left = done.map((d) => d.rel).filter((r) => !undone.includes(r));
          throw new ProjectBoundaryError(e instanceof ProjectBoundaryError ? e.code : 'CHANGED_SINCE_READ',
            `file.patch failed (${(e as Error).message}); every file was put back${left.length ? ` EXCEPT ${left.join(', ')}` : ''}`);
        }
        for (const p of plan) reads.saw(context, p.rel, p.after, true);
        const proof = sha(files.map((f) => `${f.path}:${f.readbackDigest}`).join('\n'));
        return { files, verification: { status: 'confirmed', proof: 'sha256:' + proof } };
      },
    },
    {
      name: 'shell.run',
      description: 'Run a command in the project folder: a command line in command (like "npm test && git status" or "ls src | head"), '
        + 'or one program in command with its arguments in args. Lines may join commands with && || ; | and redirect into project files; '
        + 'no $ variables, $( ) or backticks. Every command in the line is checked: read-only commands, node/python files, npm/pnpm test and run, '
        + 'git status/diff/log run; local git steps run in a line of git commands only (git init, add, commit -m, branch, switch -c, merge, tag; '
        + 'no force, reset, clean or config); cargo build/test/run/check/clippy/fmt and cargo new --vcs none run offline; '
        + 'rm, mv, cp, mkdir, touch run only on files inside the project; network commands (curl, npm install, git push, cargo install) '
        + 'and anything unknown are refused. Runs in a sandbox with no network, 60 s limit.',
      argsSchema: bounded({ command: z.string().min(1).max(MAX_COMMAND_LINE), args: z.array(z.string().max(2000)).max(100).optional(),
        expect: expectation({ exitCode: z.number().int().min(0).max(255).optional(), changes: z.array(relPath).max(50).optional() }) }, (a) => {
        const root = rootOf(getRoot);
        const v = judgeShell(root, a);
        if (v.run) return null;
        // An irreversible line passes here only with a person's open yes to this exact call (the handler takes it).
        if (v.irreversible && v.exec && approvals?.has(root, a)) return null;
        return 'refused: ' + v.why + (v.irreversible && v.exec ? IRREVERSIBLE_HOW : '');
      }),
      // A command cannot be undone in general: a committing write, decided by its own rule row and the code above.
      vendor: 'scarloop', riskClass: 'committing_write', reversibility: 'compensatable', governedBy: CODE_FILES_TABLE, timeoutMs: COMMAND_TIMEOUT_MS + 5_000,
      resultBudgetChars: OUTPUT_RESULT_BUDGET,
      handler: async ({ args: a, context }: { args: { command: string; args?: string[] }; context?: unknown }) => {
        const root = rootOf(getRoot);
        const argv = a.args ?? [];
        const verdict = judgeShell(root, a);
        // An irreversible line runs only on a person's yes to THIS call, taken here (one yes, one run).
        const approved = !verdict.run && verdict.irreversible === true && Boolean(verdict.exec) && approvals !== null && approvals.take(root, a);
        // Refused before anything runs: a failure the gateway records, never a quiet success.
        if ((!verdict.run && !approved) || !verdict.exec) {
          throw new ProjectBoundaryError('COMMAND_REFUSED', verdict.why + (verdict.irreversible && verdict.exec ? IRREVERSIBLE_HOW : ''));
        }
        const binary = getRunner();
        if (!binary) throw new ProjectBoundaryError('COMMAND_REFUSED', 'no sandbox runner on this computer, so no command runs (build crates/scarloop-sandbox)');
        const r = await runInRunner(binary, root, verdict.exec, verdict.gitWrite === true);
        if (r.error) throw new ProjectBoundaryError('COMMAND_REFUSED', `the sandbox did not run it: ${r.error.code}`);
        // Everything after the runner call is ONE function (finishCommand), also used by the builder's command.
        return finishCommand(root, r, {
          command: a.command, args: argv, why: verdict.why, gitWrite: verdict.gitWrite === true, approved,
          repeated: (resultKey, changed) => repeats.repeated(context, JSON.stringify([a.command, argv]), resultKey, changed),
        });
      },
    },
  ];
  // fix: db.scratch_test is offered ONLY when the caller asks for it ({ scratchDb: true }). One more tool in every
  // coding run pushed it over MAX_VISIBLE_TOOLS (libs/agent-runtime/src/context-discipline.ts) into tool search.
  if (!opts.scratchDb) return tools;
  tools.push(
    {
      // The project's test command against a throwaway Postgres (runtime/scratch-db.ts). Judged exactly as shell.run,
      // but an irreversible line has no approval path here: only a line that runs on its own runs.
      name: 'db.scratch_test',
      description: 'Run the project\'s test command against a throwaway local Postgres. The project\'s SQL migrations (the .sql files '
        + 'in migrations, in name order) are applied as a role with no special powers, then the test connects as scratch_app over one '
        + 'unix socket (PGHOST, PGUSER and PGDATABASE are set). command and args follow the same rules as shell.run. No network, '
        + 'macOS only, and nothing is kept: the database is deleted after the run.',
      argsSchema: bounded({ command: z.string().min(1).max(MAX_COMMAND_LINE), args: z.array(z.string().max(2000)).max(100).optional(),
        migrations: relPath.optional() }, (a) => {
        const root = rootOf(getRoot);
        const v = judgeShell(root, a);
        if (v.run !== true) return 'refused: ' + v.why;
        const { abs, rel } = insideProject(root, a.migrations ?? 'migrations');
        if (!existsSync(abs) || !statSync(abs).isDirectory()) return `refused: the migrations folder ${rel} does not exist in the project`;
        return null;
      }),
      // live pilot 2: still a committing write (the test command may write in the project), but each call is a fresh
      // observation of the folder as it is now, so the same command twice is never a replay (the guard runs it broken,
      // then restored).
      vendor: 'scarloop', riskClass: 'committing_write', reversibility: 'compensatable', governedBy: CODE_FILES_TABLE,
      replayOnIntentKey: false,
      // The cluster's start, migrations and stop get 60 s on top of the command's own limit.
      timeoutMs: COMMAND_TIMEOUT_MS + 5_000 + 60_000,
      resultBudgetChars: OUTPUT_RESULT_BUDGET,
      handler: async ({ args: a }: { args: { command: string; args?: string[]; migrations?: string } }) => {
        const root = rootOf(getRoot);
        const verdict = judgeShell(root, a);
        if (verdict.run !== true || !verdict.exec) throw new ProjectBoundaryError('COMMAND_REFUSED', verdict.why);
        const { abs: migrationsDir, rel } = insideProject(root, a.migrations ?? 'migrations');
        if (!existsSync(migrationsDir) || !statSync(migrationsDir).isDirectory()) throw new ProjectBoundaryError('NOT_FOUND', `the migrations folder ${rel} does not exist in the project`);
        const binary = getRunner();
        if (!binary) throw new ProjectBoundaryError('COMMAND_REFUSED', 'no sandbox runner on this computer, so no command runs (build crates/scarloop-sandbox)');
        // Loaded when used: scratch-db.ts imports runnerRequest from this file.
        const { runScratchDbTest } = await import('./scratch-db.js');
        const r = await runScratchDbTest({ root, testCmd: verdict.exec, migrationsDir, binary });
        if (r.status === 'unavailable') throw new ProjectBoundaryError('COMMAND_REFUSED', r.why);
        const output = r.tail.slice(0, MAX_OUTPUT_CHARS);
        return {
          ran: true, command: a.command, args: a.args ?? [], exitCode: r.exitCode, output, why: verdict.why,
          filesChanged: { created: [], modified: [], deleted: [] },
          scratch: { status: r.status, why: r.why },
          // The same proof as shell.run's, so the same read-back checks it. Confirmed: an observed exit, or a could_not_run
          // code itself observed (a migration that failed before any test ran has no exit: its proof digests "exit:null").
          ...(r.exitCode !== null || r.status === 'could_not_run' ? { verification: { status: 'confirmed', proof: 'sha256:' + sha(`exit:${r.exitCode}\n${output}`) } } : {}),
        };
      },
    },
  );
  return tools;
}
