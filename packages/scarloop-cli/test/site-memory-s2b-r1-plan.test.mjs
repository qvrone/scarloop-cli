// The edges kept are the first 480 in a fixed order (sorted by P1, A, P2 text), so the same store gives the same plan
// whatever order the facts come in. When the cap cut edges away and no path was found, the reason says the edge limit
// was reached and how many live edges there are: its own reason, not the no-path one. Zero model, zero network.
//
// Under M1 the safe mark is per page: each edge (P1, A, P2) gets link_safe_at(P1, A), so this file tests the cap only.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeFact } from '../src/site-memory/facts.mjs';
import * as planMod from '../src/site-memory/plan.mjs';
import { planPath } from '../src/site-memory/plan.mjs';
import { stepSlice } from '../src/site-memory/shadow.mjs';

const PKG = fileURLToPath(new URL('..', import.meta.url));
const T0 = 1_764_000_000_000;
const ORIGIN = 'https://app.example';
const EVIDENCE = 'e'.repeat(64);
const EDGE_B = { name: 'edge_recorder', version: '1' };
const LINK_B = { name: 'link_class', version: '1' };
const CAP = 480;

const P = (name) => `${ORIGIN}/${name}`;
const base = { src: 'run', runId: 'run-1', auditSeq: 1, validFrom: T0, evidence: EVIDENCE };
const fact = (kind, args, builder) => makeFact({ kind, args, builder, ...base });
const hops = (path) => (Array.isArray(path) ? path.map((h) => [h?.from, h?.action, h?.to]) : path);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cmpEdge = (x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]) || cmp(x[2], y[2]);
const LIMIT_WORDS = /\blimit\b/i;
const GATE_WORDS = /\b(allow|allows|allowed|deny|denies|denied|refuse|refuses|refused|permit|permits|permitted|forbid|forbidden)\b/i;

/** The edge plus link_safe_at(P1, A): its link marked safe on the edge's own page, which liveEdges needs for the edge. */
function edgeWithSafe([p1, a, p2]) {
  return [fact('link_safe_at', [p1, a], LINK_B), fact('edge', [p1, a, p2], EDGE_B)];
}

/** `fillers` filler edges m000 -> n000 ... (sorted between "a-" and "z-"), plus the goal edge from -> to. */
function bigGraph(fillers, goal) {
  const edges = [];
  for (let i = 0; i < fillers; i += 1) {
    const n = String(i).padStart(3, '0');
    edges.push([P(`m${n}`), `c${n}`, P(`n${n}`)]);
  }
  if (goal) edges.push(goal);
  return { edges, facts: edges.flatMap(edgeWithSafe) };
}
const LATE = [P('z-from'), 'cz', P('z-to')]; // sorts after every filler: cut away when there are more than 480 edges
const EARLY = [P('a-from'), 'ca', P('a-to')]; // sorts before every filler: always kept

/** Accepts every hop; records how many live-edge tuples each ask carried. */
function yesRule() {
  const sizes = [];
  return { sizes, hopOk(_t, tuples) { sizes.push(Array.isArray(tuples) ? tuples.length : -1); return true; } };
}

describe('m4 planPath: the live edges are capped at 480, in a fixed order, with its own reason', () => {
  test('MAX_PLAN_EDGES is exported from plan.mjs and is 480', () => {
    assert.equal(planMod.MAX_PLAN_EDGES, CAP);
  });

  test('500 live edges, the goal edge sorted after the first 480: no path, and the reason names the limit 480 and 500 edges', () => {
    const { facts } = bigGraph(499, LATE);
    const rule = yesRule();
    const r = planPath({ facts, from: LATE[0], to: LATE[2], rule });
    assert.equal(r?.path, null, 'the goal edge is past the cap, so the planner must not have seen it');
    const why = String(r?.why ?? '');
    assert.match(why, LIMIT_WORDS, `the reason says an edge limit was reached: ${why}`);
    assert.match(why, /\b480\b/, `the reason names the limit 480: ${why}`);
    assert.match(why, /\b500\b/, `the reason names the 500 live edges: ${why}`);
    assert.doesNotMatch(why, /no way the site rule accepts/, 'the limit is not the rule failing every hop');
    assert.doesNotMatch(why, GATE_WORDS, `reasoning words, not gate words: ${why}`);
    assert.ok(rule.sizes.every((n) => n <= CAP), `the rule was handed ${Math.max(...rule.sizes)} edges`);
  });

  test('the edge-limit reason is not the reason for a page that simply is not reachable', () => {
    const capped = planPath({ facts: bigGraph(499, LATE).facts, from: LATE[0], to: LATE[2], rule: yesRule() });
    const small = planPath({ facts: bigGraph(3, EARLY).facts, from: EARLY[0], to: P('nowhere'), rule: yesRule() });
    assert.equal(small?.path, null, 'control: an unreachable page has no path');
    assert.equal(capped?.path, null);
    assert.notEqual(capped?.why, small?.why, 'the cut has its own reason');
    assert.doesNotMatch(String(small?.why ?? ''), LIMIT_WORDS, 'no cut, no limit in the reason');
  });

  test('500 live edges, the goal edge sorted first: the path inside the first 480 is still found; the rule sees at most 480', () => {
    const { facts } = bigGraph(499, EARLY);
    const rule = yesRule();
    const r = planPath({ facts, from: EARLY[0], to: EARLY[2], rule });
    assert.deepEqual(hops(r?.path), [EARLY]);
    assert.ok(rule.sizes.length > 0, 'the rule was asked');
    assert.ok(rule.sizes.every((n) => n === CAP), `the rule is handed exactly the 480 kept edges, got ${rule.sizes.join(',')}`);
  });

  test('the cap takes the first 480 in sorted order whatever order the facts come in', () => {
    const { facts } = bigGraph(499, LATE);
    const fwd = planPath({ facts, from: LATE[0], to: LATE[2], rule: yesRule() });
    const rev = planPath({ facts: [...facts].reverse(), from: LATE[0], to: LATE[2], rule: yesRule() });
    assert.equal(rev?.path, null, 'reversed facts: the goal is still past the cap (the cut is by sorted order, not input order)');
    assert.equal(fwd?.path, null);
    assert.equal(rev?.why, fwd?.why);
    const early = bigGraph(499, EARLY).facts.reverse();
    assert.deepEqual(hops(planPath({ facts: early, from: EARLY[0], to: EARLY[2], rule: yesRule() })?.path), [EARLY]);
  });

  test('exactly 480 live edges: nothing is cut; the last edge is found and an unreachable page has no limit reason', () => {
    const { facts } = bigGraph(479, LATE);
    const found = planPath({ facts, from: LATE[0], to: LATE[2], rule: yesRule() });
    assert.deepEqual(hops(found?.path), [LATE]);
    const none = planPath({ facts, from: LATE[0], to: P('nowhere'), rule: yesRule() });
    assert.equal(none?.path, null);
    const why = String(none?.why ?? '');
    assert.doesNotMatch(why, LIMIT_WORDS, `480 edges are not over the limit: ${why}`);
    assert.doesNotMatch(why, /\b480\b/, `480 edges are not over the limit: ${why}`);
  });

  test('479 live edges: the last edge is found', () => {
    const { facts } = bigGraph(478, LATE);
    assert.deepEqual(hops(planPath({ facts, from: LATE[0], to: LATE[2], rule: yesRule() })?.path), [LATE]);
  });

  test('the real site rule (dist/site-rule.mjs) plans over 500 live edges: the hop inside the cap is accepted', async (t) => {
    const dist = join(PKG, 'dist/site-rule.mjs');
    const script = join(PKG, 'scripts/build-site-rule.mjs');
    if (!existsSync(dist) && existsSync(script)) spawnSync(process.execPath, [script], { cwd: PKG, stdio: 'ignore', timeout: 120_000 });
    if (!existsSync(dist)) { t.skip('dist/site-rule.mjs is not built'); return; }
    const mod = await import(pathToFileURL(dist).href);
    const rule = mod.siteRule;
    if (!rule?.available) { t.skip(`the site rule is not available: ${rule?.reason ?? 'no siteRule export'}`); return; }
    const r = planPath({ facts: bigGraph(499, EARLY).facts, from: EARLY[0], to: EARLY[2], rule });
    assert.deepEqual(hops(r?.path), [EARLY], `with 500 live edges: ${r?.why}`);
    const late = planPath({ facts: bigGraph(499, LATE).facts, from: LATE[0], to: LATE[2], rule });
    assert.equal(late?.path, null);
    assert.match(String(late?.why ?? ''), /\b480\b/);
  });
});

describe('m4 stepSlice: the same cap and the same order', () => {
  test('stepSlice keeps the first 480 live edges in sorted order, whatever order the stored facts come in', () => {
    const { edges, facts } = bigGraph(499, EARLY);
    const want = [...edges].sort(cmpEdge).slice(0, CAP);
    for (const order of [facts, [...facts].reverse()]) {
      const s = stepSlice({ step: 's' }, order);
      const got = Array.isArray(s?.facts?.live_edge) ? s.facts.live_edge.map((t) => [...t]) : [];
      assert.equal(got.length, CAP);
      assert.deepEqual(got, want, 'the slice holds the first 480 edges in (P1, A, P2) order');
    }
  });
});
