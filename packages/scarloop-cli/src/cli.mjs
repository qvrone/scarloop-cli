import { KeystoreError, KEY_NAMES, SERVICE_KEY_NAMES, MAX_VALUE_BYTES, assertKeyName, modelKeystore } from './keystore.mjs';
import { findScarloopInstalls, doctorReport } from './doctor.mjs';
import { machineFingerprint } from './install-proof.mjs';
import { hasSignIn, login, logout, SignInError, publicKeyOf } from './device-login.mjs';
import { isLocal, loadIdentity, ownsKey, readLocal } from './local-identity.mjs';
import { startHarness, harnessPaths, HarnessError, CODING_DEFAULT_MODEL, projectDirOf } from './harness.mjs';
import { jobCommand } from './job-command.mjs';
import { harnessAttach, harnessRequest, harnessStream } from './harness-client.mjs';
import { acpCommand, acpRunOnce, agentsCommand as routerAgentsCommand } from './acp-command.mjs';
import { teamCommand } from './team-command.mjs';
import { desktopCommand, desktopDoctorLines } from './desktop-command.mjs';
import { ACP_AGENTS, onPath } from './acp-client.mjs';
import { planCommand, planStatusLines } from './plan-feed.mjs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { auditChainFiles, builderCommandsMatch, verifyAuditFiles } from './audit.mjs';
import { serveMcp, serveDriveMcp, parseMcpDrive, driveRefusal } from './mcp-stdio.mjs';
import { serveAcp } from './acp-server.mjs';
import { desktopWatchCommand } from './desktop-watch.mjs';
import { findHostApp } from './desktop-host.mjs';
import { addHttpServer, addServer, currentTool, loadMcpConfig, McpConfigError, removeServer, trustTool } from './mcp-client.mjs';
import { McpOAuthError, mcpLogin, mcpLogout, oauthKeyName, tokenSource } from './mcp-oauth.mjs';
import { renderHelp, renderRun, NOT_FRESH_LINE, notFreshStep } from './ui.mjs'; // r3: the not-fresh line
import { frontStats } from './front-door.mjs';
import { startRepl } from './repl.mjs';
import { createRunPrinter, liveKind } from './run-printer.mjs';
import { connectCommand, connectOf } from './connect.mjs';
import { replSteps, stepsCommand } from './steps.mjs';
import { procedureCommand, replProcedure } from './procedure.mjs';
import { sessionStore } from './sessions.mjs';
import { summaryLine } from './autonomous.mjs';
import { parseWhen, proofLine, scheduleLines, splitWhen } from './schedules.mjs';
import { lessonStore } from './refine.mjs';
import { COMPACT_AT_RANGE, settingsStore } from './compact.mjs';
import { applySetting, headerModelInfo, hostOf, loginProvider, modelChoices, modelsStore, PROVIDER_IDS, PROVIDERS, providerOf, settingsLines } from './providers.mjs';
import { ruleStore } from './rules.mjs';
import { checkpointStore } from './checkpoints.mjs';
import { toolStore } from './learned-tools.mjs';
import { forgetSkill, loadSkills, SkillError, skillLines, trustSkill } from './skills.mjs';
import { COMMAND_LINE, commandsSeenStore, listCommands } from './commands.mjs';
import { listAgents } from './agent-files.mjs';
import { improveLog } from './improve-log.mjs';
import { realpathSync as realpathOf } from 'node:fs';
import { MAX_PRACTICE, PRACTICE_DEADLINE_MS, practiceLines } from './practice.mjs';
import { readFileSync } from 'node:fs';
import { firstSecretWarning, locateRunner, runInSandbox, runnerWhy, sandboxEnabled, secretWarningFor } from './sandbox.mjs';
import { nativeMode } from './native.mjs';
import { fileURLToPath as urlToNativePath } from 'node:url';
import { ReleaseError, update } from './release.mjs';
import { findCodeServer, startCodeWorkspace } from './code-workspace.mjs';
import { accountsCommand } from './accounts-command.mjs';
import { signupCommand } from './signup-command.mjs';

/**
 * A practice call runs up to MAX_PRACTICE tasks, each with its own replays; the harness stops starting model work at
 * PRACTICE_DEADLINE_MS, so the client waits that plus ten minutes for the work already running.
 */
export const PRACTICE_TIMEOUT_MS = PRACTICE_DEADLINE_MS + 10 * 60_000;

export const MAX_NOTE_BYTES = 4096;
export const MAX_PROMPT_BYTES = 4096;
export const AGENT_RUN_TIMEOUT_MS = 300_000;
import { checkRecord, rustVerdict, MAX_FOOTPRINT_BYTES } from './footprint.mjs';
import { controllerRunBody } from './controller-run.mjs'; // -addendum-1 A1b

const USAGE = [
  'usage: scarloop <command>',
  '  --version              print the installed version',
  '  doctor [--fix]         check installs on PATH, the harness, folder permissions and the sandbox (--fix repairs what is safe to)',
  '  start --background     start the harness detached: sessions keep running when this terminal closes',
  '  status                 is the harness running: process, sessions, work in flight',
  '  agents                 sessions: running, idle (in the harness) and saved',
  '  agents run [--folder <path>] [--check "<command>"] [--ask|--auto] [--size small|medium|large] [--resume <id>] "<task>"   the agent router: size, agent and model by tables; one size up on a failure, another agent on a limit',
  '  agents route "<task>" | agents usage | agents probe <family> | agents unlimit <family> | agents ledger reset   the dry run, the usage estimates, a model list, clear a limit mark, start a new ledger chain',
  '  attach <id>            rejoin a session; a task still running shows its steps so far, then live',
  '  shutdown [--force]     stop the harness (refused while work runs, unless --force cancels it)',
  '  schedule <when> <task> run a task once at a time with its zone ("2026-11-14 09:00 Asia/Kolkata", "in 2h"); each run gated and audited',
  '  schedule list | schedule cancel <id>   the schedules and heartbeats, their next time and last run; cancel one',
  '  job create <file> | list | stop <id> | start <id> | verify <id> <slot>   an unattended job inside an envelope you approve once (jobs: scarloop job)',
  '  update [--force]       install the newest release (its SHA-256 checked first, side by side, read back); --force reinstalls or goes back',
  '  key status <NAME>     print present or absent (never the value)',
  '  key set <NAME>        read the value from stdin and store it in the keychain',
  '  key delete <NAME>     remove the value from the keychain',
  '  proof fingerprint      print this machine\'s install-proof fingerprint (a hash, never the raw id)',
  '  login --api <origin> --workspace <uuid>   optional: sign this computer in to a Qvrone server (the one-use code is read from stdin); without it everything runs on this computer alone',
  '  logout                 forget that sign-in and remove its device key from the keychain (the key stays when this computer\'s own records are signed with it)',
  '  login sarvam|anthropic|openai [--url <base>] [--models "<id> ..."]   choose the model provider; the key is typed hidden (or read from stdin) into the keychain',
  '  connect <url|agent> [--model <id>]   connect to any OpenAI-compatible model server (https; http only on this computer; its models are checked before anything is saved; the key is typed hidden, enter = none, or read from stdin) or to an agent on this computer (claude, codex, ...: checked it starts, no prompt sent)',
  '  settings [model <id>|default | compact <N> | context <model> <tokens>|off]   the provider, default model, compaction and context windows (models.json)',
  '  start                  boot the local harness (foreground; Ctrl-C stops it)',
  '  code [folder]          open the folder in Code (VS Code with the Scarloop Agent) in your browser, on this computer only; Ctrl-C stops it',
  '  run note.write <name>  one governed tool call: the note text is read from stdin, gated, written and read back',
  '  run "<prompt>" [--json] [--model <id>]  the model proposes tool calls; the gate decides each one; writes are read back',
  '  mcp                    serve the harness tools over MCP on stdio (point Claude Code or Codex here)',
  '  mcp --drive "<task>" [--desktop]   drive a full coding run over MCP: the client is the model; gate, goals, audit and RLM stay (--desktop, last: also the desktop tools; every press asks you in scarloop desktop watch)',
  '  drive open "<task>" [--rlm driver|model] [--mode auto|read] [--desktop]   start a driven run here: you are its model (--desktop must come last)',
  '  drive step <id> <turn> <json>|-   answer a turn with tool calls ([{"name","args"}] or one {"name","args"}; - = stdin)',
  '  drive say <id> <turn> "<answer>"  answer a turn with the final answer (the engine may send you back)',
  '  drive next <id> | drive cancel <id>',
  '  controller run "<words>" --app <app> [--done "<text>"] [--model acp:<agent>:<model>] [--task <id> --run <n>]   the controller does the task on one app; the model is only asked when a rule names a gap; every press asks you in scarloop desktop watch',
  '  desktop status | desktop rules <app>   desktop control: on or off, and the controls you allowed in one app (read only)',
  '  desktop watch          the window where you answer each press and type enable, disable, allow <app> --element "<name>", forget <app>',
  '  mcp add <name> <command...>        use a local stdio MCP server\'s tools through the gate',
  '  mcp trust <name> <tool> read|write  review one MCP tool (unreviewed tools are refused in full auto)',
  '  mcp add <name> --url <url>         use a remote MCP server (Streamable HTTP; https, or http on this computer) through the gate',
  '  mcp login <name> [--client-id <id>]  sign in to a remote MCP server with OAuth in your browser (callback on 127.0.0.1); tokens go to the keychain',
  '  mcp logout <name>                  forget that sign-in (the keychain item and its OAuth details)',
  '  mcp list | mcp remove <name>       the MCP servers you added',
  '  skills                 the skills of this project (.scarloop/skills/*.md) and of your skills folder, and their review',
  '  skills trust <name> read|write     review one executable skill (unreviewed or changed ones are refused in full auto)',
  '  skills forget <name>   remove a skill\'s review (it is refused again)',
  '  practice [n]           the AI practises n small coding tasks (default 3) in throw-away folders; code scores each by its test',
  '  audit verify           check every local run audit line (signature, chain, rule)',
  '  rules check            check the decision tables (shadowed rows, conflicts, gaps) and replay past decisions',
  '  rules learn            propose command rules from refused unknown commands, with a sandbox check (shadow: nothing applied)',
  '  rules shadow           where the act rule would differ from today (needs SCARLOOP_ACT_RULE=shadow while you work; nothing is applied)',
  '  footprint check <file> check a footprint record (every number has its command and output) and print the Rust verdict',
  '  scratch-test [--migrations <dir>] -- <command> [args...]   run the command in the sandbox against a throwaway Postgres with the migrations applied (exit 0 passed, 1 failed, 2 could not run)',
  '  procedure draft "<words>" [--file <runbook>] [--reviewer qwen|antigravity] [--single-family] [--start-qwen]   draft a verified trial procedure from your words',
  '  procedure confirm <id> <code> | list | remove <id> | qwen start|stop|status   confirm, list or remove trial procedures, or control the local model',
  '  roles "<brief>" [--yes-roles] [--rerun]   who can do each part of a brief (the role card): made once on your Claude, then cached',
  '  accounts add <email> --work|--personal|--shared | kind <email> <kind> | remove <email> | has <email> <service> | list   the emails Scarloop may sign up with',
  '  accounts pick <service> [--company|--personal]   dry run: the emails ranked for a sign-up, each with why (changes nothing)',
  '  signup <service> [--email <e>] [--company|--personal]   sign up in a mini browser window: you pick the email; your password, codes and CAPTCHAs you type in the window',
  'key names: ' + KEY_NAMES.join(', '),
  'service key names (owner install only): ' + SERVICE_KEY_NAMES.join(', '),
].join('\n');

const EXIT = {
  OK: 0, DOCTOR_WARN: 1, USAGE: 2, KEYSTORE: 3, INSTALL_CONFLICT: 4,
  NOT_SIGNED_IN: 5, NOT_RUNNING: 6, RUN_NOT_VERIFIED: 7, ALREADY_RUNNING: 8, CLOUD: 9, AUDIT_INVALID: 10, FOOTPRINT_INVALID: 11, BUSY: 12, UPDATE: 13,
};
const SIGNIN_EXIT = { USAGE: EXIT.USAGE, NO_KEYCHAIN: EXIT.KEYSTORE, NOT_SIGNED_IN: EXIT.NOT_SIGNED_IN, CLOUD: EXIT.CLOUD };
// An old log has no signed head yet; it still verifies, but it says what it cannot show.
const HEAD_WARNING = '\nWARNING: no head record yet: deleted last lines cannot be detected '
  + 'until the harness next writes one (scarloop start)';
// What the head cannot show without a copy kept off this computer.
const HEAD_LIMIT = '\nlimit: a log and its head file rolled back TOGETHER to an earlier point '
  + 'cannot be detected without a copy kept off this computer';
const HARNESS_EXIT = {
  USAGE: EXIT.USAGE, NOT_SIGNED_IN: EXIT.NOT_SIGNED_IN, CLOUD: EXIT.CLOUD,
  ALREADY_RUNNING: EXIT.ALREADY_RUNNING, AUDIT: EXIT.AUDIT_INVALID,
  FRONT_PIN: EXIT.RUN_NOT_VERIFIED,
};

function flags(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith('--') || args[i + 1] === undefined) return null;
    out[args[i].slice(2)] = args[i + 1];
  }
  return out;
}

// deps: { version, pathEnv, fsOps: {realpath, isExecutable}, readStdin(), makeKeystore({allowEphemeral}) }
// Returns {code, stdout, stderr}. Never prints a key value.
const HELP_GROUPS = [
  ['give it work', [
    ['scarloop', 'open the interactive session: type tasks, see every step'],
    ['run "<task>"', 'the AI plans the steps; a rule decides each one; every change is read back'],
    ['run "<task>" --json', 'the same, as JSON for scripts'],
    ['practice [n]', 'the AI practises n small coding tasks in throw-away folders; code scores each, lessons only through /refine'],
    ['sessions', 'your saved sessions'],
    ['resume [id]', 'reopen a session (the newest without an id)'],
    ['agents', 'sessions running in Scarloop, idle or saved'],
    ['steps "<task>"', 'plan with rules: steps, order, questions, what done means; runs nothing'],
    ['scratch-test [--migrations <dir>] -- <command> [args...]', 'run a test command against a throwaway Postgres with the folder\'s migrations (no harness, no sign-in)'],
    ['roles "<brief>"', 'who can do each part: roles, skills and gaps from sourced rows; made once on your Claude, then cached'],
    ['procedure draft "<words>"', 'draft a trial procedure from your words (verified by rules, confirmed by code); confirm | list | remove | qwen'],
    ['acp list', 'the outside coding agents Scarloop can drive (Claude Code, Codex, ...): installed or not'],
    ['acp run <agent> [--ask|--auto] [--folder <path>] "<task>"', 'an outside agent does the task; asks yes/no in the terminal by default; ends with a restore point'],
    ['team', 'plan one goal as pieces for your agents (--dry: shows the plan, runs nothing)'],
    ['attach <id>', 'rejoin a session: a task still running shows its steps so far, then live'],
    ['schedule <when> <task>', 'run a task once at a time with its zone, e.g. 2026-11-14 09:00 Asia/Kolkata, or in 2h'],
    ['schedule list', 'schedules and heartbeats: next time (in its zone and UTC), last run'],
    ['schedule cancel <id>', 'stop one before it fires again'],
  ]],
  ['set up', [
    ['login --api <url> --workspace <id>', 'optional: connect this computer to your workspace on a Qvrone server (one-use code on stdin)'],
    ['login sarvam|anthropic|openai', 'choose the model provider; the key is typed hidden, into the keychain'],
    ['connect <url|agent> [--model <id>]', 'connect to any model server (e.g. a free open model) or an agent on this computer (Claude Code, Codex, ...); checked before anything is saved'],
    ['settings', 'provider, default model, compaction, context windows (settings model|compact|context ...); front-door on|off, or no word for its verdict mix'],
    ['key set <NAME>', 'save a model or service key in the keychain (value read from stdin)'],
    ['key status <NAME>', 'present or absent, never the value'],
    ['start', 'start Scarloop on this computer (Ctrl-C stops it)'],
    ['code [folder]', 'open the folder in Code (VS Code with the Scarloop Agent) in your browser; Ctrl-C stops it'],
    ['start --background', 'start it detached: your sessions keep running when the terminal closes'],
    ['shutdown [--force]', 'stop it (refused while a task runs, unless --force cancels it)'],
    ['update [--force]', 'install the newest release: checksum checked first, read back; --force reinstalls or goes back'],
  ]],
  ['check', [
    ['audit verify', 'every run is signed, chained and names its rule'],
    ['status', 'is Scarloop running: process, sessions, work in flight'],
    ['plan', 'your plan: name, state, renewal, what is left of the budget'],
    ['doctor [--fix]', 'installs on PATH, a stale harness, folder permissions, the sandbox'],
    ['--version', 'the installed version'],
  ]],
  ['more', [
    ['mcp', 'let Claude Code or Codex use these tools'],
    ['mcp add <name> <command...>', "use a local MCP server's tools, through the rules"],
    ['mcp trust <name> <tool> read|write', 'review one MCP tool; unreviewed ones are refused'],
    ['mcp add <name> --url <url>', 'use a remote MCP server, through the rules'],
    ['mcp login <name>', 'sign in to a remote MCP server with OAuth in your browser; tokens go to the keychain'],
    ['mcp list', 'the MCP servers you added and their reviewed tools'],
    ['skills', 'skills of this project and your own: instructions, and programs the rules run only after your review'],
    ['skills trust <name> read|write', 'review one executable skill; unreviewed or changed ones are refused'],
    ['desktop status | desktop rules <app>', 'desktop control: on or off, and the controls you allowed in one app'],
    ['desktop watch', 'the window where you answer each press and type enable, disable, allow, forget'],
    ['accounts list', 'the emails Scarloop may sign up with, their kinds and known accounts (accounts add|kind|remove|has)'],
    ['accounts pick <service>', 'dry run: which email the rule would use for a sign-up, and why'],
    ['signup <service>', 'sign up in a mini browser window; your password, codes and CAPTCHAs stay yours to type'],
    ['assigned-work on|off|status|checkout <path>|none', 'let issues assigned to your agent run on this computer (off by default)'],
    ['computer-use-jobs on|off|status|report-text on|off', 'let jobs you start in the panel run on this computer, read only unless you signed the request (off by default)'],
    ['jobs trust <key>|untrust|status', 'the key from your panel that signs the requests this computer runs (paste it here; never taken from the server)'],
    ['computer-use-allow add|remove app <name>, site <host>|list', 'the apps and sites a panel job may use on this computer (empty by default)'],
    ['logout', 'forget this sign-in'],
    ['key delete <NAME>', 'remove a key from the keychain'],
    ['proof fingerprint', "this machine's install-proof hash"],
    ['footprint check <file>', 'check a footprint record'],
    ['run note.write <name>', 'one governed note write (text on stdin)'],
  ]],
];

export async function main(argv, deps) {
  const [cmd, sub, name] = argv;
  // The stdio MCP server a held ACP job hands to Claude (mcp-tools-server.mjs). Started by the harness, not by a
  // person, so it is in no help list; stdout carries JSON-RPC lines only.
  if (cmd === 'mcp-tools' && argv.length === 1) return (await import('./mcp-tools-server.mjs')).mcpToolsCommand(deps);
  // The local switch. Off by default: pairing alone never lets the cloud start work on this computer.
  if (cmd === 'assigned-work') {
    const { readAssignedSwitch, writeAssignedSwitch, readAssignedCheckout, writeAssignedCheckout } = await import('./assigned-work.mjs');
    if (argv.length === 2 && (sub === 'on' || sub === 'off')) {
      const back = writeAssignedSwitch(deps.scarloopHome, sub === 'on');
      if (back.on !== (sub === 'on')) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the switch did not read back as ' + sub + '\n' };
      return { code: EXIT.OK, stdout: 'assigned work is ' + (back.on ? 'ON: issues assigned to your agent run on this computer while Scarloop runs' : 'OFF: no assigned issue runs on this computer') + '\n', stderr: '' };
    }
    if (argv.length === 1 || (argv.length === 2 && sub === 'status')) {
      const checkout = readAssignedCheckout(deps.scarloopHome, deps.homeDir ?? homedir());
      return { code: EXIT.OK, stdout: 'assigned work is ' + (readAssignedSwitch(deps.scarloopHome).on ? 'ON' : 'OFF') + '\ncheckout: ' + (checkout ?? 'none') + '\n', stderr: '' };
    }
    // §8.2 item 1: the person names the checkout an assigned issue starts from (never the issue's text).
    if (argv.length === 3 && sub === 'checkout') {
      try {
        const back = writeAssignedCheckout(deps.scarloopHome, deps.homeDir ?? homedir(), argv[2] === 'none' ? null : resolvePath(argv[2]));
        return { code: EXIT.OK, stdout: 'assigned work checkout: ' + (back ?? 'none (each issue gets an empty folder)') + '\n', stderr: '' };
      } catch (e) {
        return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + (e?.message ?? e) + '\n' };
      }
    }
    return { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop assigned-work on|off|status|checkout <path>|none\n' };
  }
  // The switches and the allow list of panel-started computer-use jobs. Per computer, default off, read on every tick.
  if (cmd === 'computer-use-jobs' || cmd === 'team-jobs') {
    const jobs = await import('./computer-use-jobs.mjs');
    const reportArg = cmd === 'computer-use-jobs' && sub === 'report-text';
    const word = reportArg ? argv[2] : sub;
    const name = reportArg ? 'report-text' : cmd;
    if ((word === 'on' || word === 'off') && argv.length === (reportArg ? 3 : 2)) {
      const back = jobs.writeJobSwitch(deps.scarloopHome, name, word === 'on');
      if (back.on !== (word === 'on')) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the switch did not read back as ' + word + '\n' };
      return { code: EXIT.OK, stdout: name + ' is ' + (back.on ? 'ON' : 'OFF') + (reportArg && back.on ? ' (report text is sent only for a request you signed: see `scarloop jobs trust`)' : '') + '\n', stderr: '' };
    }
    if (argv.length === 1 || (argv.length === 2 && sub === 'status')) return { code: EXIT.OK, stdout: jobs.jobSwitchLines(deps.scarloopHome).join('\n') + '\n', stderr: '' };
    return { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop ' + cmd + ' on|off|status' + (cmd === 'computer-use-jobs' ? '|report-text on|off' : '') + '\n' };
  }
  // The one key this computer trusts to sign a panel job's brief. Only a paste from the person sets it.
  if (cmd === 'jobs') {
    const trust = await import('./job-brief-trust.mjs');
    const show = () => { const t = trust.readTrust(deps.scarloopHome); return t.state === 'key' ? 'brief signing: trusts key ' + t.fingerprint + ' (only requests signed by it run)' : t.state === 'damaged' ? 'brief signing: the trusted-key file is damaged, so no request runs until you run `scarloop jobs trust <key>` again' : 'brief signing: no key trusted (panel jobs read only, no report text; run `scarloop jobs trust <key>` to turn signed requests on)'; };
    if (sub === 'trust' && argv.length === 3) {
      try { const t = trust.writeTrust(deps.scarloopHome, argv[2]); return { code: EXIT.OK, stdout: 'trusted key ' + t.fingerprint + '. From now on only requests you sign in the panel run on this computer.\n', stderr: '' }; } catch (e) { return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + (e?.message ?? e) + '\n' }; }
    }
    if (sub === 'untrust' && argv.length === 2) { trust.clearTrust(deps.scarloopHome); return { code: EXIT.OK, stdout: show() + '\n', stderr: '' }; }
    if (argv.length === 1 || (argv.length === 2 && sub === 'status')) return { code: EXIT.OK, stdout: show() + '\n', stderr: '' };
    return { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop jobs trust <key> | untrust | status\n' };
  }
  if (cmd === 'computer-use-allow') {
    const jobs = await import('./computer-use-jobs.mjs');
    const list = jobs.readAllowList(deps.scarloopHome);
    if (argv.length === 1 || (argv.length === 2 && sub === 'list')) return { code: EXIT.OK, stdout: jobs.jobSwitchLines(deps.scarloopHome).slice(3).join('\n') + '\n', stderr: '' };
    if (argv.length === 4 && (sub === 'add' || sub === 'remove') && (name === 'app' || name === 'site')) {
      const key = name === 'app' ? 'apps' : 'sites';
      const value = name === 'site' ? String(argv[3]).toLowerCase() : String(argv[3]);
      const next = { ...list, [key]: sub === 'add' ? [...list[key], value] : list[key].filter((x) => x !== value) };
      const back = jobs.writeAllowList(deps.scarloopHome, next);
      if (sub === 'add' && !back[key].includes(value)) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: that ' + name + ' name is not usable\n' };
      return { code: EXIT.OK, stdout: jobs.jobSwitchLines(deps.scarloopHome).slice(3).join('\n') + '\n', stderr: '' };
    }
    return { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop computer-use-allow add|remove app <name> | site <host> | list\n' };
  }
  // A hidden TEST console; it is in no help list and no REPL command list.
  if (cmd === 'symbolic') {
    const { symbolic } = await import('./symbolic.mjs');
    return symbolic(argv.slice(1), { ...deps, rulesReport, exitCodes: EXIT });
  }
  // `scarloop steps`: facts from your Claude (once), then rules. Plans only (steps.mjs).
  if (cmd === 'steps') return stepsCommand(argv.slice(1), deps, EXIT);
  // The db.scratch_test throwaway Postgres for a person or an agent outside Scarloop (no harness, no sign-in).
  if (cmd === 'scratch-test') return scratchTestCommand(argv.slice(1), deps);
  // The role card for a brief (who can do each part), made once on your Claude over ACP, then cached (roles-live.mjs).
  if (cmd === 'roles') return (await import('./roles-live.mjs')).rolesCommand(argv.slice(1), deps, EXIT);
  // `scarloop procedure`: draft, confirm, list, remove trial procedures, or control the local model (procedure.mjs).
  if (cmd === 'procedure') return procedureCommand(argv.slice(1), deps, EXIT);
  // The emails Scarloop may sign up with, and the email picker as a dry run (accounts-command.mjs).
  if (cmd === 'accounts') return accountsCommand(argv.slice(1), deps, EXIT);
  // r3: one sign-up in a mini screen, after the email picker (signup-command.mjs).
  if (cmd === 'signup') return signupCommand(argv.slice(1), deps, EXIT);
  // Bare `scarloop` on a terminal: the interactive session (repl.mjs). Piped or scripted, it stays the usage text.
  if (cmd === 'sessions' && argv.length === 1) {
    const list = sessionStore(deps.scarloopHome).list();
    if (list.length === 0) return { code: EXIT.OK, stdout: 'no saved sessions yet\n', stderr: '' };
    const rows = list.map((x) => x.id.slice(0, 8) + '  ' + (x.at ?? '').slice(0, 16).replace('T', ' ') + '  ' + String(x.turns).padStart(3) + ' tasks  ' + String(x.tokens).padStart(8) + ' tokens  ' + x.first.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 50));
    return { code: EXIT.OK, stdout: rows.join('\n') + '\n' + 'resume one: scarloop resume <first 8 characters>\n', stderr: '' };
  }
  // Bare `scarloop` on a terminal: a new interactive session; `scarloop resume [id]`: an earlier one (newest if no id).
  if (deps.pretty && deps.terminal && (cmd === undefined || (cmd === 'resume' && argv.length <= 2))) {
    const store = sessionStore(deps.scarloopHome);
    let id = store.create();
    let earlier = [];
    if (cmd === 'resume') {
      const want = sub ?? store.latest();
      // Any saved session or branch, not only the newest listed.
      const found = want ? store.find(want) : [];
      if (found.length > 1) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + want + ' matches ' + found.length + ' sessions; give more characters\n' };
      if (!found.length) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: no saved session ' + (want ?? '') + ' (scarloop sessions lists them)\n' };
      id = found[0];
      earlier = store.load(id);
    }
    deps.session = sessionHandle(deps, store, id, earlier);
  }
  if (deps.pretty && deps.terminal && (cmd === undefined || cmd === 'resume')) {
    await startForSession(deps);
    await openRepl(deps);
    return { code: EXIT.OK, stdout: '', stderr: '' };
  }
  if (deps.pretty && (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h')) {
    return { code: EXIT.OK, stdout: renderHelp([...HELP_GROUPS, ['key names', [[KEY_NAMES.join(', '), '']]], ['service key names', [[SERVICE_KEY_NAMES.join(', '), '']]]], deps.pretty), stderr: '' };
  }
  // A local, unattended, agent-planned job (job-command.mjs).
  if (cmd === 'job') return jobCommand(argv.slice(1), deps, { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, exit: EXIT, harnessPaths, projectDirOf });
  // daemon-backed sessions.
  if (cmd === 'agents' && argv.length === 1) return agentsCommand(deps);
  // Desktop control. status and rules read; the writes are typed inside `scarloop desktop watch` (desktop-command.mjs).
  if (cmd === 'desktop') {
    // `desktop watch` is the window in desktop-watch.mjs; the host app is found from THIS process (desktop-host.mjs).
    const watchDeps = {
      ...deps, findHostApp: deps.findHostApp ?? (() => findHostApp({ pid: process.pid })),
      loadWorkspace: async () => (await loadIdentity(deps)).signIn.workspaceId,
    };
    const desktopWatch = deps.desktopWatch ?? ((rest, ctx) => desktopWatchCommand(rest, watchDeps, ctx));
    return desktopCommand(argv.slice(1), { ...deps, desktopWatch }, { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, exit: EXIT });
  }
  // `scarloop acp serve [--auto]`: Scarloop as an ACP agent for an editor (acp-server.mjs). stdout carries protocol frames
  // only.
  if (cmd === 'acp' && sub === 'serve') {
    const flags = argv.slice(2);
    if (!(flags.length === 0 || (flags.length === 1 && flags[0] === '--auto'))) return { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop acp serve [--auto]\n' };
    const { input, output } = deps.mcpStreams();
    const socket = harnessPaths(deps.scarloopHome).socket;
    const served = await serveAcp({
      input, output, log: deps.acpLog ?? ((t) => process.stderr.write('scarloop acp serve: ' + t + '\n')),
      harness: { request: (m, p, b, t) => harnessRequest(socket, m, p, b, t), stream: (p, b, on, t, o) => harnessStream(socket, p, b, on, t, { allEvents: true, signal: o?.signal }) },
      version: deps.version, auto: flags.length === 1, homeDir: deps.homeDir ?? homedir(), now: Date.now, scarloopHome: deps.scarloopHome,
    });
    return { code: served?.stoppedBy === 'line_too_long' ? EXIT.USAGE : EXIT.OK, stdout: '', stderr: '', exit: true };
  }
  if (cmd === 'acp') return acpCommand(argv.slice(1), deps, { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, harnessStream, exit: EXIT });
  // Team mode (`scarloop team [--dry] [--check "<cmd>"] "<goal>"`, team-command.mjs): the plan, then with a typed yes
  // the run.
  if (cmd === 'team') {
    return teamCommand(argv.slice(1), {
      ...deps, home: deps.scarloopHome, env: deps.env ?? process.env,
      now: () => { const v = typeof deps.now === 'function' ? deps.now() : Date.now(); return v instanceof Date ? v : new Date(v); },
    }, { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, harnessStream, exit: EXIT });
  }
  // The agent router (`scarloop agents run|route|usage|probe|unlimit|ledger reset`, acp-command.mjs).
  if (cmd === 'agents' && argv.length > 1) {
    return routerAgentsCommand(argv.slice(1), {
      ...deps, home: deps.scarloopHome, env: deps.env ?? process.env,
      // realDeps.now returns milliseconds (the rest of this file uses it that way); the router needs a Date.
      now: () => { const v = typeof deps.now === 'function' ? deps.now() : Date.now(); return v instanceof Date ? v : new Date(v); },
      zone: deps.zone ?? localZone(deps),
    }, { socket: harnessPaths(deps.scarloopHome).socket, harnessRequest, harnessStream });
  }
  if (cmd === 'attach' && sub !== undefined && argv.length === 2) return attachCommand(sub, deps);
  if (cmd === 'status' && argv.length === 1) return statusCommand(deps);
  if (cmd === 'plan' && argv.length === 1) return planCommand(deps, { harnessRequest, socket: harnessPaths(deps.scarloopHome).socket });
  if (cmd === 'shutdown' && (argv.length === 1 || (argv.length === 2 && sub === '--force'))) return shutdownCommand(sub === '--force', deps);
  if (cmd === 'doctor' && argv.length === 2 && sub === '--fix') return doctorCommand(true, deps);
  if (cmd === 'start' && argv.length === 2 && sub === '--background') return startBackground(deps);
  // one-time schedules (and every heartbeat in the list).
  if (cmd === 'schedule') return scheduleCommand(argv.slice(1), deps);
  // Update from the release this install came from (or SCARLOOP_RELEASE_URL).
  if (cmd === 'update' && (argv.length === 1 || (argv.length === 2 && sub === '--force'))) return updateCommand(sub === '--force', deps);
  return mainRest(argv, deps);
}

/**
 * The session the interactive session works on. It can branch (/fork) or move to another saved session or branch
 * (/resume <id>); either makes the new one deps.session, so every later task names it and the harness saves there.
 */
export function sessionHandle(deps, store, id, turns) {
  return {
    id, turns, save: (turn) => store.append(id, turn), goal: () => store.goal(id), setGoal: (g) => store.setGoal(id, g),
    meta: () => store.meta(id), setMeta: (m) => store.setMeta(id, m), tree: () => store.tree(),
    fork: (n) => { const child = store.fork(id, n); deps.session = sessionHandle(deps, store, child, store.load(child)); return deps.session; },
    open: (prefix) => {
      const ids = /^[0-9a-f-]{4,36}$/.test(prefix) ? store.find(prefix) : [];
      if (ids.length !== 1) return { error: ids.length ? prefix + ' matches ' + ids.length + ' sessions; give more characters' : 'no saved session ' + prefix + ' (/tree lists them)' };
      deps.session = sessionHandle(deps, store, ids[0], store.load(ids[0]));
      return deps.session;
    },
  };
}

/** What the router and team mode read from the CLI's deps (realDeps.now gives milliseconds, they need a Date). */
const routerDepsOf = (deps) => ({
  ...deps, home: deps.scarloopHome, env: deps.env ?? process.env,
  now: () => { const v = typeof deps.now === 'function' ? deps.now() : Date.now(); return v instanceof Date ? v : new Date(v); },
  zone: deps.zone ?? localZone(deps),
});

// The interactive session (repl.mjs) on deps.session. `extra.reattach`: A running task of that session to show first.
async function openRepl(deps, extra = {}) {
  let workspace = null;
  let local = false;
  try { const { signIn } = await loadIdentity(deps); local = isLocal(signIn); workspace = signIn.workspaceId; } catch { workspace = null; }
  const socket = harnessPaths(deps.scarloopHome).socket;
  // The header names the provider in use and its default model (/login and /settings change them).
  let modelInfo = 'Sarvam · ' + CODING_DEFAULT_MODEL;
  try {
    const c = modelChoices(await cliRuntime(deps), settingsStore(deps.scarloopHome).load());
    modelInfo = headerModelInfo(c);
  } catch { /* the header keeps Sarvam's default */ }
  await startRepl({
    ...deps.terminal, scarloopHome: deps.scarloopHome, mode: deps.pretty, info: { version: deps.version, workspace, local, model: modelInfo, project: deps.cwd ?? null },
    login: providerLogin(deps),
    // /connect <url|agent>: the same steps as `scarloop connect` (connect.mjs).
    connect: connectOf(deps, connectCtx(deps)),
    modelSettings: modelSettingsOf(deps),
    // Linux, once: the sandbox's open limit (sandbox.mjs). A switched-off sandbox runs no command, so nothing is said yet.
    sandboxNotice: () => firstSecretWarning({
      platform: deps.platform ?? process.platform, settings: settingsStore(deps.scarloopHome),
      runner: !sandboxEnabled(deps.env ?? process.env) ? null : deps.sandboxBinary !== undefined ? deps.sandboxBinary : locateRunner(deps.env ?? process.env, deps.scarloopHome),
    }),
    // /steps <task>: the symbolic plan (steps.mjs).
    steps: replSteps(deps),
    // /procedure ...: draft, confirm, list, remove trial procedures (procedure.mjs).
    procedure: replProcedure(deps),
    // P7 /mcp login <name>: the browser sign-in to a remote MCP server, from the session.
    mcp: { login: (name, say) => mcpLoginLines(name, null, deps, say) },
    ...extra,
    // The session's id goes with every task, so the task belongs to the harness and outlives this terminal.
    agents: () => agentsCommand(deps),
    // /subagents: the helper agent files of this project and the person's own (read from disk each time).
    subagents: (() => {
      let root = null;
      try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
      return { list: () => listAgents({ root, home: deps.scarloopHome }) };
    })(),
    // P3 /heartbeat: this session's heartbeat, held and fired by the harness (it outlives this terminal).
    schedules: deps.session ? {
      list: () => harnessRequest(socket, 'GET', '/v1/schedules', undefined, 5000),
      create: (b) => harnessRequest(socket, 'POST', '/v1/schedules', { ...b, sessionId: deps.session.id, zone: localZone(deps), ...(deps.cwd ? { cwd: deps.cwd } : {}) }, AGENT_RUN_TIMEOUT_MS),
      cancel: (b) => harnessRequest(socket, 'POST', '/v1/schedules/cancel', b, AGENT_RUN_TIMEOUT_MS),
    } : null,
    // P5 /helpers: this session's retained helper agents, held by the harness; stop one through the same gated write.
    helpers: deps.session ? {
      list: () => harnessRequest(socket, 'POST', '/v1/helpers', { sessionId: deps.session.id }, 5000),
      stop: (name) => harnessRequest(socket, 'POST', '/v1/helpers/stop', { sessionId: deps.session.id, name }, 30_000),
    } : null,
    // Opts carries the @path attachments and the /model choice; the harness checks both. An /autonomous loop names its
    // own client timeout (its time limit plus a margin); the harness owns the loop either way.
    runTask: (prompt, onEvent, { timeoutMs, ...opts } = {}) => harnessStream(socket, '/v1/agent-runs', { prompt, ...(deps.cwd ? { cwd: deps.cwd } : {}), ...(deps.session ? { sessionId: deps.session.id } : {}), ...opts }, onEvent ?? (() => {}), timeoutMs ?? AGENT_RUN_TIMEOUT_MS),
    cancel: (cancelToken) => harnessRequest(socket, 'POST', '/v1/agent-runs/cancel', { cancelToken }),
    answer: (reply) => harnessRequest(socket, 'POST', '/v1/agent-runs/answer', reply),
    // /agent: one task to an outside agent through the harness (acpRunOnce), and the installed outside agents.
    acpRun: (plan) => acpRunOnce({ socket, harnessStream, harnessRequest }, plan),
    acpAgents: () => harnessRequest(socket, 'GET', '/v1/acp-agents', undefined, 5000),
    // /agent auto: the router (`scarloop agents run`) picks the agent and its model for one task; /team: `scarloop team`.
    // Both get the agents the person connected as `families`, and ask and print through the session.
    router: ({ task, mode, folder, ...rest }) => routerAgentsCommand(['run', '--' + mode, '--folder', folder, task.startsWith('--') ? ' ' + task : task], { ...routerDepsOf(deps), terminal: null, ...rest }, { socket, harnessRequest, harnessStream }),
    team: ({ args, ...rest }) => teamCommand(args, { ...routerDepsOf(deps), terminal: null, sayWho: true, ...rest }, { socket, harnessRequest, harnessStream, exit: EXIT }),
    models: () => harnessRequest(socket, 'GET', '/v1/models'),
    effortLevels: () => harnessRequest(socket, 'GET', '/v1/effort', undefined, 25_000),
    audit: () => main(['audit', 'verify'], deps),
    session: deps.session ?? null,
    practice: (n) => harnessRequest(socket, 'POST', '/v1/practice', n === undefined ? {} : { n }, PRACTICE_TIMEOUT_MS),
    refine: (turns) => harnessRequest(socket, 'POST', '/v1/refine', { turns, ...(deps.cwd ? { cwd: deps.cwd } : {}) }, 600_000),
    lessons: lessonStore(deps.scarloopHome),
    // The compaction threshold (/compact at N).
    settings: settingsStore(deps.scarloopHome),
    // Kept rules of THIS project (the harness keys them by the folder's real path).
    rules: (() => {
      const store = ruleStore(deps.scarloopHome);
      let root = null;
      try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
      return root ? { kept: () => store.kept(root), candidates: () => store.candidates(root), remove: (n) => store.remove(root, n) } : null;
    })(),
    improve: improveLog(deps.scarloopHome),
    // The checkpoints of THIS project (shadow history keyed by the folder's real path, outside the project).
    checkpoints: (() => {
      let root = null;
      try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
      if (!root) return null;
      const store = checkpointStore(deps.scarloopHome, root);
      // Opening the project sweeps temp files a killed write left in it (best effort: a busy or unreadable history
      // must not stop the session from starting; the next write sweeps again).
      try { store.recover(); } catch { /* the next write or restore sweeps */ }
      return store;
    })(),
    // The remembered command grants of THIS project; listing and revoking go through the harness, which signs the
    // revoke into the device's audit chain.
    grants: deps.cwd ? {
      list: async () => {
        const r = await harnessRequest(socket, 'POST', '/v1/grants', { cwd: deps.cwd });
        if (r.status !== 200) throw new Error(r.body?.error ?? 'the grants could not be read');
        return r.body.grants;
      },
      revoke: async (n) => {
        const r = await harnessRequest(socket, 'POST', '/v1/grants/revoke', { cwd: deps.cwd, n });
        if (r.status !== 200) throw new Error(r.body?.error ?? 'not revoked');
        return r.body.revoked;
      },
    } : null,
    // P6 /skills: this project's skills and the person's own, with their review (read from disk each time).
    skills: () => {
      let root = null;
      try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
      return skillLines(loadSkills({ root, home: deps.scarloopHome }));
    },
    // Custom slash commands of this project and the person's own (read from disk on every line).
    commands: (() => {
      let root = null;
      try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
      return { list: () => listCommands({ root, home: deps.scarloopHome }), seen: commandsSeenStore(deps.scarloopHome), root };
    })(),
    // Learned tools of THIS project (keyed like the rules).
    tools: (() => {
      const store = toolStore(deps.scarloopHome);
      let root = null;
      try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
      return root ? { kept: () => store.kept(root), proposals: () => store.proposals(root), remove: (n) => store.remove(root, n) } : null;
    })(),
  });
}

async function mainRest(argv, deps) {
  const [cmd, sub, name] = argv;
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    return { code: EXIT.OK, stdout: deps.version + '\n', stderr: '' };
  }
  if (cmd === 'doctor' && argv.length === 1) return doctorCommand(false, deps);
  if (cmd === 'key' && sub === 'status' && name !== undefined && argv.length === 3) {
    return guarded(async () => {
      assertKeyName(name);
      const ks = await modelKeystore(deps);
      const present = await ks.has(name);
      return { code: EXIT.OK, stdout: name + ': ' + (present ? 'present' : 'absent') + ' (' + ks.mode + ')\n', stderr: '' };
    });
  }
  if (cmd === 'key' && sub === 'set' && name !== undefined && argv.length === 3) {
    return guarded(async () => {
      assertKeyName(name);
      const ks = deps.makeKeystore({ allowEphemeral: false });
      await ks.set(name, await deps.readStdin(MAX_VALUE_BYTES));
      return { code: EXIT.OK, stdout: name + ' stored in the ' + ks.backend + ' keychain\n', stderr: '' };
    });
  }
  if (cmd === 'key' && sub === 'delete' && name !== undefined && argv.length === 3) {
    return guarded(async () => {
      assertKeyName(name);
      const ks = deps.makeKeystore({ allowEphemeral: false });
      await ks.remove(name);
      return { code: EXIT.OK, stdout: name + ' removed\n', stderr: '' };
    });
  }
  if (cmd === 'proof' && sub === 'fingerprint' && argv.length === 2) {
    try {
      return { code: EXIT.OK, stdout: machineFingerprint(deps.platform, deps.readMachineId()) + '\n', stderr: '' };
    } catch (error) {
      return { code: EXIT.KEYSTORE, stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
    }
  }
  // `scarloop login <provider>` chooses the model provider (`login --api ...` signs this computer in, below).
  if (cmd === 'login' && PROVIDER_IDS.includes(sub)) return providerLoginCommand(sub, argv.slice(2), deps);
  // `scarloop connect <url|agent>`: one command for any model source (connect.mjs).
  if (cmd === 'connect') return connectCommand(argv.slice(1), deps, connectCtx(deps));
  if (cmd === 'settings') return settingsCommand(argv.slice(1), deps);
  if (cmd === 'login') {
    const f = flags(argv.slice(1));
    if (!f || Object.keys(f).sort().join(',') !== 'api,workspace') return { code: EXIT.USAGE, stdout: '', stderr: USAGE + '\n' };
    return guarded(async () => {
      // A computer that worked alone signs in with the key it has, wherever that is, so its records stay valid.
      const own = await readLocal(deps);
      const signIn = await login(f, deps, { ownKey: own?.privateKey ?? null });
      return { code: EXIT.OK, stdout: 'signed in: device ' + signIn.deviceId + ' in workspace ' + signIn.workspaceId + ' (the cloud accepted a signed heartbeat)\n', stderr: '' };
    });
  }
  if (cmd === 'logout' && argv.length === 1) {
    return guarded(async () => {
      const own = ownsKey(deps);
      if (!hasSignIn(deps) && own) return { code: EXIT.OK, stdout: 'this computer is not signed in to a Qvrone server, so there is nothing to sign out of\n', stderr: '' };
      await logout(deps, { keepKey: own });
      return { code: EXIT.OK, stdout: 'signed out on this computer.' + (own ? ' The key that signs its run records stays, so they can still be checked.' : '') + ' Revoke the device in the panel (Agents → Devices) to stop it in the cloud too.\n', stderr: '' };
    });
  }
  if (cmd === 'code' && argv.length <= 2 && !(sub ?? '').startsWith('-')) return codeCommand(sub, deps);
  if (cmd === 'start' && argv.length === 1) {
    return guarded(async () => {
      const harness = await startHarness(deps);
      deps.onStop?.(() => harness.stop());
      const code = await harness.done;
      return { code, stdout: code === 0 ? 'scarloop harness stopped\n' : '', stderr: '' };
    });
  }
  if (cmd === 'run' && sub !== undefined && sub !== 'note.write') {
    // `run "<prompt>" [--json] [--model <id>]`, flags in any order; the harness checks the model against its list.
    const flags = argv.slice(2);
    let json = false;
    let model = null;
    let ok = true;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--json' && !json) json = true;
      else if (flags[i] === '--model' && model === null && typeof flags[i + 1] === 'string' && !flags[i + 1].startsWith('--')) model = flags[++i];
      else { ok = false; break; }
    }
    if (ok) return agentRunCommand(sub, json, deps, model);
  }
  if (cmd === 'undo' && argv.length <= 2) {
    // Put back the files the newest run (or the named run) changed; --list shows the runs that can be undone.
    const body = sub === '--list' ? { list: true } : sub !== undefined ? { run: sub } : {};
    const r = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'POST', '/v1/undo', body);
    if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
    if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: undo refused: ' + (r.body?.error ?? r.status) + '\n' };
    const v = r.body.value;
    if (sub === '--list') return { code: EXIT.OK, stdout: (v.runs.length ? v.runs.map((x) => x.at + '  ' + x.run + '\n  ' + x.files.join('\n  ')).join('\n') : 'no run can be undone yet') + '\n', stderr: '' };
    const lines = ['undid run ' + v.run, ...v.restored.map((p) => '  restored ' + p), ...v.removed.map((p) => '  removed ' + p), ...v.skipped.map((s) => '  skipped ' + s.path + ': ' + s.why),
      'to undo this undo: scarloop undo ' + v.undoOf];
    return { code: v.skipped.length ? EXIT.RUN_NOT_VERIFIED : EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' };
  }
  if (cmd === 'drive') return driveCommand(argv.slice(1), deps);
  if (cmd === 'controller') return controllerCommand(argv.slice(1), deps);
  // `mcp --drive "<task>" [--desktop]`, the flag last and once (argv length 3 or 4).
  const mcpDrive = parseMcpDrive(argv);
  if (mcpDrive) {
    const { input, output } = deps.mcpStreams();
    const socket = harnessPaths(deps.scarloopHome).socket;
    await serveDriveMcp({ input, output, version: deps.version, task: mcpDrive.task, cwd: deps.cwd, desktop: mcpDrive.desktop, harness: (method, path, body, t) => harnessRequest(socket, method, path, body, t ?? DRIVE_TIMEOUT_MS) });
    return { code: EXIT.OK, stdout: '', stderr: '' };
  }
  if (cmd === 'mcp' && argv.length === 1) {
    const { input, output } = deps.mcpStreams();
    const socket = harnessPaths(deps.scarloopHome).socket;
    await serveMcp({ input, output, version: deps.version, harness: (method, path, body) => harnessRequest(socket, method, path, body) });
    return { code: EXIT.OK, stdout: '', stderr: '' };
  }
  if (cmd === 'mcp' && ['add', 'trust', 'list', 'remove', 'login', 'logout'].includes(sub)) return mcpCommand(argv.slice(1), deps);
  if (cmd === 'skills') return skillsCommand(argv.slice(1), deps);
  if (cmd === 'run' && sub === 'note.write' && name !== undefined && argv.length === 3) {
    const text = await deps.readStdin(MAX_NOTE_BYTES).catch(() => null);
    if (text === null) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the note text is over ' + MAX_NOTE_BYTES + ' bytes\n' };
    const r = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'POST', '/v1/runs', { tool: 'note.write', args: { name, text } });
    if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
    if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: the harness refused the run (' + r.status + '): ' + (r.body.error ?? '') + '\n' };
    const b = r.body;
    const lines = [
      'run ' + b.runId + ': ' + b.state,
      'rule ' + b.ruleId + '@' + b.ruleVersion + ' ' + (b.decision === 'allow' ? 'allowed' : 'denied: ' + b.reason),
      'read-back ' + (b.readbackDigest ?? 'none') + (b.state === 'VERIFIED' ? ' (matches)' : ''),
      'audit ' + b.auditDigest,
    ];
    return { code: b.state === 'VERIFIED' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: lines.join('\n') + '\n', stderr: '' };
  }
  if (cmd === 'practice' && argv.length <= 2) return practiceCommand(sub, deps);
  if (cmd === 'audit' && sub === 'verify' && argv.length === 2) {
    return guarded(async () => {
      const { privateKey } = await loadIdentity(deps);
      const file = harnessPaths(deps.scarloopHome).audit;
      const headFile = harnessPaths(deps.scarloopHome).auditHead;
      if (!auditChainFiles(file).length && !existsSync(headFile)) {
        return { code: EXIT.OK, stdout: 'audit: no runs yet\n', stderr: '' };
      }
      // r1 review M2: every file of the chain in order (closed files, then the live one), streamed, with no size cap.
      // The lines that carry a builder run's command facts (`cmd`) are kept (a few per command) for
      // builderCommandsMatch.
      const cmdLines = [];
      const v = verifyAuditFiles(file, publicKeyOf(privateKey).publicKeyPem, (line) => { if (line.includes('"cmd":')) cmdLines.push(line); }, headFile);
      if (!v.ok) {
        return { code: EXIT.AUDIT_INVALID, stdout: '', stderr: 'audit INVALID: ' + v.error + '\n' };
      }
      const builder = cmdLines.length ? builderCommandsMatch(cmdLines) : null;
      if (builder && !builder.ok) {
        return { code: EXIT.AUDIT_INVALID, stdout: '', stderr: 'audit: ' + v.count + ' line(s), all signed and chained, but builder commands DO NOT MATCH: ' + builder.problems.slice(0, 5).join('; ')
          + (builder.problems.length > 5 ? '; and ' + (builder.problems.length - 5) + ' more' : '') + ' (a builder run still in flight shows here too: run this again when it has ended; a run a crash or kill cut off is closed as interrupted the next time scarloop starts)\n' };
      }
      const builderLine = builder ? '\nbuilder commands: ' + builder.runs.length + ' run(s), ' + builder.runs.reduce((n, r) => n + r.ran, 0) + ' command(s) ran, '
        + builder.runs.reduce((n, r) => n + r.refused, 0) + ' refused, ' + builder.runs.reduce((n, r) => n + r.looks, 0) + ' look(s): every command paired, every run ended, counts matched'
        + (builder.runs.some((r) => r.interrupted) ? '; ' + builder.runs.filter((r) => r.interrupted).length + ' run(s) interrupted (cut off by a crash or kill, closed at the next scarloop start; their last command may not have finished)' : '') : '';
      const inFlight = v.open ? '; run ' + v.open + ' has no outcome yet '
        + '(in flight, or closed at the next scarloop start)' : '';
      const headLine = v.head === 'absent' ? HEAD_WARNING
        : '\nhead record matches: the log ends where it was signed to end' + HEAD_LIMIT;
      return {
        code: EXIT.OK, stderr: '',
        stdout: 'audit: ' + v.count + ' line(s)' + (v.files > 1 ? ' in ' + v.files + ' files' : '')
          + ', all signed, chained and naming their rule; ' + v.writes + ' write(s), ' + v.verified
          + ' verified by its read-back' + inFlight + builderLine + headLine + '\n',
      };
    });
  }
  if (cmd === 'rules' && sub === 'learn' && argv.length === 2) {
    // NeSy 5, shadow mode: candidates from refused unknown commands, each with an automatic sandbox check; nothing applied.
    return guarded(async () => {
      const runtime = await import('../dist/runtime.mjs');
      const file = harnessPaths(deps.scarloopHome).ruleCandidates;
      let shapes = [];
      try { shapes = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => typeof x?.program === 'string' && Array.isArray(x.flags)); } catch { shapes = []; }
      const runner = deps.sandboxBinary !== undefined ? deps.sandboxBinary : locateRunner(deps.env ?? process.env, deps.scarloopHome);
      const found = await runtime.learnCommandRules(shapes, runner);
      const lines = [`rules learn (shadow mode): ${shapes.length} refused unknown command(s) seen; ${found.length} candidate(s) seen at least twice`];
      for (const c of found) lines.push(`  ${c.check.verdict === 'looks_read_only' ? '?' : '✗'} treat "${[c.program, ...c.flags].join(' ')}" as read-only: seen ${c.seen}x; check: ${c.check.detail}`);
      lines.push('  nothing is applied: the command list is the frozen layer; these are proposals with evidence');
      return { code: EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' };
    });
  }
  if (cmd === 'rules' && sub === 'shadow' && argv.length === 2) {
    // Where act_rule@3 would differ from today's rules, from the lines SCARLOOP_ACT_RULE=shadow wrote. Nothing is
    // applied.
    return guarded(async () => {
      const runtime = await import('../dist/runtime.mjs');
      let lines = [];
      try { lines = readFileSync(harnessPaths(deps.scarloopHome).actShadow, 'utf8').split('\n').filter(Boolean).slice(-5000).map((l) => JSON.parse(l)).filter((x) => x && typeof x.tool === 'string' && ['act', 'guide', 'person', 'rule_error'].includes(x.rule)); } catch { lines = []; }
      const note = lines.length === 0 ? '  nothing recorded yet: start the harness with SCARLOOP_ACT_RULE=shadow and work as usual; the rule only watches\n' : '';
      return { code: EXIT.OK, stdout: runtime.formatShadowTable(lines) + note, stderr: '' };
    });
  }
  if (cmd === 'rules' && sub === 'check' && argv.length === 2) {
    // NeSy item 1: check the decision tables themselves, then replay the signed record through them.
    return guarded(async () => {
      const runtime = await import('../dist/runtime.mjs');
      const { privateKey } = await loadIdentity(deps);
      const lines = [];
      const v = verifyAuditFiles(harnessPaths(deps.scarloopHome).audit, publicKeyOf(privateKey).publicKeyPem, (l) => lines.push(JSON.parse(l)));
      if (!v.ok) return { code: EXIT.AUDIT_INVALID, stdout: '', stderr: 'rules: the audit is INVALID (' + v.error + '), so nothing is replayed\n' };
      return rulesReport(runtime.checkLocalTables(lines));
    });
  }
  if (cmd === 'footprint' && sub === 'check' && name !== undefined && argv.length === 3) {
    return footprintCheck(name, deps);
  }
  return { code: EXIT.USAGE, stdout: '', stderr: USAGE + '\n' };
}

/** The folders `scratch-test` looks in for migrations when --migrations is not given (the first that exists). */
export const SCRATCH_MIGRATION_DIRS = Object.freeze(['db/migrations', 'migrations', 'sql/migrations']);
export const SCRATCH_TAIL_LINES = 40;
const SCRATCH_USAGE = 'usage: scarloop scratch-test [--migrations <dir>] -- <command> [args...]\n';

/**
 * `scarloop scratch-test [--migrations <dir>] -- <command> [args...]`: the same runScratchDbTest the harness's
 * db.scratch_test tool uses (sandbox runner, throwaway Postgres, no superuser for the test), with no harness and no
 * sign-in. Prints `exit <code> (<status>)` and the last 40 lines; exits 0 passed, 1 failed, 2 could_not_run.
 */
async function scratchTestCommand(args, deps) {
  const usage = { code: EXIT.USAGE, stdout: '', stderr: SCRATCH_USAGE };
  const dash = args.indexOf('--');
  if (dash < 0 || dash === args.length - 1) return usage;
  const opts = args.slice(0, dash);
  const testCmd = args.slice(dash + 1);
  let migrations = null;
  if (opts.length === 2 && opts[0] === '--migrations' && opts[1]) migrations = opts[1];
  else if (opts.length) return usage;
  let root;
  try { root = realpathOf(deps.cwd ?? process.cwd()); } catch { return { code: 2, stdout: '', stderr: 'scarloop: this folder cannot be read\n' }; }
  const migrationsDir = migrations !== null ? join(root, migrations) : SCRATCH_MIGRATION_DIRS.map((d) => join(root, d)).find((d) => existsSync(d)) ?? null;
  if (!migrationsDir || !existsSync(migrationsDir)) {
    return { code: 2, stdout: '', stderr: 'scarloop: no migrations folder' + (migrations !== null ? ' ' + migrations : ' (looked in ' + SCRATCH_MIGRATION_DIRS.join(', ') + '; give --migrations <dir>)') + '\n' };
  }
  const binary = deps.sandboxBinary !== undefined ? deps.sandboxBinary : locateRunner(deps.env ?? process.env, deps.scarloopHome);
  if (!binary) return { code: 2, stdout: '', stderr: 'scarloop: the sandbox runner (scarloop-sandbox) was not found, so nothing ran (scarloop doctor says where it looks)\n' };
  const runtime = await cliRuntime(deps);
  // A short root on purpose: the socket path must fit in about 103 bytes, and macOS's per-user tmpdir() (/var/folders/…/T/) is too long
  // for it (found by the D5 scorer check: every run came back `unavailable`). /tmp is short; tmpdir() is the fallback.
  const tmpRoot = realpathOf(mkdtempSync(existsSync('/tmp') ? '/tmp/qvs-' : join(tmpdir(), 'qvs-')));
  let r;
  try {
    r = await runtime.runScratchDbTest({ root, testCmd, migrationsDir, binary, tmpRoot });
  } catch (error) {
    r = { status: 'could_not_run', exitCode: null, why: String(error?.message ?? error), tail: '' };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* the next run's sweep removes it */ }
  }
  const code = r.status === 'passed' ? 0 : r.status === 'failed' ? 1 : 2;
  const tail = String(r.tail ?? '').split('\n').slice(-SCRATCH_TAIL_LINES).join('\n');
  const why = (r.status === 'could_not_run' || r.status === 'unavailable') && r.why ? 'why: ' + String(r.why).slice(0, 500) + '\n' : '';
  return { code, stdout: 'exit ' + (r.exitCode ?? 'none') + ' (' + r.status + ')\n' + why + (tail ? tail.replace(/\n?$/, '\n') : ''), stderr: '' };
}

/** The words for one table-check finding. */
const FINDING_WORDS = {
  shadowed: (f) => `row ${f.rule} can never fire: ${f.by} always matches first`,
  conflict: (f) => `row ${f.rule} can never fire and gives a different answer than ${f.by}, which always matches first`,
  duplicate: (f) => `row ${f.rule} repeats ${f.of}`,
  gap: (f) => f.detail,
  unparsed: (f) => `row ${f.rule}, ${f.input}: "${f.text}" is not checked (an expression the checker does not read)`,
  hit_policy: (f) => f.detail,
};
export function rulesReport(r) {
  const out = [];
  let problems = 0;
  for (const t of r.tables) {
    const real = t.findings.filter((f) => f.kind === 'shadowed' || f.kind === 'conflict' || f.kind === 'duplicate');
    problems += real.length;
    out.push(`${real.length ? '✗' : '✓'} ${t.name} v${t.version}: ${t.rules} rows` + (t.findings.length ? '' : ', no findings'));
    for (const f of t.findings) out.push('    ' + (FINDING_WORDS[f.kind]?.(f) ?? f.kind));
  }
  if (r.replay) out.push(`replay: ${r.replay.replayed} past decision(s) re-decided with today's tables, ${r.replay.changed.length} would change`
    + (r.replay.unknown ? `, ${r.replay.unknown} not checked` : ''));
  for (const c of r.replay?.changed ?? []) out.push(`    ${JSON.stringify(c.input)}: was ${c.recorded}, now ${c.now}`);
  return { code: problems || r.replay?.changed.length ? EXIT.RUN_NOT_VERIFIED : EXIT.OK, stdout: out.join('\n') + '\n', stderr: '' };
}

// `scarloop run "<prompt>"`. The harness runs the agent; this prints its outcome, one line per tool call.
async function agentRunCommand(prompt, json, deps, model = null) {
  if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the prompt is over ' + MAX_PROMPT_BYTES + ' bytes\n' };
  // A custom command is confirmed and run in the interactive session only in this slice; refused here before any
  // harness call. With the switch off (SCARLOOP_COMMANDS, else settings) the line is plain text, as today.
  const cmdEnv = (deps.env ?? process.env).SCARLOOP_COMMANDS;
  let commandsOn = true;
  if (cmdEnv === 'on' || cmdEnv === 'off') commandsOn = cmdEnv === 'on';
  else { try { commandsOn = settingsStore(deps.scarloopHome).load().commands !== 'off'; } catch { commandsOn = true; } }
  const cmdLine = commandsOn ? COMMAND_LINE.exec(prompt.trim()) : null;
  if (cmdLine) {
    let root = null;
    try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
    let found = false;
    try { found = listCommands({ root, home: deps.scarloopHome }).commands.some((c) => c.name === cmdLine[1]); } catch { found = false; }
    if (found) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: /' + cmdLine[1] + ' is a custom command: custom commands run in the interactive session in this slice (start scarloop and type it there)\n' };
  }
  const socket = harnessPaths(deps.scarloopHome).socket;
  const request = { prompt, ...(deps.cwd ? { cwd: deps.cwd } : {}), ...(model ? { model } : {}) };
  // 2026-12-19: the run is watched live (run-printer.mjs) on the error stream; standard output stays the record below,
  // unchanged. Only when this harness says it keeps the 'sdk' entry on a live run (health.sdkStream): an older harness
  // would treat a live run as the interactive session and offer it more, so with one this stays the plain request.
  // --json is never streamed: a script reading it gets one JSON object and nothing else.
  let live = null;
  if (!json && typeof deps.print === 'function') {
    const health = await harnessRequest(socket, 'GET', '/v1/health');
    if (health.status === 200 && health.body?.sdkStream === true) {
      live = createRunPrinter({ write: deps.print, kind: liveKind({ pretty: deps.pretty, stderrTTY: deps.stderrTTY ?? null, env: deps.env ?? process.env }),
        columns: () => deps.stderrTTY?.columns?.() ?? 80, rows: () => deps.stderrTTY?.rows?.() ?? 24 });
    }
  }
  if (!live && deps.pretty && !json) deps.print?.('\n  working: the AI is planning; each step goes through the rules…\n');
  let r;
  try {
    r = live ? await harnessStream(socket, '/v1/agent-runs', { ...request, entry: 'sdk' }, (e) => live.onEvent(e), AGENT_RUN_TIMEOUT_MS)
      : await harnessRequest(socket, 'POST', '/v1/agent-runs', request, AGENT_RUN_TIMEOUT_MS);
  } finally { live?.end(); }
  if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
  if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: json ? JSON.stringify({ state: 'REFUSED', status: r.status, error: r.body.error ?? null }) + '\n' : '', stderr: 'scarloop: the harness refused the run (' + r.status + '): ' + (r.body.error ?? '') + '\n' };
  const b = r.body;
  const code = b.state === 'VERIFIED' || b.state === 'NO_EFFECTS' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED;
  if (json) return { code, stdout: JSON.stringify(b) + '\n', stderr: '' };
  if (deps.pretty) return { code, stdout: renderRun(b, prompt, deps.pretty), stderr: '' };
  const lines = [
    'run ' + b.runId + ': ' + b.state + (notFreshStep(b) ? ' (' + NOT_FRESH_LINE + ')' : ''), // r3: what happened, not the start flag
    ...b.toolCalls.map((c) => '  ' + c.tool + ' ' + c.state + ' by ' + c.ruleId + '@' + c.ruleVersion
      + (c.readbackDigest ? ' read-back ' + c.readbackDigest : '') + (c.state === 'DENIED' ? ': ' + c.reason : '')),
    ...(b.error ? ['error: ' + b.error] : []),
    // An UNKNOWN, a secret skip or a pause of the front door is a visible line, never only a field of the body.
    ...(b.front?.line ? [plain(b.front.line)] : []),
    ...(b.answer ? ['', b.answer] : []),
  ];
  return { code, stdout: lines.join('\n') + '\n', stderr: '' };
}

// `scarloop practice [n]`. The harness proposes, solves and scores; this prints what code decided.
async function practiceCommand(arg, deps) {
  let n;
  if (arg !== undefined) {
    if (!/^\d+$/.test(arg) || Number(arg) < 1 || Number(arg) > MAX_PRACTICE) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: practice takes a number from 1 to ' + MAX_PRACTICE + '\n' };
    n = Number(arg);
  }
  if (deps.pretty) deps.print?.('\n  practising: the AI proposes tasks, solves each in a throw-away folder, and code runs each task\'s test…\n');
  const r = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'POST', '/v1/practice', n === undefined ? {} : { n }, PRACTICE_TIMEOUT_MS);
  if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
  if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: the harness refused practice (' + r.status + '): ' + (r.body.error ?? '') + '\n' };
  return { code: EXIT.OK, stdout: ['practice', ...practiceLines(r.body)].join('\n') + '\n', stderr: '' };
}

// The MCP servers this computer's harness starts (<scarloop home>/mcp.json). Changes apply at the next `scarloop start`:
// the harness registers the tools, with their reviewed classes, once at boot.
// ---- P7: the model provider and the model settings (the person's own; the AI has no tool for either) ----
const cliRuntime = (deps) => (deps.loadRuntime ?? (() => import('../dist/runtime.mjs')))();

export function providerLogin(deps) {
  return {
    async status() {
      const settings = settingsStore(deps.scarloopHome).load();
      const ks = deps.makeKeystore({ allowEphemeral: false });
      const providers = [];
      for (const id of PROVIDER_IDS) providers.push({ id, label: PROVIDERS[id].label, keyName: PROVIDERS[id].key, keyStored: Boolean(await ks.has(PROVIDERS[id].key).catch(() => false)) });
      const p = providerOf(settings);
      return { provider: p, label: PROVIDERS[p].label, providers, endpoint: settings.endpoint ? { ...settings.endpoint, host: hostOf(settings.endpoint.baseUrl) } : null };
    },
    async save({ provider, key, baseUrl, models, noKey, envKey }) {
      return loginProvider({ provider, key, baseUrl, models, noKey, envKey, keystore: await modelKeystore(deps), settings: settingsStore(deps.scarloopHome), runtime: await cliRuntime(deps) });
    },
  };
}

/** What connect.mjs needs from this file: the /login save path, the settings, the exit codes. */
const connectCtx = (deps) => ({ login: providerLogin(deps), settings: settingsStore(deps.scarloopHome), exit: EXIT, maxKeyBytes: MAX_VALUE_BYTES, KeystoreError });

export function modelSettingsOf(deps) {
  return {
    async lines() {
      const settings = settingsStore(deps.scarloopHome).load();
      const choices = modelChoices(await cliRuntime(deps), settings);
      const ks = await modelKeystore(deps);
      const keyPresent = Boolean(await ks.has(PROVIDERS[choices.provider].key).catch(() => false));
      return settingsLines({ settings, windows: modelsStore(deps.scarloopHome).load(), choices, keyPresent, keyFrom: ks.mode === 'ephemeral' ? 'env' : 'keychain', acpInstalled: onPath(ACP_AGENTS.claude.command, deps.env ?? process.env) !== null });
    },
    async apply(words) {
      // `front-door` with no word reads the switch (setting, then SCARLOOP_FRONT_DOOR) and the events file back.
      const stats = () => { const e = (deps.env ?? process.env).SCARLOOP_FRONT_DOOR; return frontStats(harnessPaths(deps.scarloopHome).dataDir, (e === 'on' || e === 'off' ? e : settingsStore(deps.scarloopHome).load().frontDoor ?? 'on') !== 'off'); };
      return applySetting(words, { settings: settingsStore(deps.scarloopHome), windows: modelsStore(deps.scarloopHome), runtime: await cliRuntime(deps), compactRange: COMPACT_AT_RANGE, frontStats: stats, env: deps.env ?? process.env });
    },
  };
}

async function providerLoginCommand(provider, rest, deps) {
  const usage = { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop login sarvam|anthropic|openai [--url <base>] [--models "<id> ..."]  (the key is typed hidden, or read from stdin)\n' };
  const f = rest.length ? flags(rest) : {};
  if (!f || Object.keys(f).some((k) => k !== 'url' && k !== 'models')) return usage;
  if (provider !== 'openai' && (f.url !== undefined || f.models !== undefined)) return usage;
  const label = PROVIDERS[provider].label;
  let baseUrl = f.url;
  let models = f.models;
  if (provider === 'openai') {
    const saved = settingsStore(deps.scarloopHome).load().endpoint;
    baseUrl = baseUrl ?? saved?.baseUrl;
    models = models ?? saved?.models;
    if (!baseUrl || !models) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: an OpenAI-compatible endpoint needs --url <base URL> and --models "<id> ..." the first time\n' };
  }
  let key;
  try {
    // A terminal gets a hidden prompt (nothing typed is shown); a pipe gives the key on stdin. Never an argument.
    key = deps.terminal && deps.readSecret
      ? await deps.readSecret('the ' + label + ' API key (hidden; enter keeps the stored one): ')
      : await deps.readStdin(MAX_VALUE_BYTES);
  } catch (error) {
    return { code: EXIT.KEYSTORE, stdout: '', stderr: 'scarloop: ' + String(error?.message ?? error).slice(0, 200) + '\n' };
  }
  if (key === null) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: cancelled; nothing changed\n' };
  try {
    const r = await providerLogin(deps).save({ provider, key, baseUrl, models });
    const ok = r.keyConfirmed && r.settingsConfirmed;
    return {
      code: ok ? EXIT.OK : EXIT.KEYSTORE,
      stdout: 'provider ' + r.label + (r.model ? ' · model ' + r.model : '') + ' (from the next task)\n'
        + 'key ' + (r.keyStored ? 'stored in the keychain, read back ' + (r.keyConfirmed ? 'confirmed' : 'NOT confirmed') : 'kept (already in the ' + (r.keyInEnv ? 'environment' : 'keychain') + ')')
        + ' · provider saved, read back ' + (r.settingsConfirmed ? 'confirmed' : 'NOT confirmed') + (r.droppedDefault ? ' · default model ' + r.droppedDefault + ' cleared (not served here)' : '') + '\n',
      stderr: '',
    };
  } catch (error) {
    const msg = error instanceof KeystoreError ? error.message : String(error?.message ?? error);
    return { code: error instanceof KeystoreError ? EXIT.KEYSTORE : EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + msg.slice(0, 200) + '; nothing changed\n' };
  }
}

async function settingsCommand(words, deps) {
  const ms = modelSettingsOf(deps);
  if (!words.length) {
    const rows = await ms.lines();
    return { code: EXIT.OK, stdout: rows.map(([k, v]) => k.padEnd(16) + v).join('\n') + '\n', stderr: '' };
  }
  const r = await ms.apply(words);
  return r.ok ? { code: EXIT.OK, stdout: r.line + '\n', stderr: '' } : { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + r.line + '\n' };
}

/**
 * `scarloop mcp login <name>` and `/mcp login <name>`: the browser sign-in (mcp-oauth.mjs). `say` shows the sign-in
 * page's address to the person. The result names what was confirmed, never a token.
 */
export async function mcpLoginLines(name, clientId, deps, say) {
  const r = await mcpLogin({ home: deps.scarloopHome, name, clientId, keystore: deps.makeKeystore({ allowEphemeral: false }), fetch: deps.mcpFetch ?? globalThis.fetch, openUrl: deps.openUrl, say });
  const ok = r.tokensConfirmed && r.configConfirmed;
  return {
    code: ok ? EXIT.OK : EXIT.KEYSTORE,
    stdout: 'signed in to ' + name + ' · tokens stored in the keychain (' + oauthKeyName(name) + '), read back confirmed · its OAuth details saved in mcp.json, read back ' + (r.configConfirmed ? 'confirmed' : 'NOT confirmed')
      + (r.refresh ? ' · renewed automatically' : r.expiresAt ? ' · no refresh token: sign in again when it expires' : '') + ' (restart scarloop start to apply)\n',
    stderr: '',
  };
}

async function mcpCommand([sub, name, ...rest], deps) {
  const usage = { code: EXIT.USAGE, stdout: '', stderr: USAGE + '\n' };
  const restart = 'restart scarloop start to apply';
  try {
    if (sub === 'add' && rest[0] === '--url') {
      if (!name || rest.length !== 2) return usage;
      addHttpServer(deps.scarloopHome, name, rest[1]);
      return { code: EXIT.OK, stdout: 'MCP server ' + name + ' added (remote); if it needs a sign-in: scarloop mcp login ' + name + '. Its tools are refused until you review each one with scarloop mcp trust ' + name + ' <tool> read|write (' + restart + ')\n', stderr: '' };
    }
    if (sub === 'login' || sub === 'logout') {
      const f = rest.length ? flags(rest) : {};
      if (!name || !f || Object.keys(f).some((k) => k !== 'client-id') || (sub === 'logout' && rest.length)) return usage;
      if (sub === 'logout') {
        const ok = await mcpLogout({ home: deps.scarloopHome, name, keystore: deps.makeKeystore({ allowEphemeral: false }) });
        return { code: ok ? EXIT.OK : EXIT.KEYSTORE, stdout: 'signed out of ' + name + ' · ' + (ok ? 'read back confirmed' : 'NOT confirmed by the read-back') + ' (' + restart + ')\n', stderr: '' };
      }
      return mcpLoginLines(name, f['client-id'] ?? null, deps, (line) => deps.print(line + '\n'));
    }
    if (sub === 'add') {
      if (!name || rest.length === 0) return usage;
      addServer(deps.scarloopHome, name, rest[0], rest.slice(1));
      return { code: EXIT.OK, stdout: 'MCP server ' + name + ' added; its tools are refused until you review each one with scarloop mcp trust ' + name + ' <tool> read|write (' + restart + ')\n', stderr: '' };
    }
    if (sub === 'remove') {
      if (!name || rest.length) return usage;
      removeServer(deps.scarloopHome, name);
      return { code: EXIT.OK, stdout: 'MCP server ' + name + ' removed (' + restart + ')\n', stderr: '' };
    }
    if (sub === 'list') {
      if (name !== undefined) return usage;
      const servers = Object.entries(loadMcpConfig(deps.scarloopHome).servers);
      if (!servers.length) return { code: EXIT.OK, stdout: 'no MCP servers added (scarloop mcp add <name> <command...>)\n', stderr: '' };
      const lines = servers.flatMap(([n, e]) => [n + '  ' + (typeof e.url === 'string' ? e.url.slice(0, 120) + (e.oauth ? '  (OAuth: signed in with scarloop mcp login)' : '') : [e.command, ...(e.args ?? [])].join(' ').slice(0, 120)),
        ...Object.entries(e.trust ?? {}).map(([t, v]) => '  ' + t + ': ' + v.class)]);
      return { code: EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' };
    }
    if (sub === 'trust') {
      const [toolName, cls] = rest;
      if (!name || !toolName || !cls || rest.length !== 2) return usage;
      if (cls !== 'read' && cls !== 'write') return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the class must be read or write\n' };
      // The class is bound to the tool exactly as the server lists it now; a later change to it needs a new review.
      const keystore = deps.makeKeystore({ allowEphemeral: true });
      const tokens = (server, entry) => tokenSource({ name: server, entry, keystore, fetch: deps.mcpFetch ?? globalThis.fetch })();
      const tool = await (deps.mcpCurrentTool ?? currentTool)(deps.scarloopHome, name, toolName, { cwd: deps.homeDir, env: deps.mcpEnv ?? process.env, tokens });
      if (!tool) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + name + ' does not offer a tool named ' + toolName + '\n' };
      trustTool(deps.scarloopHome, name, toolName, cls, tool);
      const what = cls === 'read' ? 'a read: it runs without asking and is recorded'
        : 'a write: each call is decided by the local_mcp rules and recorded; its result cannot be read back, so it shows as not confirmed';
      return { code: EXIT.OK, stdout: name + ' ' + toolName + ' reviewed as ' + what + ' (' + restart + ')\n', stderr: '' };
    }
  } catch (error) {
    if (error instanceof McpConfigError || error instanceof McpOAuthError) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
    if (error instanceof KeystoreError) return { code: EXIT.KEYSTORE, stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
    return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the MCP server could not be reached: ' + String(error?.message ?? error).slice(0, 200) + '\n' };
  }
  return usage;
}

// The skills of the folder scarloop was started in (and the person's own). A review binds the class to the skill file
// and every file its run names, exactly as they are now; it applies to the next run (no restart).
function skillsCommand([sub, name, cls, ...rest], deps) {
  const usage = { code: EXIT.USAGE, stdout: '', stderr: USAGE + '\n' };
  let root = null;
  try { root = deps.cwd ? realpathOf(deps.cwd) : null; } catch { root = null; }
  const loaded = loadSkills({ root, home: deps.scarloopHome });
  if (sub === undefined || (sub === 'list' && name === undefined)) return { code: EXIT.OK, stdout: skillLines(loaded).join('\n') + '\n', stderr: '' };
  if ((sub !== 'trust' && sub !== 'forget') || !name || rest.length || (sub === 'forget' && cls !== undefined) || (sub === 'trust' && cls === undefined)) return usage;
  const skill = loaded.skills.find((x) => x.name === name);
  if (!skill) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: no skill named ' + name + ' here (scarloop skills lists them)\n' };
  try {
    if (sub === 'forget') {
      forgetSkill(deps.scarloopHome, skill);
      return { code: EXIT.OK, stdout: name + ': review removed; it is refused in full auto again\n', stderr: '' };
    }
    trustSkill(deps.scarloopHome, skill, cls);
    const files = skill.files.length ? '; bound to ' + skill.files.map((f) => f.path).join(', ') + ' as they are now' : '';
    const what = cls === 'read' ? 'a read: it runs without asking, with no write access to the project, and is recorded'
      : 'a write: each run is decided by the local_skills rules, confirmed by its observed exit, and recorded';
    return { code: EXIT.OK, stdout: name + ' (runs ' + skill.run.join(' ') + ') reviewed as ' + what + files + '. A change to the skill or its files needs a new review.\n', stderr: '' };
  } catch (error) {
    if (error instanceof SkillError) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
    throw error;
  }
}

// The same check the committed record's test runs, from the installed CLI. A record that cannot be read, is too big,
// is not JSON, or has any number without its command, output or samples behind it is invalid.
function footprintCheck(file, deps) {
  const invalid = (why) => ({ code: EXIT.FOOTPRINT_INVALID, stdout: '', stderr: 'footprint INVALID: ' + why + '\n' });
  let text;
  try {
    text = deps.readAudit(file, MAX_FOOTPRINT_BYTES);
  } catch (error) {
    return invalid('cannot read ' + file + ' (' + (error.code || error.message) + ')');
  }
  if (text === null) return invalid('no record at ' + file);
  if (Buffer.byteLength(text, 'utf8') > MAX_FOOTPRINT_BYTES) return invalid('record is over ' + MAX_FOOTPRINT_BYTES + ' bytes');
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return invalid('record is not JSON');
  }
  if (record === null || typeof record !== 'object') return invalid('record is not an object');
  const problems = checkRecord(record);
  if (problems.length) return invalid(problems.length + ' problem(s)\n' + problems.map((p) => '  ' + p).join('\n'));
  const v = rustVerdict(record);
  return { code: EXIT.OK, stdout: 'footprint: ' + (record.os ?? '?') + ' verdict ' + v.verdict + ' (' + v.reasons.join('; ') + ')\n', stderr: '' };
}

// ---- P1: daemon-backed sessions (agents, attach, status, doctor --fix, shutdown, start --background) ----

/** An instant (ms or ISO) as "YYYY-MM-DD HH:MM UTC": always the explicit zone, never the machine's. */
export const utcMinute = (v) => {
  const d = new Date(typeof v === 'number' ? v : String(v ?? ''));
  return Number.isNaN(d.getTime()) ? '?' : d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
};
const plain = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const ago = (ms) => (ms < 60_000 ? Math.max(0, Math.round(ms / 1000)) + 's' : ms < 3_600_000 ? Math.round(ms / 60_000) + 'm' : Math.round(ms / 3_600_000) + 'h');
/** How long `shutdown` and `start --background` wait for the harness to stop or to answer. */
export const HARNESS_WAIT_MS = 20_000;
const pause = (deps, ms) => (deps.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);

/** The harness's sessions (null when no harness answered). */
async function liveSessions(deps) {
  const r = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'GET', '/v1/sessions', undefined, 5000);
  return r.status === 200 && Array.isArray(r.body.sessions) ? r.body.sessions : null;
}

// `scarloop agents`: what the harness runs for you right now (from any terminal), what it holds idle, and what is saved.
async function agentsCommand(deps) {
  const live = await liveSessions(deps);
  const saved = sessionStore(deps.scarloopHome).list();
  const now = deps.now();
  const rows = [];
  for (const x of live ?? []) {
    rows.push(x.state.padEnd(8) + ' ' + x.id.slice(0, 8) + '  '
      + (x.state === 'running' ? (ago(now - x.runStartedAt) + ', ' + x.steps + (x.steps === 1 ? ' step' : ' steps') + (x.attached ? ', ' + x.attached + ' attached' : ', no terminal')).padEnd(30) + plain(x.task).slice(0, 60)
        : ('last active ' + utcMinute(x.lastActiveAt)).padEnd(30)));
  }
  const liveIds = new Set((live ?? []).map((x) => x.id));
  for (const x of saved.filter((y) => !liveIds.has(y.id))) {
    rows.push('saved    ' + x.id.slice(0, 8) + '  ' + (utcMinute(x.at) + ', ' + x.turns + (x.turns === 1 ? ' task' : ' tasks')).padEnd(30) + plain(x.first).slice(0, 60));
  }
  // A job that is running now (the harness lists it on /v1/health).
  const health = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'GET', '/v1/health', undefined, 3000);
  for (const j of health.status === 200 && Array.isArray(health.body?.jobs) ? health.body.jobs : []) rows.unshift('job      ' + String(j.id).slice(0, 8) + '  ' + 'running slot ' + j.slotAt + '  ' + plain(j.name ?? '').slice(0, 60));
  const head = live === null ? 'Scarloop is not running on this computer, so nothing is running (scarloop start --background starts it)' : null;
  if (!rows.length) return { code: EXIT.OK, stdout: (head ? head + '\n' : '') + 'no sessions yet: run scarloop to start one\n', stderr: '' };
  return { code: EXIT.OK, stdout: (head ? head + '\n' : '') + rows.join('\n') + '\n' + 'rejoin one: scarloop attach <first 8 characters>\n', stderr: '' };
}

// `scarloop attach <id>`: rejoin a session. A task still running in the harness shows its steps so far, then live; the
// session continues after it. On a terminal it opens the session; piped, it prints the steps and the outcome.
async function attachCommand(prefix, deps) {
  const usage = (msg) => ({ code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + msg + '\n' });
  if (!/^[0-9a-f-]{4,36}$/.test(prefix)) return usage('attach takes a session id (at least its first 4 characters; scarloop agents lists them)');
  const live = await liveSessions(deps);
  const ids = new Set([...(live ?? []).map((x) => x.id), ...sessionStore(deps.scarloopHome).find(prefix)].filter((id) => id.startsWith(prefix)));
  if (ids.size === 0) return usage('no session ' + prefix + ' (scarloop agents lists them)');
  if (ids.size > 1) return usage(prefix + ' matches ' + ids.size + ' sessions; give more characters');
  const id = [...ids][0];
  const running = (live ?? []).find((x) => x.id === id && x.state === 'running') ?? null;
  const socket = harnessPaths(deps.scarloopHome).socket;
  const store = sessionStore(deps.scarloopHome);
  if (deps.pretty && deps.terminal) {
    deps.session = sessionHandle(deps, store, id, store.load(id));
    const reattach = running ? {
      task: plain(running.task),
      // The run's own stream again: its steps so far, then live. Null when it ended before the reconnect.
      start: async (onEvent) => { const r = await harnessAttach(socket, id, onEvent, AGENT_RUN_TIMEOUT_MS); return r.attached?.state === 'running' && r.status !== 0 ? r : null; },
    } : null;
    await openRepl(deps, reattach ? { reattach } : {});
    return { code: EXIT.OK, stdout: '', stderr: '' };
  }
  const turns = store.load(id).length;
  if (!running) {
    return { code: EXIT.OK, stdout: 'session ' + id.slice(0, 8) + ' has no task running' + (live === null ? ' (Scarloop is not running)' : '') + '; ' + turns + ' saved ' + (turns === 1 ? 'task' : 'tasks') + '. scarloop resume ' + id.slice(0, 8) + ' reopens it on a terminal\n', stderr: '' };
  }
  deps.print?.('attached to session ' + id.slice(0, 8) + ': ' + plain(running.task).slice(0, 80) + '\n');
  const r = await harnessAttach(socket, id, (e) => {
    if (e.type === 'step' && e.state !== 'PENDING') deps.print?.('  ' + plain(e.tool) + ' ' + plain(e.state) + (e.ruleId ? ' by ' + plain(e.ruleId) + '@' + plain(e.ruleVersion) : '') + (e.label ? '  ' + plain(e.label).slice(0, 80) : '') + '\n');
    else if (e.type === 'gap') deps.print?.('  … ' + (Number(e.dropped) || 0) + ' earlier lines not kept\n');
    else if (e.type === 'ask') deps.print?.('  a step waits for your yes or no: attach on a terminal to answer (no answer is a no)\n');
    else if (e.type === 'warning') deps.print?.('  ! ' + plain(e.text).slice(0, 300) + '\n');
    // An /autonomous loop's turns and gates (each gate with its rule and whether its read-back confirmed it).
    else if (e.type === 'autonomous' && e.phase === 'turn') deps.print?.('  turn ' + (Number(e.turn) || 0) + ' of at most ' + (Number(e.maxTurns) || 0) + '\n');
    else if (e.type === 'autonomous' && e.phase === 'checks' && Array.isArray(e.checks)) {
      for (const c of e.checks) deps.print?.('  gate ' + plain(c.command).slice(0, 80) + ' ' + plain(c.state) + (c.exitCode === null ? '' : ' exit ' + c.exitCode) + (c.ruleId ? ' by ' + plain(c.ruleId) + '@' + plain(c.ruleVersion) : '') + (c.pass ? ' passed' : ' not passed') + '\n');
    }
  }, AGENT_RUN_TIMEOUT_MS);
  if (r.status === 200 && r.body?.autonomous) {
    // Only PASSED (every gate VERIFIED with its exit 0 read back) is success; a limit exits not-verified.
    const a = r.body.autonomous;
    return { code: a.state === 'PASSED' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: 'autonomous: ' + plain(a.state) + ': ' + plain(summaryLine(a)) + '\n', stderr: '' };
  }
  if (r.attached?.state !== 'running') return { code: EXIT.OK, stdout: 'session ' + id.slice(0, 8) + ': the task ended before you attached; its result is saved in the session\n', stderr: '' };
  if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness stopped answering before the task ended\n' };
  if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: the task ended refused (' + r.status + '): ' + plain(r.body?.error) + '\n' };
  const b = r.body;
  const lines = ['run ' + b.runId + ': ' + b.state,
    ...(b.toolCalls ?? []).map((c) => '  ' + c.tool + ' ' + c.state + ' by ' + c.ruleId + '@' + c.ruleVersion + (c.readbackDigest ? ' read-back ' + c.readbackDigest : '') + (c.state === 'DENIED' ? ': ' + c.reason : '')),
    ...(b.answer ? ['', b.answer] : [])];
  return { code: b.state === 'VERIFIED' || b.state === 'NO_EFFECTS' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: lines.join('\n') + '\n', stderr: '' };
}

/** The zone a relative time ("in 2h") and a heartbeat are shown in: this computer's, always named. */
export const localZone = (deps) => deps.localZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';

/** The harness's warnings about an unattended run, one line each. */
const warningLines = (list) => (Array.isArray(list) ? list.filter((w) => typeof w === 'string').slice(0, 3).map((w) => '  ! ' + plain(w).slice(0, 300) + '\n').join('') : '');

// P3 `scarloop schedule <when> <task>` | `schedule list` | `schedule cancel <id>`. The harness holds the schedules and
// fires them (only while it runs); every change is a signed intent, read back from disk, and a signed outcome.
async function scheduleCommand(args, deps) {
  const usage = (msg) => ({ code: EXIT.USAGE, stdout: '', stderr: 'scarloop: ' + msg + '\n' });
  const socket = harnessPaths(deps.scarloopHome).socket;
  const notRunning = { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: Scarloop is not running on this computer, and schedules fire only while it runs: scarloop start --background\n' };
  if (args.length === 1 && args[0] === 'list') {
    const r = await harnessRequest(socket, 'GET', '/v1/schedules', undefined, 5000);
    if (r.status === 0) return notRunning;
    if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: ' + plain(r.body?.error) + '\n' };
    const list = r.body.schedules ?? [];
    if (!list.length) return { code: EXIT.OK, stdout: 'no schedules: scarloop schedule <when> <task> adds one; /heartbeat <interval> in a session\n', stderr: '' };
    const order = (x) => (x.state === 'active' ? 0 : 1);
    const rows = [...list].sort((a, b) => order(a) - order(b) || String(a.nextAt ?? '').localeCompare(String(b.nextAt ?? ''))).flatMap(scheduleLines);
    return { code: EXIT.OK, stdout: rows.join('\n') + '\ncancel one: scarloop schedule cancel <first 8 characters>\n', stderr: '' };
  }
  if (args[0] === 'cancel') {
    if (args.length !== 2 || !/^[0-9a-f-]{4,36}$/.test(args[1])) return usage('schedule cancel takes a schedule id (at least its first 4 characters; scarloop schedule list shows them)');
    const r = await harnessRequest(socket, 'POST', '/v1/schedules/cancel', { id: args[1] }, AGENT_RUN_TIMEOUT_MS);
    if (r.status === 0) return notRunning;
    if (r.status === 404 || r.status === 400 || r.status === 409) return usage(plain(r.body?.error));
    const v = r.body?.schedule;
    const ok = r.status === 200 && r.body?.proof?.state === 'VERIFIED';
    return { code: ok ? EXIT.OK : EXIT.RUN_NOT_VERIFIED,
      stdout: (v ? 'cancelled ' + plain(v.id).slice(0, 8) + ': it will not fire again' + (r.body.running ? ' (the run going now keeps going: scarloop attach ' + plain(v.sessionId).slice(0, 8) + ' and Esc stops it)' : '') + '\n' : '') + '  ' + proofLine(r.body?.proof) + '\n', stderr: ok ? '' : 'scarloop: ' + plain(r.body?.error ?? 'the cancel was not confirmed') + '\n' };
  }
  const zone = localZone(deps);
  const split = splitWhen(args, { localZone: zone });
  if (!split) {
    // The most telling reason: the longest leading words that look like a time at all (a zone missing, a clock change).
    const tries = [4, 3, 2, 1].filter((k) => k <= args.length).map((k) => parseWhen(args.slice(0, k).join(' '), { localZone: zone }).error);
    // A plain word after the time ("run") is the task, not a zone typo; "Asia/Kolkatta" is a zone typo.
    const why = tries.find((e) => e && /unknown time zone "[^"]*\//.test(e)) ?? tries.find((e) => e && !/^(not a time|unknown time zone)/.test(e)) ?? tries[0] ?? null;
    return usage('schedule <when> <task>: ' + (why ?? 'when is "2026-11-14 09:00 Asia/Kolkata", "2026-11-14T03:30Z" or "in 2h"'));
  }
  if (!split.task.trim()) return usage('schedule <when> <task>: what should run then?');
  const r = await harnessRequest(socket, 'POST', '/v1/schedules', { kind: 'once', when: split.when, task: split.task, zone, ...(deps.cwd ? { cwd: deps.cwd } : {}) }, AGENT_RUN_TIMEOUT_MS);
  if (r.status === 0) return notRunning;
  if (r.status === 400 || r.status === 409) return usage(plain(r.body?.error));
  const v = r.body?.schedule;
  const ok = r.status === 200 && r.body?.proof?.state === 'VERIFIED';
  if (!v) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: the schedule was refused (' + r.status + '): ' + plain(r.body?.error) + '\n' };
  return {
    code: ok ? EXIT.OK : EXIT.RUN_NOT_VERIFIED,
    stdout: 'scheduled ' + plain(v.id).slice(0, 8) + ': ' + plain(v.task).slice(0, 120) + '\n'
      + '  at ' + plain(v.nextLocal) + ' (' + plain(v.nextUtc) + '), in session ' + plain(v.sessionId).slice(0, 8) + ' (scarloop attach ' + plain(v.sessionId).slice(0, 8) + ' while it runs)\n'
      + '  ' + proofLine(r.body.proof) + '\n'
      + '  it runs in full auto with nobody watching: a rule decides every step, every change is read back and signed\n'
      + warningLines(r.body.warnings),
    stderr: ok ? '' : 'scarloop: the schedule was not confirmed by its read-back\n',
  };
}

// `scarloop status`: whether this computer's harness is running, and what it holds. Which provider and model the next
// run uses (the saved choice, read from the live harness).
async function modelStatusLine(socket) {
  const m = await harnessRequest(socket, 'GET', '/v1/models', undefined, 5000);
  if (m.status !== 200) return '  model: unknown (the harness did not answer /v1/models)';
  const { default: coding, chatDefault: chat, label, provider } = m.body;
  const own = (id) => typeof id === 'string' && id.startsWith('acp:');
  const tail = own(coding) ? '; your own Claude through ACP, not a Scarloop provider'
    : '; provider ' + plain(label) + ' (' + plain(provider) + ')';
  const chatWord = plain(chat ?? 'the provider default');
  return '  model: coding ' + plain(coding ?? 'none') + ', chat ' + chatWord + tail;
}

async function statusCommand(deps) {
  const paths = harnessPaths(deps.scarloopHome);
  const r = await harnessRequest(paths.socket, 'GET', '/v1/health', undefined, 5000);
  if (r.status !== 200) {
    const stale = existsSync(paths.socket) ? '; a stale socket file is left behind (scarloop doctor --fix removes it)' : '';
    return { code: EXIT.NOT_RUNNING, stdout: 'scarloop harness: not running' + stale + '\n', stderr: '' };
  }
  const b = r.body;
  const lines = ['scarloop harness: running (' + plain(b.state) + ')',
    '  process ' + b.pid + ', up since ' + utcMinute(b.startedAt),
    '  sessions: ' + (b.sessions?.running ?? 0) + ' running, ' + (b.sessions?.idle ?? 0) + ' idle; work in flight: ' + (b.inFlight ?? 0),
    ...(b.local === true ? ['  on this computer only, no Qvrone server'] : ['  device ' + plain(b.deviceId).slice(0, 8) + '…, workspace ' + plain(b.workspaceId).slice(0, 8) + '…',
      '  last heartbeat accepted ' + utcMinute(b.lastHeartbeatOkAt)]),
    await modelStatusLine(paths.socket),
    ...await planStatusLines(deps, { harnessRequest, socket: paths.socket })];
  return { code: EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' };
}

// `scarloop shutdown [--force]`: stop the harness. Refused while work is in flight unless forced; a forced stop cancels
// live tasks the way Esc does (a step already at the gate finishes and records its outcome first).
async function shutdownCommand(force, deps) {
  const socket = harnessPaths(deps.scarloopHome).socket;
  const r = await harnessRequest(socket, 'POST', '/v1/shutdown', { force }, 10_000);
  if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running\n' };
  if (r.status === 409) {
    const running = (r.body.running ?? []).map((x) => '  running ' + plain(x.id).slice(0, 8) + '  ' + plain(x.task).slice(0, 60));
    return { code: EXIT.BUSY, stdout: '', stderr: ['scarloop: not stopped: ' + plain(r.body.error), ...running].join('\n') + '\n' };
  }
  if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: the harness refused to stop (' + r.status + ')\n' };
  const end = Date.now() + (deps.harnessWaitMs ?? HARNESS_WAIT_MS);
  while (Date.now() < end) {
    if ((await harnessRequest(socket, 'GET', '/v1/health', undefined, 2000)).status === 0) {
      return { code: EXIT.OK, stdout: 'scarloop harness stopped' + (r.body.cancelled ? '; ' + r.body.cancelled + ' running task(s) cancelled, each step already at the gate recorded its outcome' : '') + '\n', stderr: '' };
    }
    await pause(deps, 100);
  }
  return { code: EXIT.OK, stdout: 'scarloop harness stopping: it waits for work already at the gate to record its outcome (scarloop status shows when it is gone)\n', stderr: '' };
}

/**
 * Opening the session on a computer with no Qvrone server starts the harness first when none runs, so `scarloop` alone is
 * enough. A signed-in computer is left as it was: its harness is started by `scarloop start`. A start that fails is said, and the
 * session still opens (its own words then name `scarloop start`).
 */
async function startForSession(deps) {
  if (!deps.spawnHarness || hasSignIn(deps)) return;
  if ((await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'GET', '/v1/health', undefined, 2000)).status !== 0) return;
  const r = await startBackground(deps);
  deps.terminal.output.write(r.code === EXIT.OK ? '  Scarloop started in the background on this computer (no server). scarloop shutdown stops it.\n' : '  ' + r.stderr);
}

// `scarloop start --background`: the harness detached from this terminal (its own session; output in run/harness.log),
// so closing the terminal leaves it, and the sessions it runs, going.
async function startBackground(deps) {
  const paths = harnessPaths(deps.scarloopHome);
  if ((await harnessRequest(paths.socket, 'GET', '/v1/health', undefined, 2000)).status === 200) {
    return { code: EXIT.ALREADY_RUNNING, stdout: '', stderr: 'scarloop: a harness is already running for this SCARLOOP_HOME (scarloop status)\n' };
  }
  if (!deps.spawnHarness) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: start --background is not available here\n' };
  for (const d of [deps.scarloopHome, paths.runDir]) { mkdirSync(d, { recursive: true, mode: 0o700 }); chmodSync(d, 0o700); }
  const child = deps.spawnHarness({ log: paths.log, cwd: deps.scarloopHome });
  let exited = null;
  child.exited.then((code) => { exited = code; });
  const end = Date.now() + (deps.harnessWaitMs ?? HARNESS_WAIT_MS);
  while (Date.now() < end) {
    const h = await harnessRequest(paths.socket, 'GET', '/v1/health', undefined, 2000);
    if (h.status === 200 && h.body.pid === child.pid) {
      return { code: EXIT.OK, stdout: 'scarloop harness running in the background (process ' + child.pid + '); it keeps running when this terminal closes\n'
        + 'scarloop status · scarloop agents · scarloop shutdown\n', stderr: '' };
    }
    if (exited !== null) {
      let tail = '';
      try { tail = deps.readAudit(paths.log, 4096) ?? ''; } catch { tail = ''; }
      return { code: exited || EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness did not start:\n' + plain(tail.trim().split('\n').slice(-5).join('\n')).slice(0, 1000) + '\n' };
    }
    await pause(deps, 100);
  }
  return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness did not answer within ' + Math.round((deps.harnessWaitMs ?? HARNESS_WAIT_MS) / 1000) + 's; its output is in ' + paths.log + '\n' };
}

// `scarloop doctor [--fix]`: installs on PATH, the harness (running, or a stale socket or pid file left by one that
// died), private folder permissions, the sandbox runner and the Rust engines. --fix only removes stale files and
// tightens folder modes; it never stops a process, edits the audit or touches a key.
async function doctorCommand(fix, deps) {
  const report = doctorReport(findScarloopInstalls(deps.pathEnv, deps.fsOps));
  const lines = ['scarloop ' + deps.version, 'installs on PATH: ' + report.installs.length, ...report.installs];
  const warnings = [...report.warnings];
  const paths = harnessPaths(deps.scarloopHome);
  const fixed = (what) => { lines.push('  fixed: ' + what); };
  const health = await harnessRequest(paths.socket, 'GET', '/v1/health', undefined, 3000);
  if (health.status === 200) lines.push('harness: running (process ' + health.body.pid + ', ' + plain(health.body.state) + ')');
  else {
    lines.push('harness: not running');
    let isSocket = false;
    try { isSocket = lstatSync(paths.socket).isSocket(); } catch { isSocket = false; }
    if (isSocket) {
      if (fix) { unlinkSync(paths.socket); fixed('removed the stale socket file'); }
      else warnings.push('a stale harness socket file is left behind (scarloop doctor --fix removes it)');
    }
    let pid = null;
    try { pid = Number(deps.readAudit(paths.pid, 64)?.trim()) || null; } catch { pid = null; }
    if (pid !== null) {
      const alive = (deps.processAlive ?? processAlive)(pid);
      if (!alive && fix) { unlinkSync(paths.pid); fixed('removed the stale pid file (process ' + pid + ' is gone)'); }
      else if (!alive) warnings.push('a stale pid file names process ' + pid + ', which is gone (scarloop doctor --fix removes it)');
      else warnings.push('process ' + pid + ' holds the pid file but its socket does not answer; doctor never stops a process: check it, then kill it yourself');
    }
  }
  for (const d of [deps.scarloopHome, paths.runDir, paths.dataDir, join(deps.scarloopHome, 'sessions')]) {
    let mode;
    try { const st = statSync(d); if (!st.isDirectory()) continue; mode = st.mode & 0o777; } catch { continue; }
    if ((mode & 0o077) === 0) continue;
    if (fix) { chmodSync(d, 0o700); fixed(d + ' is private again (was ' + mode.toString(8) + ', now 700)'); }
    else warnings.push(d + ' can be read by others (mode ' + mode.toString(8) + '; scarloop doctor --fix makes it 700)');
  }
  const runner = deps.sandboxBinary !== undefined ? deps.sandboxBinary : locateRunner(deps.env ?? process.env, deps.scarloopHome);
  if (runner) {
    if (deps.sandboxBinary !== undefined) lines.push('sandbox runner: found');
    else {
      const mode = nativeMode(urlToNativePath(new URL('..', import.meta.url)));
      lines.push('sandbox runner: found (' + (mode === 'installed' ? 'installed' : mode === 'dev' ? 'dev checkout' : 'not hash-checked: no native.json and not a checkout') + ', ' + runner + ')');
    }
    const limit = secretWarningFor(deps.platform ?? process.platform);
    if (limit) lines.push(limit);
  } else {
    const why = deps.sandboxBinary !== undefined ? null : runnerWhy(deps.env ?? process.env, deps.scarloopHome);
    warnings.push('the sandbox runner is not installed: every command the AI proposes is refused until it is (doctor cannot fix this)' + (why ? ': ' + why : ''));
  }
  // The solver tools (scarloop_solve, scarloop_smt). Information only, never a warning, never fails the doctor.
  try { lines.push(await solverDoctorLine(deps, runner)); }
  catch { lines.push('solver tools: not checked (the check failed)'); }
  // The three job switches and the allow list. Information only, never a warning.
  try { lines.push(...(await import('./computer-use-jobs.mjs')).jobSwitchLines(deps.scarloopHome)); const t = (await import('./job-brief-trust.mjs')).readTrust(deps.scarloopHome); lines.push(t.state === 'key' ? 'brief signing: trusts key ' + t.fingerprint : t.state === 'damaged' ? 'brief signing: trusted-key file damaged (no request runs)' : 'brief signing: no key trusted'); }
  catch { lines.push('computer-use jobs: not checked (the check failed)'); }
  // Desktop control, the agent-desktop binary at 1.2.0, Accessibility. Information only, never a warning.
  try { lines.push(...await desktopDoctorLines(deps, { socket: paths.socket, harnessRequest, harnessRunning: health.status === 200 })); }
  catch { lines.push('desktop control: not checked (the check failed)'); }
  // The Rust engines the bundle loads. Information only, never a warning, never changes the exit code.
  try { lines.push(...await nativeDoctorLines(deps)); }
  catch { lines.push('code index addon: not checked (the check failed)', 'logic addon: not checked (the check failed)'); }
  return { code: warnings.length ? EXIT.DOCTOR_WARN : EXIT.OK, stdout: lines.join('\n') + '\n', stderr: warnings.map((w) => w + '\n').join('') };
}

// One line each for the code index addon and the logic addon, as the bundled runtime finds them. `deps.nativeDoctor`
// (async => [lines]) replaces the check in tests.
async function nativeDoctorLines(deps) {
  if (typeof deps.nativeDoctor === 'function') return deps.nativeDoctor();
  const runtime = await cliRuntime(deps);
  const one = (s) => plain(String(s ?? '')).replace(/\s+/g, ' ').slice(0, 600);
  const env = deps.env ?? process.env;
  const label = (x) => (x.mode === 'installed' ? 'installed' : x.mode === 'override' ? 'override ' + x.variable : 'dev checkout');
  let index;
  const ix = runtime.indexAddonPath(env);
  if (!ix?.ok) index = 'code index addon: not found: ' + one(ix?.why);
  else {
    try { runtime.loadCodeIndex(); index = 'code index addon: found (' + label(ix) + ', ' + ix.path + ')'; }
    catch (e) { index = 'code index addon: not found: code.search refuses until it is installed (' + one(e?.message ?? e) + ')'; }
  }
  let logic;
  const lg = runtime.logicAddonPath(env);
  if (!lg?.ok) logic = 'logic addon: not found: chain questions answer "unknown" until it is installed (' + one(lg?.why) + ')';
  else {
    const r = await runtime.answerLogic({ edges: [{ from: 'a', to: 'b', label: 'x' }], from: ['a'], goals: ['b'] }, env);
    logic = r?.status === 'answered' ? 'logic addon: found (' + label(lg) + ', ' + lg.path + ')' : 'logic addon: not found: chain questions answer "unknown" until it is installed (' + one(r?.reason) + ': ' + one(r?.detail) + ')';
  }
  return [index, logic];
}

// One doctor line for the solver tools. The real check runs the solver script's `versions` request through the sandbox
// runner (checkSolverAvailable); `deps.solverDoctor` (async => ({available, why, versions})) replaces it in tests.
async function solverDoctorLine(deps, runner) {
  let r;
  if (typeof deps.solverDoctor === 'function') r = await deps.solverDoctor();
  else if (!runner) r = { available: false, why: 'the sandbox runner is not installed' };
  else {
    const { checkSolverAvailable } = await import('./solver/tool.mjs');
    const { solversHomeFor } = await import('./solver/run.mjs');
    // checkSolverAvailable answers {available, why}; the versions are read from the script's own answer on the way past.
    let versions = null;
    const sandboxed = async (request) => {
      const res = await runInSandbox(request, { binary: runner });
      try { const out = JSON.parse(res.stdout); if (out && typeof out.versions === 'object') versions = out.versions; } catch { /* not the script's JSON */ }
      return res;
    };
    const avail = await checkSolverAvailable({
      runner: sandboxed,
      solversHome: deps.env?.SCARLOOP_SOLVERS_HOME ?? solversHomeFor(deps.scarloopHome),
      exists: existsSync,
      mkWorkdir: async () => realpathOf(mkdtempSync(join(tmpdir(), 'scarloop-solver-doctor-'))),
      rmWorkdir: async (dir) => rmSync(dir, { recursive: true, force: true }),
    });
    r = { ...avail, versions: avail.versions ?? versions };
  }
  if (r?.available === true) {
    const v = r.versions && typeof r.versions === 'object' ? r.versions : {};
    const ver = (x) => plain(String(x ?? 'unknown')).slice(0, 40);
    return 'solver tools: available (ortools ' + ver(v.ortools) + ', z3-solver ' + ver(v['z3-solver']) + ', Python ' + ver(v.python) + ')';
  }
  return 'solver tools: not available: ' + plain(String(r?.why || 'no reason given')).slice(0, 300);
}

// `scarloop update [--force]` (release.mjs). A person's own install step, never an agent tool: an agent that could
// replace the harness would be replacing the gate that decides its own steps.
async function updateCommand(force, deps) {
  let r;
  try {
    r = await update({ home: deps.scarloopHome, version: deps.version, env: deps.env ?? process.env, fetch: deps.fetch, force });
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    return { code: error.code === 'INSTALL_CONFLICT' ? EXIT.INSTALL_CONFLICT : EXIT.UPDATE, stdout: '', stderr: 'scarloop: update: ' + plain(error.message) + '\n' };
  }
  if (r.state === 'UP_TO_DATE') return { code: EXIT.OK, stdout: 'scarloop ' + r.version + ' is up to date\n', stderr: '' };
  const lines = ['scarloop ' + r.from + ' -> ' + r.version + ': sha256 ' + r.sha256 + ' checked, installed side by side, read back: VERIFIED'];
  const health = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'GET', '/v1/health', undefined, 3000);
  if (health.status === 200) lines.push('the harness still runs ' + r.from + ': scarloop shutdown, then scarloop start, to run ' + r.version);
  return { code: EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function guarded(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SignInError) return { code: SIGNIN_EXIT[error.code], stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
    if (error instanceof HarnessError) return { code: HARNESS_EXIT[error.code], stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
    if (error instanceof KeystoreError) {
      const usage = ['UNKNOWN_KEY', 'BAD_VALUE'].includes(error.code);
      return { code: usage ? EXIT.USAGE : EXIT.KEYSTORE, stdout: '', stderr: error.message + ' (' + error.code + ')\n' };
    }
    // Other errors are reported by message only; a stack could echo a value.
    return { code: EXIT.KEYSTORE, stdout: '', stderr: 'scarloop: ' + error.message + '\n' };
  }
}

// `scarloop controller run "<words>" --app <app> [--done "<text>"] [--model acp:<agent>:<model>]`: the controller does
// the task on one desktop app. It prints the run's closed result (the stop word, its words, each step with the rung
// that chose it).
async function controllerCommand([sub, ...rest], deps) {
  const usage = { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop controller run "<words>" --app <app> [--done "<text>"] [--model acp:<agent>:<model>] [--task <id> --run <n>] | controller forget --app <app> | --all\n' };
  if (sub === 'forget') {
    // Retire what the controller learned, for one app or for every app; the harness reads back that none is live.
    const all = rest.length === 1 && rest[0] === '--all';
    const f = all ? {} : flags(rest);
    if (!all && (!f || typeof f.app !== 'string' || f.app === '' || Object.keys(f).length !== 1)) return usage;
    const r = await harnessRequest(harnessPaths(deps.scarloopHome).socket, 'POST', '/v1/controller/forget', all ? { all: true } : { app: f.app });
    if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
    if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop: the harness refused to forget: ' + String(r.body?.error ?? '').slice(0, 300) + '\n' };
    const b = r.body ?? {};
    const line = b.off ? 'the device memory is off (SCARLOOP_SITES is not set), so nothing was learned here' : `forgot ${b.retired} learned facts for ${b.apps} app(s); ${b.live} still live`;
    return { code: b.live === 0 ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: line + '\n', stderr: '' };
  }
  if (sub !== 'run' || typeof rest[0] !== 'string' || rest[0].startsWith('--')) return usage;
  const f = flags(rest.slice(1));
  if (!f || typeof f.app !== 'string' || f.app === '' || Object.keys(f).some((k) => !['app', 'done', 'model', 'task', 'run'].includes(k)) || (f.run !== undefined && !/^\d{1,6}$/.test(f.run))) return usage;
  const socket = harnessPaths(deps.scarloopHome).socket;
  const r = await harnessRequest(socket, 'POST', '/v1/controller/run', controllerRunBody(rest[0], f), DRIVE_TIMEOUT_MS); // -addendum-1 A1b: origin terminal
  if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
  if (r.status !== 200) return { code: EXIT.RUN_NOT_VERIFIED, stdout: JSON.stringify(r.body, null, 1) + '\n', stderr: 'scarloop: the harness refused the controller run (' + r.status + '): ' + String(r.body?.code ?? '') + ' ' + String(r.body?.error ?? '').slice(0, 300) + '\n' };
  return { code: r.body?.word === 'done_proven' ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: JSON.stringify(r.body, null, 1) + '\n', stderr: '' };
}

// `scarloop drive ...` (drive.mjs): the caller is the model of a coding run in this folder. Each command prints the
// harness's JSON answer: the next turn to answer (what the run's model would see), or the run's result once it ended.
export const DRIVE_TIMEOUT_MS = 11 * 60_000;
export const MAX_DRIVE_STEP_BYTES = 2 * 1024 * 1024;
async function driveCommand([sub, ...rest], deps) {
  const socket = harnessPaths(deps.scarloopHome).socket;
  const call = async (path, body) => {
    const r = await harnessRequest(socket, 'POST', path, body, DRIVE_TIMEOUT_MS);
    if (r.status === 0) return { code: EXIT.NOT_RUNNING, stdout: '', stderr: 'scarloop: the harness is not running: run scarloop start\n' };
    return { code: r.status === 200 ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: JSON.stringify(r.body, null, 1) + '\n', stderr: r.status === 200 ? '' : 'scarloop: the harness answered ' + r.status + '\n' };
  };
  // A refused open names the harness's reason AND its code (2.2 step 1, R4-m2), besides the JSON body.
  const driveOpenResult = (r) => {
    if (r.status === 0 || r.status === 200) return { code: r.status === 0 ? EXIT.NOT_RUNNING : EXIT.OK, stdout: r.status === 0 ? '' : JSON.stringify(r.body, null, 1) + '\n', stderr: r.status === 0 ? 'scarloop: the harness is not running: run scarloop start\n' : '' };
    return { code: EXIT.RUN_NOT_VERIFIED, stdout: JSON.stringify(r.body, null, 1) + '\n', stderr: 'scarloop: the harness refused the driven run (' + r.status + '): ' + driveRefusal(r.body) + '\n' };
  };
  const usage = { code: EXIT.USAGE, stdout: '', stderr: 'usage: scarloop drive open "<task>" [--rlm driver|model] [--mode auto|read] [--desktop] | step <id> <turn> <json>|- | say <id> <turn> "<answer>" | next <id> | cancel <id>\n' };
  if (sub === 'open' && typeof rest[0] === 'string' && rest[0] !== '--desktop') {
    // --desktop is accepted as the LAST argument only, once.
    const desktop = rest.length > 1 && rest[rest.length - 1] === '--desktop';
    const f = flags(rest.slice(1, desktop ? -1 : undefined));
    if (!f || Object.keys(f).some((k) => !['rlm', 'mode'].includes(k)) || Object.values(f).includes('--desktop')) return usage;
    const r = await harnessRequest(socket, 'POST', '/v1/drive/open', { prompt: rest[0], cwd: deps.cwd, ...(f.rlm ? { rlm: f.rlm } : {}), ...(f.mode ? { mode: f.mode } : {}), ...(desktop ? { desktop: true } : {}) }, DRIVE_TIMEOUT_MS);
    return driveOpenResult(r);
  }
  if (sub === 'step' && rest.length === 3) {
    const raw = rest[2] === '-' ? await deps.readStdin(MAX_DRIVE_STEP_BYTES).catch(() => null) : rest[2];
    let calls;
    try { const v = JSON.parse(raw ?? ''); calls = Array.isArray(v) ? v : [v]; } catch { return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: the step is not JSON ({"name","args"} or a list of them)\n' }; }
    return call('/v1/drive/step', { driveId: rest[0], turn: Number(rest[1]), calls });
  }
  if (sub === 'say' && rest.length === 3) return call('/v1/drive/step', { driveId: rest[0], turn: Number(rest[1]), text: rest[2] });
  if (sub === 'next' && rest.length === 1) return call('/v1/drive/next', { driveId: rest[0] });
  if (sub === 'cancel' && rest.length === 1) return call('/v1/drive/cancel', { driveId: rest[0] });
  return usage;
}

/**
 * `scarloop code [folder]`: VS Code (code-server) for the folder, on this computer only, behind a one-time link. The link
 * is printed to the terminal of the person who asked for it and opened in their browser; it is never logged.
 */
async function codeCommand(folder, deps) {
  const bin = (deps.findCodeServer ?? findCodeServer)(deps.scarloopHome);
  if (!bin) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: Code is not installed yet: unpack code-server into ' + join(deps.scarloopHome, 'code', 'server') + '\n' };
  // The Scarloop extension and theme ship in this repository next to the CLI; an installed CLI without them starts plain VS Code.
  const repoRoot = new URL('../../../', import.meta.url).pathname;
  const hasExtensions = existsSync(join(repoRoot, 'packages', 'scarloop-vscode', 'package.json'));
  let ws;
  try {
    ws = await (deps.startCodeWorkspace ?? startCodeWorkspace)({ folder: folder ?? deps.cwd ?? '.', scarloopHome: deps.scarloopHome, bin, repoRoot: hasExtensions ? repoRoot : null });
  } catch (e) {
    return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop: Code did not start: ' + e.message + '\n' };
  }
  deps.onStop?.(() => { ws.stop(); });
  deps.print?.('Code is open for ' + ws.folder + '\n' + ws.url + '\n(only this computer can open it; Ctrl-C stops it)\n');
  try { await deps.openUrl?.(ws.url); } catch { /* the link is printed above */ }
  const code = await ws.done;
  await ws.stop();
  return { code: code === 0 || code === null ? EXIT.OK : code, stdout: 'Code stopped\n', stderr: '' };
}
