// The answer key (src/symbolic-cases.json, from scripts/project-key.mjs, never from the chain). Imports no chain code.
import { readFileSync } from 'node:fs';

export const loadKey = () => JSON.parse(readFileSync(new URL('./symbolic-cases.json', import.meta.url), 'utf8'));
