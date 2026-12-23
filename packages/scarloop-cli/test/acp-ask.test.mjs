// The terminal yes/no of `scarloop acp run` (defaultAsk in src/acp-command.mjs), on a real readline over in-memory streams.
// A typed y must come back true: closing the reader fires its 'close' handler at once, and an earlier build answered no
// to every question because it closed first. No harness, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { defaultAsk } from '../src/acp-command.mjs';

function ask(typed) {
  const input = new PassThrough();
  const output = new PassThrough();
  const answer = defaultAsk({ terminal: { input, output } })('Run it?');
  if (typed !== null) input.write(typed);
  else input.end();
  return answer;
}

test('a typed y is a yes', async () => assert.equal(await ask('y\n'), true));
test('a typed yes (any case) is a yes', async () => assert.equal(await ask('  YES \n'), true));
test('a typed n is a no', async () => assert.equal(await ask('n\n'), false));
test('anything else is a no', async () => assert.equal(await ask('maybe\n'), false));
test('the terminal closing with no answer is a no', async () => assert.equal(await ask(null), false));
test('with no terminal the answer is no', async () => assert.equal(await defaultAsk({})('Run it?'), false));
