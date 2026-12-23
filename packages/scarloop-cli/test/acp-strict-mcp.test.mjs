// §14 (2026-11-26): the Scarloop-run Claude session loaded the person's own claude.ai connectors (Gmail, Google Drive,
// mail, docs) because the adapter's default is to load every MCP source; Claude Code alone, run with
// --strict-mcp-config, had none. Every Claude session option set Scarloop sends must carry strictMcpConfig: true and
// promptSuggestions: false. Sabotage: deleting strictMcpConfig from CLAUDE_ISOLATION must turn STRICT1 red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACP_AGENTS, CLAUDE_ISOLATION, CLAUDE_MODEL_ONLY_META, CLAUDE_SESSION_META, STEPS_SESSION_META } from '../src/acp-client.mjs';

test('STRICT1 every Claude session Scarloop opens takes only the MCP servers Scarloop passes', () => {
  for (const [name, meta] of Object.entries({ CLAUDE_SESSION_META, CLAUDE_MODEL_ONLY_META, STEPS_SESSION_META })) {
    assert.equal(meta.claudeCode.options.strictMcpConfig, true, name + ': strictMcpConfig');
    assert.equal(meta.claudeCode.options.promptSuggestions, false, name + ': promptSuggestions');
    assert.deepEqual(meta.claudeCode.options.settingSources, [], name + ': none of the person\'s own settings');
  }
  assert.equal(ACP_AGENTS.claude.sessionMeta, CLAUDE_SESSION_META, 'scarloop acp run claude uses it');
  assert.ok(Object.isFrozen(CLAUDE_ISOLATION));
});
