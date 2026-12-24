// The harness as an ACP client (Agent Client Protocol, agentclientprotocol.com, protocol version 1). An outside coding
// agent (opencode, Claude Code through its ACP adapter, Codex through codex-acp, Gemini CLI) runs as a child process
// and talks newline-delimited JSON-RPC 2.0 over its stdin and stdout.
//
// What passes through Scarloop, and what does not (the honest limit):
//   - every "may I?" (session/request_permission) is decided by ACP_PERMISSION_TABLE, a first-hit rule table, and
//     the harness writes one signed audit line per decision;
//   - every file the agent asks the client to read or write (fs/read_text_file, fs/write_text_file) is done by the
//     harness's own file.read and file.write tools: the gate, the restore point, the read-back, the signed line;
//   - what the agent does inside its own process (its own file writes, its own commands) is outside Scarloop's sandbox.
//     ACP is a cooperative door, not a lock. So a command (kind execute) is never allowed by rule: in auto mode it is
//     refused, in ask mode it is put to the person.
// This file holds the protocol and the rule; the harness (harness.mjs, POST /v1/acp-runs) supplies the gate.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { ACP_PROTOCOL_VERSION } from './acp-shared.mjs';

// Moved to acp-shared.mjs; re-exported here unchanged.
export { ACP_PROTOCOL_VERSION };
export const ACP_RULE = Object.freeze({ ruleId: 'local.acp-permission', ruleVersion: 1 });
export const ACP_MODES = Object.freeze(['auto', 'read', 'ask', 'steps', 'assigned']);

/**
 * opencode's own default is "*": "allow": it edits files and runs commands WITHOUT asking its client (found in the first
 * real run, 2026-11-13: it wrote a file and ran `ls -la`, and Scarloop saw neither). Started by Scarloop, it is told to ask
 * for everything but plain reading, so every change and every command comes to ACP_PERMISSION_TABLE first.
 */
export const OPENCODE_ASK_FIRST = Object.freeze({
  '*': 'ask', edit: 'ask', bash: 'ask', webfetch: 'ask', websearch: 'ask', task: 'ask', external_directory: 'ask', todowrite: 'ask',
  read: 'allow', grep: 'allow', glob: 'allow', list: 'allow',
});
function opencodeEnv(env) {
  let base = {};
  try { base = env.OPENCODE_CONFIG_CONTENT ? JSON.parse(env.OPENCODE_CONFIG_CONTENT) : {}; } catch { base = {}; }
  // Scarloop's permission block replaces any other: what the person configured for opencode alone does not loosen it.
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...(base && typeof base === 'object' ? base : {}), permission: { ...OPENCODE_ASK_FIRST } }) };
}

/**
 * §14 (measured 2026-11-26): every Claude session Scarloop opens gets ONLY the MCP servers Scarloop passes
 * (strictMcpConfig, the SDK's form of `--strict-mcp-config`). Without it the session also loaded the person's own
 * claude.ai connectors (Gmail, Google Drive, mail, docs): about 40K characters of tool lists and instructions that
 * arrived after the first turn and were re-cached, and tools no Scarloop job should hold. promptSuggestions off: the
 * adapter otherwise predicts a follow-up prompt every turn.
 */
export const CLAUDE_ISOLATION = Object.freeze({ strictMcpConfig: true, promptSuggestions: false });

/** Claude Code's session options (the adapter's _meta.claudeCode.options, which override its own defaults). */
export const CLAUDE_SESSION_META = Object.freeze({
  claudeCode: { options: { ...CLAUDE_ISOLATION, settingSources: [], settings: { permissions: { ask: ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch'] } } } },
});

/**
 * Claude Code as the harness's RUN MODEL. The model sees the project only through Scarloop's gated tools, so its own
 * are REMOVED from the session (not merely detected afterwards): an empty built-in tool set, every built-in also
 * listed as disallowed (belt and braces), none of the person's own Claude settings. mcpServers is already [] in every
 * session. Used only by the provider path (providers.mjs); `scarloop acp run` keeps CLAUDE_SESSION_META, because there
 * the outside agent is MEANT to use its tools. The option names (tools, disallowedTools) are the Claude Agent SDK's;
 * the real adapter has to be shown to honour them, the fake adapter only shows they were sent.
 */
export const CLAUDE_BUILTIN_TOOLS = Object.freeze(['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS',
  'WebFetch', 'WebSearch', 'Task', 'TodoWrite', 'ExitPlanMode', 'SlashCommand', 'Skill']);
export const CLAUDE_MODEL_ONLY_META = Object.freeze({
  claudeCode: { options: { ...CLAUDE_ISOLATION, tools: [], disallowedTools: [...CLAUDE_BUILTIN_TOOLS], settingSources: [], settings: { permissions: { ask: [...CLAUDE_BUILTIN_TOOLS] } } } },
});

/**
 * §15.3: a builder run (`scarloop acp run claude --auto --builder`) keeps ONLY Read, Write and Edit; every other
 * built-in is disallowed (no shell: its commands go through Scarloop's scarloop_run). CLAUDE_SESSION_META is unchanged.
 */
export const BUILDER_TOOLS = Object.freeze(['Read', 'Write', 'Edit']);
export const BUILDER_DISALLOWED = Object.freeze([...CLAUDE_BUILTIN_TOOLS.filter((t) => !BUILDER_TOOLS.includes(t)), 'Monitor', 'Workflow', 'Agent']);
export const BUILDER_SESSION_META = Object.freeze({
  claudeCode: { options: { ...CLAUDE_ISOLATION, tools: [...BUILDER_TOOLS], disallowedTools: [...BUILDER_DISALLOWED], settingSources: [],
    settings: { permissions: { ask: ['Bash', 'Write', 'Edit', 'Read'] } } } },
});

export const STEPS_BASH = Object.freeze(['Bash', 'BashOutput', 'KillShell']);
/** Claude keeps its own tools except the shell; every command goes through Scarloop's scarloop_run (U10b). */
export const STEPS_SESSION_META = Object.freeze({ claudeCode: { options: { ...CLAUDE_ISOLATION, settingSources: [], disallowedTools: [...STEPS_BASH],
  settings: { permissions: { ask: ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch'] } } } } });

/**
 * The `assigned` mode (an issue's text is never trusted). Claude's own Read, Grep, Glob and LS are ASKED, so every
 * read and search reaches ACP_ASSIGNED_TABLE; the shell, WebSearch and subagents (Task, Agent) are disallowed
 * outright.
 */
export const ASSIGNED_ASK = Object.freeze(['Read', 'Grep', 'Glob', 'LS', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch']);
export const ASSIGNED_DISALLOWED = Object.freeze([...STEPS_BASH, 'WebSearch', 'Task', 'Agent']);
export const ASSIGNED_SESSION_META = Object.freeze({ claudeCode: { options: { ...CLAUDE_ISOLATION, settingSources: [], disallowedTools: [...ASSIGNED_DISALLOWED],
  settings: { permissions: { ask: [...ASSIGNED_ASK] } } } } });
/** The only Scarloop tools an assigned job may call (scarloop_recall is left out: learned rows arrive only in the signed brief). */
export const ASSIGNED_SCARLOOP_TOOLS = Object.freeze(['mcp__scarloop__scarloop_run', 'mcp__scarloop__scarloop_scratch_test', 'mcp__scarloop__scarloop_reason']);
/** (D10 (c)): the browse reads an assigned job may call when it was offered browse (matched by tool name). */
export const ASSIGNED_BROWSE_TOOLS = Object.freeze(['mcp__scarloop__scarloop_browse_read', 'mcp__scarloop__scarloop_browse_navigate', 'mcp__scarloop__scarloop_browse_follow']);

/**
 * The session of a Claude REVIEW run. Its own pinned setup, NOT an alias of ASSIGNED's: (a) the AVAILABLE tool set is
 * restricted to Read, Grep, Glob and LS (`tools`, the Claude Agent SDK option that restricts the set; the adapter
 * passes it through, @agentclientprotocol/claude-agent-acp 0.107.0 dist/v1/acp-agent.js:7370 and
 * dist/new-session-meta.d.ts "tools (passed through)"; `allowedTools` would mean run-without-asking, so it is never
 * used), and (b) every other tool is also disallowed by name (belt and braces: the adapter merges disallowedTools).
 * Read, Grep, Glob and LS are ASKED, so every look reaches the permission table, where the row review_no_looks
 * refuses it. Chosen per run by the harness (spec.reviewSessionMeta); an edit piece keeps spec.sessionMeta.
 */
export const REVIEW_TOOLS = Object.freeze(['Read', 'Grep', 'Glob', 'LS']);
export const REVIEW_DISALLOWED = Object.freeze([...ASSIGNED_DISALLOWED, 'Monitor', 'Workflow', 'Skill', 'SlashCommand', 'SendMessage', 'WebFetch', 'NotebookEdit', 'Write', 'Edit', 'MultiEdit']);
export const REVIEW_SESSION_META = Object.freeze({ claudeCode: { options: { ...CLAUDE_ISOLATION, settingSources: [], tools: [...REVIEW_TOOLS], disallowedTools: [...REVIEW_DISALLOWED], settings: { permissions: { ask: [...ASSIGNED_ASK] } } } } });

/** The agents the harness will start, by name. Never a command from a request: a name picks one of these. */
export const ACP_AGENTS = Object.freeze({
  // `app`: the person's own program, found on PATH by the first-run offer; `command` is the ACP adapter.
  opencode: { command: 'opencode', app: 'opencode', args: ['acp'], label: 'opencode', env: opencodeEnv },
  // The adapter was renamed from @zed-industries/claude-code-acp (deprecated) to @agentclientprotocol/claude-agent-acp.
  // It opens sessions in its own "auto" mode (Claude decides permissions itself); Scarloop switches each session to
  // "default" ("Always ask before making changes") before the prompt, so its changes come to the rule table.
  // Found in the first real run (2026-11-13): even in "default" it ran `ls -la` unasked (read-only commands are
  // auto-allowed) and it loaded the person's own ~/.claude settings (their allow rules too). A Scarloop session loads
  // none of them (settingSources: []) and adds an ask rule for commands, edits and fetches.
  // Models (raw probe of @agentclientprotocol/claude-agent-acp 0.107.0, 2026-11-24, no prompt sent): session/new answers
  // [sessionId, modes, configOptions] with NO `models` field; the models are the config option {id:"model",
  // category:"model", currentValue:"opus", options:[{value:"default"},{value:"opus"},{value:"claude-fable-5-2[1m]"},
  // {value:"sonnet"},{value:"haiku"}]}. session/set_model answers -32601 "Method not found"; session/set_config_option
  // {sessionId, configId:"model", value:"sonnet"} works and its answer's configOptions name "sonnet" as currentValue.
  // So for this agent the offered list comes from that option and the switch is made with set_config_option
  // (openAcpSession). The router asks only for ids of ACP_MODEL_ID; a person can also pick "claude-fable-5-2[1m]" (OFFERED_MODEL_ID).
  claude: { command: 'claude-agent-acp', app: 'claude', args: [], label: 'Claude Code', askMode: 'default', sessionMeta: CLAUDE_SESSION_META, reviewSessionMeta: REVIEW_SESSION_META },
  // @agentclientprotocol/codex-acp (the old @zed-industries/codex-acp is deprecated). It opens sessions in "agent"
  // ("only ask for actions detected as potentially unsafe"); "read-only" requires approval to edit files and reach
  // the network, and Codex's own OS sandbox keeps its unasked read-only commands from writing.
  codex: { command: 'codex-acp', app: 'codex', args: [], label: 'Codex', askMode: 'read-only' },
  gemini: { command: 'gemini', app: 'gemini', args: ['--experimental-acp'], label: 'Gemini CLI' },
  // Google's Antigravity CLI (agy 1.5.x, ACP server 1.5.8). Gemini CLI refuses personal Google accounts since 2026-11
  // ("no longer supported for Gemini Code Assist for individuals"); Antigravity is Google's replacement. Measured
  // 2026-11-14 in "default": it asks the client before every edit and every command, even a read-only `ls -la`, and a
  // refusal leaves nothing written. Its ACP sessions run Gemini 4 Argon (Medium) whatever the saved default model is
  // (its own log: "Setting default model override"). Offered modes: default, accept-edits, auto, plan.
  // models: a menu for people to pick from. It is not what decides: at run time the agent's own list (session/new)
  // does, and a model it does not offer refuses the run (runAcpSession). Antigravity also offers Claude and GPT-OSS
  // models (real probe of agy 1.5.x, 2026-11-20); those ids are listed as it named them.
  antigravity: { command: 'agy', app: 'agy', args: ['acp'], label: 'Antigravity (Google)', askMode: 'default',
    models: Object.freeze(['gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low', 'gemini-4-argon-high', 'gemini-4-argon-medium', 'gemini-4-argon-low',
      'claude-opus-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-low', 'claude-sonnet-5-5-high', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-low', 'gpt-oss-120b-medium']) },
});
// Outside agents are named in plain words: "[name]" at the start of a line. `mark` can hold a symbol for one; none has one.
/** What starts each line of an agent's work in the terminal: "[name]". */
export function agentMark(name, agents = ACP_AGENTS) { const a = Object.hasOwn(agents, name) ? agents[name] : null; return a?.mark ?? '[' + String(name) + ']'; }
/** The agent's name for "… is working": its label (unknown: its name). */
export function agentTag(name, agents = ACP_AGENTS) { const a = Object.hasOwn(agents, name) ? agents[name] : null; return a ? (a.mark ? a.mark + ' ' : '') + a.label : String(name); }

/** The model ids `scarloop acp run --model` and `scarloop procedure` accept (the harness checks the same shape). */
export const ACP_MODEL_ID = /^[A-Za-z0-9._-]{1,100}$/;
/**
 * A model id as an agent's OWN live list writes it: the same, with one short tag in square brackets allowed at its end
 * ("claude-fable-5-2[1m]", its 1M context form). Used only where a person picks from that list (connect.mjs, the saved
 * acpModel): without it a model their sign-in offers would be missing from the choices. The router's tables keep ACP_MODEL_ID.
 */
export const OFFERED_MODEL_ID = /^[A-Za-z0-9._-]{1,100}(?:\[[A-Za-z0-9]{1,8}\])?$/;
/** How long the client waits for the agent to confirm a model switch before it refuses the run. */
export const MODEL_CONFIRM_MS = 5000;
/** §8.1 S2b: a prompt during which the agent sends nothing for this long (no tool running, no request being served) is ended. */
export const ACP_SILENT_MS = 10 * 60_000;

/**
 * What one session/update says about the model in force, or null when it says nothing about it.
 * Antigravity (real probe, 2026-11-20) answers session/set_model with `{}` and confirms afterwards with a
 * `config_option_update`: option "model" holds the BASE id ("claude-opus-5-5") and option "thought_level" the level
 * ("high"; "default" for a model with no levels).
 */
export function modelReportOf(u) {
  if (!u || typeof u !== 'object' || u.sessionUpdate !== 'config_option_update' || !Array.isArray(u.configOptions)) return null;
  const row = u.configOptions.find((o) => o && (o.id === 'model' || o.category === 'model') && typeof o.currentValue === 'string');
  if (!row) return null;
  const level = u.configOptions.find((o) => o && (o.id === 'thought_level' || o.category === 'thought_level') && typeof o.currentValue === 'string');
  return { model: row.currentValue, level: level ? level.currentValue : null };
}
/** The id a report names in full: the asked id when it matches, else what the agent said (model and level). */
export function reportedModelId(asked, rep) {
  if (!rep) return null;
  if (rep.model === asked) return rep.model;
  if (rep.level !== null && rep.model + '-' + rep.level === asked) return asked;
  return rep.level !== null && rep.level !== 'default' ? rep.model + '-' + rep.level : rep.model;
}
/** True only when the report names exactly the asked id (the id itself, or the base id joined with its level). */
export function modelConfirms(asked, rep) {
  if (!rep || typeof asked !== 'string') return false;
  return rep.model === asked || (rep.level !== null && rep.model + '-' + rep.level === asked);
}

/**
 * The model config option of a session/new answer (or of a set_config_option answer): the configOptions entry whose id
 * or category is "model", or null. Claude Code's adapter offers its models only this way (see ACP_AGENTS.claude).
 */
export function modelOptionOf(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  return configOptions.find((o) => o && typeof o.id === 'string' && (o.id === 'model' || o.category === 'model')) ?? null;
}
/**
 * The model ids a model config option offers, in the agent's order: each option's `value`, else its `id` (groups are
 * flattened, as effortRowOf does). "default" is left out: it is not a model id but "the agent's own choice", so a run
 * asked for it could never be confirmed on a named model.
 */
export function configModelValues(row) {
  const flat = (list) => (Array.isArray(list) ? list.flatMap((o) => (Array.isArray(o?.options) ? flat(o.options) : [o])) : []);
  return flat(row?.options)
    .map((o) => (typeof o?.value === 'string' ? o.value : typeof o?.id === 'string' ? o.id : null))
    .filter((v) => typeof v === 'string' && v && v !== 'default');
}

/**
 * What a model config option says about each choice, in the agent's order: { id, name, about } ("default" included, as the
 * agent's own words for its default; name and about are '' when it sent none). Shown to a person; it decides nothing.
 */
export function configModelRows(row) {
  const flat = (list) => (Array.isArray(list) ? list.flatMap((o) => (Array.isArray(o?.options) ? flat(o.options) : [o])) : []);
  const text = (t, n) => (typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, n) : '');
  return flat(row?.options).map((o) => ({ id: typeof o?.value === 'string' ? o.value : typeof o?.id === 'string' ? o.id : '', name: text(o?.name, 60), about: text(o?.description, 160) })).filter((o) => o.id);
}

/**
 * (D10 (b)): the three browse tools of a Code page run, as the agent names them (server `scarloop`). Matched by the
 * request's tool name (_meta.claudeCode.toolName), never by its title.
 */
export const ACP_BROWSE_TOOL_NAMES = Object.freeze(['mcp__scarloop__scarloop_browse_read', 'mcp__scarloop__scarloop_browse_navigate', 'mcp__scarloop__scarloop_browse_follow']);
const LOOKS = ['read', 'search', 'think'];
/** What a review run never does: it needs no reads, every file it may use is already in its prompt. */
const REVIEW_LOOKS = ['read', 'search', 'fetch'];
/**
 * When an outside agent may act, as a written first-hit table (the same shape as the gate's ask_or_act rows).
 * Inputs: the ACP tool kind and the run mode. Output: allow, ask (put to the person) or deny.
 */
export const ACP_PERMISSION_TABLE = Object.freeze([
  // A review run (review === true, mode read only: /v1/acp-runs refuses any other) looks at nothing: its prompt holds
  // every file it may use, so a read, a search or a fetch is refused (a signed refusal), whatever path it names.
  { _id: 'review_no_looks', mode: ['read'], kind: REVIEW_LOOKS, review: true, decision: 'deny' },
  { _id: 'read_mode_looks', mode: ['read'], kind: LOOKS, decision: 'allow' },
  // (D10 (b), I16): the three browse tools, in any mode, ABOVE read_mode_rest (they read and navigate only; each
  // address is grounded by the harness before anything loads). Never a builder run (it keeps scarloop_run alone) or a
  // review run (it looks at nothing).
  { _id: 'browse_tools', mode: null, kind: null, toolNames: ACP_BROWSE_TOOL_NAMES, plainRun: true, offered: true, decision: 'allow' },
  { _id: 'read_mode_rest', mode: ['read'], kind: null, decision: 'deny' },
  // A builder run (builder === true) in auto never runs a command in the agent's own process, whatever its title or
  // tool name; its commands go through Scarloop's scarloop_run tool (kind other, named by _meta.claudeCode.toolName, never
  // by title).
  { _id: 'auto_execute_no_host_shell', mode: ['auto'], kind: ['execute'], builder: true, decision: 'deny' },
  { _id: 'auto_builder_scarloop_run', mode: ['auto'], kind: ['other'], builder: true, toolName: 'mcp__scarloop__scarloop_run', decision: 'allow' },
  // A builder run reads and lists only inside its folder, and never a secret file, a control folder, a link out or a
  // glob (Grep and Glob are not offered; searching is a look through scarloop_run). Both rows sit before looks_act, so
  // for a builder every read or search is decided here; `think` stays looks_act.
  { _id: 'auto_builder_looks_inside', mode: ['auto'], kind: ['read', 'search'], builder: true, lookInside: true, decision: 'allow' },
  { _id: 'auto_builder_looks_outside', mode: ['auto'], kind: ['read', 'search'], builder: true, decision: 'deny' },
  { _id: 'looks_act', mode: null, kind: [...LOOKS, 'fetch'], decision: 'allow' },
  // A confined auto run (every auto run is) never edits a path this computer runs or obeys by itself (HOST_RUN_PATHS),
  // named or resolved through symlinks, at any depth under the run's folder.
  { _id: 'auto_builder_edit_host_run', mode: ['auto'], kind: ['edit'], hostRun: true, decision: 'deny' },
  // A builder run never edits an existing regular file with a second name (st_nlink > 1, named or resolved): the edit
  // would reach the other name too, wherever it lives.
  { _id: 'auto_builder_edit_hard_link', mode: ['auto'], kind: ['edit'], builder: true, hardLink: true, decision: 'deny' },
  // A team piece (a run started with confine: true) edits only inside its own folder. Its edit that names a path
  // outside the run's folder, or names no path at all, is refused. Without confine this row is skipped.
  { _id: 'edit_outside_run', mode: ['auto', 'ask'], kind: ['edit'], confine: true, decision: 'deny' },
  // An edit the agent hands to Scarloop (fs/write_text_file) is written by file.write: restore point, read-back, signed.
  { _id: 'edit_auto', mode: ['auto'], kind: ['edit'], decision: 'allow' },
  { _id: 'ask_mode_rest', mode: ['ask'], kind: null, decision: 'ask' },
  // Full auto in a live session with a person at the terminal (`attended`, never a builder, review, team or held job): one
  // command is one question to them, with the command shown. The same one-time yes as ask mode, for commands only.
  { _id: 'auto_execute_person', mode: ['auto'], kind: ['execute'], attended: true, decision: 'ask' },
  // Commands, deletes, moves and anything unnamed run in the agent's own process, outside Scarloop's sandbox.
  { _id: 'auto_rest', mode: null, kind: null, decision: 'deny' },
]);

/**
 * The `steps` mode (a held job session, POST /v1/acp-jobs). First hit; no row ever gives `ask`. Scarloop's own MCP
 * tools are allowed (each does its own gating), looks are allowed, an edit inside the project and not under a
 * protected path is allowed (Claude writes the file itself; the restore point covers it), everything else is refused.
 */
export const ACP_STEPS_TABLE = Object.freeze([
  { _id: 'steps_scarloop_tool', decision: 'allow' },
  { _id: 'steps_looks', kind: ['read', 'search', 'think', 'fetch'], decision: 'allow' },
  // / section 16 R6: a held job never edits a path this computer runs or obeys by itself (HOST_RUN_PATHS), judged
  // before the inside row.
  { _id: 'steps_edit_host_run', kind: ['edit'], hostRun: true, decision: 'deny' },
  // A file that already has a second name (st_nlink > 1) is never edited by a held job (the builder path refuses it as
  // auto_builder_edit_hard_link).
  { _id: 'steps_edit_hard_link', kind: ['edit'], hardLink: true, decision: 'deny' },
  { _id: 'steps_edit_inside', kind: ['edit'], decision: 'allow' },
  { _id: 'steps_rest', decision: 'deny' },
]);

/**
 * The `assigned` mode (the task text is an issue someone else wrote, never trusted). First hit; no row gives `ask`.
 * Only ASSIGNED_SCARLOOP_TOOLS are allowed, reads and searches only inside the folder (lookInside), no fetch, edits as
 * steps.
 */
export const ACP_ASSIGNED_TABLE = Object.freeze([
  { _id: 'assigned_scarloop_tool', decision: 'allow' },
  { _id: 'assigned_think', kind: ['think'], decision: 'allow' },
  { _id: 'assigned_looks_inside', kind: ['read', 'search'], decision: 'allow' },
  { _id: 'assigned_no_fetch', kind: ['fetch'], decision: 'deny' },
  { _id: 'assigned_edit_host_run', kind: ['edit'], hostRun: true, decision: 'deny' },
  { _id: 'assigned_edit_hard_link', kind: ['edit'], hardLink: true, decision: 'deny' },
  { _id: 'assigned_edit_inside', kind: ['edit'], decision: 'allow' },
  { _id: 'assigned_rest', decision: 'deny' },
]);

/** A path with its dirname resolved through symlinks (the nearest existing parent when it does not exist yet). */
function realPathOf(p) {
  let dir = dirname(p);
  const tail = [basename(p)];
  for (;;) {
    try { return join(realpathSync(dir), ...tail); } catch { /* not there yet */ }
    const up = dirname(dir);
    if (up === dir) return join(dir, ...tail);
    tail.unshift(basename(dir));
    dir = up;
  }
}
const realOrSelf = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
/**
 * + S3a R8: the real path of `abs`, resolved component by component, FOLLOWING a symlink anywhere in the path (the
 * last segment or a middle one) even when its target does not exist yet (a relative target is read from the real
 * folder the link sits in). The first absent segment ends the walk: the rest is appended as typed. More than 8 hops,
 * or a cycle, gives null (refuse). A path that exists in full gets exactly realpathSync's answer.
 */
const MAX_LINK_HOPS = 8;
// `abs` is the path text AS GIVEN (never resolve()d first): each symlink is followed BEFORE a `..` after it, as the
// kernel walks it. realpathSync normalises its input first, so it is used only for text without a `..` segment.
function followedRealPath(abs) {
  const split = (p) => { const r = parsePath(p).root; return { root: r, segs: p.slice(r.length).split(sep).filter((s) => s && s !== '.') }; };
  let { root: real, segs } = split(abs);
  if (!segs.includes('..')) { try { return realpathSync(abs); } catch { /* an absent part, or a link to something absent: walk it */ } }
  let hops = 0;
  while (segs.length) {
    const seg = segs.shift();
    if (seg === '..') { real = dirname(real); continue; }
    const next = join(real, seg);
    let st;
    try { st = lstatSync(next); } catch { return join(next, ...segs); } // absent (or not a folder): the rest as typed ('..' lexically)
    if (!st.isSymbolicLink()) { real = next; continue; }
    if (++hops > MAX_LINK_HOPS) return null; // (a cycle always runs past the limit)
    let target;
    try { target = readlinkSync(next); } catch { return null; }
    // The target's text is not normalised: a relative one continues from the real folder the link sits in.
    const t = split(target);
    if (isAbsolute(target)) real = t.root;
    segs = [...t.segs, ...segs];
  }
  return real;
}
/** A request path as the kernel would read it: an absolute one as given, a relative one joined to the root as text. */
const physicalText = (realRoot, p) => (isAbsolute(p) ? p : realRoot + sep + p);
const isInside = (root, p) => { const rel = relative(root, p); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };

/** A name as the volume reads it (APFS folds case and normalisation): NFC, then lower case. The ONE place a held-job name check folds. */
const foldName = (s) => String(s).normalize('NFC').toLowerCase();
const isEnvName = (name) => /^\.env(\..*)?$/.test(foldName(name)); // `.ENV` and `.Env` are the same file as `.env` on APFS
/** True when an edit's file resolves inside `root`, is not under a `protect` path, is no `.env` file and has no `.git` segment (names case-folded). */
export function editInside(rawInput, root, protect) {
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const p = typeof raw.file_path === 'string' ? raw.file_path : typeof raw.path === 'string' ? raw.path : null;
  if (!p || typeof root !== 'string' || !root) return false;
  const realRoot = realOrSelf(root);
  const abs = realPathOf(isAbsolute(p) ? resolve(p) : resolve(realRoot, p));
  const rel = relative(realRoot, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  if (isEnvName(basename(abs))) return false;
  if (rel.split(sep).some((seg) => foldName(seg) === '.git')) return false;
  for (const q of Array.isArray(protect) ? protect : []) {
    if (typeof q !== 'string' || !q) continue;
    if (isInside(realOrSelf(q), abs)) return false;
  }
  return true;
}

/** A glob pattern that could reach outside the folder: absolute, home-relative, a `..` anywhere, or a brace alternative that starts absolute. */
function patternEscapes(p) {
  if (typeof p !== 'string') return false;
  return p.startsWith('/') || p.startsWith('~') || p.includes('..') || /[{,]\s*[/~]/.test(p);
}
/**
 * True when a read or search stays inside `root`: every path field (file_path, path, notebook_path) resolves
 * (symlinks followed, as editInside) inside the root (the root itself counts), is not under a `protect` path and is
 * no `.env` file; a glob (`glob`, and `pattern` unless the title is a grep line, whose pattern is a regex) must not
 * escape. No path at all = the job folder. A read with no file_path is refused.
 */
function lookInside(kind, title, rawInput, root, protect) {
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  if (typeof root !== 'string' || !root) return false;
  const realRoot = realOrSelf(root);
  const paths = ['file_path', 'path', 'notebook_path'].map((k) => raw[k]).filter((v) => v !== undefined && v !== null);
  if (paths.some((v) => typeof v !== 'string')) return false;
  if (kind === 'read' && typeof raw.file_path !== 'string' && typeof raw.path !== 'string' && typeof raw.notebook_path !== 'string') return false;
  for (const p of paths) {
    const abs = realPathOf(isAbsolute(p) ? resolve(p) : resolve(realRoot, p));
    if (!isInside(realRoot, abs)) return false;
    if (isEnvName(basename(abs))) return false;
    for (const q of Array.isArray(protect) ? protect : []) if (typeof q === 'string' && q && isInside(realOrSelf(q), abs)) return false;
  }
  if (patternEscapes(raw.glob)) return false;
  const isGrep = typeof title === 'string' && /^grep\b/.test(title);
  if (!isGrep && patternEscapes(raw.pattern)) return false;
  return true;
}

/** The names a builder never reads, as the sandbox's own secret list reads them (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, any `.git` folder) and the control folder at the top; review round 1 adds the files a package manager, registry client or git keeps a login in (`.npmrc`, `.netrc`, `.pypirc`, `.docker/config.json`, `.git-credentials`). The Rust sandbox's own list still lacks them (S7a). */
const BUILDER_SECRET_NAME = /(^|\/)(\.git(\/|$)|\.scarloop(\/|$)|\.env[^/]*$|[^/]*\.(pem|key|p12|pfx)$|id_(rsa|ed25519|ecdsa)[^/]*$|[._](npmrc|netrc|pypirc)$|\.git-credentials$|\.docker\/config\.json$)/i;
/**
 * `lookInside` (inside the folder, no `.env`, none of the harness's own folders, a path that names a link is judged
 * by where it leads) plus the secret names above, in the path as named and as resolved, and no glob at all.
 */
function builderLookInside(kind, title, rawInput, root, protect) {
  if (!lookInside(kind, title, rawInput, root, protect)) return false;
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  if (raw.glob !== undefined && raw.glob !== null && raw.glob !== '') return false;
  const realRoot = realOrSelf(root);
  for (const p of ['file_path', 'path', 'notebook_path'].map((k) => raw[k]).filter((v) => typeof v === 'string')) {
    const named = resolve(realRoot, p);
    // The path as the kernel would walk it, FOLLOWING a link in any place, the last one too (lookInside resolves only the folder part).
    const resolved = followedRealPath(physicalText(realRoot, p));
    if (resolved === null || !isInside(realRoot, resolved)) return false;
    for (const abs of [named, resolved]) {
      const rel = relative(realRoot, abs).split(sep).join('/');
      if (rel !== '' && !rel.startsWith('..') && BUILDER_SECRET_NAME.test(rel)) return false;
    }
  }
  return true;
}

function stepsDecision({ kind, title, rawInput, root, protect, locations = null }) {
  const k = typeof kind === 'string' ? kind : 'other';
  const t = typeof title === 'string' ? title : '';
  if (t.startsWith('mcp__scarloop__')) return { rule: 'steps_scarloop_tool', decision: 'allow' };
  if (['read', 'search', 'think', 'fetch'].includes(k)) return { rule: 'steps_looks', decision: 'allow' };
  if (k === 'edit') {
    const entry = hostRunEntryOfRequest({ root, rawInput, locations });
    if (entry) return { rule: 'steps_edit_host_run', decision: 'deny', entry };
    if (hardLinkedRequest({ root, rawInput, locations })) return { rule: 'steps_edit_hard_link', decision: 'deny' };
  }
  if (k === 'edit' && editInside(rawInput, root, protect)) return { rule: 'steps_edit_inside', decision: 'allow' };
  return { rule: 'steps_rest', decision: 'deny' };
}

/**
 * The tool-input keys that name a file (Claude Code's Write: file_path; opencode: filePath; others: path; notebooks:
 * notebook_path). ONE list: requestPaths and outsideRun both read exactly these, so the two can never differ.
 */
export const REQUEST_PATH_KEYS = Object.freeze(['file_path', 'filePath', 'path', 'notebook_path']);
/** How many `locations` a request's paths are read from (requestPaths and outsideRun). */
const MAX_LOCATIONS = 50;

/**
 * True when a permission request is NOT confined to the run's folder `root`: (i) no path at all can be found in it
 * (no `locations[].path`, none of REQUEST_PATH_KEYS in rawInput), or (ii) any path found resolves (through symlinks,
 * a relative one against root) outside root, or (iii) any path found has a `.git` segment or a `.env` / `.env.*`
 * basename (case-insensitive, as named or as resolved). Fails toward true: no root, or more locations than are read.
 * Reads the raw values itself (requestPaths drops the outside ones, which is what this must see).
 */
export function outsideRun({ root, rawInput = null, locations = null }) {
  if (typeof root !== 'string' || !root) return true;
  const found = [];
  const locs = Array.isArray(locations) ? locations : [];
  if (locs.length > MAX_LOCATIONS) return true;
  for (const l of locs) if (typeof l?.path === 'string' && l.path) found.push(l.path);
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  for (const k of REQUEST_PATH_KEYS) if (typeof raw[k] === 'string' && raw[k]) found.push(raw[k]);
  if (!found.length) return true;
  const realRoot = realOrSelf(root);
  return found.some((p) => {
    // A relative path whose first segment starts with '~' (a home folder to a shell) is refused.
    if (!isAbsolute(p) && p.split(/[\\/]/)[0].startsWith('~')) return true;
    const abs = isAbsolute(p) ? resolve(p) : resolve(realRoot, p);
    // The whole path when it exists (a symlinked file is followed too, even to an absent target), else its nearest existing parent.
    const real = followedRealPath(physicalText(realRoot, p));
    if (real === null || !isInside(realRoot, real)) return true;
    // Inside, but a `.git` segment or a `.env` file: refused too (core.fsmonitor in .git/config, or a .env, would run
    // on the host's next git command). Both the path as named and as resolved are checked, so a link to .git counts.
    // The named path is read against the root as given or as resolved, whichever holds it (only the part under the root).
    const named = isInside(realRoot, abs) ? relative(realRoot, abs) : isInside(resolve(root), abs) ? relative(resolve(root), abs) : '';
    return gitOrEnv(named) || gitOrEnv(relative(realRoot, real));
  });
}
/**
 * The paths this computer runs or obeys by itself (hooks, editor and agent settings, git attributes, package
 * settings). A folder entry ends in '/'. The ONLY place this list is written.
 */
export const HOST_RUN_PATHS = Object.freeze(['.claude/', '.husky/', '.envrc', '.vscode/', '.gitattributes', '.gitmodules', '.mcp.json', 'CLAUDE.md', 'AGENTS.md', '.npmrc',
  '.cargo/', '.pre-commit-config.yaml', 'lefthook.yml', '.devcontainer/',
  '.cursor/', '.codex/', '.gemini/', 'GEMINI.md', '.zed/', '.idea/', '.yarnrc.yml']);
const HOST_RUN_NAMES = HOST_RUN_PATHS.map((e) => [foldName(e.replace(/\/$/, '')), e]);
/** The HOST_RUN_PATHS entry one whole segment of `rel` names (split on / and \, case-insensitive), else null. */
export function hostRunEntryOf(rel) {
  if (typeof rel !== 'string' || !rel) return null;
  for (const seg of rel.split(/[\\/]/)) {
    const s = foldName(seg);
    const hit = HOST_RUN_NAMES.find(([n]) => n === s);
    if (hit) return hit[1];
  }
  return null;
}
/**
 * The HOST_RUN_PATHS entry some path of a request names under `root` (the same paths outsideRun reads), as named or
 * as resolved through symlinks, relative to the root (its own location is never judged), else null. A path outside
 * the root is left to edit_outside_run.
 */
/** The paths a request names (its `locations`, then REQUEST_PATH_KEYS of rawInput), as hostRunEntryOfRequest and hardLinkedRequest read them. */
function requestPathList({ rawInput = null, locations = null }) {
  const found = [];
  for (const l of Array.isArray(locations) ? locations.slice(0, MAX_LOCATIONS) : []) if (typeof l?.path === 'string' && l.path) found.push(l.path);
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  for (const k of REQUEST_PATH_KEYS) if (typeof raw[k] === 'string' && raw[k]) found.push(raw[k]);
  return found;
}
/** An EXISTING regular file with more than one name (st_nlink > 1); absent, a folder or nlink 1 is not. */
function hardLinkedFile(p, follow) {
  try { const st = follow ? statSync(p) : lstatSync(p); return st.isFile() && st.nlink > 1; } catch { return false; }
}
/**
 * True when some path of a request (the same paths hostRunEntryOfRequest reads), as named or as resolved through
 * symlinks, is an existing regular file with st_nlink > 1: an edit of it would change its other name too.
 */
function hardLinkedRequest({ root, rawInput = null, locations = null }) {
  if (typeof root !== 'string' || !root) return false;
  const realRoot = realOrSelf(root);
  for (const p of requestPathList({ rawInput, locations })) {
    const abs = isAbsolute(p) ? resolve(p) : resolve(realRoot, p);
    const real = followedRealPath(physicalText(realRoot, p));
    if (real !== null && !isInside(realRoot, real)) continue; // physically outside the root: edit_outside_run refuses it
    if (hardLinkedFile(abs, false)) return true;
    if (real !== null && hardLinkedFile(real, true)) return true;
  }
  return false;
}
function hostRunEntryOfRequest({ root, rawInput = null, locations = null }) {
  if (typeof root !== 'string' || !root) return null;
  const found = requestPathList({ rawInput, locations });
  const realRoot = realOrSelf(root);
  const givenRoot = resolve(root);
  for (const p of found) {
    const abs = isAbsolute(p) ? resolve(p) : resolve(realRoot, p);
    const real = followedRealPath(physicalText(realRoot, p));
    if (real === null) continue; // a link cycle or too long a chain: edit_outside_run refuses it
    const named = isInside(realRoot, abs) ? relative(realRoot, abs) : isInside(givenRoot, abs) ? relative(givenRoot, abs) : '';
    const resolved = isInside(realRoot, real) ? relative(realRoot, real) : '';
    const entry = hostRunEntryOf(named) ?? hostRunEntryOf(resolved);
    if (entry) return entry;
  }
  return null;
}

/** True when a root-relative path has a `.git` segment or its basename is a `.env` file (both case-insensitive). */
function gitOrEnv(rel) {
  if (!rel || isAbsolute(rel) || rel.startsWith('..')) return false;
  const parts = rel.split(sep);
  if (parts.some((s) => foldName(s) === '.git')) return true;
  return isEnvName(parts[parts.length - 1]);
}

function assignedDecision({ kind, title, rawInput, root, protect, locations = null, toolName = null, browse = false }) {
  const k = typeof kind === 'string' ? kind : 'other';
  const t = typeof title === 'string' ? title : '';
  if (ASSIGNED_SCARLOOP_TOOLS.includes(t)) return { rule: 'assigned_scarloop_tool', decision: 'allow' };
  // (D10 (c), amendment): the three browse reads join the allowlist, matched by the TOOL NAME (never the title) and
  // only in a job that was offered browse (the job's own flag). Checked here, before assigned_no_fetch, so these three
  // reads pass "no fetch" row and nothing else does.
  if (browse === true && ASSIGNED_BROWSE_TOOLS.includes(toolName)) return { rule: 'assigned_scarloop_tool', decision: 'allow' };
  if (t.startsWith('mcp__')) return { rule: 'assigned_rest', decision: 'deny' };
  if (k === 'think') return { rule: 'assigned_think', decision: 'allow' };
  if (k === 'read' || k === 'search') {
    return lookInside(k, t, rawInput, root, protect) ? { rule: 'assigned_looks_inside', decision: 'allow' } : { rule: 'assigned_rest', decision: 'deny' };
  }
  if (k === 'fetch') return { rule: 'assigned_no_fetch', decision: 'deny' };
  if (k === 'edit') {
    const entry = hostRunEntryOfRequest({ root, rawInput, locations });
    if (entry) return { rule: 'assigned_edit_host_run', decision: 'deny', entry };
    if (hardLinkedRequest({ root, rawInput, locations })) return { rule: 'assigned_edit_hard_link', decision: 'deny' };
  }
  if (k === 'edit' && editInside(rawInput, root, protect)) return { rule: 'assigned_edit_inside', decision: 'allow' };
  return { rule: 'assigned_rest', decision: 'deny' };
}

/**
 * The row that decides one permission request. Fails toward refusing: no row, or an unknown kind, is `deny`. confine:
 * a row marked `confine: true` decides only when the run is confined AND the request is outside it (outsideRun over
 * rawInput and the request's `locations`, given directly or as toolCall.locations).
 */
export function acpPermissionDecision({ kind, mode, title = '', rawInput = null, root = null, protect = [], confine = false, locations = null, toolCall = null, builder = false, toolName = null, review = false, browse = false, attended = false }) {
  const locs = locations ?? toolCall?.locations ?? null;
  if (mode === 'steps') return stepsDecision({ kind, title, rawInput, root, protect, locations: locs });
  if (mode === 'assigned') return assignedDecision({ kind, title, rawInput, root, protect, locations: locs, toolName: toolName ?? toolCall?._meta?.claudeCode?.toolName ?? null, browse });
  const k = typeof kind === 'string' ? kind : 'other';
  const name = toolName ?? toolCall?._meta?.claudeCode?.toolName ?? null;
  for (const row of ACP_PERMISSION_TABLE) {
    if (row.mode && !row.mode.includes(mode)) continue;
    if (row.kind && !row.kind.includes(k)) continue;
    if (row.builder && builder !== true) continue;
    if (row.review && review !== true) continue;
    if (row.attended && !(attended === true && builder !== true && review !== true)) continue;
    if (row.toolName && name !== row.toolName) continue;
    if (row.toolNames && !row.toolNames.includes(name)) continue;
    if (row.plainRun && (builder === true || review === true)) continue;
    if (row.offered && browse !== true) continue; // (review N3: allowed only when browse was offered for THIS run)
    if (row.hostRun) {
      const entry = confine === true ? hostRunEntryOfRequest({ root, rawInput: rawInput ?? toolCall?.rawInput ?? null, locations: locs }) : null;
      if (!entry) continue;
      return { rule: row._id, decision: row.decision, entry };
    }
    if (row.lookInside && !builderLookInside(k, title, rawInput ?? toolCall?.rawInput ?? null, root, protect)) continue;
    if (row.hardLink && !(confine === true && builder === true && hardLinkedRequest({ root, rawInput: rawInput ?? toolCall?.rawInput ?? null, locations: locs }))) continue;
    if (row.confine && !(confine === true && outsideRun({ root, rawInput: rawInput ?? toolCall?.rawInput ?? null, locations: locs }))) continue;
    return { rule: row._id, decision: row.decision };
  }
  return { rule: 'none', decision: 'deny' };
}

/** The option to answer with: allow picks a one-time allow (never "always": the rule decides each time). */
export function pickOption(options, allow) {
  const list = Array.isArray(options) ? options : [];
  const want = allow ? ['allow_once'] : ['reject_once', 'reject_always'];
  const hit = list.find((o) => want.includes(o?.kind));
  return hit && typeof hit.optionId === 'string' ? hit.optionId : null;
}

/** A path the agent names, as a project-relative path, or null when it is outside the project. */
export function projectPath(root, p) {
  if (typeof p !== 'string' || !p) return null;
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

/**
 * The project files one permission request is about: its `locations`, and the file-path field of the tool's own input
 * (Claude Code's Write: file_path; opencode: filePath; others: path). Paths outside the project are left out.
 */
/**
 * The path of a read request AS THE GATE DECIDED IT: the same input fields lookInside checks (file_path, path,
 * notebook_path, in that order), never `locations` (the gate does not decide on them). Relative to the root, inside
 * it, else null.
 */
export function decidedReadPath(root, rawInput) {
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  for (const k of ['file_path', 'path', 'notebook_path']) if (typeof raw[k] === 'string') return projectPath(root, raw[k]);
  return null;
}

export function requestPaths(root, toolCall) {
  const out = new Set();
  const add = (p) => { const rel = projectPath(root, p); if (rel) out.add(rel); };
  for (const l of Array.isArray(toolCall?.locations) ? toolCall.locations.slice(0, MAX_LOCATIONS) : []) add(l?.path);
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};
  for (const k of REQUEST_PATH_KEYS) if (typeof raw[k] === 'string') add(raw[k]);
  return [...out];
}

/** The full path of a command on PATH, or null. */
export function onPath(command, env = process.env) {
  if (command.includes('/')) return existsSync(command) ? command : null;
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, command);
    try { if (statSync(full).isFile()) return full; } catch { /* not here */ }
  }
  return null;
}

/** The ACP adapter package to install for an agent whose own app does not speak ACP (the comments on claude, codex). */
export const ADAPTER_PACKAGE = Object.freeze({ claude: '@agentclientprotocol/claude-agent-acp', codex: '@agentclientprotocol/codex-acp' });
/** The order the first-run offer looks in; one offer per start. */
export const OFFER_ORDER = Object.freeze(['claude', 'codex', 'antigravity', 'opencode', 'gemini']);
/**
 * Is this agent on the TERMINAL's own PATH? 'ready' = its app and its adapter, 'needs_adapter' = the app only,
 * 'absent' = no app (a shell alias is not on PATH). Synchronous, no harness call; the harness still checks its own
 * PATH at run.
 */
export function agentReadiness(name, env = process.env, find = onPath) {
  if (typeof name !== 'string' || !Object.hasOwn(ACP_AGENTS, name)) return 'absent';
  const a = ACP_AGENTS[name];
  if (!find(a.app ?? a.command, env)) return 'absent';
  if (a.command === a.app) return 'ready';
  return find(a.command, env) ? 'ready' : 'needs_adapter';
}

/**
 * The environment an outside agent gets: the person's own, without Scarloop's own settings and secrets, plus what its
 * entry in ACP_AGENTS sets so that it asks before it acts.
 */
export function agentEnv(env = process.env, spec = null) {
  const own = Object.fromEntries(Object.entries(env).filter(([k]) => !/^SCARLOOP_/.test(k)));
  return typeof spec?.env === 'function' ? { ...own, ...spec.env(own) } : own;
}

const CHANGES = ['edit', 'delete', 'move', 'execute'];
/**
 * Unasked steps: the changes and commands the agent reported doing (tool_call updates) for which it never asked the
 * client. These ran in the agent's own process with no rule deciding them. Counted so a run can never look gated
 * when it was not.
 */
export function unaskedTracker() {
  const seen = new Map();
  const asked = new Set();
  let noId = 0; // tool_call announcements with no id and a kind other than think (anyUnasked only)
  return {
    update(u) {
      if (!u || (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update')) return;
      const id = String(u.toolCallId ?? '');
      if (!id) { if (u.sessionUpdate === 'tool_call' && u.kind !== 'think') noId += 1; return; }
      const was = seen.get(id) ?? { kind: null, title: '', done: false };
      seen.set(id, { kind: u.kind ?? was.kind, title: u.title ? String(u.title) : was.title, done: was.done || u.status === 'completed' });
    },
    asked(toolCallId) { if (toolCallId) asked.add(String(toolCallId)); },
    list() {
      return [...seen.entries()].filter(([id, t]) => CHANGES.includes(t.kind) && t.done && !asked.has(id)).map(([id, t]) => ({ toolCallId: id, kind: t.kind, title: t.title.slice(0, 200) }));
    },
    /**
     * EVERY tool call the agent made without asking, whatever its kind (read, edit, execute, other, or no kind at
     * all) and whatever its status (completed, failed, in progress, pending), except kind `think`. A review run's
     * withhold reads this list: a failed or unfinished command may still have read a file, and a call of an unknown
     * kind may be anything. A call that came with no id cannot have been asked, so it counts too. list() (edit
     * pieces) is unchanged.
     */
    anyUnasked() {
      const out = [...seen.entries()].filter(([id, t]) => t.kind !== 'think' && !asked.has(id)).map(([id, t]) => ({ toolCallId: id, kind: t.kind ?? null, title: t.title.slice(0, 200) }));
      for (let i = 0; i < noId; i += 1) out.push({ toolCallId: '', kind: null, title: '' });
      return out;
    },
  };
}

const MAX_LINE = 4 * 1024 * 1024;

/**
 * (design 3.10.1 (j) change 1, review minor N6): the typed code of a refusal. It is carried on the thrown error in
 * its own field `acpCode` (and `offered` when the agent does not offer the asked model); the numeric JSON-RPC `code`
 * of an agent's error answer stays as it was. The waiting-call rejection raises the error of every method, so there
 * the code is chosen by the method name. A method not in this map gets no typed code. Codes raised outside this map:
 * TIMEOUT, CANCELLED, AGENT_EXITED, LINE_TOO_LONG, MODEL_NOT_OFFERED, and ACP_SILENT.
 */
export const ACP_METHOD_CODES = Object.freeze({
  initialize: 'SESSION_REFUSED',
  'session/new': 'SESSION_REFUSED',
  'session/set_mode': 'SESSION_REFUSED',
  'session/set_model': 'MODEL_NOT_CONFIRMED',
  // The model switch of an agent that offers its models as a config option (Claude Code's adapter): a refusal is no switch.
  'session/set_config_option': 'MODEL_NOT_CONFIRMED',
  'session/prompt': 'PROMPT_ERROR',
});
/** An Error with its typed code (and any more fields, such as offered or exitCode). */
const coded = (message, acpCode, more = {}) => Object.assign(new Error(message), { acpCode, ...more });
/** The time limit of a model probe (POST /v1/acp-models), in milliseconds (design 3.10.1 (j) change 4). */
export const ACP_PROBE_TIMEOUT_MS = 30_000;

/**
 * One ACP session: start the agent, initialize, open a session in `cwd`, send one prompt, serve the agent's
 * requests through `gate`, stream every session/update to `onUpdate`, and return how the turn stopped.
 * model: an optional model id; the agent must list it in its session/new answer, or the run is refused (see below).
 *
 * gate: { read(rel, {line, limit}) -> text, write(rel, content) -> void, permission({kind, title, toolCall, decided}) -> boolean }
 * Throws on a protocol failure (the agent exits, answers an error, or sends no answer before `timeoutMs`).
 */
export async function runAcpSession({ prompt, signal, ...open }) {
  const session = await openAcpSession({ ...open, signal });
  try {
    return await session.prompt(prompt);
  } finally {
    session.close();
  }
}

/**
 * The same as runAcpSession up to the prompt, but the agent process stays up: the caller sends prompts one after
 * another into the SAME session (`prompt(text, {signal, timeoutMs})`) and ends it with `close()`. Every refusal
 * (gate, ask mode, model menu) is made once, here; a later prompt is served by the same gate. `timeoutMs` here
 * bounds opening and the first prompt together (as runAcpSession always has); a prompt given its own `timeoutMs`
 * re-arms that clock for that prompt. A failure in any prompt (exit, timeout, cancel) ends the process.
 */
/** The words /effort and the harness accept (a model's own list still decides which of them it offers). */
export const EFFORT_WORDS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'default', 'auto']);
/** The effort levels an agent's own `configOptions` offer, and the one in force. Null when the agent has no effort option. */
export function effortRowOf(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const row = configOptions.find((o) => o && o.id === 'effort');
  if (!row) return null;
  const flat = (list) => (Array.isArray(list) ? list.flatMap((o) => (Array.isArray(o?.options) ? flat(o.options) : [o])) : []);
  const levels = flat(row.options).map((o) => (typeof o?.value === 'string' ? o.value : null)).filter(Boolean);
  return { levels, current: typeof row.currentValue === 'string' ? row.currentValue : null };
}
/** A level that means "no pin: the agent's own": nothing is sent and nothing is compared (comparing it with the agent's own level would refuse a good run). */
export const isUnpinnedEffort = (e) => e === null || e === undefined || e === '' || e === 'default' || e === 'auto';
/**
 * The read-back for a PINNED effort level: it must be one the model offers, and the agent must report it in force.
 * Throws with the model's own list; never lets a run go on at another effort. Unpinned: no check.
 */
export function checkEffort(configOptions, wanted) {
  if (isUnpinnedEffort(wanted)) return effortRowOf(configOptions);
  const row = effortRowOf(configOptions);
  if (!row) throw new Error('this model has no effort setting, so effort "' + wanted + '" was not applied and the run did not start');
  if (!row.levels.includes(wanted)) throw new Error('this model offers no effort "' + wanted + '" (it offers: ' + (row.levels.join(', ') || 'none') + '), so it was not run on another one');
  if (row.current !== wanted) throw new Error('effort "' + wanted + '" was asked for but the agent reports "' + (row.current ?? 'none') + '" in force, so the run did not start');
  return row;
}
/** The session options with the effort level added where the Claude adapter reads it (claudeCode.options.effort). */
export const withEffortMeta = (meta, effort) => ({ ...(meta ?? {}), claudeCode: { ...(meta?.claudeCode ?? {}), options: { ...(meta?.claudeCode?.options ?? {}), effort } } });

export async function openAcpSession({ command, args = [], askMode = null, sessionMeta = null, model = null, effort = null, cwd, env, gate, onUpdate = () => {}, signal, timeoutMs = 30 * 60_000, silentMs = ACP_SILENT_MS, modelConfirmMs = MODEL_CONFIRM_MS, spawn = nodeSpawn, clientInfo, onStarted = () => {}, beforePrompt = () => {}, mcpServers = [] }) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  const waiting = new Map();
  let closed = null;
  let stderr = '';
  // Every model report the agent sends, kept from the start (a confirmation may come before or after set_model's answer).
  const modelReports = [];
  let modelWaiter = null;
  const fail = (error) => {
    if (closed) return;
    closed = error;
    quiet();
    for (const w of waiting.values()) w.reject(error);
    waiting.clear();
    modelWaiter?.fail(error);
  };
  const write = (msg) => { if (!closed) child.stdin.write(JSON.stringify(msg) + '\n'); };
  const call = (method, params) => new Promise((res, rej) => {
    if (closed) return rej(closed);
    const id = nextId++;
    waiting.set(id, { resolve: res, reject: rej, method });
    write({ jsonrpc: '2.0', id, method, params });
  });

  // The agent's requests to the client. Anything not listed is "method not found": the client offers nothing else.
  const serve = async (method, params) => {
    if (method === 'fs/read_text_file') {
      const rel = projectPath(cwd, params?.path);
      if (!rel) throw Object.assign(new Error('the path is outside the project folder'), { code: -32602 });
      return { content: await gate.read(rel, { line: params?.line ?? null, limit: params?.limit ?? null }) };
    }
    if (method === 'fs/write_text_file') {
      const rel = projectPath(cwd, params?.path);
      if (!rel) throw Object.assign(new Error('the path is outside the project folder'), { code: -32602 });
      if (typeof params?.content !== 'string') throw Object.assign(new Error('content must be text'), { code: -32602 });
      await gate.write(rel, params.content);
      return null;
    }
    if (method === 'session/request_permission') {
      const toolCall = params?.toolCall ?? {};
      const allow = await gate.permission({ kind: toolCall.kind ?? 'other', title: String(toolCall.title ?? ''), toolCall });
      // A refused call never runs: an agent that never closes it must not hold the silence clock.
      if (!allow && toolCall.toolCallId) openTools.delete(toolCall.toolCallId);
      const optionId = pickOption(params?.options, allow);
      // pickOption only returns an allow option for an allow and a reject option for a refusal. With no matching
      // option the answer is "cancelled": never an allow the rule did not give.
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }
    throw Object.assign(new Error('method not offered by this client: ' + method), { code: -32601 });
  };

  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    if (buf.length > MAX_LINE && !buf.includes('\n')) { fail(coded('the agent sent a line over 4 MB', 'LINE_TOO_LONG')); child.kill('SIGTERM'); return; }
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // agents may print stray non-JSON lines; they are not protocol
      // §8.1 S2b: a tool call in progress pauses the silence clock; any message restarts it.
      if (msg && msg.method === 'session/update') {
        const u0 = msg.params?.update;
        if (u0?.sessionUpdate === 'tool_call' && u0.toolCallId && u0.status !== 'completed' && u0.status !== 'failed') openTools.add(u0.toolCallId);
        if ((u0?.sessionUpdate === 'tool_call_update' || u0?.sessionUpdate === 'tool_call') && u0.toolCallId && (u0.status === 'completed' || u0.status === 'failed')) openTools.delete(u0.toolCallId);
      }
      listen();
      if (msg && msg.method && msg.id !== undefined && msg.id !== null) {
        serving += 1;
        quiet();
        serve(msg.method, msg.params).then(
          (result) => { serving -= 1; listen(); write({ jsonrpc: '2.0', id: msg.id, result }); },
          (error) => { serving -= 1; listen(); write({ jsonrpc: '2.0', id: msg.id, error: { code: error.code ?? -32000, message: String(error.message ?? error).slice(0, 500) } }); });
      } else if (msg && msg.method) {
        if (msg.method === 'session/update') {
          const u = msg.params?.update ?? null;
          const rep = modelReportOf(u);
          if (rep) { modelReports.push(rep); modelWaiter?.seen(); }
          onUpdate(u);
        }
      } else if (msg && msg.id !== undefined && waiting.has(msg.id)) {
        const w = waiting.get(msg.id);
        waiting.delete(msg.id);
        const acpCode = ACP_METHOD_CODES[w.method] ?? null;
        if (msg.error) w.reject(Object.assign(new Error(`${w.method}: ${String(msg.error.message ?? 'error').slice(0, 300)}`), { code: msg.error.code }, acpCode ? { acpCode } : {}));
        else w.resolve(msg.result);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
  child.on('error', (e) => fail(coded('the agent could not start: ' + e.message, 'AGENT_EXITED', { exitCode: null })));
  child.on('exit', (code, sig) => fail(coded(`the agent exited (${sig ?? code})` + (stderr.trim() ? ': ' + stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 400) : ''), 'AGENT_EXITED', { exitCode: typeof code === 'number' ? code : null })));
  child.stdin.on('error', () => { /* the agent closed its input; the exit handler reports it */ });

  let timer = null;
  const arm = (ms) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { fail(coded('the agent did not finish within ' + Math.round(ms / 1000) + ' s', 'TIMEOUT')); child.kill('SIGTERM'); }, ms);
    timer.unref?.();
  };
  arm(timeoutMs);
  // §8.1 S2b: the silence clock. It runs only while a prompt is in flight and is paused while a tool call is open or
  // an agent request is being served. (Declared before any event can fire: every handler runs after the first await.)
  let silentTimer = null;
  const quietMs = Number.isSafeInteger(silentMs) && silentMs > 0 && silentMs <= 2 ** 31 - 1 ? silentMs : ACP_SILENT_MS;
  let inPrompt = false;
  let serving = 0;                 // agent->client requests being served now (a permission, a file read or write)
  const openTools = new Set();     // toolCallIds of tool calls not yet completed or failed
  const quiet = () => { if (silentTimer) { clearTimeout(silentTimer); silentTimer = null; } };
  const listen = () => {           // restart the clock, unless it must be paused
    quiet();
    if (!inPrompt || closed || serving > 0 || openTools.size > 0) return;
    silentTimer = setTimeout(() => {
      fail(coded('the agent sent nothing for ' + Math.round(quietMs / 1000) + ' s while no tool was running: your Claude usage limit may be reached, or the agent stopped answering; the run was ended', 'ACP_SILENT'));
      child.kill('SIGTERM');
    }, quietMs);
    silentTimer.unref?.();
  };
  let sessionId = null;
  const onAbort = () => {
    if (sessionId) write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    setTimeout(() => { fail(coded('cancelled', 'CANCELLED')); child.kill('SIGTERM'); }, 2000).unref?.();
  };
  signal?.addEventListener('abort', onAbort);
  const close = () => {
    clearTimeout(timer);
    timer = null;
    quiet();
    signal?.removeEventListener('abort', onAbort);
    try { child.stdin.end(); } catch { /* gone */ }
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGTERM'); }, 1500).unref?.();
  };
  // A model report at or after index `from` that confirms `asked`, as soon as one comes. When none confirms within `ms`:
  // the last report that came (it names another model), or null when none came at all. Rejects if the agent ends first.
  // (A report about another option, such as a mode change, may name the old model; only the wait's end decides against.)
  const waitModelReport = (from, ms, asked) => new Promise((res, rej) => {
    let t = null;
    const end = (fn, v) => { clearTimeout(t); modelWaiter = null; fn(v); };
    const seen = () => {
      const hit = modelReports.slice(from).find((r) => modelConfirms(asked, r));
      if (hit) { end(res, hit); return true; }
      return false;
    };
    if (seen()) return;
    if (closed) return rej(closed);
    modelWaiter = { seen, fail: (e) => end(rej, e) };
    t = setTimeout(() => end(res, modelReports.length > from ? modelReports[modelReports.length - 1] : null), Math.max(0, Number(ms) || 0));
  });
  let modelInForce = null;
  let init;
  let session0 = null;
  let effortRow = null;
  // (j) change 2: the ids the agent offers, in its order; [] when it offers none. From session/new
  // models.availableModels when present (Antigravity), else from its model config option (Claude Code's adapter).
  let offeredList = [];
  // True when session/new carried models.availableModels: the switch is session/set_model. Else modelOpt (the model
  // config option, or null) decides: session/set_config_option, or no switch at all.
  let hasModelList = false;
  let modelOpt = null;
  // (j) change 3: the started hook, called once, as the first session/prompt is sent (after the model check).
  let startedSent = false;
  const announce = () => {
    if (startedSent) return;
    startedSent = true;
    try { onStarted({ model: modelInForce }); } catch { /* a view fault never stops the run */ }
  };
  try {
    init = await call('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      clientInfo: clientInfo ?? { name: 'scarloop', version: '0' },
    });
    if (init?.protocolVersion !== ACP_PROTOCOL_VERSION) throw coded('the agent speaks ACP version ' + init?.protocolVersion + ', this client speaks ' + ACP_PROTOCOL_VERSION, 'SESSION_REFUSED');
    const meta = isUnpinnedEffort(effort) ? sessionMeta : withEffortMeta(sessionMeta, effort);
    const session = await call('session/new', { cwd, mcpServers: Array.isArray(mcpServers) ? mcpServers : [], ...(meta ? { _meta: meta } : {}) });
    session0 = session;
    hasModelList = Array.isArray(session?.models?.availableModels);
    modelOpt = hasModelList ? null : modelOptionOf(session?.configOptions);
    offeredList = hasModelList ? session.models.availableModels.map((m) => m?.modelId).filter((id) => typeof id === 'string')
      : modelOpt ? configModelValues(modelOpt) : [];
    sessionId = typeof session?.sessionId === 'string' ? session.sessionId : null;
    if (!sessionId) throw coded('the agent opened no session', 'SESSION_REFUSED');
    // A pinned effort is read back from the agent's own answer before anything is sent; a refusal here ends the open.
    effortRow = checkEffort(session?.configOptions, effort);
    if (askMode) {
      // An agent whose own mode decides permissions by itself is switched to its mode that asks the client first.
      // Fail closed: an agent that does not offer that mode is not run at all.
      const offered = Array.isArray(session?.modes?.availableModes) ? session.modes.availableModes.map((m) => m?.id) : [];
      if (!offered.includes(askMode)) throw coded(`the agent offers no "${askMode}" mode (it offers: ${offered.join(', ') || 'none'}), so it cannot be made to ask first`, 'SESSION_REFUSED');
      if (session.modes.currentModeId !== askMode) await call('session/set_mode', { sessionId, modeId: askMode });
    }
    if (model !== null && model !== undefined) {
      // The person picked a model. The agent's own list (in its session/new answer) decides whether it can run on it:
      // a model it does not offer, or an agent that offers no list at all, refuses the run before the prompt is sent.
      // Never run silently on a different model than the one asked for.
      if (typeof model !== 'string' || !model) throw new Error('the model must be a model id (text)');
      const offeredModels = offeredList;
      if (!offeredModels.includes(model)) {
        throw coded(`the agent offers no "${model}" model (it offers: ${offeredModels.join(', ') || 'none'}), so it was not run on another one`, 'MODEL_NOT_OFFERED', { offered: [...offeredList] });
      }
      // Only what the agent reports AFTER it was asked counts (an earlier report names the model before the switch).
      const from = modelReports.length;
      if (hasModelList) {
        // Antigravity's path (unchanged): session/set_model, confirmed by currentModelId or a config_option_update.
        const answer = await call('session/set_model', { sessionId, modelId: model });
        // The read-back: the answer's own currentModelId, else the agent's next model report, waited for a short time.
        // No confirmation is a refusal: a switch is never assumed.
        const rep = typeof answer?.models?.currentModelId === 'string'
          ? { model: answer.models.currentModelId, level: null }
          : await waitModelReport(from, modelConfirmMs, model);
        if (!rep) throw coded(`the agent did not confirm it switched to ${model}, so the run did not start`, 'MODEL_NOT_CONFIRMED');
        else if (!modelConfirms(model, rep)) throw coded(`"${model}" was asked for but the agent reports "${reportedModelId(model, rep)}" in force, so the run did not start`, 'MODEL_NOT_CONFIRMED');
        modelInForce = reportedModelId(model, rep) ?? model;
      } else {
        // Claude Code's adapter: no models list, no set_model (-32601); the model is its config option. (The offered
        // check above already refused an agent with neither, with an empty offered list.) A failed call is
        // MODEL_NOT_CONFIRMED by ACP_METHOD_CODES.
        const answer = await call('session/set_config_option', { sessionId, configId: modelOpt.id, value: model });
        // The read-back: the model option's currentValue in the answer's own configOptions, else a config_option_update
        // that comes within the wait. Only EXACTLY the asked value confirms (no base id + level joining on this path).
        const direct = modelReportOf({ sessionUpdate: 'config_option_update', configOptions: answer?.configOptions });
        const rep = direct && direct.model === model ? direct : ((await waitModelReport(from, modelConfirmMs, model)) ?? direct);
        if (!rep) throw coded(`the agent did not confirm it switched to ${model}, so the run did not start`, 'MODEL_NOT_CONFIRMED');
        if (rep.model !== model) throw coded(`"${model}" was asked for but the agent reports "${rep.model}" in force, so the run did not start`, 'MODEL_NOT_CONFIRMED');
        modelInForce = rep.model;
      }
    }
  } catch (error) {
    close();
    throw error;
  }
  const offeredModels = offeredList;
  let beforePromptDone = false;
  let beforePromptRefusal = null;
  const prompt = async (text, { signal: turnSignal, timeoutMs: turnMs } = {}) => {
    if (closed) throw closed;
    // The dead-man clock runs only while opening or while a prompt is in flight, never through the idle gap between
    // rounds (the caller's own idle rule governs that gap). A later prompt with no timeout of its own gets the open timeout.
    if (turnMs) arm(turnMs); else if (!timer) arm(timeoutMs);
    const onTurnAbort = () => {
      write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      setTimeout(() => { fail(coded('cancelled', 'CANCELLED')); child.kill('SIGTERM'); }, 2000).unref?.();
    };
    turnSignal?.addEventListener('abort', onTurnAbort);
    if (turnSignal?.aborted) onTurnAbort();
    try {
      // The caller's last check, once, before anything is sent: a throw ends prompt() and no session/prompt is written.
      // A refusal is kept, so a later prompt into the same session is refused the same way (never sent after a refusal).
      if (beforePromptRefusal) throw beforePromptRefusal;
      if (!beforePromptDone) {
        beforePromptDone = true;
        try { beforePrompt({ model: modelInForce, reportedModel }); } catch (error) { beforePromptRefusal = error; throw error; }
      }
      inPrompt = true;
      openTools.clear(); // a tool call an earlier turn left open does not pause this turn's clock
      listen();
      announce();
      const turn = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      // model: the id the agent CONFIRMED it switched to, or null when the agent ran on its own default (no model
      // asked). tokens: the agent's own count for THIS turn, or null when it reported none. Never an estimate.
      return { sessionId, stopReason: String(turn?.stopReason ?? 'unknown'), tokens: tokenCountOf(turn), agentInfo: init?.agentInfo ?? null, model: modelInForce, offeredModels: [...offeredModels] };
    } finally {
      turnSignal?.removeEventListener('abort', onTurnAbort);
      clearTimeout(timer);
      timer = null;
      inPrompt = false;
      quiet();
    }
  };
  // reportedModel: the model the agent says it is on (session/new `models.currentModelId`, else its model config option's
  // currentValue, unless that is "default"); null when it says nothing. Never inferred.
  const optCurrent = typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue && modelOpt.currentValue !== 'default' ? modelOpt.currentValue : null;
  const reportedModel = typeof session0?.models?.currentModelId === 'string' ? session0.models.currentModelId : optCurrent;
  // modelInForce: the model the agent confirmed after set_model (null when no model was asked for). Cancel the prompt
  // in flight ONLY (session/cancel; the agent answers that prompt with stopReason "cancelled"). Unlike a prompt's own
  // signal, the process is not killed: a held job session stays open for its next prompt.
  const cancel = () => { if (!closed && sessionId) write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); };
  return { sessionId, agentInfo: init?.agentInfo ?? null, reportedModel, modelInForce, offeredModels: [...offeredModels], configOptions: Array.isArray(session0?.configOptions) ? session0.configOptions : null, effort: effortRow, prompt, cancel, close, get closed() { return closed !== null; } };
}

/**
 * Ends a session (when one opened) and waits until the agent process has exited. A process that has not ended within
 * `ms` after the session closed is killed. Resolves at once for a process that never started.
 */
async function endAgent(session, child, ms = 3000) {
  try { session?.close(); } catch { /* already closed */ }
  if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((res) => {
    const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, ms);
    const done = () => { clearTimeout(kill); res(); };
    child.once('exit', done);
    child.once('error', done);
    if (child.exitCode !== null || child.signalCode !== null) done();
  });
}

/**
 * (design 3.10.1 (j) change 4): the model probe behind POST /v1/acp-models. Opens a session with openAcpSession
 * (`open` = its options), reads the ids the agent offers, ALWAYS closes the session and waits until the agent process
 * has exited, and never sends session/prompt. Returns {offered, current, agentInfo}. A refusal throws the typed error
 * of openAcpSession.
 */
export async function probeAcpModels(open) {
  const spawnFn = open?.spawn ?? nodeSpawn;
  let child = null;
  const spawn = (...a) => { child = spawnFn(...a); return child; };
  let session = null;
  try {
    session = await openAcpSession({ timeoutMs: ACP_PROBE_TIMEOUT_MS, ...open, model: null, effort: null, spawn });
    const offered = [...session.offeredModels];
    return { offered, current: session.reportedModel, agentInfo: session.agentInfo, rows: configModelRows(modelOptionOf(session.configOptions)) };
  } finally {
    if (child) await endAgent(session, child);
  }
}

/**
 * The agent's own token count for one session/prompt answer, as `{ input, cachedRead, cachedWrite, output, source }`,
 * or null when it sent none. Read from the standard ACP `usage` first (source 'usage'), else from the Claude
 * adapter's `_meta.quota.token_count` (source 'quota'). A missing, non-finite or negative number makes the whole
 * answer null: a count is never guessed.
 */
export function tokenCountOf(turn) {
  if (!turn || typeof turn !== 'object') return null;
  const ok = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const pick = (o, source, cachedRead) => {
    if (!o || typeof o !== 'object') return null;
    const c = { input: o.inputTokens, cachedRead, cachedWrite: o.cachedWriteTokens ?? 0, output: o.outputTokens };
    if (o.inputTokens === undefined && o.outputTokens === undefined) return null;
    if (![c.input, c.cachedRead, c.cachedWrite, c.output].every(ok)) return null;
    return { ...c, source };
  };
  const u = turn.usage;
  const fromUsage = u && typeof u === 'object' ? pick(u, 'usage', u.cachedReadTokens ?? u.cachedInputTokens ?? 0) : null;
  if (fromUsage) return fromUsage;
  const q = turn._meta?.quota?.token_count;
  return q && typeof q === 'object' ? pick(q, 'quota', q.cachedInputTokens ?? 0) : null;
}

/** A `usage_update` session/update as `{ used, size }` (numbers), or null. Read by the rollover (U10a). */
export function usageUpdateOf(update) {
  if (!update || typeof update !== 'object' || update.sessionUpdate !== 'usage_update') return null;
  const { used, size } = update;
  if (typeof used !== 'number' || !Number.isFinite(used) || typeof size !== 'number' || !Number.isFinite(size)) return null;
  return { used, size };
}

/** One session/update, as a short line a person can read (the stream shows these as the agent works). */
export function updateView(u) {
  if (!u || typeof u !== 'object') return null;
  const text = (c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '');
  switch (u.sessionUpdate) {
    case 'agent_message_chunk': return { kind: 'text', text: text(u.content) };
    case 'agent_thought_chunk': return { kind: 'thought', text: text(u.content) };
    case 'tool_call': return { kind: 'tool', id: String(u.toolCallId ?? ''), title: String(u.title ?? ''), toolKind: String(u.kind ?? 'other'), status: String(u.status ?? 'pending') };
    case 'tool_call_update': return { kind: 'tool', id: String(u.toolCallId ?? ''), title: u.title ? String(u.title) : null, status: u.status ? String(u.status) : null, ...(typeof u.kind === 'string' ? { toolKind: u.kind } : {}) };
    case 'plan': return { kind: 'plan', entries: Array.isArray(u.entries) ? u.entries.slice(0, 50).map((e) => ({ content: String(e?.content ?? '').slice(0, 300), status: String(e?.status ?? '') })) : [] };
    default: return null;
  }
}
