import { readFileSync } from 'node:fs';

// Reads the version from package.json. Nothing is hard-coded, so a bump in
// package.json is the only edit that changes what `scarloop --version` prints.
export function readVersion(packageJsonPath, readFile = (p) => readFileSync(p, 'utf8')) {
  const { version } = JSON.parse(readFile(packageJsonPath));
  if (typeof version !== 'string' || version === '') throw new Error('package.json has no version');
  return version;
}
