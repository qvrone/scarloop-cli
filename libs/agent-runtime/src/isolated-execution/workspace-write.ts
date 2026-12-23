/**
 * revision-checked create/replace of one regular file inside /workspace.
 *
 * Same discipline as `workspace-artifact.ts`, for the same reason: checking a
 * path and then writing it in separate calls is a race the sandboxed code wins.
 * So the whole write is one `docker exec -i` of a fixed writer that never
 * resolves the path as a string. It walks from an O_DIRECTORY|O_NOFOLLOW fd of
 * /workspace one segment at a time (`/proc/self/fd/<fd>/<seg>`), and:
 *
 *   - refuses `.git` as any segment, and any ancestor BELOW the root that
 *     contains a `.git` entry (a nested repository, gitlink or submodule), so
 *     neither repository metadata nor another repository's tree is writable
 *   - refuses a target that is a symlink or any non-regular file, and never
 *     renames onto one (the target is re-checked immediately before rename)
 *   - `create` requires the target to be absent; missing ancestors are made
 *     with mkdir under the held fd, never by path
 *   - `replace` requires a regular file whose bytes hash to `expectedSha256`
 *     (a stale read, or a second application of the same edit, fails here)
 *   - content arrives on stdin, bounded by `maxBytes`; it is written to an
 *     O_EXCL|O_NOFOLLOW temp file in the same directory, fsynced, then renamed
 *   - `replace` keeps the file's permission bits; `create` is 0644
 *
 * Limit, stated plainly (as for the reader): the writer runs as the sandbox
 * uid, so code already running in the sandbox could interfere with it. The
 * guarantee is about the path --- no link or swapped path is ever followed ---
 * and about the precondition the caller asked for.
 */
import { createHash } from 'node:crypto';
import { runDockerWithStdin } from './docker-cli.js';
import { IsolatedExecutionError } from './types.js';
import { WORKSPACE_ROOT } from './sandbox-constants.js';
import { validateWorkspaceRelativePath } from './workspace-path.js';
import type { ArtifactIoContext } from './workspace-artifact.js';

export const DEFAULT_MAX_WRITE_BYTES = 1024 * 1024;

export type WorkspaceWritePrecondition =
  | { kind: 'create' }
  | { kind: 'replace'; expectedSha256: string };

export interface WorkspaceWriteResult {
  relativePath: string;
  sha256: string;
  byteLength: number;
  /** Permission bits of the written file, e.g. 0o644. */
  mode: number;
}

const EXIT_NOT_FOUND = 3;
const EXIT_INVALID = 4;
const EXIT_EXISTS = 5;
const EXIT_TOO_LARGE = 6;
const EXIT_STALE = 7;
const EXIT_NESTED = 8;
const EXIT_BAD_PATH = 64;

const RESULT_PATTERN = /^SCARLOOP-WRITE-1 (\d{1,15}) ([0-9a-f]{64}) ([0-7]{1,4})$/;

/** Arguments: hex(UTF-8 relative path), create|replace, expected sha256 or '-', max bytes. Content on stdin. */
export const WORKSPACE_FILE_WRITER = [
  "'use strict';",
  "const fs = require('fs'), C = fs.constants, crypto = require('crypto');",
  "const fail = (code, msg) => { try { fs.writeSync(2, msg + '\\n'); } catch (e) {} process.exit(code); };",
  "const segs = Buffer.from(process.argv[1] || '', 'hex').toString('utf8').split('/');",
  'const mode = process.argv[2], expected = process.argv[3], max = Number(process.argv[4]);',
  `if (!Number.isSafeInteger(max) || max < 0 || (mode !== 'create' && mode !== 'replace')) fail(${EXIT_BAD_PATH}, 'bad arguments');`,
  `if (mode === 'replace' && !/^[0-9a-f]{64}$/.test(expected)) fail(${EXIT_BAD_PATH}, 'bad expected hash');`,
  `for (const s of segs) if (!s || s === '.' || s === '..' || s.includes('\\0') || s.toLowerCase() === '.git') fail(${EXIT_BAD_PATH}, 'bad path');`,
  'const chunks = []; let total = 0; const chunk = Buffer.alloc(65536);',
  'for (;;) {',
  '  let n;',
  "  try { n = fs.readSync(0, chunk, 0, chunk.length, null); } catch (e) { if (e.code === 'EAGAIN') continue; if (e.code === 'EOF') break; throw e; }",
  '  if (n === 0) break;',
  `  total += n; if (total > max) fail(${EXIT_TOO_LARGE}, 'content too large');`,
  '  chunks.push(Buffer.from(chunk.subarray(0, n)));',
  '}',
  'const data = Buffer.concat(chunks);',
  'const DIR = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;',
  'let dir;',
  `try { dir = fs.openSync(${JSON.stringify(WORKSPACE_ROOT)}, DIR); } catch (e) { fail(${EXIT_INVALID}, 'workspace root unavailable'); }`,
  'const rootDev = fs.fstatSync(dir, { bigint: true }).dev;',
  "const at = (name) => '/proc/self/fd/' + dir + '/' + name;",
  `const nested = () => { try { fs.lstatSync(at('.git')); return true; } catch (e) { if (e.code === 'ENOENT') return false; fail(${EXIT_INVALID}, 'cannot inspect directory'); } };`,
  'for (let i = 0; i < segs.length - 1; i++) {',
  '  let next;',
  '  try { next = fs.openSync(at(segs[i]), DIR); }',
  '  catch (e) {',
  "    if (e.code === 'ENOENT' && mode === 'create') {",
  `      try { fs.mkdirSync(at(segs[i]), 0o755); next = fs.openSync(at(segs[i]), DIR); } catch (e2) { fail(${EXIT_INVALID}, 'cannot create directory: ' + (e2 && e2.code)); }`,
  `    } else fail(e.code === 'ENOENT' ? ${EXIT_NOT_FOUND} : ${EXIT_INVALID}, 'ancestor: ' + (e && e.code));`,
  '  }',
  '  fs.closeSync(dir); dir = next;',
  `  if (fs.fstatSync(dir, { bigint: true }).dev !== rootDev) fail(${EXIT_INVALID}, 'ancestor left the workspace filesystem');`,
  `  if (nested()) fail(${EXIT_NESTED}, 'path is inside a nested repository or submodule');`,
  '}',
  'const name = segs[segs.length - 1];',
  'let st = null;',
  `try { st = fs.lstatSync(at(name), { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') fail(${EXIT_INVALID}, 'target: ' + e.code); }`,
  'let fileMode = 0o644;',
  "if (mode === 'create') {",
  `  if (st) fail(${EXIT_EXISTS}, 'target already exists');`,
  '} else {',
  `  if (!st) fail(${EXIT_NOT_FOUND}, 'target does not exist');`,
  `  if (!st.isFile()) fail(${EXIT_INVALID}, 'target is not a regular file');`,
  `  if (st.dev !== rootDev) fail(${EXIT_INVALID}, 'target is not on the workspace filesystem');`,
  '  let fd;',
  `  try { fd = fs.openSync(at(name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY); } catch (e) { fail(${EXIT_INVALID}, 'target: ' + e.code); }`,
  '  const fst = fs.fstatSync(fd, { bigint: true });',
  `  if (!fst.isFile() || fst.ino !== st.ino) fail(${EXIT_STALE}, 'target changed');`,
  `  if (fst.size > BigInt(max)) fail(${EXIT_TOO_LARGE}, 'existing target too large');`,
  '  const cur = Buffer.alloc(Number(fst.size)); let off = 0;',
  `  while (off < cur.length) { const n = fs.readSync(fd, cur, off, cur.length - off, off); if (n === 0) fail(${EXIT_STALE}, 'target shrank'); off += n; }`,
  '  fs.closeSync(fd);',
  `  if (crypto.createHash('sha256').update(cur).digest('hex') !== expected) fail(${EXIT_STALE}, 'target does not match the expected revision');`,
  '  fileMode = Number(fst.mode) & 0o777;',
  '}',
  "const tmp = '.scarloop-write-' + crypto.randomBytes(8).toString('hex');",
  'const drop = () => { try { fs.unlinkSync(at(tmp)); } catch (e) {} };',
  'let out;',
  `try { out = fs.openSync(at(tmp), C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, fileMode); } catch (e) { fail(${EXIT_INVALID}, 'temp: ' + e.code); }`,
  'try { fs.fchmodSync(out, fileMode); let w = 0; while (w < data.length) w += fs.writeSync(out, data, w); fs.fsyncSync(out); fs.closeSync(out); }',
  `catch (e) { try { fs.closeSync(out); } catch (e2) {} drop(); fail(${EXIT_INVALID}, 'write failed'); }`,
  'let again = null;',
  `try { again = fs.lstatSync(at(name), { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') { drop(); fail(${EXIT_INVALID}, 'target: ' + e.code); } }`,
  "if ((mode === 'create' && again) || (mode === 'replace' && (!again || !again.isFile() || again.ino !== st.ino))) {",
  `  drop(); fail(${EXIT_STALE}, 'target changed during write');`,
  '}',
  `try { fs.renameSync(at(tmp), at(name)); } catch (e) { drop(); fail(${EXIT_INVALID}, 'rename failed'); }`,
  'try { fs.fsyncSync(dir); } catch (e) {}',
  "const sha = crypto.createHash('sha256').update(data).digest('hex');",
  "fs.writeSync(1, 'SCARLOOP-WRITE-1 ' + data.length + ' ' + sha + ' ' + fileMode.toString(8) + '\\n');",
].join('\n');

function writeError(exitCode: number | null): IsolatedExecutionError {
  switch (exitCode) {
    case EXIT_NOT_FOUND:
      return new IsolatedExecutionError('WORKSPACE_WRITE_NOT_FOUND', 'workspace file or ancestor does not exist');
    case EXIT_EXISTS:
      return new IsolatedExecutionError('WORKSPACE_WRITE_EXISTS', 'workspace file already exists');
    case EXIT_TOO_LARGE:
      return new IsolatedExecutionError('WORKSPACE_WRITE_TOO_LARGE', 'content or existing file exceeds the size limit');
    case EXIT_STALE:
      return new IsolatedExecutionError('WORKSPACE_WRITE_STALE', 'workspace file does not match the expected revision');
    case EXIT_NESTED:
      return new IsolatedExecutionError('WORKSPACE_WRITE_NESTED_REPO', 'path is inside a nested repository or submodule');
    case EXIT_BAD_PATH:
      return new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'workspace path was refused by the writer');
    default:
      return new IsolatedExecutionError('WORKSPACE_WRITE_INVALID', 'workspace path is not a writable regular file reachable without following a link');
  }
}

/** Host-side refusal before any exec: same rules the writer enforces, so a bad call never reaches the sandbox. */
export function validateWorkspaceWritePath(relativePath: string): string {
  const normalised = validateWorkspaceRelativePath(relativePath);
  if (normalised.split('/').some((segment) => segment.toLowerCase() === '.git')) {
    throw new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'repository metadata (.git) is not writable');
  }
  return normalised;
}

export async function writeWorkspaceFile(
  ctx: ArtifactIoContext,
  relativePath: string,
  content: Buffer,
  precondition: WorkspaceWritePrecondition,
  options: { maxBytes?: number } = {},
): Promise<WorkspaceWriteResult> {
  const normalised = validateWorkspaceWritePath(relativePath);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_WRITE_BYTES;
  if (!Buffer.isBuffer(content)) throw new IsolatedExecutionError('ARGUMENT_INVALID', 'content must be bytes');
  if (content.length > maxBytes) throw new IsolatedExecutionError('WORKSPACE_WRITE_TOO_LARGE', `content exceeds ${maxBytes} bytes`);
  if (precondition?.kind === 'replace' && !/^[0-9a-f]{64}$/.test(precondition.expectedSha256 ?? '')) {
    throw new IsolatedExecutionError('ARGUMENT_INVALID', 'replace requires the expected sha256 of the current file');
  }
  if (precondition?.kind !== 'create' && precondition?.kind !== 'replace') {
    throw new IsolatedExecutionError('ARGUMENT_INVALID', 'precondition must be create or replace');
  }
  const result = await runDockerWithStdin(
    ctx.dockerBinary,
    [
      'exec', '-i', '--user', ctx.user, '--workdir', '/', ctx.containerId,
      'node', '-e', WORKSPACE_FILE_WRITER,
      Buffer.from(normalised, 'utf8').toString('hex'),
      precondition.kind,
      precondition.kind === 'replace' ? precondition.expectedSha256 : '-',
      String(maxBytes),
    ],
    content,
    { timeoutMs: 60_000, maxOutputBytes: 256 },
  );
  if (result.spawnFailed || result.timedOut) {
    throw new IsolatedExecutionError('WORKSPACE_WRITE_INVALID', 'could not write workspace file');
  }
  if (result.exitCode !== 0) throw writeError(result.exitCode);
  const match = RESULT_PATTERN.exec(result.stdout.trim());
  const expectedSha = createHash('sha256').update(content).digest('hex');
  if (!match || Number(match[1]) !== content.length || match[2] !== expectedSha) {
    throw new IsolatedExecutionError('WORKSPACE_WRITE_INVALID', 'workspace writer did not confirm the bytes it was given');
  }
  return { relativePath: normalised, sha256: match[2], byteLength: content.length, mode: parseInt(match[3], 8) };
}
