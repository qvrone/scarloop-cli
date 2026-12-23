// Fake formalizer bundle and ports for CLI unit and PTY tests (no real model, no network, no spawn).
// Wraps the real slice-1 reasoner exports from dist/steps.mjs and supplies contract-shaped fake implementations
// for slice 2's formalizer, confirm screen and trial store.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FAKE_FOLDER_CATALOGUE = Object.freeze({
  capabilityWords: Object.freeze(['shell_run', 'code.search']),
  tools: Object.freeze([]),
});

export function confirmCodeOf(p) {
  return createHash('sha256')
    .update(String(p.procedureHash ?? '') + ':' + String(p.card ?? ''))
    .digest('hex')
    .slice(0, 4);
}

export function checkCode(p, typed) {
  return typeof typed === 'string' && typed.trim().toLowerCase() === String(p.code).toLowerCase();
}

export function renderConfirmScreen(p) {
  const code = confirmCodeOf(p);
  const cardLines = String(p.card ?? '').trimEnd().split('\n');
  const exampleLines = (p.examples ?? []).map((e) => '  [' + e.kind + '] ' + e.request);
  const noteLines = (p.notes ?? []).map((n) => '  note: ' + n);
  const lines = [
    'draft procedure: ' + p.id + ' (class: ' + p.class + ')',
    ...cardLines,
    ...(exampleLines.length ? ['examples:', ...exampleLines] : []),
    ...noteLines,
    'to confirm this trial procedure, type code: ' + code,
  ];
  return { lines, code };
}

/** A minimal valid KindFile for a trial procedure so real StepsSession/deriveProcedure derives a real plan from it. */
export function makeFakeKindFile({ id = 'ship_release', cls = 'ship_release', covers = 'ship a release with tests and notes' } = {}) {
  const kind = id.startsWith('u_') ? id : 'u_' + id;
  const pfx = kind + '.';
  const fpx = kind + '_';
  const src = { id: 'P.person.fake', locator: 'span 1', quote: '', basis: 'person' };
  const s1 = pfx + 'bump';
  const s2 = pfx + 'notes';
  const c1 = pfx + 'c.bump';
  const c2 = pfx + 'c.notes';
  const f1 = fpx + 'bumped';
  const f2 = fpx + 'done';
  return {
    kind,
    kindRank: 20,
    scale: 'person',
    covers,
    check_def: {
      [c1]: { behaviour: 'a source file changed for the version bump', evidence_kind: 'datalog', goal: 'changed(F)' },
      [c2]: { behaviour: 'a source file changed for the release notes', evidence_kind: 'datalog', goal: 'changed(F)' },
    },
    facts: [
      { id: pfx + 'fk.1', rel: 'fact_key', args: [f1], src },
      { id: pfx + 'fk.2', rel: 'fact_key', args: [f2], src },
      { id: pfx + 'po.1', rel: 'phase_of', args: [s1, kind, 1], src },
      { id: pfx + 'po.2', rel: 'phase_of', args: [s2, kind, 2], src },
      { id: pfx + 'mk.1', rel: 'makes', args: [s1, f1], src },
      { id: pfx + 'nd.2', rel: 'needs', args: [s2, f1], src },
      { id: pfx + 'mk.2', rel: 'makes', args: [s2, f2], src },
      { id: pfx + 'ch.1', rel: 'check', args: [s1, c1], src },
      { id: pfx + 'ch.2', rel: 'check', args: [s2, c2], src },
      { id: pfx + 'sv.1', rel: 'serves', args: [kind, cls], src },
      { id: pfx + 'gl.1', rel: 'goal_of', args: [kind, f2], src },
      { id: pfx + 'bl.1', rel: 'blames', args: [c1, s1], src },
      { id: pfx + 'bl.2', rel: 'blames', args: [c2, s2], src },
      { id: pfx + 'rc.1', rel: 'retry_cap', args: [s1, 2], src },
      { id: pfx + 'rc.2', rel: 'retry_cap', args: [s2, 2], src },
    ],
    texts: {
      says: { [s1]: 'update the version number', [s2]: 'write the release notes' },
      ask_text: {},
    },
  };
}

export function makeFakePending({
  id = 'ship_release',
  cls = 'ship_release',
  words = 'when I ship a release: bump version, write notes',
  sourceKind = 'person_words',
  formalizer = 'acp:claude',
  reviewer = 'local-qwen',
  singleFamily = false,
  notes = ['checked by two readers: 1 of 1 links match'],
  card = null,
} = {}) {
  const sourceSha = createHash('sha256').update(words).digest('hex');
  const procedureHash = createHash('sha256').update(id + ':' + cls + ':' + sourceSha).digest('hex');
  const cardText = card ?? [
    'job: Ship release 2.4    class: ' + cls,
    'PLAN READY   [pass 0: p0.r8.go; pass 1: p1.r1.ready]',
    'order, forced = a proof exists (`why <step>`):',
    '  1 u_' + id + '.bump    update the version number',
    '  2 u_' + id + '.notes   write the release notes',
  ].join('\n');
  const base = {
    v: 1,
    id,
    class: cls,
    sourceKind,
    source: words,
    sourceSha,
    f: { v: 1, class: cls, covers: 'ship a release', goals: ['done'], steps: [], external: [], ask_text: {}, ignored: [], unsure: [] },
    examples: [
      { request: 'Ship release 2.4 for the API service', kind: 'positive' },
      { request: 'Fix the failing parser test', kind: 'negative' },
    ],
    procedureHash,
    verifierHash: 'fake-verifier-sha',
    formalizer,
    reviewer,
    singleFamily,
    notes,
    card: cardText,
  };
  const screen = renderConfirmScreen(base);
  const pending = { ...base, code: screen.code };
  return { pending, screen };
}

/**
 * Create a fake `dist/steps.mjs` bundle that keeps the real slice-1 reasoner and mocks slice-2 formalizer/trial APIs.
 */
export async function makeFakeBundle({
  mode = 'ready',
  id = 'ship_release',
  cls = 'ship_release',
  refuseReasons = [{ rule: 'bt.dep_missing', stage: 'S8', text: 'the tag step is missing a dependency on tests passing' }],
  unavailableWhy = 'local model is unreachable',
  onDraft = null,
  baseBundle = null,
} = {}) {
  const real = baseBundle ?? await import('../dist/steps.mjs');
  const calls = { draft: [], writePending: [], confirmTrial: [], loadTrialKinds: [], removeTrial: [] };

  const writePending = (root, p) => {
    calls.writePending.push({ root, id: p.id });
    const dir = join(root, 'pending');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, p.id + '.json'), JSON.stringify(p, null, 2) + '\n', { mode: 0o600 });
  };

  const readPending = (root, pid) => {
    const file = join(root, 'pending', pid + '.json');
    if (!existsSync(file)) return null;
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  };

  const confirmTrial = (root, pid, typedCode, nowIso) => {
    calls.confirmTrial.push({ root, id: pid, typedCode, nowIso });
    const p = readPending(root, pid);
    if (!p) return { ok: false, rule: 'trial.no_pending', text: 'no pending draft "' + pid + '" was found' };
    if (!typedCode || !String(typedCode).trim()) {
      return { ok: false, rule: 'person.declined', text: 'you declined the draft' };
    }
    if (!checkCode(p, typedCode)) {
      return { ok: false, rule: 'trial.code_mismatch', text: 'the confirmation code did not match; nothing was kept' };
    }
    const userDir = join(root, 'user');
    mkdirSync(userDir, { recursive: true, mode: 0o700 });
    const file = join(userDir, pid + '.json');
    if (existsSync(file)) {
      const existing = JSON.parse(readFileSync(file, 'utf8'));
      if (!existing.revoked) {
        return { ok: false, rule: 'trial.exists', text: 'a trial procedure named "' + pid + '" already exists' };
      }
    }
    const rec = {
      v: 1,
      tier: 'trial',
      id: p.id,
      version: 1,
      class: p.class,
      sourceKind: p.sourceKind,
      source: p.source,
      sourceSha: p.sourceSha,
      f: p.f,
      procedureHash: p.procedureHash,
      verifierHash: p.verifierHash,
      formalizer: p.formalizer,
      reviewer: p.reviewer,
      singleFamily: p.singleFamily,
      defaultEligible: false,
      createdAt: nowIso,
      revoked: false,
      mac: 'fake-mac-' + p.procedureHash.slice(0, 12),
    };
    writeFileSync(file, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    return { ok: true, file, version: 1 };
  };

  const loadTrialKinds = async (root, _shipped, _catalogue) => {
    calls.loadTrialKinds.push({ root });
    const userDir = join(root, 'user');
    const kinds = [];
    const loaded = [];
    const refused = [];
    if (!existsSync(userDir)) return { kinds, loaded, refused };
    for (const name of readdirSync(userDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const tid = name.slice(0, -5);
      let rec;
      try { rec = JSON.parse(readFileSync(join(userDir, name), 'utf8')); } catch {
        refused.push({ id: tid, rule: 'trial.tampered', text: 'the trial file is not valid JSON' });
        continue;
      }
      if (rec.revoked) {
        refused.push({ id: tid, rule: 'trial.revoked', text: 'this trial procedure was removed' });
        continue;
      }
      if (rec.tampered || !rec.mac) {
        refused.push({ id: tid, rule: 'trial.tampered', text: 'the trial file signature did not match' });
        continue;
      }
      const kf = makeFakeKindFile({ id: rec.id, cls: rec.class });
      kinds.push(kf);
      loaded.push({ id: rec.id, class: rec.class, version: rec.version ?? 1 });
    }
    return { kinds, loaded, refused };
  };

  const withTrialKinds = (k, kinds) => ({
    ...k,
    proc: {
      ...k.proc,
      kinds: [...k.proc.kinds, ...(kinds ?? [])],
    },
  });

  const listTrial = (root) => {
    const userDir = join(root, 'user');
    if (!existsSync(userDir)) return [];
    const out = [];
    for (const name of readdirSync(userDir).sort()) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(readFileSync(join(userDir, name), 'utf8'));
        out.push({ id: rec.id, class: rec.class, version: rec.version ?? 1, revoked: Boolean(rec.revoked), at: rec.createdAt ?? '' });
      } catch { /* skip */ }
    }
    return out;
  };

  const removeTrial = (root, pid, nowIso) => {
    calls.removeTrial.push({ root, id: pid, nowIso });
    const file = join(root, 'user', pid + '.json');
    if (!existsSync(file)) return { ok: false, text: 'no trial procedure "' + pid + '" was found' };
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    if (rec.revoked) return { ok: false, text: 'trial procedure "' + pid + '" was already removed' };
    rec.revoked = true;
    rec.revokedAt = nowIso;
    writeFileSync(file, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    return { ok: true, text: 'removed trial procedure ' + pid };
  };

  const draftProcedure = async (args, ports, env) => {
    calls.draft.push({ args, ports, env });
    if (onDraft) return onDraft(args, ports, env);
    const stats = { fTurns: 1, r1Turns: ports?.reviewer ? 1 : 0, r2Turns: ports?.reviewer ? 1 : 0, typerTurns: 2, repairs: 0, stagesRun: ['S0', 'S1', 'S9'], ms: 5 };
    if (mode === 'refused') return { status: 'refused', reasons: refuseReasons, stats };
    if (mode === 'unavailable') return { status: 'unavailable', why: unavailableWhy, stats };
    const { pending, screen } = makeFakePending({
      id: args.id ?? id,
      cls,
      words: args.words,
      sourceKind: args.sourceKind ?? 'person_words',
      formalizer: ports?.f?.provider ?? 'acp:claude',
      reviewer: ports?.reviewer?.provider ?? null,
      singleFamily: ports?.reviewer === null,
    });
    return { status: 'ready', pending, screen, stats };
  };

  return {
    ...real,
    FOLDER_CATALOGUE: FAKE_FOLDER_CATALOGUE,
    draftProcedure,
    writePending,
    readPending,
    confirmTrial,
    loadTrialKinds,
    withTrialKinds,
    listTrial,
    removeTrial,
    checkCode,
    confirmCodeOf,
    renderConfirmScreen,
    calls,
  };
}

export function makeFakePorts({ reviewerProvider = 'local-qwen', singleFamily = false, startedQwen = false, onStopQwen = null } = {}) {
  let stopped = 0;
  return {
    f: { provider: 'acp:claude', call: async () => '{}' },
    reviewer: singleFamily ? null : { provider: reviewerProvider, call: async () => '{}' },
    typer: { provider: 'acp:claude', call: async () => '{}' },
    note: singleFamily ? 'single-family mode' : 'reviewer: ' + reviewerProvider,
    startedQwen,
    stopQwen: async () => { stopped += 1; await onStopQwen?.(); },
    get stopped() { return stopped; },
  };
}

/**
 * Fake `deps.runCli` modeling real `scarloop acp run antigravity --auto --folder <f> "<prompt>"`:
 * streamed agent reply text (pretty-printed JSON) and any step/progress lines go to stderr;
 * stdout holds only the end-of-run summary lines.
 */
export function makeFakeAntigravityRunner(reply = { v: 1, examples: [] }, { progressLines = [], allowed = 0, refused = 0, code = 0, onCall = null } = {}) {
  return async (argv) => {
    onCall?.(argv);
    const body = typeof reply === 'function' ? reply(argv) : reply;
    const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    const parts = [...progressLines, ...(text !== '' ? [text] : [])];
    const stderr = parts.length ? parts.join('\n') + '\n' : '';
    const stdout = code === 0
      ? `finished (antigravity, mode auto; ${allowed} allowed, ${refused} refused)\nfiles changed: none\n`
      : '';
    return { code, stdout, stderr };
  };
}
