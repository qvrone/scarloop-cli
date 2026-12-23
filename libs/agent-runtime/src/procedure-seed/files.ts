import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { SeedError } from './types.js';

/** No seed file is bigger than this; a bigger one is not the file that was pinned. */
export const MAX_SEED_FILE_BYTES = 64 * 1024 * 1024;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Read one file and refuse it unless its sha256 is exactly the pin. A changed byte is a refusal that names the file. */
export function readPinned(root: string, relPath: string, sha256: string): Buffer {
  if (isAbsolute(relPath) || normalize(relPath).split(/[\\/]/).includes('..')) {
    throw new SeedError('missing_file', `seed path "${relPath}" must stay inside the sources folder`);
  }
  const full = join(root, relPath);
  let size: number;
  try {
    size = statSync(full).size;
  } catch {
    throw new SeedError('missing_file', `seed file ${relPath} is not in ${root}`);
  }
  if (size > MAX_SEED_FILE_BYTES) throw new SeedError('pin_mismatch', `seed file ${relPath} is ${size} bytes, over the ${MAX_SEED_FILE_BYTES} limit`);
  const bytes = readFileSync(full);
  const got = sha256Hex(bytes);
  if (got !== sha256) throw new SeedError('pin_mismatch', `seed file ${relPath} has sha256 ${got}, the pin says ${sha256}`);
  return bytes;
}
