// Outside agents are shown by name in plain words, never by their maker's logo or symbol.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACP_AGENTS, agentMark, agentTag } from '../src/acp-client.mjs';
import { agentBadge, terminalImages } from '../src/agent-logos.mjs';

test('every agent is named in words, also on a terminal that can draw pictures', () => {
  for (const [name, a] of Object.entries(ACP_AGENTS)) {
    assert.equal(a.mark, undefined, name);
    assert.equal(agentMark(name), '[' + name + ']');
    assert.equal(agentTag(name), a.label);
    assert.equal(agentBadge(name, { env: { TERM_PROGRAM: 'iTerm.app' }, isTTY: true }), '[' + name + ']');
  }
  assert.equal(terminalImages({ TERM_PROGRAM: 'iTerm.app' }, true), null);
});
