// Test T7: the signed audit and the meter.
//
//   one signed line per browse call (and per web.read while browse is offered), READ when it ran and DENIED when it
//   was refused,
//       its reason code tokens only, its action digest the sha-256 of {tool, args}
//   no address, host or query value in any audit line
//   the meter stores the url of browse.navigate and web.read with query VALUES masked (names kept), in the model's
//   call
//       and in the result; argsDigest stays over the unmasked arguments; a record file holds no value
//   A3b browse.read's result (a page that quotes an address with a query value) is masked in the meter file too
//   a replay that reaches a masked call stops and says so, in the gateway and in the provider
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { A, bootBrowse, toolResults } from './browse-w1c-helpers.mjs';
import { MASKED_URL_TOOLS, ReplayDiverged, createSpineRun, digestOf, maskUrlValues } from '../src/spine-trace.mjs';
import { BROWSE_TOOLS } from '../src/browse-offer.mjs';
import { reasonLine, tokensOf, createBrowseReasons } from '../src/browse-audit.mjs';
import { measureLike } from './spine-helpers.mjs';

const call = (name, args) => ({ calls: [[name, args]] });
const typed = (text) => ({ entry: 'interactive', task: text, personTask: text });
const SHAPE = /^ground=[a-z_]+ outcome=[a-z_]+ ((status=[a-z0-9]+|bound=[a-z_]+) )?rung=direct$/;
const PAGES = {
  [`${A}/a`]: { title: 'A', text: 'page a', links: [{ name: 'B', href: `${A}/b` }] },
  [`${A}/b`]: { title: 'B', text: 'page b', links: [] },
  [`${A}/q?token=CANARYONE&email=CANARYTWO`]: { title: 'Q', text: 'page with a query', links: [] },
};

test('A1 one signed line per call: READ when it ran, DENIED when it was refused, reasons are code tokens, the digest is over {tool, args}', async (t) => {
  const b = await bootBrowse({ pages: PAGES, webPages: { [`${A}/b`]: 'page b' } });
  t.after(() => b.stop());
  await b.stream([
    call('browse.navigate', { url: `${A}/a` }), call('browse.read', {}), call('web.read', { url: `${A}/b` }), call('browse.follow', { link: 'l1' }),
    call('browse.navigate', { url: 'https://nowhere.example/x' }), call('web.read', { url: 'https://nowhere.example/y' }), { text: 'done' },
  ], typed(`look at ${A}/a`));
  const mine = b.lines().filter((l) => /^(browse\.|web\.read)/.test(l.tool));
  assert.deepEqual(mine.map((l) => [l.tool, l.state]), [
    ['browse.navigate', 'READ'], ['browse.read', 'READ'], ['web.read', 'READ'], ['browse.follow', 'READ'], ['browse.navigate', 'DENIED'], ['web.read', 'DENIED'],
  ]);
  for (const l of mine) assert.match(l.reason, SHAPE, `${l.tool}: ${l.reason}`);
  assert.equal(mine[0].reason, 'ground=person outcome=arrived status=2xx rung=direct');
  assert.equal(mine[1].reason, 'ground=none outcome=read status=none rung=direct', 'a plain read of the page the run is on');
  assert.equal(mine[3].reason, 'ground=page_link outcome=arrived status=2xx rung=direct');
  assert.equal(mine[4].reason, 'ground=none outcome=refused bound=ungrounded rung=direct');
  assert.equal(mine[4].decision, 'deny');
  assert.equal(mine[2].reason, 'ground=page_link outcome=fetch rung=direct', 'web.read of a link the browse read showed');
  assert.equal(mine[5].reason, 'ground=none outcome=refused bound=ungrounded rung=direct');
  // the digest is a sha-256 over the call (the gateway's own, audit-sink.mjs actionDigest): two calls with different addresses differ, and it is a hash, never the address
  assert.match(mine[0].actionDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(mine[0].actionDigest, mine[4].actionDigest);
});

test('A2 no address, host or query value in any audit line of a run that browsed', async (t) => {
  const b = await bootBrowse({ pages: PAGES, webPages: { [`${A}/q`]: 'q' } });
  t.after(() => b.stop());
  const url = `${A}/q?token=CANARYONE&email=CANARYTWO`;
  await b.stream([call('browse.navigate', { url }), call('web.read', { url }), call('browse.navigate', { url: 'https://evil.example/z?k=CANARYTHREE' }), { text: 'done' }], typed(`look at ${url}`));
  assert.deepEqual(b.site.loads(), [url]);
  const text = JSON.stringify(b.lines());
  for (const secret of ['CANARYONE', 'CANARYTWO', 'CANARYTHREE', 'example.org', 'evil.example']) assert.equal(text.includes(secret), false, `the audit holds ${secret}`);
  assert.equal(b.lines().filter((l) => /^(browse\.|web\.read)/.test(l.tool)).length, 3);
});

test('A3 the meter stores a URL with its query values masked, names kept; argsDigest stays over the real arguments; no record file holds a value', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qv-w1c-meter-'));
  const b = await bootBrowse({ pages: PAGES, webPages: { [`${A}/q`]: 'a page that quotes https://x.test/p?secret=CANARYFOUR' }, deps: { spine: { dir } } });
  t.after(() => b.stop());
  const url = `${A}/q?token=CANARYONE&email=CANARYTWO`;
  await b.stream([call('browse.navigate', { url }), call('web.read', { url }), { text: 'done' }], typed(`look at ${url}`));
  const files = readdirSync(dir).filter((f) => /^spine-.*\.json$/.test(f));
  assert.ok(files.length >= 1, 'control: the meter wrote a record');
  const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  for (const secret of ['CANARYONE', 'CANARYTWO', 'CANARYFOUR']) assert.equal(all.includes(secret), false, `the meter file holds ${secret}`);
  assert.match(all, /token=<masked>/);
  assert.match(all, /email=<masked>/);
  const rec = JSON.parse(readFileSync(join(dir, files.at(-1)), 'utf8').split('\n')[0]);
  const calls = rec.calls.flatMap((c) => c.reply?.toolCalls ?? []);
  const nav = calls.find((c) => c.name === 'browse.navigate');
  assert.equal(nav.args.url, `${A}/q?token=<masked>&email=<masked>`);
  assert.equal(nav.masked, true);
  const g = rec.gateway.find((x) => x.tool === 'browse.navigate');
  assert.equal(g.masked, true);
  assert.equal(g.argsDigest, digestOf({ url }), 'argsDigest is over the unmasked arguments');
  assert.notEqual(g.argsDigest, digestOf({ url: `${A}/q?token=<masked>&email=<masked>` }));
});

test('A3b the meter masks the query values of an address a page quotes, in browse.read\'s result too (I12)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qv-w1c-meter-read-'));
  const pages = { [`${A}/q`]: { title: 'Q', text: 'see https://x.test/p?secret=CANARYTEXT for more', links: [] } };
  for (const n of BROWSE_TOOLS) assert.ok(MASKED_URL_TOOLS.includes(n), `${n} is not in the masked tools: a future browse tool would be stored unmasked`);
  const b = await bootBrowse({ pages, deps: { spine: { dir } } });
  t.after(() => b.stop());
  await b.stream([call('browse.navigate', { url: `${A}/q` }), call('browse.read', {}), { text: 'done' }], typed(`look at ${A}/q`));
  const files = readdirSync(dir).filter((f) => /^spine-.*\.json$/.test(f));
  assert.ok(files.length >= 1, 'control: the meter wrote a record');
  const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  const rec = JSON.parse(readFileSync(join(dir, files.at(-1)), 'utf8').split('\n')[0]);
  const g = rec.gateway.find((x) => x.tool === 'browse.read');
  assert.ok(g, 'control: browse.read was metered');
  assert.equal(all.includes('CANARYTEXT'), false, 'the meter file holds the value a page quoted');
  assert.equal(JSON.stringify(g.result).includes('x.test/p?secret=<masked>'), true, 'control: the page text reached the record, masked');
  assert.equal(g.masked, true);
});

test('A4 a replay that reaches a masked call stops and says so (the gateway and the provider)', async () => {
  const url = `${A}/q?token=CANARYONE`;
  const gw = { async invokeResolved(tool, args) { return { outcome: 'success', value: { url: args.url, text: 'see ' + args.url } }; } };
  const rec = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p'] });
  rec.attachGateway(gw);
  await gw.invokeResolved('web.read', { url }, {});
  const record = rec.finish({});
  assert.equal(JSON.stringify(record).includes('CANARYONE'), false);
  assert.equal(record.gateway[0].masked, true);
  const gw2 = { async invokeResolved() { throw new Error('the real gateway was reached in a replay'); } };
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p'], replay: record });
  rep.attachGateway(gw2);
  await assert.rejects(() => gw2.invokeResolved('web.read', { url }, {}), (e) => e instanceof ReplayDiverged && /masked/.test(e.message));
  assert.match(String(rep.finish({}).replay.diverged.why), /masked/);
  // the model's recorded call to a masked tool stops the provider stand-in too
  const prov = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p'] });
  const fake = { name: 'm', async chat() { return { content: null, toolCalls: [{ id: 'c1', name: 'browse.navigate', args: { url } }], wantsTools: true, finishReason: 'tool_calls', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'm' }; } };
  await prov.wrapProvider(fake, () => 'run').chat({ messages: [{ role: 'user', content: 'x' }], tools: [] });
  const r2 = prov.finish({});
  assert.equal(r2.calls[0].reply.toolCalls[0].args.url, `${A}/q?token=<masked>`);
  const stand = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p'], replay: r2 }).standInProvider();
  await assert.rejects(() => stand.chat({ messages: [], tools: [] }), (e) => e instanceof ReplayDiverged && /masked/.test(e.message));
});

test('A5 the masking: names kept, values gone, fragments too, several addresses in one text; text and addresses without values unchanged', () => {
  assert.equal(maskUrlValues('https://a.test/p?token=abc&x=1'), 'https://a.test/p?token=<masked>&x=<masked>');
  assert.equal(maskUrlValues('https://a.test/p?token=abc#k=v&z=2'), 'https://a.test/p?token=<masked>#k=<masked>&z=<masked>');
  assert.equal(maskUrlValues('see https://a.test/x?id=7 and http://b.test/y?q=1&r=2 now'), 'see https://a.test/x?id=<masked> and http://b.test/y?q=<masked>&r=<masked> now');
  assert.equal(maskUrlValues('https://a.test/p?flag'), 'https://a.test/p?flag');
  for (const same of ['https://a.test/p', 'https://a.test/p#section', 'no address here: a=b', '']) assert.equal(maskUrlValues(same), same);
  assert.equal(maskUrlValues(42), 42);
});

test('A6 the reason is code tokens only: a token that is not one is dropped, and a reply never puts text in it', () => {
  assert.equal(reasonLine(['ground=person', 'outcome=arrived', 'status=2xx', 'rung=direct']), 'ground=person outcome=arrived status=2xx rung=direct');
  assert.equal(reasonLine(['ground=https://a.test/x?k=v', 'outcome=arrived', 'note=has space', 'x=Y']), 'outcome=arrived');
  assert.equal(reasonLine([]), null);
  const reply = { ok: false, refused: 'https://secret.example/x?k=v is not ok', bound: 'https://secret.example/x' };
  assert.equal(tokensOf(reply, 'person').join(' ').includes('secret'), false, 'a bound that is not a code word was kept');
  const reasons = createBrowseReasons();
  reasons.put('browse.navigate', 'https://a.test/', ['ground=person', 'outcome=arrived']);
  assert.equal(reasons.take({ toolName: 'browse.navigate', args: { url: 'https://other.test/' } }), null, 'another call took it');
  assert.equal(reasons.take({ toolName: 'browse.navigate', args: { url: 'https://a.test/' } }).line, 'ground=person outcome=arrived');
  assert.equal(reasons.take({ toolName: 'browse.navigate', args: { url: 'https://a.test/' } }), null, 'taken twice');
});
