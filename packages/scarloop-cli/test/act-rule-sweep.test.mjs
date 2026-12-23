// The act rule against a second evaluator on every kind x every subset of the 14 facts, and the rule is monotone
// (adding a fact never takes an ACT away). Every explain decision is re-derived from typed clauses (B7); a bad failed
// entry makes every single-kind input rule_error (R3c). Production decide comes from dist/act-rule.mjs; the engine,
// checked program and contexts from the test-only entry. Pure: no temp files, network or subprocesses. Expected counts
// are typed literals, measured by the design reviewer.
import test from 'node:test';
import assert from 'node:assert/strict';

const ar = await import('../dist/act-rule.mjs');
const tt = await import('./dist/act-rule-testing.mjs');
const or = await import('./act-rule-oracle.mjs');
const T = tt.loadPinnedForTest(ar.ACT_RULE_TEXT);

// Typed here on purpose (never read from the code under test).
const KINDS = ['read', 'search', 'fetch', 'change', 'command', 'desktop_view', 'desktop_view_unknown', 'desktop_undoable',
  'commit', 'outward', 'unknown'];
const FACTS = ['inside_project', 'undoable', 'contained', 'read_back', 'person_clear', 'person_kind', 'taint_clear',
  'url_grounded', 'query_bounded', 'interactive_session', 'graduated', 'standing', 'has_goal', 'goal_intact'];
const MODEL_FACTS = new Set(['has_goal', 'goal_intact']);
const N = 1 << FACTS.length;
const BIT = Object.fromEntries(FACTS.map((f, i) => [f, 1 << i]));
const PK = BIT.person_kind;
const ACT = 1, GUIDE = 2, PERSON = 3;
const CODE = { act: ACT, guide: GUIDE, person: PERSON };
// The engine reads its clock first at 128 steps; the act rule must finish well before (measured max 107).
const STEP_PIN = 107, FIRST_CLOCK = 128;

const REG = { 'b:kind': { cls: 'seen', facts: ['kind'] } };
for (const f of FACTS) REG['b:' + f] = { cls: MODEL_FACTS.has(f) ? 'model' : 'seen', facts: [f] };

const FACTS_OF = new Array(N);
for (let m = 0; m < N; m++) {
  const out = [];
  for (let i = 0; i < FACTS.length; i++) {
    if (!(m & (1 << i))) continue;
    const f = FACTS[i];
    out.push(f === 'person_kind' ? { fact: f, builder: 'b:' + f, arg: 'sign_in' } : { fact: f, builder: 'b:' + f });
  }
  FACTS_OF[m] = out;
}
const hasOf = (m) => (f) => (m & (BIT[f] ?? 0)) !== 0;
const maskOf = (facts) => facts.reduce((m, f) => m | BIT[f], 0);
// B7: the act clauses typed by hand, in rule order, each in written order (on_task = has_goal, goal_intact), and the
// facts the AI can produce (N1-N4). Never read from the code under test.
const CLAUSES = {
  read: [['person_clear']],
  search: [['query_bounded', 'person_clear']],
  fetch: [['taint_clear', 'person_clear'], ['url_grounded', 'person_clear']],
  change: [['inside_project', 'undoable', 'read_back', 'has_goal', 'goal_intact', 'person_clear']],
  command: [['inside_project', 'undoable', 'read_back', 'interactive_session', 'goal_intact', 'person_clear'],
    ['inside_project', 'undoable', 'contained', 'read_back', 'has_goal', 'goal_intact', 'person_clear']],
  desktop_view: [['graduated', 'standing', 'read_back', 'has_goal', 'person_clear']],
  desktop_view_unknown: [['interactive_session', 'standing', 'read_back', 'has_goal', 'person_clear']],
  desktop_undoable: [['undoable', 'standing', 'read_back', 'has_goal', 'goal_intact', 'person_clear']],
};
const PRODUCERS = new Set(['has_goal', 'goal_intact', 'url_grounded', 'query_bounded']);
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
/** The clause decide must explain for kind k and mask m, derived from CLAUSES alone. */
function expectedExplain(k, m) {
  const cs = CLAUSES[k].map((c, i) => ({ i, M: c.filter((f) => (m & BIT[f]) === 0) }));
  cs.sort((a, b) => a.M.length - b.M.length || a.i - b.i);
  const q = cs.find((c) => c.M.every((f) => PRODUCERS.has(f)));
  return { M: (q ?? cs[0]).M, qualified: q !== undefined };
}
const input = (kinds, m) => ({ tool: 'sweep.tool', kinds: kinds.map((kind) => ({ kind, builder: 'b:kind' })),
  facts: FACTS_OF[m], builders: REG });

let S = null;
/** One pass, memoized: decide + engine + oracle on every input. R1 asserts on it, R2 reuses its arrays. */
function sweep() {
  if (S) return S;
  const t0 = process.hrtime.bigint();
  const bad = [];
  let badCount = 0;
  const fail = (s) => { badCount++; if (bad.length < 8) bad.push(s()); };
  const out = {}, eng = {}; // per kind: decide outcome code; engine bits (1 act, 2 person, 4 guide)
  let single = 0, total = 0, actSets = 0, both = 0, bothPerson = 0, maxSteps = -1;
  const checkGuide = (d, where) => {
    if (typeof d.model !== 'string' || d.model === '' || typeof d.person !== 'string' || d.person === ''
      || !ar.GUIDE_ROWS.includes(d.row)) fail(() => `${where}: GUIDE without model/person/known row: ${JSON.stringify(d)}`);
  };
  const checkStamp = (d, where) => {
    if (!ar.isPinnedDecision(d)) fail(() => `${where}: decision not stamped with the pin: ${d.ruleId} ${d.ruleVersion} ${d.ruleSha256}`);
  };
  // B7: the second derivation of the explained clause (its own fault list, so R1 and B7 fail separately).
  const explainBad = [];
  let explainBadCount = 0, explains = 0;
  const efail = (s) => { explainBadCount++; if (explainBad.length < 8) explainBad.push(s()); };
  const checkExplain = (d, k, m) => {
    explains++;
    const where = `${k} ${m}`;
    if (!CLAUSES[k]) { efail(() => `${where}: explain for a kind with no typed clause`); return; }
    const { M, qualified } = expectedExplain(k, m);
    if (!sameList(d.missing, M)) efail(() => `${where}: missing ${JSON.stringify(d.missing)}, want ${JSON.stringify(M)}`);
    if (!Array.isArray(d.next) || (d.next.length > 0) !== qualified) {
      efail(() => `${where}: next ${JSON.stringify(d.next)}, want ${qualified ? 'a Next' : 'none'}`);
    }
    const mb = d.missingBy;
    if (!mb || !sameList(mb.false, M) || !sameList(mb.unbuilt, []) || !sameList(mb.failed, [])) {
      efail(() => `${where}: missingBy ${JSON.stringify(mb)}, want false ${JSON.stringify(M)}`);
    }
    const full = m | maskOf(M);
    if (!or.oracleAct(k, hasOf(full))) efail(() => `${where}: the oracle does not act on mask + ${M}`);
    for (const f of M) {
      if (or.oracleAct(k, hasOf(full & ~BIT[f]))) efail(() => `${where}: the oracle acts on mask + ${M} without ${f}`);
    }
  };
  for (const k of KINDS) {
    const o = new Uint8Array(N), e = new Uint8Array(N);
    for (let m = 0; m < N; m++) {
      const inp = input([k], m);
      const has = hasOf(m);
      const d = ar.decide(inp);
      single++; total++;
      o[m] = CODE[d.outcome] ?? 0;
      const want = or.oracleOutcome([k], has);
      if (d.outcome !== want) fail(() => `${k} ${m}: decide ${d.outcome} (${d.row ?? ''} ${d.reason ?? ''}), oracle ${want}`);
      if (d.outcome === 'guide') checkGuide(d, `${k} ${m}`);
      if (d.outcome === 'guide' && d.row === 'explain') checkExplain(d, k, m);
      checkStamp(d, `${k} ${m}`);
      const ctx = T.contextFor(inp);
      if (!ctx) { fail(() => `${k} ${m}: contextFor gave null`); continue; }
      const ev = tt.evaluate(T.checked, ctx);
      if (!ev.complete) { fail(() => `${k} ${m}: engine incomplete (${ev.limit})`); continue; }
      if (typeof ev.steps !== 'number' || !(ev.steps < FIRST_CLOCK)) fail(() => `${k} ${m}: ${ev.steps} steps (>= ${FIRST_CLOCK})`);
      else if (ev.steps > maxSteps) maxSteps = ev.steps;
      const a = ev.db.has('act', ['a']);
      const p = ev.db.all('person').length > 0;
      const g = ev.db.has('guide', ['a']);
      e[m] = (a ? 1 : 0) | (p ? 2 : 0) | (g ? 4 : 0);
      if (a !== or.oracleAct(k, has)) fail(() => `${k} ${m}: engine act ${a}, oracle ${!a}`);
      if (p !== or.oraclePerson(has)) fail(() => `${k} ${m}: engine person ${p}, oracle ${!p}`);
      if (g !== (!a && !p)) fail(() => `${k} ${m}: engine guide ${g} with act ${a} person ${p}`);
      if (p && !ev.db.has('person', ['a', 'sign_in'])) fail(() => `${k} ${m}: person tuple is not (a, sign_in)`);
      if (a) actSets++;
      if (a && p) { both++; if (d.outcome === 'person') bothPerson++; }
    }
    out[k] = o; eng[k] = e;
  }
  for (const kinds of [[], ['read', 'change']]) {
    for (let m = 0; m < N; m++) {
      const d = ar.decide(input(kinds, m));
      total++;
      const want = or.oracleOutcome(kinds, hasOf(m));
      if (d.outcome !== want || d.row !== 'kind_count') fail(() => `${kinds.length} kinds ${m}: ${d.outcome} ${d.row}, want ${want} kind_count`);
      if (d.outcome === 'guide') checkGuide(d, `${kinds.length} kinds ${m}`);
      checkStamp(d, `${kinds.length} kinds ${m}`);
    }
  }
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  S = { out, eng, bad, badCount, single, total, actSets, both, bothPerson, maxSteps, secs, explains, explainBad, explainBadCount };
  return S;
}

// Sabotage: a negation added to an act clause (e.g. `not taint_clear(A)` in clause 4) -> engine and oracle disagree;
// stamp a constant sha or drop a stamp -> isPinnedDecision fails; a rule needing more steps -> the step pin fails.
test('R1 full sweep: production decide and the engine agree with the oracle on every kind x every fact set', (t) => {
  assert.deepEqual([...or.ORACLE_KINDS], KINDS);
  assert.deepEqual([...or.ORACLE_FACTS], FACTS);
  assert.deepEqual([...ar.KINDS], KINDS);
  assert.deepEqual([...ar.FACTS], FACTS);
  assert.equal(T.available, true, T.reason);
  const s = sweep();
  t.diagnostic(`R1: ${s.single} single-kind + ${s.total - s.single} zero/two-kind decisions (and ${s.single} engine runs) in ${s.secs.toFixed(2)} s`);
  t.diagnostic(`R1: ${s.actSets} sets derive act; ${s.both} derive act and person (${s.bothPerson} PERSON at decide)`);
  t.diagnostic(`R1 step pin: max engine steps ${s.maxSteps} over ${s.single} single-kind evaluations (pin <= ${STEP_PIN}, every one < ${FIRST_CLOCK})`);
  assert.deepEqual(s.bad, [], `${s.badCount} mismatches; first ones shown`);
  assert.equal(s.single, 180224);
  assert.equal(s.total, 212992);
  assert.equal(s.actSets, 20288);
  assert.equal(s.both, 10144);
  assert.equal(s.bothPerson, 10144, 'R1p: every set that derives both is PERSON at decide');
  assert.ok(s.maxSteps >= 0, 'some evaluation reported its steps');
  assert.ok(s.maxSteps <= STEP_PIN, `step pin: max ${s.maxSteps} > ${STEP_PIN}`);
});

// Sabotage: `not interactive_session(A)` added to clause 7 -> a command set with contained+has_goal stops acting when
// interactive_session is added.
test('R2 monotone: adding any fact to a set that derives act still derives act', (t) => {
  const s = sweep();
  const bad = [];
  let badCount = 0;
  const fail = (f) => { badCount++; if (bad.length < 8) bad.push(f()); };
  let pairsAll = 0, pairsAct = 0;
  for (const k of KINDS) {
    const e = s.eng[k], o = s.out[k];
    for (let m = 0; m < N; m++) {
      const fromAct = (e[m] & 1) !== 0;
      for (let i = 0; i < FACTS.length; i++) {
        const b = 1 << i;
        if (m & b) continue;
        pairsAll++;
        if (!fromAct) continue;
        pairsAct++;
        const m2 = m | b;
        if (!(e[m2] & 1)) fail(() => `${k} ${m} + ${FACTS[i]}: engine act lost`);
        if (o[m] === ACT) {
          const want = b === PK ? PERSON : ACT;
          if (o[m2] !== want) fail(() => `${k} ${m} + ${FACTS[i]}: decide ${o[m2]}, want ${want}`);
        }
      }
    }
  }
  t.diagnostic(`R2: ${pairsAct} add-one pairs from act sets, ${pairsAll} add-one pairs in all`);
  assert.deepEqual(bad, [], `${badCount} monotonicity breaks; first ones shown`);
  assert.equal(pairsAct, 123648);
  assert.equal(pairsAll, 1261568);
  // Static: no clause headed act or on_task has a negated literal.
  const program = tt.parseProgram(ar.ACT_RULE_TEXT);
  let heads = 0;
  for (const c of program.clauses) {
    if (c.head.pred !== 'act' && c.head.pred !== 'on_task') continue;
    heads++;
    for (const l of c.body) assert.ok(!(l.kind === 'atom' && l.negated), `a negated literal in ${c.head.pred}: ${l.atom?.pred}`);
  }
  assert.equal(heads, 11, '10 act clauses and 1 on_task clause');
});

// Sabotage: name a wrong fact in the missing list (for example contained where graduated is missing).
test('B7 explain: the missing list, Next and missingBy equal a second derivation from the typed clauses', (t) => {
  const s = sweep();
  t.diagnostic(`B7: ${s.explains} explain decisions re-derived from the typed clauses`);
  assert.deepEqual(s.explainBad, [], `${s.explainBadCount} explain mismatches; first ones shown`);
  assert.equal(s.explains, 55392, 'explain = 79,968 GUIDE - 3 clauseless kinds x 8,192 non-person masks');
});

// Sabotage: ignore a nameless or unregistered failed entry.
test('R3c sweep: a bad failed entry makes the whole table rule_error', (t) => {
  const t0 = process.hrtime.bigint();
  // For each mask: the first fact in FACTS order not in it, and the first such fact other than person_clear (-1: none).
  const firstAbsent = new Int8Array(N), firstAbsentNotPC = new Int8Array(N);
  for (let m = 0; m < N; m++) {
    firstAbsent[m] = -1; firstAbsentNotPC[m] = -1;
    for (let i = 0; i < FACTS.length; i++) {
      if (m & (1 << i)) continue;
      if (firstAbsent[m] === -1) firstAbsent[m] = i;
      if (firstAbsentNotPC[m] === -1 && FACTS[i] !== 'person_clear') firstAbsentNotPC[m] = i;
    }
  }
  const shapes = [
    ['no builder', (fact) => ({ fact, reason: 'limit' }), firstAbsent],
    ['builder 7', (fact) => ({ fact, builder: 7, reason: 'limit' }), firstAbsent],
    ["builder ''", (fact) => ({ fact, builder: '', reason: 'limit' }), firstAbsent],
    ["builder 'nobody'", (fact) => ({ fact, builder: 'nobody', reason: 'limit' }), firstAbsent],
    ["builder 'b:person_clear'", (fact) => ({ fact, builder: 'b:person_clear', reason: 'limit' }), firstAbsentNotPC],
  ];
  const bad = [];
  let badCount = 0, decisions = 0, acts = 0;
  const skipped = {};
  for (const [name, make, pickFrom] of shapes) {
    skipped[name] = 0;
    for (const k of KINDS) {
      for (let m = 0; m < N; m++) {
        const x = pickFrom[m];
        if (x === -1) { skipped[name]++; continue; }
        const d = ar.decide({ ...input([k], m), failed: [make(FACTS[x])] });
        decisions++;
        if (d.outcome === 'act') acts++;
        if (d.outcome !== 'guide' || d.row !== 'rule_error' || typeof d.reason !== 'string' || !d.reason.includes('a failed entry names')) {
          badCount++;
          if (bad.length < 8) bad.push(`${name} ${k} ${m} (${FACTS[x]}): ${d.outcome} ${d.row ?? ''} ${d.reason ?? ''}`);
        }
      }
    }
  }
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  t.diagnostic(`R3c sweep: ${decisions} decisions in ${secs.toFixed(2)} s; skipped ${JSON.stringify(skipped)}`);
  assert.deepEqual(bad, [], `${badCount} decisions not rule_error; first ones shown`);
  assert.equal(acts, 0);
  // Only the full mask has no absent fact (1 per kind); for b:person_clear the mask missing only person_clear has none
  // either (2 per kind).
  assert.deepEqual(skipped, { 'no builder': 11, 'builder 7': 11, "builder ''": 11, "builder 'nobody'": 11,
    "builder 'b:person_clear'": 22 });
  assert.equal(decisions, 901054);
});
