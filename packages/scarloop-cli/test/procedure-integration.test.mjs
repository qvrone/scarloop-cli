// End-to-end integration test against the REAL bundle (dist/steps.mjs) using fake ModelPorts built from
// libs/agent-runtime/src/formalizer/cases/G1.json (no real model, no network, no spawn).
// Flow: procedure draft -> procedure confirm -> scarloop steps --facts picks the trial procedure and shows the trial line.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.mjs';
import { NO_PROCEDURE_OFFER, TRIAL_CARD_LINE } from '../src/steps.mjs';
import { makeDeps, tempHome } from './helpers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const g1Path = join(here, '../../../libs/agent-runtime/src/formalizer/cases/G1.json');

function resolveFactKey(key, vocabKeys) {
  if (vocabKeys.includes(key)) return key;
  const suffix = '_' + key;
  const matches = vocabKeys.filter((vk) => /^u_[a-z0-9_]+_/.test(vk) && vk.endsWith(suffix));
  return matches.length === 1 ? matches[0] : key;
}

/** Build fake ModelPorts from a recorded bench case (same semantics as formalizer/bench.ts). */
function portsFromBenchCase(c) {
  const bySays = new Map((c.r2?.steps ?? []).map((s) => [s.says, s]));
  const counts = { f: 0, r1: 0, r2: 0, typer: 0 };

  const f = {
    provider: 'acp:claude',
    async call() {
      counts.f += 1;
      return JSON.stringify(c.f);
    },
  };

  const reviewer = {
    provider: 'local-qwen',
    async call(req) {
      const user = String(req?.user ?? '');
      // R2 prompts list shuffled step sentences as `item N: <says>` (prompts.ts buildR2Prompt).
      const items = [...user.matchAll(/^item (\d+): (.+)$/gm)];
      if (items.length > 0) {
        counts.r2 += 1;
        const steps = items.map((m) => {
          const item = Number(m[1]);
          const says = m[2].trim();
          const rec = bySays.get(says);
          if (!rec) throw new Error('G1 recorded r2 has no entry for step says "' + says + '"');
          return { item, from: [...rec.from], depends_on: [...rec.depends_on] };
        });
        return JSON.stringify({ v: 1, steps });
      }
      counts.r1 += 1;
      return JSON.stringify(c.r1);
    },
  };

  const typer = {
    provider: 'acp:claude',
    async call(req) {
      counts.typer += 1;
      const user = String(req?.user ?? '');
      const fkMatch = /^Fact keys:\s*(.*)$/m.exec(user);
      const vocabKeys = fkMatch ? fkMatch[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
      const wordsIdx = user.indexOf('\nWords:\n');
      const request = wordsIdx >= 0 ? user.slice(wordsIdx + '\nWords:\n'.length).trim() : user.trim();
      const rec = c.task?.[request];
      if (!rec) throw new Error('G1 recorded task has no entry for request "' + request + '"');
      const mapKeys = (xs) => (xs ?? []).map((k) => resolveFactKey(k, vocabKeys));
      return JSON.stringify({
        v: 1,
        class: rec.task_class ?? null,
        has: mapKeys(rec.has),
        lacks: mapKeys(rec.lacks),
        wants: mapKeys(rec.want_stated),
      });
    },
  };

  return { f, reviewer, typer, note: 'recorded G1 fixture ports', startedQwen: false, stopQwen: async () => {}, counts };
}

function jsRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'proc-int-fx-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }));
  writeFileSync(join(dir, 'index.mjs'), 'export const x = 1;\n');
  return dir;
}

test('PROC-BUNDLE-KNOWLEDGE: dist/knowledge and dist/knowledge/procedures hold the exact bytes of the shipped pinned files', async () => {
  const shippedRoot = join(here, '../../../libs/agent-runtime/src/project-reasoner/knowledge');
  const distKnowledge = join(here, '../dist/knowledge');
  for (const sub of ['', 'procedures']) {
    const srcDir = join(shippedRoot, sub);
    const dstDir = join(distKnowledge, sub);
    assert.equal(existsSync(dstDir), true, 'missing ' + dstDir);
    const want = readdirSync(srcDir).filter((f) => f.endsWith('.json')).sort();
    const got = readdirSync(dstDir).filter((f) => f.endsWith('.json')).sort();
    assert.ok(want.includes('PINS.json'), 'shipped ' + (sub || 'knowledge') + ' has PINS.json');
    assert.deepEqual(got, want, 'file list matches for ' + (sub || 'knowledge'));
    for (const f of want) {
      assert.deepEqual(
        readFileSync(join(dstDir, f)),
        readFileSync(join(srcDir, f)),
        'bytes match for ' + join(sub, f),
      );
    }
  }
  const steps = await import('../dist/steps.mjs');
  const shipped = steps.loadShippedProcedures();
  assert.ok(shipped.kinds.length >= 3, 'bundle loadShippedProcedures reads dist/knowledge/procedures with pin check');
});

test('PROC-INTEGRATION-G1: real dist/steps.mjs bundle with recorded G1 ports drafts, confirms, and scarloop steps --facts picks the trial with the trial line', async () => {
  const g1 = JSON.parse(readFileSync(g1Path, 'utf8'));
  const home = tempHome();
  const cwd = jsRepo();
  const ports = portsFromBenchCase(g1);
  // Note: NO loadSteps override — uses the real dist/steps.mjs bundle.
  const deps = {
    ...makeDeps({ home, cwd }),
    pretty: null,
    formalizerPorts: async () => ports,
  };

  // Draft from G1.source
  const draft = await main(['procedure', 'draft', g1.source], deps);
  assert.equal(draft.code, 0, draft.stderr);
  assert.equal(ports.counts.f, 1, 'F called once');
  assert.equal(ports.counts.r1, 1, 'R1 called once');
  assert.equal(ports.counts.r2, 1, 'R2 called once');
  assert.equal(ports.counts.typer, 3, 'Task v1 typer called for the 3 G1 examples');

  const m = /to keep it as a trial for you: scarloop procedure confirm ([A-Za-z0-9_-]+) ([0-9a-f]{4})/.exec(draft.stdout);
  assert.ok(m, 'confirm command with id and code printed:\n' + draft.stdout);
  const [, id, code] = m;
  assert.match(draft.stdout, /ship_release/);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'pending', id + '.json')), true, 'pending file written');
  assert.equal(existsSync(join(home, 'data', 'procedures', 'user', id + '.json')), false, 'not in user/ before confirm');

  // Confirm with the code
  const conf = await main(['procedure', 'confirm', id, code], deps);
  assert.equal(conf.code, 0, conf.stderr);
  assert.equal(existsSync(join(home, 'data', 'procedures', 'user', id + '.json')), true, 'signed trial file written');
  assert.equal(existsSync(join(home, 'data', 'procedures', 'pending', id + '.json')), false, 'pending file removed');

  // 3. scarloop steps --facts for ship_release picks the trial procedure and carries the trial card line
  const stepFacts = { v: 1, class: 'ship_release', has: ['u_' + id + '_version_known'], lacks: [], wants: [] };
  const planned = await main(['steps', '--facts', JSON.stringify(stepFacts)], deps);
  assert.equal(planned.code, 0, planned.stderr);
  assert.match(planned.stdout, /PLAN READY/);
  assert.match(planned.stdout, new RegExp('u_' + id + '\\.bump'));
  assert.match(planned.stdout, new RegExp('u_' + id + '\\.tests'));
  assert.match(planned.stdout, new RegExp('u_' + id + '\\.tag'));
  assert.match(planned.stdout, new RegExp('u_' + id + '\\.notes'));
  assert.ok(planned.stdout.includes(TRIAL_CARD_LINE), 'card carries the trial line:\n' + planned.stdout);
  assert.equal(planned.stdout.includes(NO_PROCEDURE_OFFER), false, 'no draft offer when trial matched');

  // List shows the trial, and remove revokes it so steps no longer loads it
  const listed = await main(['procedure', 'list'], deps);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(id + '\\s+ship_release\\s+v1\\s+trial'));

  const removed = await main(['procedure', 'remove', id], deps);
  assert.equal(removed.code, 0, removed.stderr);

  const afterRemove = await main(['steps', '--facts', JSON.stringify(stepFacts)], deps);
  assert.equal(afterRemove.code, 7, 'revoked trial is not loaded anymore');
  assert.match(afterRemove.stderr, /unknown class "ship_release"/);
});
