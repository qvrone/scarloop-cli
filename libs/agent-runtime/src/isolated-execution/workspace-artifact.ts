/**
 * Bounded, hashed reads of a single regular file inside /workspace.
 *
 * ONE ATOMIC READ, INSIDE THE SANDBOX. Checking a path and then reading it in
 * separate calls (readlink, stat, realpath, cat) is a race the sandboxed code
 * wins: it swaps the file or an ancestor for a symlink between the check and
 * the read. So the whole read is a single `docker exec` of a fixed reader that
 * never resolves the path as a string:
 *
 *   - it opens `/workspace` with O_DIRECTORY|O_NOFOLLOW and walks one segment
 *     at a time from the directory it already holds (`/proc/self/fd/<fd>/<seg>`,
 *     the openat() Node does not expose), every step O_NOFOLLOW, so no symlink
 *     is ever followed --- not the file, not an ancestor, not one swapped in
 *     mid-walk (a renamed directory keeps its open fd; a symlink fails the open)
 *   - the final open adds O_NONBLOCK (a FIFO cannot stall it); the OPENED inode
 *     must be a regular file on the /workspace filesystem, its size is checked
 *     against the limit before allocating, and exactly that many bytes are read
 *     from that fd, with EOF confirmed after them
 *
 * The host never touches a host path and never extracts anything; it parses a
 * one-line header plus the bytes, bounded by `maxBytes`.
 *
 * Limit, stated plainly: the reader runs as the sandbox uid, so sandboxed code
 * able to ptrace it could make it emit other bytes --- but only bytes that code
 * can already read, and could equally have written into the file. The
 * guarantee is about the path (no link or swapped path is ever followed), not
 * about contents the sandbox controls. The reader needs `node` in the image
 * (true for the pinned sandbox image).
 */
import { createHash } from 'node:crypto';
import { runDockerCaptureStdout } from './docker-cli.js';
import { IsolatedExecutionError, type CollectedWorkspaceFile } from './types.js';
import { WORKSPACE_ROOT } from './sandbox-constants.js';
import { validateWorkspaceRelativePath } from './workspace-path.js';
import { mediaTypeFromRelativePath } from './media-type.js';

export const DEFAULT_MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;

const HEADER_MAX_BYTES = 128;
const HEADER_PATTERN = /^SCARLOOP-ARTIFACT-1 (\d{1,15}) (\d{1,20}):(\d{1,20})$/;

/** Exit codes of the in-sandbox reader. Anything else is an unexplained failure. */
const EXIT_NOT_FOUND = 3;
const EXIT_INVALID = 4;
const EXIT_TOO_LARGE = 6;
const EXIT_CHANGED = 7;
const EXIT_BAD_PATH = 64;

/**
 * The fixed reader. Arguments: hex(UTF-8 relative path), max bytes. It never
 * receives the path as a shell word, and nothing from the path reaches its code.
 */
export const WORKSPACE_FILE_READER = [
  "'use strict';",
  "const fs = require('fs'), C = fs.constants;",
  "const fail = (code, msg) => { try { fs.writeSync(2, msg + '\\n'); } catch (e) {} process.exit(code); };",
  `const why = (e) => (e && e.code === 'ENOENT' ? ${EXIT_NOT_FOUND} : ${EXIT_INVALID});`,
  "const segs = Buffer.from(process.argv[1] || '', 'hex').toString('utf8').split('/');",
  'const max = Number(process.argv[2]);',
  `if (!Number.isSafeInteger(max) || max < 0) fail(${EXIT_BAD_PATH}, 'bad limit');`,
  `for (const s of segs) if (!s || s === '.' || s === '..' || s.includes('\\0')) fail(${EXIT_BAD_PATH}, 'bad path');`,
  'const DIR = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;',
  'let dir;',
  `try { dir = fs.openSync(${JSON.stringify(WORKSPACE_ROOT)}, DIR); } catch (e) { fail(${EXIT_INVALID}, 'workspace root unavailable'); }`,
  'const rootDev = fs.fstatSync(dir, { bigint: true }).dev;',
  'for (let i = 0; i < segs.length - 1; i++) {',
  '  let next;',
  "  try { next = fs.openSync('/proc/self/fd/' + dir + '/' + segs[i], DIR); } catch (e) { fail(why(e), 'ancestor: ' + (e && e.code)); }",
  '  fs.closeSync(dir); dir = next;',
  `  if (fs.fstatSync(dir, { bigint: true }).dev !== rootDev) fail(${EXIT_INVALID}, 'ancestor left the workspace filesystem');`,
  '}',
  'let fd;',
  "try { fd = fs.openSync('/proc/self/fd/' + dir + '/' + segs[segs.length - 1], C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY); }",
  "catch (e) { fail(why(e), 'file: ' + (e && e.code)); }",
  'const st = fs.fstatSync(fd, { bigint: true });',
  `if (!st.isFile()) fail(${EXIT_INVALID}, 'not a regular file');`,
  `if (st.dev !== rootDev) fail(${EXIT_INVALID}, 'file is not on the workspace filesystem');`,
  `if (st.size > BigInt(max)) fail(${EXIT_TOO_LARGE}, 'too large');`,
  'const size = Number(st.size), buf = Buffer.alloc(size);',
  'let off = 0;',
  `while (off < size) { const n = fs.readSync(fd, buf, off, size - off, off); if (n === 0) fail(${EXIT_CHANGED}, 'shrank'); off += n; }`,
  `if (fs.readSync(fd, Buffer.alloc(1), 0, 1, size) !== 0) fail(${EXIT_CHANGED}, 'grew');`,
  "const out = Buffer.concat([Buffer.from('SCARLOOP-ARTIFACT-1 ' + size + ' ' + st.dev + ':' + st.ino + '\\n'), buf]);",
  "let w = 0; while (w < out.length) { try { w += fs.writeSync(1, out, w); } catch (e) { if (e.code !== 'EAGAIN') throw e; } }",
].join('\n');

export interface ArtifactIoContext {
  dockerBinary: string;
  containerId: string;
  user: string;
}

function artifactError(exitCode: number | null): IsolatedExecutionError {
  switch (exitCode) {
    case EXIT_NOT_FOUND:
      return new IsolatedExecutionError('ARTIFACT_NOT_FOUND', 'workspace file does not exist');
    case EXIT_TOO_LARGE:
      return new IsolatedExecutionError('ARTIFACT_TOO_LARGE', 'workspace file exceeds the size limit');
    case EXIT_BAD_PATH:
      return new IsolatedExecutionError('WORKSPACE_PATH_INVALID', 'workspace path was refused by the reader');
    case EXIT_INVALID:
      return new IsolatedExecutionError('ARTIFACT_INVALID', 'workspace path is not a regular file reachable without following a link');
    case EXIT_CHANGED:
      return new IsolatedExecutionError('ARTIFACT_INVALID', 'workspace file changed size while being read');
    default:
      return new IsolatedExecutionError('ARTIFACT_INVALID', 'could not read workspace file');
  }
}

export async function collectWorkspaceFile(
  ctx: ArtifactIoContext,
  relativePath: string,
  options: { maxBytes?: number } = {},
): Promise<CollectedWorkspaceFile> {
  const normalised = validateWorkspaceRelativePath(relativePath);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const captured = await runDockerCaptureStdout(
    ctx.dockerBinary,
    [
      'exec', '--user', ctx.user, '--workdir', '/', ctx.containerId,
      'node', '-e', WORKSPACE_FILE_READER, Buffer.from(normalised, 'utf8').toString('hex'), String(maxBytes),
    ],
    { timeoutMs: 60_000, maxStdoutBytes: maxBytes + HEADER_MAX_BYTES },
  );
  if (captured.spawnFailed || captured.timedOut) {
    throw new IsolatedExecutionError('ARTIFACT_INVALID', 'could not read workspace file');
  }
  if (captured.exitCode !== 0) throw artifactError(captured.exitCode);
  if (captured.truncated) {
    throw new IsolatedExecutionError('ARTIFACT_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
  }
  const newline = captured.stdout.subarray(0, HEADER_MAX_BYTES).indexOf(0x0a);
  const header = newline === -1 ? null : HEADER_PATTERN.exec(captured.stdout.subarray(0, newline).toString('latin1'));
  if (!header) throw new IsolatedExecutionError('ARTIFACT_INVALID', 'workspace file reader returned no valid header');
  const size = Number(header[1]);
  if (size > maxBytes) {
    throw new IsolatedExecutionError('ARTIFACT_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
  }
  const bytes = captured.stdout.subarray(newline + 1);
  if (bytes.length !== size) {
    throw new IsolatedExecutionError('ARTIFACT_INVALID', 'workspace file reader returned a different byte count than it opened');
  }
  return {
    relativePath: normalised,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.length,
    mediaType: mediaTypeFromRelativePath(normalised),
    bytes: Buffer.from(bytes),
  };
}
