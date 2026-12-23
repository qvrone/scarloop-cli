// Local run audit: signed, hash-chained JSON lines (SDK-1c, bar R3/R4/W1-W5). A denied run writes one DENIED
// line. An allowed run is write-ahead: a PENDING intent line is made durable before the tool runs, and its
// outcome line follows directly.
import { createHash, sign, verify } from 'node:crypto';
import {
  closeSync, existsSync, fstatSync, fsyncSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const GENESIS = '0'.repeat(64);
export const MAX_AUDIT_BYTES = 10 * 1024 * 1024;
const FIELDS = ['v', 'runId', 'deviceId', 'workspaceId', 'tool', 'ruleId', 'ruleVersion', 'decision', 'reason', 'state', 'actionDigest', 'readbackDigest', 'at', 'prev'];

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

// READ: an allowed call with no effect, so it has no intent. The one digest rule of a front.door line: actionDigest =
// sha256(canonical(front)), front = exactly these five keys. The reason code is rebuilt from the same facts, so the
// visible reason cannot say something the digest does not.
export const FRONT_DOOR_KEYS = Object.freeze(['verdict', 'facets', 'blocked', 'unavailable', 'nearestIds']);
const isIds = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string');
export function frontDoorLineError(r) {
  const f = r.front;
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return 'front.door line without its front facts';
  const keys = Object.keys(f).sort();
  if (keys.join() !== [...FRONT_DOOR_KEYS].sort().join()) return 'front.door line with the wrong front facts';
  if (f.verdict !== 'cannot' && f.verdict !== 'unavailable') return 'front.door line with an unknown verdict';
  if (!['facets', 'blocked', 'unavailable', 'nearestIds'].every((k) => isIds(f[k]))) return 'front.door line with front facts that are not id lists';
  if (r.actionDigest !== createHash('sha256').update(canonical(f)).digest('hex')) return 'front.door digest is not the digest of its front facts';
  // The reason (settle in front-door.mjs) is 'cannot <blocked>' or 'unavailable:<why> <unavailable ids>', cut at the
  // 300 the harness keeps. A refusal ends ` [rule <id> t<n>:<sha8> p:<sha8>]`; its words are cut at 250 (+44).
  const note = /\s\[rule [A-Za-z-]+ t\d+:[0-9a-f]{8} p:[0-9a-f]{8}\]$/.exec(String(r.reason));
  const reason = note ? String(r.reason).slice(0, note.index) : String(r.reason);
  const limit = note ? 250 : 300;
  const cut = (x) => x.slice(0, limit);
  const agrees = f.verdict === 'cannot'
    ? reason === cut('cannot ' + f.blocked.join(','))
    : reason.startsWith('unavailable:')
      && (reason.length >= limit || reason.endsWith(' ' + f.unavailable.join(',')));
  if (!agrees) return 'front.door reason disagrees with its front facts';
  return null;
}

export const STATES = Object.freeze(['DENIED', 'PENDING', 'VERIFIED', 'UNCERTAIN', 'FAILED', 'READ']);
const PAIRED = ['runId', 'tool', 'ruleId', 'ruleVersion', 'decision', 'actionDigest'];

// Appends one line and forces it to disk before returning. Any failed step throws; the caller must treat that
// as "not recorded".
export async function appendDurable(fsp, file, line) {
  const fh = await fsp.open(file, 'a', 0o600);
  try {
    await fh.appendFile(line + '\n');
    await fh.datasync();
  } finally {
    await fh.close();
  }
}

export const lineDigest = (line) => createHash('sha256').update(line).digest('hex');
// `sandbox` is the sandbox verdict of a shell.run line. It joins the signed message only when present, so every line
// written before still verifies with the same bytes.
export const SANDBOX_ROUTE_RULE = 'RS5-SANDBOX-ROUTE-1';
// `front` is the front door's verdict facts on a front.door line. It joins the signed message only when present, for
// the same reason; the verifier below then requires it on every front.door line. `by` ("<provider>/<model>") is the
// model that answered the run; same rule.
const present = (v) => v !== undefined && v !== null;
// `landed` (P6): on an UNCERTAIN write, the digest its read-back found, not the one written.
const signedFields = (record) => [...FIELDS, ...(present(record.sandbox) ? ['sandbox'] : []),
  ...(present(record.front) ? ['front'] : []), ...(present(record.by) ? ['by'] : []),
  ...(present(record.landed) ? ['landed'] : []), ...(present(record.hd) ? ['hd'] : []),
  // `asked` joins the signed message only when present, so older lines verify with the same bytes.
  ...(present(record.asked) ? ['asked'] : []),
  // `cmd` (the builder-run mark) joins the signed message only when present, for the same reason.
  ...(present(record.cmd) ? ['cmd'] : []),
  // -addendum-1 A1b step 0: `act`, the facts and the rule that derived an action, joins only when present.
  ...(present(record.act) ? ['act'] : [])];
export const BY_RE = /^[A-Za-z0-9._:@/-]{1,160}$/;
// The ask a call answered: {id: a UUID, via: how the person asked}.
export const ASK_VIAS = Object.freeze(['acp-server', 'interactive', 'sdk']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** null when `a` is a well-formed `asked` ({id: a UUID, via: one of ASK_VIAS}, no other key), else why not. */
export function askedError(a) {
  if (a === null || typeof a !== 'object' || Array.isArray(a) || Object.getPrototypeOf(a) !== Object.prototype) return 'asked is not an object';
  const keys = Object.keys(a).sort();
  if (keys.length !== 2 || keys[0] !== 'id' || keys[1] !== 'via') return 'asked must have exactly id and via';
  if (typeof a.id !== 'string' || !UUID_RE.test(a.id)) return 'asked id is not a UUID';
  if (!ASK_VIAS.includes(a.via)) return 'asked via is unknown';
  return null;
}
/** §15.7: the rule a builder-run mark names. */
export const BUILDER_CMD_RULE = 'local.acp-builder-command@2';
/**
 * How the runner decides a file changed between its two snapshots. Review round 1 (S4) named `(len, mtime_ns, ino)`:
 * a same-length write that sets the modification time back (`os.utime(ns=...)`) changes none of the three, so
 * `filesChanged` could miss it. adds the status-change time (`ctime`), which no call can set: the stamp is now `(len,
 * mtime_ns, ctime_ns, ino)`. Every outcome says which stamp its count rests on; a chain written before S7a carries
 * the old one and still verifies (it says what its count rested on).
 */
export const CHANGE_STAMP = 'len+mtime+ctime+ino';
export const LEGACY_CHANGE_STAMPS = Object.freeze(['len+mtime+ino']);
/**
 * / S4: the kinds of `cmd`. `run` is the run's mark (acp.builder_run); `start` opens one command (acp.builder_start,
 * READ); `intent` and `outcome` are the two lines of its pair (shell.run PENDING, then VERIFIED/UNCERTAIN/FAILED);
 * `refused` is one DENIED line; `look` is the one READ line of a search or listing; `end` closes the run with its
 * counts (acp.builder_end, READ).
 */
export const CMD_KINDS = Object.freeze(['run', 'start', 'intent', 'outcome', 'refused', 'look', 'end']);
const CMD_BASE = ['builder', 'kind', 'rk', 'rule', 'v'];
const CMD_FACT_KEYS = [...CMD_BASE, 'cmdDigest', 'cwd', 'row'];
const CMD_OUTCOME_KEYS = [...CMD_FACT_KEYS, 'exit', 'filesChanged', 'filesTruncated', 'memEnforced', 'ms', 'outBytes', 'outTruncated', 'shownDigest', 'signal', 'stamp', 'timedOut'];
const CMD_END_KEYS = [...CMD_BASE, 'looks', 'ms', 'ran', 'refused'];
const CMD_KEYS = { run: CMD_BASE, start: CMD_FACT_KEYS, intent: CMD_FACT_KEYS, refused: CMD_FACT_KEYS, look: CMD_FACT_KEYS, outcome: CMD_OUTCOME_KEYS, end: CMD_END_KEYS };
/**
 * The end a harness writes at its next start for a builder run a kill or a crash cut off: the same end line with one
 * more key, `interrupted: true` (never false). Its action digest names the run key AND that it was interrupted, so an
 * interrupted end cannot be copied from another run, nor an ordinary end dressed as one.
 */
export const builderEndDigest = (rk, interrupted = false) => createHash('sha256').update(canonical(interrupted ? { kind: 'builder_end', rk, interrupted: true } : { kind: 'builder_end', rk })).digest('hex');
const isCount = (n) => Number.isInteger(n) && n >= 0;
/** null when `c` is a well-formed `cmd` of one of CMD_KINDS (exactly that kind's keys, each of its own shape), else why not. */
export function cmdError(c) {
  if (c === null || typeof c !== 'object' || Array.isArray(c) || Object.getPrototypeOf(c) !== Object.prototype) return 'cmd is not an object';
  const kind = c.kind;
  if (!CMD_KINDS.includes(kind)) return 'cmd kind is not one of ' + CMD_KINDS.join(', ');
  const keys = kind === 'end' && 'interrupted' in c ? [...CMD_END_KEYS, 'interrupted'] : CMD_KEYS[kind];
  if (kind === 'end' && 'interrupted' in c && c.interrupted !== true) return 'cmd end interrupted is only ever true';
  if (Object.keys(c).sort().join() !== [...keys].sort().join()) {
    return kind === 'run' ? 'cmd must have exactly v, rk, kind, builder and rule' : 'cmd of kind ' + kind + ' must have exactly ' + [...keys].sort().join(', ');
  }
  if (c.v !== 1) return 'cmd v is not 1';
  if (typeof c.rk !== 'string' || !UUID_RE.test(c.rk)) return 'cmd rk is not a UUID';
  if (c.builder !== true) return 'cmd builder is not true';
  if (c.rule !== BUILDER_CMD_RULE) return 'cmd rule is not ' + BUILDER_CMD_RULE;
  if (kind === 'run') return null;
  if (kind === 'end') return isCount(c.ran) && isCount(c.refused) && isCount(c.looks) && isCount(c.ms) ? null : 'cmd end counts are not whole numbers';
  if (typeof c.row !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(c.row)) return 'cmd row is not a row id';
  // The folder the command ran in, relative to the run's folder: never a path of this computer.
  if (typeof c.cwd !== 'string' || c.cwd === '' || c.cwd.length > 200 || c.cwd.startsWith('/') || c.cwd.split('/').includes('..')) return 'cmd cwd is not a run-relative folder';
  if (typeof c.cmdDigest !== 'string' || !DIGEST_RE.test(c.cmdDigest)) return 'cmd cmdDigest is not a digest';
  if (kind !== 'outcome') return null;
  if (c.exit !== null && !Number.isInteger(c.exit)) return 'cmd exit is not a number';
  if (c.signal !== null && typeof c.signal !== 'string') return 'cmd signal is not text';
  if (typeof c.timedOut !== 'boolean' || typeof c.outTruncated !== 'boolean' || typeof c.memEnforced !== 'boolean' || typeof c.filesTruncated !== 'boolean') return 'cmd flags are not booleans';
  if (c.stamp !== CHANGE_STAMP && !LEGACY_CHANGE_STAMPS.includes(c.stamp)) return 'cmd stamp is not ' + CHANGE_STAMP;
  if (!isCount(c.ms) || !isCount(c.outBytes) || !isCount(c.filesChanged)) return 'cmd counts are not whole numbers';
  if (c.shownDigest !== null && (typeof c.shownDigest !== 'string' || !DIGEST_RE.test(c.shownDigest))) return 'cmd shownDigest is not a digest';
  return null;
}
/**
 * The action digest of a start, intent, outcome, refusal or look line is the digest of the command's identity facts,
 * so a line cannot say one thing in `cmd` and be signed as another.
 */
export const cmdActionDigest = (cmd) => createHash('sha256').update(canonical({ v: 1, rk: cmd.rk, rule: cmd.rule, row: cmd.row, cwd: cmd.cwd, cmdDigest: cmd.cmdDigest })).digest('hex');
/** The kind a builder line of this tool and state must carry (a line of another kind on it is refused). */
function cmdKindFor(r) {
  if (r.tool === 'acp.builder_run') return r.state === 'READ' && r.decision === 'allow' ? 'run' : null;
  if (r.tool === 'acp.builder_start') return r.state === 'READ' && r.decision === 'allow' ? 'start' : null;
  if (r.tool === 'acp.builder_end') return r.state === 'READ' && r.decision === 'allow' ? 'end' : null;
  if (r.tool === 'shell.run') {
    if (r.decision === 'deny') return r.state === 'DENIED' ? 'refused' : null;
    if (r.state === 'PENDING') return 'intent';
    if (r.state === 'READ') return 'look';
    return ['VERIFIED', 'UNCERTAIN', 'FAILED'].includes(r.state) ? 'outcome' : null;
  }
  return null;
}
/** null when a line carrying a well-formed `cmd` is the right kind for its tool and state, digest and sandbox; else why not. */
function cmdLineError(r) {
  const kind = cmdKindFor(r);
  if (kind === null || r.cmd.kind !== kind) return 'cmd of kind ' + r.cmd.kind + ' does not belong on a ' + r.tool + ' ' + r.state + ' line';
  if (kind === 'run' || kind === 'end') return null;
  if (r.ruleId + '@' + r.ruleVersion !== r.cmd.rule) return 'cmd rule is not the line\'s own rule';
  if (r.actionDigest !== cmdActionDigest(r.cmd)) return 'cmd digest: the action digest is not the digest of the cmd facts';
  if (r.tool === 'shell.run' && r.decision === 'allow' && (r.sandbox?.network !== false)) return 'builder command sandbox granted the network';
  return null;
}
// -addendum-1 A1b step 0: the `act` field of a signed line, as libs/agent-runtime controller/act-record.ts builds it.
export const ACT_FIELD_MAX_FACTS = 16;
const ACT_FACT_NAME = /^[a-z_]{1,40}$/;
const ACT_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/**
 * The act rules a signed line may name: version -> the sha-256 of that version's approved text (runtime/act-rule-core.ts
 * ACT_RULE_VERSION / ACT_RULE_SHA256). A line naming a version that was never pinned, or a pinned version with another sha,
 * is refused, so a line always proves which approved rule let the press go. A new rule version adds its row here in the
 * same change that bumps the rule (test: the map agrees with dist/act-rule.mjs).
 */
export const PINNED_ACT_RULES = Object.freeze({ 3: '43861f9ad7f2b310819a64a5ad35e7f108d702fbd1bac3620a6d55bb2d52d609' });
/** null when `a` is {ruleId:'act_rule', ruleVersion and ruleSha256 a pinned pair, facts, proof} with at most 16 facts, each [name] or [name, arg]; else why not. */
export function actError(a) {
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return 'act is not an object';
  if (Object.keys(a).sort().join() !== 'facts,proof,ruleId,ruleSha256,ruleVersion') return 'act must have exactly ruleId, ruleVersion, ruleSha256, facts and proof';
  // The version is the loaded rule's (act_rule@3 today, @4 after B0), never a frozen literal; but only a pinned (version, sha) pair.
  if (a.ruleId !== 'act_rule' || !Number.isInteger(a.ruleVersion) || a.ruleVersion < 1) return 'act names another rule than act_rule at a whole version';
  if (typeof a.ruleSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.ruleSha256)) return 'act rule sha is not a sha-256';
  if (!Object.hasOwn(PINNED_ACT_RULES, String(a.ruleVersion)) || PINNED_ACT_RULES[a.ruleVersion] !== a.ruleSha256) return 'act names a rule version and sha that are not a pinned pair';
  if (!Array.isArray(a.facts)) return 'act facts is not a list';
  if (a.facts.length > ACT_FIELD_MAX_FACTS) return 'act carries more than ' + ACT_FIELD_MAX_FACTS + ' facts';
  for (const f of a.facts) {
    if (!Array.isArray(f) || f.length < 1 || f.length > 2) return 'an act fact is not [name] or [name, arg]';
    if (typeof f[0] !== 'string' || !ACT_FACT_NAME.test(f[0])) return 'an act fact name is not a plain word';
    if (f.length === 2 && (typeof f[1] !== 'string' || f[1].length > 128 || ACT_CONTROL.test(f[1]))) return 'an act fact argument is not short plain text';
  }
  let text;
  try { text = canonical(a.proof ?? null); } catch { return 'act proof is not plain data'; }
  if (typeof text !== 'string' || text.length > 8 * 1024) return 'act proof is over 8 KB';
  return null;
}
export const auditMessage =(record) => 'qvrone.local-run-audit.v1|' + canonical(Object.fromEntries(signedFields(record).map((k) => [k, record[k] ?? null])));

// Returns {record, line}. `prev` is the digest of the previous line text.
export function sealRecord(fields, prevLine, privateKey) {
  const record = { ...Object.fromEntries(FIELDS.map((k) => [k, fields[k] ?? null])), v: 1, prev: prevLine === null ? GENESIS : lineDigest(prevLine) };
  if (fields.sandbox !== undefined && fields.sandbox !== null) record.sandbox = fields.sandbox;
  if (fields.front !== undefined && fields.front !== null) record.front = fields.front;
  if (present(fields.by)) record.by = fields.by;
  if (present(fields.landed)) record.landed = fields.landed;
  if (present(fields.asked)) record.asked = fields.asked;
  if (present(fields.cmd)) record.cmd = fields.cmd;
  if (present(fields.act)) record.act = fields.act; // -addendum-1 A1b step 0: before this line an `act` was dropped without a word
  if (present(fields.hd)) record.hd = fields.hd;
  record.sig = sign(null, Buffer.from(auditMessage(record)), privateKey).toString('base64url');
  return { record, line: JSON.stringify(record) };
}

// One line at a time, carrying the chain state (the previous line's digest, an open intent) from line to line and,
// through `start`, from one audit file to the next (rotation, below). verifyAudit, the file chain check and the
// harness's live check all use it, so every property is checked by this one function: every line must be signed by
// the device key, chain to the one before, and name its rule; a PENDING intent must be followed directly by its
// outcome. push(line) returns null, or the error (and keeps returning it).
export function createVerifier(publicKey, start = {}) {
  let prev = start.prev ?? GENESIS;
  let intent = start.intent ?? null;
  let writes = start.writes ?? 0;
  let verified = start.verified ?? 0;
  const askedRuns = new Map(start.askedRuns ?? []); // N3: asked id -> the run that used it
  const builderOpen = new Map(start.builderOpen ?? []); // Run key -> the cmd of its start line that has no intent yet
  let count = 0;
  let error = null;
  const check = (line) => {
    let r;
    try { r = JSON.parse(line); } catch { return 'not JSON'; }
    if (r === null || typeof r !== 'object') return 'not JSON';
    if (r.prev !== prev) return 'chain broken';
    if (typeof r.ruleId !== 'string' || !Number.isInteger(r.ruleVersion)) return 'no rule';
    let good = false;
    try { good = verify(null, Buffer.from(auditMessage(r)), publicKey, Buffer.from(String(r.sig), 'base64url')); } catch { good = false; }
    if (!good) return 'bad signature';
    if (!STATES.includes(r.state)) return 'unknown state';
    if (present(r.by) && !BY_RE.test(String(r.by))) return 'bad answered-by field';
    // `hd`: "a head record exists from this line on", on the first line after the head was made.
    if (present(r.hd) && !Number.isInteger(r.hd.n)) return 'bad head marker';
    if (present(r.landed) && (r.state !== 'UNCERTAIN' || !DIGEST_RE.test(String(r.landed)))) {
      return 'bad landed digest';
    }
    // `asked`, when present, is exactly {id, via}.
    if (present(r.asked) && askedError(r.asked) !== null) return 'bad asked field';
    // `cmd`, when present, is exactly the builder-run mark.
    if (present(r.cmd) && cmdError(r.cmd) !== null) return 'bad cmd field';
    // -addendum-1 A1b step 0: `act`, when present, is exactly the act record (at most 16 facts).
    if (present(r.act) && actError(r.act) !== null) return 'bad act field';
    // A start and an end line exist only with their cmd; any cmd sits on the kind of line it names, with its digest.
    if (!present(r.cmd) && (r.tool === 'acp.builder_start' || r.tool === 'acp.builder_end')) return 'bad cmd field: a ' + r.tool + ' line without its cmd';
    if (present(r.cmd)) { const bad = cmdLineError(r); if (bad !== null) return bad; }
    // N3: one ask opens one call: an asked id on a line of another run is refused.
    if (present(r.asked) && askedRuns.has(r.asked.id) && askedRuns.get(r.asked.id) !== r.runId) return 'asked id ' + r.asked.id + ' was already used by run ' + askedRuns.get(r.asked.id);
    if (r.tool === 'front.door') { const bad = frontDoorLineError(r); if (bad !== null) return bad; }
    if ((r.decision === 'deny') !== (r.state === 'DENIED')) return 'decision and state disagree';
    // A shell.run that was admitted must name the sandbox route on its intent and on its outcome.
    if (r.tool === 'shell.run' && r.decision === 'allow' && r.sandbox?.rule !== SANDBOX_ROUTE_RULE) return 'shell.run line without a sandbox verdict';
    // A start opens the pair of its run key; the pair's intent must find that start (one open start per run key), and
    // closes it, so a pair of another run key, or a second pair for one start, is refused here.
    if (present(r.cmd) && r.cmd.kind === 'start') {
      if (builderOpen.has(r.cmd.rk)) return 'start of run key ' + r.cmd.rk + ' while its earlier start has no pair';
      builderOpen.set(r.cmd.rk, r.cmd);
    }
    if (present(r.cmd) && r.cmd.kind === 'intent') {
      const open = builderOpen.get(r.cmd.rk);
      if (!open || open.row !== r.cmd.row || open.cwd !== r.cmd.cwd || open.cmdDigest !== r.cmd.cmdDigest) return 'intent of run ' + r.runId + ' has no start line of its run key';
      builderOpen.delete(r.cmd.rk);
    }
    if (intent !== null) {
      if (r.state === 'PENDING' || r.state === 'DENIED' || PAIRED.some((k) => r[k] !== intent[k])) return 'intent of run ' + intent.runId + ' has no outcome';
      // An outcome carries its intent's cmd (both or neither) and agrees with it on the run key, rule, row, cwd and
      // command digest, and on the sandbox the runner reported.
      if (present(intent.cmd) !== present(r.cmd)) return 'outcome of run ' + intent.runId + ' does not carry its intent\'s cmd';
      if (present(intent.cmd) && ['rk', 'rule', 'row', 'cwd', 'cmdDigest'].some((k) => intent.cmd[k] !== r.cmd[k])) return 'outcome of run ' + intent.runId + ' does not agree with its intent\'s cmd';
      if (present(intent.cmd) && canonical(intent.sandbox ?? null) !== canonical(r.sandbox ?? null)) return 'outcome of run ' + intent.runId + ' does not carry its intent\'s sandbox';
      // An outcome carries the same `asked` as its intent (both or neither).
      if (canonical(r.asked ?? null) !== canonical(intent.asked ?? null)) return 'outcome of run ' + intent.runId + ' does not carry its intent\'s asked';
      if (r.state === 'READ') return 'intent of run ' + intent.runId + ' closed by a read';
      // A write is done only with its read-back: VERIFIED carries the digest the tool read back.
      if (r.state === 'VERIFIED' && !/^[0-9a-f]{64}$/.test(String(r.readbackDigest))) return 'VERIFIED without a read-back';
      writes += 1;
      if (r.state === 'VERIFIED') verified += 1;
      intent = null;
    } else if (r.state === 'PENDING') {
      intent = r;
    } else if (r.state === 'READ') {
      if (r.decision !== 'allow' || r.readbackDigest !== null) return 'a read line must be allowed and carry no read-back';
    } else if (r.decision === 'allow') {
      return 'outcome without its intent';
    }
    if (present(r.asked)) askedRuns.set(r.asked.id, r.runId);
    prev = lineDigest(line);
    return null;
  };
  return {
    push(line) {
      if (error !== null) return error;
      const why = check(line);
      if (why !== null) {
        error = `line ${count + 1}: ${why}`;
        return error;
      }
      count += 1;
      return null;
    },
    error: () => error,
    state: () => ({ prev, intent, writes, verified, count, askedRuns, builderOpen }), // N3: askedRuns carries across files;: so do the open starts
  };
}

/**
 * Does every builder run's record add up? Takes the audit's lines (parsed or as text, one run or many) and, per run
 * key, walks its command lines in order: each `acp.builder_start` must be followed by ITS intent and then its outcome
 * (same rule, row, cwd and command digest, under the same run key), then the next start. A start with no pair (a
 * crash, a kill, an audit failure between the run and the pair) is reported in `unmatchedStarts`. The run's one
 * `acp.builder_end` must equal what the lines say: `ran` = starts, `refused` = DENIED lines with cmd, `looks` = look
 * lines, `ms` = the sum of the outcomes' ms. A run with no end, or two, is incomplete: its folder holds changes that
 * are not all accounted for. Returns {ok, runs: [{rk, complete, ran, refused, looks, ms, unmatchedStarts, problems}],
 * problems}. Only the structure and the counts are checked here; the chain, the signatures and each line's own shape
 * are createVerifier's (run both: `verifyAudit` says the lines are the device's, this says they add up).
 */
export function builderCommandsMatch(input) {
  const raw = typeof input === 'string' ? input.split('\n') : Array.isArray(input) ? input : [];
  const recs = [];
  const bad = [];
  for (const x of raw) {
    if (x === '' || x === null || x === undefined) continue;
    let r = x;
    if (typeof x === 'string') { try { r = JSON.parse(x); } catch { bad.push('a line that is not JSON'); continue; } }
    if (r && typeof r === 'object' && r.cmd && typeof r.cmd === 'object' && typeof r.cmd.rk === 'string') recs.push(r);
  }
  const byRk = new Map();
  for (const r of recs) {
    if (!byRk.has(r.cmd.rk)) byRk.set(r.cmd.rk, { rk: r.cmd.rk, marks: 0, events: [], refused: 0, looks: 0, ends: [], ms: 0 });
    const run = byRk.get(r.cmd.rk);
    const k = r.cmd.kind;
    if (k === 'run') run.marks += 1;
    else if (k === 'start' || k === 'intent' || k === 'outcome') run.events.push(r);
    else if (k === 'refused') run.refused += 1;
    else if (k === 'look') run.looks += 1;
    else if (k === 'end') run.ends.push(r);
  }
  const same = (a, b) => ['rk', 'rule', 'row', 'cwd', 'cmdDigest'].every((f) => a.cmd[f] === b.cmd[f]);
  const runs = [];
  for (const run of byRk.values()) {
    const problems = [];
    const unmatchedStarts = [];
    let starts = 0;
    let open = null; // { start, intent }
    const dropOpen = () => { if (open) unmatchedStarts.push({ cmdDigest: open.start.cmd.cmdDigest, row: open.start.cmd.row, hasIntent: open.intent !== null }); open = null; };
    for (const e of run.events) {
      const k = e.cmd.kind;
      if (k === 'start') {
        starts += 1;
        if (open) problems.push('a start while the start before it has no pair');
        dropOpen();
        open = { start: e, intent: null };
      } else if (k === 'intent') {
        if (!open || open.intent) problems.push('an intent with no start of its own');
        else if (!same(open.start, e)) { problems.push('an intent that does not agree with its start'); }
        else open.intent = e;
      } else if (!open || !open.intent) problems.push('an outcome with no intent');
      else if (!same(open.intent, e)) { problems.push('an outcome that does not agree with its intent'); }
      else if (!Number.isInteger(e.cmd.ms) || e.cmd.ms < 0) { problems.push('an outcome with no ms (a missing or malformed time)'); open = null; run.badOutcome = true; }
      else { run.ms += e.cmd.ms; open = null; }
    }
    dropOpen();
    if (run.marks !== 1) problems.push(run.marks === 0 ? 'no acp.builder_run mark' : 'more than one acp.builder_run mark');
    if (run.ends.length > 1) problems.push('more than one acp.builder_end');
    const end = run.ends.length === 1 ? run.ends[0].cmd : null;
    // An interrupted end (written at the next harness start for a run a kill cut off) closes the run. It must be THIS
    // run's (its action digest names the run key and "interrupted"); its counts must still agree with the lines,
    // except `ms` (the elapsed time or 0: the killed command's time is unknown). A start with no pair is then
    // expected, not a problem.
    const interrupted = end !== null && end.interrupted === true;
    if (interrupted && run.ends[0].actionDigest !== builderEndDigest(run.rk, true)) problems.push('an interrupted acp.builder_end that is not signed for this run key');
    if (end) {
      const want = { ran: starts, refused: run.refused, looks: run.looks, ms: run.ms };
      if (interrupted) delete want.ms;
      for (const f of Object.keys(want)) if (end[f] !== want[f]) problems.push(`acp.builder_end says ${f} ${end[f]}, the lines say ${want[f]}`);
    }
    const complete = end !== null && (unmatchedStarts.length === 0 || interrupted) && run.badOutcome !== true && !problems.some((p) => p.startsWith('an interrupted'));
    if (end === null) problems.push('no acp.builder_end: the run is incomplete');
    if (unmatchedStarts.length && !interrupted) problems.push(`${unmatchedStarts.length} start(s) with no pair`);
    runs.push({ rk: run.rk, complete, interrupted, marks: run.marks, ended: run.ends.length > 0, ran: starts, refused: run.refused, looks: run.looks, ms: run.ms, unmatchedStarts, problems });
  }
  const problems = [...bad, ...runs.flatMap((r) => r.problems.map((p) => `run ${r.rk}: ${p}`))];
  return { ok: problems.length === 0, runs, problems };
}

// Returns {ok, count, error, open, writes, verified} for one audit text. `open` is the runId of a trailing intent (a
// run still in flight, or one a crash cut off before the next boot closed it).
export function verifyAudit(text, publicKey) {
  if (Buffer.byteLength(text) > MAX_AUDIT_BYTES) return { ok: false, count: 0, error: 'audit file over the read cap', open: null };
  const v = createVerifier(publicKey);
  for (const line of text.split('\n')) {
    if (line !== '' && v.push(line) !== null) break;
  }
  const s = v.state();
  return v.error() !== null
    ? { ok: false, count: s.count, error: v.error(), open: null, writes: s.writes, verified: s.verified }
    : { ok: true, count: s.count, error: null, open: s.intent?.runId ?? null, writes: s.writes, verified: s.verified };
}

// Rotation (r1 review M2). The live file (audit.jsonl) is closed as audit.<n>.jsonl once it passes ROTATE_AT_BYTES,
// and the next line chains to its last line (that line's digest is its `prev`), so the files are one chain read in
// order: the first starts at GENESIS, a missing, reordered or edited file breaks the chain. The harness rotates only
// between runs, never between an intent and its outcome.
export const ROTATE_AT_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

function archivesOf(file) {
  const dir = dirname(file);
  const base = basename(file, '.jsonl');
  const re = new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.(\\d+)\\.jsonl$');
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.map((n) => [n, re.exec(n)]).filter(([, m]) => m).map(([n, m]) => [Number(m[1]), join(dir, n)]).sort((a, b) => a[0] - b[0]);
}

/** The closed audit files of `file`, oldest first. */
export const archivedAuditFiles = (file) => archivesOf(file).map(([, p]) => p);

/** Every file of the chain, oldest first: the closed files, then the live one if it exists. */
export const auditChainFiles = (file) => [...archivedAuditFiles(file), ...(existsSync(file) ? [file] : [])];

/** Where the live file goes when it is closed: one past the newest closed file. */
export function nextArchivePath(file) {
  const all = archivesOf(file);
  const n = all.length ? all[all.length - 1][0] + 1 : 1;
  return join(dirname(file), basename(file, '.jsonl') + '.' + String(n).padStart(6, '0') + '.jsonl');
}

// Calls fn(line) for each non-empty line, reading 1 MB at a time, so no file is read whole. fn returning true stops.
export function forEachLine(file, fn) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const chunk = Buffer.concat([rest, buf.subarray(0, n)]);
      let from = 0;
      let nl;
      while ((nl = chunk.indexOf(0x0a, from)) !== -1) {
        const line = chunk.toString('utf8', from, nl);
        from = nl + 1;
        if (line !== '' && fn(line) === true) return;
      }
      rest = chunk.subarray(from);
      if (rest.length > MAX_LINE_BYTES) throw new Error('a line over ' + MAX_LINE_BYTES + ' bytes');
    }
    if (rest.length) fn(rest.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

/** The last non-empty line of a file (read from its end), or null. */
export function lastLineOf(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, MAX_LINE_BYTES + 2);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter((l) => l !== '');
    return lines.length ? lines[lines.length - 1] : null;
  } finally {
    closeSync(fd);
  }
}

// The signed head record. A chain proves what is there, not what is missing: delete the last line (or the last intent
// and outcome pair) and every line left still verifies. The head is a small signed file kept apart from the log
// (harnessPaths().auditHead), rewritten after every append: the digest of the last line and the number of lines in the
// whole chain. `audit verify` compares the log with it. A head that lags the log (a crash between the append and the
// head write) is fine, the log only grew; a log shorter than its head, or one without the head's line at the head's
// place, is truncated or rewritten.
const headMessage = (h) => 'qvrone.audit-head.v1|'
  + canonical({ count: h.count, lastDigest: h.lastDigest, deviceId: h.deviceId ?? null });
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** A signed head: {v, deviceId, count, lastDigest, sig}; lastDigest is GENESIS when empty. */
export function sealHead({ count, lastDigest, deviceId }, privateKey) {
  const head = { v: 1, deviceId: deviceId ?? null, count, lastDigest };
  const sig = sign(null, Buffer.from(headMessage(head)), privateKey).toString('base64url');
  return { ...head, sig };
}

/** {state:'absent'} | {state:'bad', why} | {state:'ok', head}. Never throws. */
export function readHead(file, publicKey) {
  if (!existsSync(file)) return { state: 'absent' };
  let head;
  try { head = JSON.parse(readFileSync(file, 'utf8')); } catch {
    return { state: 'bad', why: 'is not readable JSON' };
  }
  const shaped = head !== null && typeof head === 'object' && Number.isInteger(head.count)
    && head.count >= 0 && DIGEST_RE.test(String(head.lastDigest));
  if (!shaped) return { state: 'bad', why: 'is malformed' };
  let good = false;
  try {
    const sig = Buffer.from(String(head.sig), 'base64url');
    good = verify(null, Buffer.from(headMessage(head)), publicKey, sig);
  } catch { good = false; }
  if (!good) return { state: 'bad', why: 'has a bad signature (not written by this device key)' };
  return { state: 'ok', head };
}

/** Writes the head atomically: a temp file, forced to disk, renamed over the old head. Throws. */
export function writeHeadAtomic(file, head) {
  const tmp = file + '.tmp';
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, JSON.stringify(head) + '\n');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

// Verifies the whole chain of `file` (closed files in order, then the live one), streaming, with
// no size cap. onLine(line) sees each line that verified. Returns verifyAudit's shape plus
// `files`. With `headFile` the chain is also compared with its signed head: `head` is 'matches',
// 'absent' (an old log: a warning, not a pass), or the result is not ok.
export function verifyAuditFiles(file, publicKey, onLine = null, headFile = null) {
  const files = auditChainFiles(file);
  const headRead = headFile === null ? null : readHead(headFile, publicKey);
  const want = headRead?.state === 'ok' ? headRead.head : null;
  let carry = {};
  let count = 0;
  let seen = 0; // lines verified so far, across files
  let digestAtHead = want !== null && want.count === 0 ? GENESIS : null;
  let lastDigest = GENESIS;
  let marked = null; // the first line that says a head record exists from there on
  for (const f of files) {
    const v = createVerifier(publicKey, carry);
    try {
      forEachLine(f, (line) => {
        if (v.push(line) !== null) return true;
        seen += 1;
        lastDigest = lineDigest(line);
        if (want !== null && seen === want.count) digestAtHead = lastDigest;
        if (marked === null && line.includes('"hd":') && JSON.parse(line).hd) marked = seen;
        onLine?.(line);
        return false;
      });
    } catch (error) {
      const why = basename(f) + ': ' + (error.code ?? error.message);
      return {
        ok: false, count, error: why, open: null, writes: carry.writes ?? 0,
        verified: carry.verified ?? 0, files: files.length,
      };
    }
    const s = v.state();
    if (v.error() !== null) {
      return {
        ok: false, count: count + s.count, error: basename(f) + ' ' + v.error(), open: null,
        writes: s.writes, verified: s.verified, files: files.length,
      };
    }
    count += s.count;
    carry = { prev: s.prev, intent: s.intent, writes: s.writes, verified: s.verified, askedRuns: s.askedRuns, builderOpen: s.builderOpen };
  }
  const result = {
    ok: true, count, error: null, open: carry.intent?.runId ?? null,
    writes: carry.writes ?? 0, verified: carry.verified ?? 0, files: files.length,
  };
  if (headRead === null) return result;
  const fail = (error) => ({ ...result, ok: false, error, open: null });
  if (headRead.state === 'bad') {
    return fail('the head record ' + headRead.why + ': cannot compare the log with it');
  }
  if (headRead.state === 'absent' && marked !== null) {
    return fail('the head record is missing: line ' + marked + ' of the chain says one existed '
      + 'from there on, so deleting it is not a way back to "no head yet"');
  }
  if (headRead.state === 'absent') return { ...result, head: 'absent' };
  if (count < want.count) {
    return fail('audit truncated: the head record says ' + want.count + ' line(s), the log has '
      + count + ' (' + (want.count - count) + ' line(s) missing from its end)');
  }
  if (digestAtHead !== want.lastDigest) {
    return fail('audit rewritten: line ' + want.count + ' is not the line the head record signed');
  }
  return { ...result, head: 'matches', headLag: count - want.count, lastDigest };
}

// The harness's check of its live file (r1 review M2): every write's read-back used to re-read and re-verify the
// whole file, which cost a signature check per line on every write and failed outright past MAX_AUDIT_BYTES. Now only
// the lines added since the last check are verified (each by createVerifier, as before). The checked prefix is pinned
// by its length and SHA-256: if those bytes changed or shrank, the whole live file is verified again from its start.
// rows: the first non-PENDING line per (runId, tool), as the old full scan found it.
export function createLiveCheck(file, publicKey, fileStart = {}) {
  const MAX_ROWS = 20_000;
  let start = { prev: fileStart.prev ?? GENESIS, intent: fileStart.intent ?? null, askedRuns: fileStart.askedRuns, builderOpen: fileStart.builderOpen };
  let closedFailed = false; // a closed file failed while it was live: later writes stay unauthenticated, as before
  let v;
  let offset;
  let hash;
  let pinned;
  const rows = new Map();
  const reset = () => {
    v = createVerifier(publicKey, start);
    offset = 0;
    hash = createHash('sha256');
    pinned = hash.copy().digest('hex');
    rows.clear();
  };
  reset();
  const sync = () => {
    let buf;
    try { buf = existsSync(file) ? readFileSync(file) : Buffer.alloc(0); } catch { return false; }
    if (buf.length < offset || createHash('sha256').update(buf.subarray(0, offset)).digest('hex') !== pinned) reset();
    const end = buf.lastIndexOf(0x0a) + 1; // complete lines only; a line still being appended waits for the next check
    if (end <= offset) return true;
    const fresh = buf.subarray(offset, end);
    for (const line of fresh.toString('utf8').split('\n')) {
      if (line === '') continue;
      v.push(line);
      let r = null;
      try { r = JSON.parse(line); } catch { r = null; }
      if (r && typeof r === 'object' && r.state !== 'PENDING') {
        const key = r.runId + '\0' + r.tool;
        if (!rows.has(key)) {
          rows.set(key, line);
          if (rows.size > MAX_ROWS) rows.delete(rows.keys().next().value);
        }
      }
    }
    hash.update(fresh);
    offset = end;
    pinned = hash.copy().digest('hex');
    return true;
  };
  return {
    /** Verifies what was added; returns whether the whole checked chain is good. */
    check() {
      const read = sync();
      return read && !closedFailed && v.error() === null;
    },
    row: (runId, tool) => rows.get(runId + '\0' + tool) ?? null,
    /** Call after the live file was renamed away (rotation), with the line that ended it already checked. */
    rotated() {
      if (v.error() !== null) closedFailed = true;
      const s = v.state();
      start = { prev: s.prev, intent: s.intent, askedRuns: s.askedRuns, builderOpen: s.builderOpen };
      v = createVerifier(publicKey, start);
      offset = 0;
      hash = createHash('sha256');
      pinned = hash.copy().digest('hex');
    },
  };
}

/**
 * The builder runs the lines show as started and never ended: exactly one acp.builder_run mark and no
 * acp.builder_end. Returns [{rk, ran, refused, looks}], the counts an interrupted end must carry. One harness runs
 * per home, so at its start nothing else can still be running them.
 */
export function orphanedBuilderRuns(input) {
  return builderCommandsMatch(input).runs.filter((r) => r.marks === 1 && !r.ended).map((r) => ({ rk: r.rk, ran: r.ran, refused: r.refused, looks: r.looks }));
}
