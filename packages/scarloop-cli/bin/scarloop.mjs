#!/usr/bin/env node
import { main } from '../src/cli.mjs';
import { realDeps } from '../src/deps.mjs';

const result = await main(process.argv.slice(2), realDeps(new URL('../package.json', import.meta.url)));
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
// A stdio server (acp serve) exits explicitly once stdout has flushed: open handles must not keep it alive.
if (result.exit === true) process.stdout.write('', () => process.exit(result.code));
