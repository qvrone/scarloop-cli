// Proof-fix: two small faults of the console. (1) A piped script with no `decide` printed nothing and exited 0: the
// person could not tell "nothing was decided" from "all well". (2) A refusal from a one-shot command (`scarloop symbolic
// why`, with nothing typed) said "line 0:", a line that does not exist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { script, sym } from './symbolic-helpers.mjs';

test('minor-no-decide: a piped script that never decides says so and exits non-zero', async () => {
  for (const lines of [['base empty', 'need files read'], ['# only a comment'], ['base empty']]) {
    const r = await script(lines);
    assert.notEqual(r.code, 0, JSON.stringify(lines) + ' exited 0: ' + r.all);
    assert.match(r.out, /nothing was decided: add decide/);
  }
});

test('minor-no-decide control: a script that prints something (show) or decides is unchanged, and so is empty input (the help)', async () => {
  const shown = await script(['base empty', 'need files read', 'show']);
  assert.equal(shown.code, 0, shown.all);
  assert.doesNotMatch(shown.out, /nothing was decided/);
  const ok = await script(['base empty', 'need files read', 'decide']);
  assert.equal(ok.code, 0, ok.all);
  assert.doesNotMatch(ok.out, /nothing was decided/);
  assert.match(ok.out, /verdict: PLAN/i);
  const empty = await sym([], { stdin: '' });
  assert.doesNotMatch(empty.out, /nothing was decided/);
});

test('minor-line-0: a one-shot refusal does not name a line; a refusal inside a script still does', async () => {
  for (const argv of [['why'], ['what-if']]) {
    const r = await sym(argv);
    assert.notEqual(r.code, 0, argv.join(' ') + ': ' + r.all);
    assert.doesNotMatch(r.all, /line 0/, argv.join(' ') + ': ' + r.all);
    assert.match(r.all, /work needs at least one need/);
  }
  const typed = await script(['need nonsense here', 'decide']);
  assert.match(typed.all, /line 1: /, 'a refusal on a typed line keeps its line number: ' + typed.all);
});
