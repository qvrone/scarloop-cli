/**
 * Bounded literal search over /workspace, inside the sandbox.
 *
 * A fixed searcher walks from an O_DIRECTORY|O_NOFOLLOW fd of /workspace (or a
 * validated subdirectory), holding one directory fd per depth level. It never
 * follows a symlink (entries that are links are skipped, every open is
 * O_NOFOLLOW), skips `.git` and `node_modules`, stays on the workspace
 * filesystem, reads only regular files up to a size limit, skips files that
 * look binary (a NUL in the first 8 KiB), and stops at fixed visit, depth and
 * match limits. The query is a literal string, never a pattern, so a model
 * cannot supply a catastrophic regular expression.
 *
 * Output is JSON lines, bounded on the host side as well. A result the host
 * cannot validate as a workspace path is dropped rather than passed on.
 */
import { runDockerCaptureStdout } from './docker-cli.js';
import { IsolatedExecutionError } from './types.js';
import { WORKSPACE_ROOT } from './sandbox-constants.js';
import { validateWorkspaceRelativePath } from './workspace-path.js';
import type { ArtifactIoContext } from './workspace-artifact.js';

export interface WorkspaceSearchOptions {
  /** Workspace-relative directory to search under. Defaults to the root. */
  under?: string;
  maxResults?: number;
  caseInsensitive?: boolean;
}

export interface WorkspaceSearchMatch {
  relativePath: string;
  line: number;
  text: string;
}

export interface WorkspaceSearchResult {
  matches: WorkspaceSearchMatch[];
  /** True when a visit, depth, size or result limit cut the search short. */
  truncated: boolean;
  filesScanned: number;
}

export const MAX_SEARCH_QUERY_LENGTH = 256;
export const MAX_SEARCH_RESULTS = 200;
const MAX_VISITS = 10_000;
const MAX_DEPTH = 32;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE_CHARS = 300;
const EXIT_NOT_FOUND = 3;
const EXIT_INVALID = 4;
const EXIT_BAD_ARGS = 64;

/** Arguments: hex(query), hex(under or ''), max results, 1|0 case-insensitive. */
export const WORKSPACE_SEARCHER = [
  "'use strict';",
  "const fs = require('fs'), C = fs.constants;",
  "const fail = (code, msg) => { try { fs.writeSync(2, msg + '\\n'); } catch (e) {} process.exit(code); };",
  "const raw = Buffer.from(process.argv[1] || '', 'hex').toString('utf8');",
  "const under = Buffer.from(process.argv[2] || '', 'hex').toString('utf8');",
  "const maxResults = Number(process.argv[3]), ci = process.argv[4] === '1';",
  `if (!raw || raw.length > ${MAX_SEARCH_QUERY_LENGTH} || !Number.isSafeInteger(maxResults) || maxResults < 1) fail(${EXIT_BAD_ARGS}, 'bad arguments');`,
  'const query = ci ? raw.toLowerCase() : raw;',
  "const SKIP = new Set(['.git', 'node_modules']);",
  'const DIR = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;',
  "const at = (fd, name) => '/proc/self/fd/' + fd + '/' + name;",
  'let root;',
  `try { root = fs.openSync(${JSON.stringify(WORKSPACE_ROOT)}, DIR); } catch (e) { fail(${EXIT_INVALID}, 'workspace root unavailable'); }`,
  'const rootDev = fs.fstatSync(root, { bigint: true }).dev;',
  "let start = root, prefix = '';",
  "for (const s of (under ? under.split('/') : [])) {",
  `  if (!s || s === '.' || s === '..' || SKIP.has(s)) fail(${EXIT_BAD_ARGS}, 'bad directory');`,
  `  let next; try { next = fs.openSync(at(start, s), DIR); } catch (e) { fail(e.code === 'ENOENT' ? ${EXIT_NOT_FOUND} : ${EXIT_INVALID}, 'directory: ' + e.code); }`,
  '  fs.closeSync(start); start = next;',
  `  if (fs.fstatSync(start, { bigint: true }).dev !== rootDev) fail(${EXIT_INVALID}, 'left the workspace filesystem');`,
  "  prefix += s + '/';",
  '}',
  'let visits = 0, scanned = 0, found = 0, truncated = false;',
  'const emit = (o) => fs.writeSync(1, JSON.stringify(o) + "\\n");',
  'const scanFile = (dirFd, name, rel) => {',
  '  let fd; try { fd = fs.openSync(at(dirFd, name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY); } catch (e) { return; }',
  '  try {',
  '    const st = fs.fstatSync(fd, { bigint: true });',
  '    if (!st.isFile() || st.dev !== rootDev) return;',
  `    if (st.size > ${MAX_FILE_BYTES}n) { truncated = true; return; }`,
  '    const buf = Buffer.alloc(Number(st.size)); let off = 0;',
  '    while (off < buf.length) { const n = fs.readSync(fd, buf, off, buf.length - off, off); if (n === 0) break; off += n; }',
  '    if (buf.subarray(0, 8192).includes(0)) return;',
  '    scanned++;',
  "    const lines = buf.subarray(0, off).toString('utf8').split('\\n');",
  '    for (let i = 0; i < lines.length; i++) {',
  '      const hay = ci ? lines[i].toLowerCase() : lines[i];',
  '      if (!hay.includes(query)) continue;',
  `      emit({ p: rel, l: i + 1, t: lines[i].replace(/\\r$/, '').slice(0, ${MAX_LINE_CHARS}) });`,
  '      if (++found >= maxResults) { truncated = true; return; }',
  '    }',
  '  } finally { fs.closeSync(fd); }',
  '};',
  'const walk = (dirFd, rel, depth) => {',
  `  if (depth > ${MAX_DEPTH}) { truncated = true; return; }`,
  "  let entries; try { entries = fs.readdirSync('/proc/self/fd/' + dirFd, { withFileTypes: true }); } catch (e) { return; }",
  '  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));',
  '  for (const ent of entries) {',
  '    if (found >= maxResults) { truncated = true; return; }',
  `    if (++visits > ${MAX_VISITS}) { truncated = true; return; }`,
  '    if (SKIP.has(ent.name) || ent.isSymbolicLink()) continue;',
  '    if (ent.isDirectory()) {',
  '      let sub; try { sub = fs.openSync(at(dirFd, ent.name), DIR); } catch (e) { continue; }',
  '      try { if (fs.fstatSync(sub, { bigint: true }).dev === rootDev) walk(sub, rel + ent.name + "/", depth + 1); } finally { fs.closeSync(sub); }',
  '      if (truncated && found >= maxResults) return;',
  '    } else if (ent.isFile()) scanFile(dirFd, ent.name, rel + ent.name);',
  '  }',
  '};',
  'walk(start, prefix, 0);',
  'emit({ done: true, truncated, scanned });',
].join('\n');

export async function searchWorkspace(
  ctx: ArtifactIoContext,
  query: string,
  options: WorkspaceSearchOptions = {},
): Promise<WorkspaceSearchResult> {
  if (typeof query !== 'string' || query.length === 0 || query.length > MAX_SEARCH_QUERY_LENGTH || query.includes('\0') || query.includes('\n')) {
    throw new IsolatedExecutionError('ARGUMENT_INVALID', `query must be 1-${MAX_SEARCH_QUERY_LENGTH} characters on one line`);
  }
  const under = options.under === undefined || options.under === '' ? '' : validateWorkspaceRelativePath(options.under);
  if (under.split('/').some((s) => s === '.git' || s === 'node_modules')) {
    throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'cannot search inside .git or node_modules');
  }
  const maxResults = Math.min(Math.max(1, Math.floor(options.maxResults ?? 50)), MAX_SEARCH_RESULTS);
  const maxStdoutBytes = (maxResults + 1) * (MAX_LINE_CHARS * 4 + 600);
  const captured = await runDockerCaptureStdout(
    ctx.dockerBinary,
    [
      'exec', '--user', ctx.user, '--workdir', '/', ctx.containerId,
      'node', '-e', WORKSPACE_SEARCHER,
      Buffer.from(query, 'utf8').toString('hex'),
      Buffer.from(under, 'utf8').toString('hex'),
      String(maxResults),
      options.caseInsensitive ? '1' : '0',
    ],
    { timeoutMs: 60_000, maxStdoutBytes },
  );
  if (captured.spawnFailed || captured.timedOut) {
    throw new IsolatedExecutionError('WORKSPACE_SEARCH_FAILED', 'workspace search did not complete');
  }
  if (captured.exitCode === EXIT_NOT_FOUND) throw new IsolatedExecutionError('ARTIFACT_NOT_FOUND', 'search directory does not exist');
  if (captured.exitCode === EXIT_BAD_ARGS) throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'search arguments were refused');
  if (captured.exitCode !== 0) throw new IsolatedExecutionError('WORKSPACE_SEARCH_FAILED', 'workspace search failed');

  const matches: WorkspaceSearchMatch[] = [];
  let summary: { truncated: boolean; scanned: number } | null = null;
  for (const line of captured.stdout.toString('utf8').split('\n')) {
    if (!line) continue;
    let row: { p?: unknown; l?: unknown; t?: unknown; done?: unknown; truncated?: unknown; scanned?: unknown };
    try { row = JSON.parse(line); } catch { continue; }
    if (row.done === true) {
      summary = { truncated: row.truncated === true, scanned: Number(row.scanned) || 0 };
      continue;
    }
    if (typeof row.p !== 'string' || typeof row.t !== 'string' || !Number.isSafeInteger(row.l)) continue;
    try {
      matches.push({ relativePath: validateWorkspaceRelativePath(row.p), line: row.l as number, text: row.t });
    } catch {
      // A file name outside the workspace path alphabet: not addressable by the other tools, so not reported.
    }
    if (matches.length >= maxResults) break;
  }
  // A missing summary line means the output was cut off: report it as truncated, never as complete.
  return { matches, truncated: summary ? summary.truncated || captured.truncated : true, filesScanned: summary?.scanned ?? 0 };
}
