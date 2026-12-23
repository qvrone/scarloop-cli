// tests: site marks and published preferences. The AI must pick only a rung the site and the person allow, per PATH,
// and never assume a policy it could not read; a site marked "never" or "don't remember" leaves nothing in the
// knowledge store. Zero model, zero network. Sabotage map: one mark for both (never == no_memory), site-wide robots
// (one Disallow blocks every path), ignore Allow (no longest match), read an unrelated agent's group, treat an
// unreadable robots.txt as allowing everything.
import './temp-root.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { decidePolicy } from '../src/site-memory/policy.mjs';
import { createPageReader } from '../src/site-memory/page-reader.mjs';
import { siteSubkey } from '../src/site-memory/subkey.mjs';
import { node, snapshot } from './fixtures/site-memory/corpus.mjs';

const tallyMod = await import('../src/site-memory/tally.mjs').catch(() => null);

const T0 = 1_764_000_000_000;
const DK = Buffer.alloc(32, 9);
const KID = 'a55b0000c0ffee02';
const SHOP = 'shop.example';
const SHOP_ORIGIN = 'https://shop.example';

const ROBOTS = [
  '# published by the site',
  'User-agent: Bingbot',
  'Disallow: /',
  '',
  'User-agent: *',
  'Disallow: /admin',
  'Disallow: /*.json$',
  '',
  'User-agent: GPTBot',
  'Disallow: /tickets',
  'Allow: /tickets/public',
  '',
  'User-agent: ClaudeBot',
  'Disallow: /reports/*/export # no exports',
  '',
  'user-agent: claude-user',
  'disallow: /inbox',
  '',
  'User-agent: anthropic-ai',
  'Disallow: /drafts',
].join('\n');

const decide = (path, over = {}) => decidePolicy({ mark: null, robotsText: ROBOTS, aiDisallow: [], path, ...over });

describe('T18 marks: never and no_memory', () => {
  test('T18 never: no rung at all, nothing allowed', () => {
    const p = decide('/home', { mark: 'never' });
    assert.equal(p.never, true);
    assert.deepEqual(p.allowed, { screen: false, page_call: false });
    assert.ok(Array.isArray(p.why) && p.why.length > 0, 'why names the mark');
  });

  test('T18 no_memory: the screen is allowed, nothing may be stored; it differs from never', () => {
    const p = decide('/home', { mark: 'no_memory' });
    assert.equal(p.noMemory, true);
    assert.equal(p.never, false);
    assert.equal(p.allowed.screen, true, 'the person can still use the site');
    const n = decide('/home', { mark: 'never' });
    assert.notDeepEqual(p, n, 'one mark for both is wrong');
  });

  test('T18 no mark and a readable policy that allows the path: both rungs allowed', () => {
    const p = decide('/home');
    assert.deepEqual({ never: p.never, noMemory: p.noMemory, allowed: p.allowed }, { never: false, noMemory: false, allowed: { screen: true, page_call: true } });
    assert.ok(Array.isArray(p.why));
  });
});

describe('T18 robots.txt and the published AI preference, per path', () => {
  test('T18 a path disallowed for `*` withholds page_call there only; the screen stays allowed', () => {
    const admin = decide('/admin/users');
    assert.equal(admin.allowed.page_call, false);
    assert.equal(admin.allowed.screen, true, "the person's own navigation is not blocked");
    assert.ok(admin.why.length > 0, 'why says which rule');
    assert.equal(decide('/home').allowed.page_call, true, 'robots is per path, not site-wide');
  });

  test('T18 agent groups: GPTBot, ClaudeBot, Claude-User (any case), anthropic-ai; an unrelated agent group is ignored', () => {
    assert.equal(decide('/tickets/7').allowed.page_call, false, 'GPTBot group');
    assert.equal(decide('/reports/9/export').allowed.page_call, false, 'ClaudeBot group with *');
    assert.equal(decide('/reports/9').allowed.page_call, true, '* in the middle needs the rest to match');
    assert.equal(decide('/inbox/1').allowed.page_call, false, 'claude-user group, lower case');
    assert.equal(decide('/drafts/2').allowed.page_call, false, 'anthropic-ai group');
    assert.equal(decide('/pricing').allowed.page_call, true, "Bingbot's Disallow: / is not ours");
  });

  test('T18 longest match: a longer Allow beats a shorter Disallow', () => {
    assert.equal(decide('/tickets/public/faq').allowed.page_call, true);
    assert.equal(decide('/tickets/private').allowed.page_call, false);
  });

  test('T18 $ anchors the end of the path', () => {
    assert.equal(decide('/data/export.json').allowed.page_call, false);
    assert.equal(decide('/data/export.jsonl').allowed.page_call, true);
  });

  test('T18 an empty Disallow and an empty file allow everything', () => {
    assert.equal(decide('/anything', { robotsText: 'User-agent: *\nDisallow:' }).allowed.page_call, true);
    const empty = decide('/anything', { robotsText: '' });
    assert.deepEqual(empty.allowed, { screen: true, page_call: true });
  });

  test('T18 the published AI preference disallows by path prefix', () => {
    const over = { aiDisallow: ['/private'] };
    const p = decide('/private/notes', over);
    assert.equal(p.allowed.page_call, false);
    assert.equal(p.allowed.screen, true);
    assert.equal(decide('/public', over).allowed.page_call, true);
  });

  test('T18 an unreadable robots.txt: nothing is assumed allowed for page_call (robots not read)', () => {
    const p = decide('/home', { robotsText: null });
    assert.equal(p.allowed.page_call, false);
    assert.ok(p.why.some((w) => String(w).includes('robots not read')), `why: ${JSON.stringify(p.why)}`);
  });
});

describe('T18 marks stop the reader storing', () => {
  const newTally = () => (typeof tallyMod?.createTally === 'function' ? tallyMod.createTally({ instancesNeeded: 5, now: () => T0 }) : null);
  const page = (i) => snapshot(`/orders/${60001 + i}`, 'Order | Shop', [node('button', 'Save', [], { attrs: { testid: 'save' } })], SHOP_ORIGIN);
  const ctx = (i, extra = {}) => ({ site: SHOP, runId: `r${i}`, auditSeq: i + 1, at: T0 + i * 1000, ...extra });

  test('T18 a never or no_memory read returns no facts and says it skipped', () => {
    const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID, tally: newTally(), now: () => T0, instancesNeeded: 5 });
    const control = reader.read(page(0), ctx(0));
    assert.ok(Array.isArray(control?.facts) && control.facts.length > 0, 'an unmarked read makes facts');
    for (const mark of ['never', 'no_memory']) {
      const out = reader.read(page(1), ctx(1, { mark }));
      assert.equal(out?.skipped, mark);
      assert.deepEqual(out.facts, []);
    }
  });

  test('T18 no_memory reads do not count toward promotion either', () => {
    const tally = newTally();
    assert.ok(tally, 'tally.mjs createTally exists');
    const reader = createPageReader({ subkeyFor: (s) => siteSubkey(DK, s), keyId: KID, tally, now: () => T0, instancesNeeded: 5 });
    for (let i = 0; i < 5; i += 1) reader.read(page(i), ctx(i, { mark: 'no_memory' }));
    const out = reader.read(page(5), ctx(5));
    assert.ok(out.facts.length > 0, 'the unmarked read makes facts');
    assert.equal(out.facts.filter((f) => f.kind === 'component_text').length, 0, 'nothing was learned on a no_memory site');
  });
});
