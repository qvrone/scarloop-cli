// Unit rows. No model, no network, no gateway.
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureLike, chatRequest } from './spine-helpers.mjs';
import { ReplayDiverged, TRACE_FLAG, createSpineRun, countsOf, digestOf, estimateTokens, guarded, isAcknowledgement, requestText, sharedPrefix, spineLayer, traceMode, MAX_RECORD_BYTES } from '../src/spine-trace.mjs';

test('M1 the flag: SCARLOOP_SPINE_TRACE is off unless set, and off for 0, off and empty', () => {
  assert.equal(TRACE_FLAG, 'SCARLOOP_SPINE_TRACE');
  for (const v of [undefined, '', '0', 'off', 'OFF', 'false']) assert.equal(traceMode({ [TRACE_FLAG]: v }, {}), null, 'off for ' + JSON.stringify(v));
  assert.deepEqual(traceMode({ [TRACE_FLAG]: '1' }, {}), { dir: null });
  assert.deepEqual(traceMode({ [TRACE_FLAG]: 'on' }, {}), { dir: null });
  assert.deepEqual(traceMode({ [TRACE_FLAG]: '/tmp/some-dir' }, {}), { dir: '/tmp/some-dir' });
  // a test seam beats the environment, and an empty one is still "on"
  assert.deepEqual(traceMode({}, { spine: { dir: '/x' } }), { dir: '/x' });
  assert.notEqual(traceMode({}, { spine: {} }), null);
});

test('M2 the token count is characters over four, rounded up, and says ESTIMATE', () => {
  assert.deepEqual(estimateTokens(0), { value: 0, label: 'ESTIMATE' });
  assert.deepEqual(estimateTokens(1), { value: 1, label: 'ESTIMATE' });
  assert.deepEqual(estimateTokens(4), { value: 1, label: 'ESTIMATE' });
  assert.deepEqual(estimateTokens(5), { value: 2, label: 'ESTIMATE' });
  assert.deepEqual(estimateTokens(4000), { value: 1000, label: 'ESTIMATE' });
});

test('M3 the prefix shared with the previous request is exact, and the first request shares nothing', () => {
  assert.equal(sharedPrefix('', 'abc'), 0);
  assert.equal(sharedPrefix('abcdef', 'abcxyz'), 3);
  assert.equal(sharedPrefix('abc', 'abc'), 3);
  assert.equal(sharedPrefix('abc', 'abcdef'), 3);
  const a = chatRequest({ user: ['task'], tools: ['t1', 't2'] });
  const b = chatRequest({ user: ['task'], tools: ['t1', 't2'], more: [['assistant', 'a1'], ['tool', 'r1']] });
  const ta = requestText(a);
  const tb = requestText(b);
  assert.ok(tb.startsWith(ta.slice(0, ta.length - 2)), 'a longer request keeps the earlier one as its prefix (but for the closing)');
  assert.ok(sharedPrefix(ta, tb) > ta.length * 0.8);
  // a different tool list breaks the prefix at the tools, i.e. at the start
  const c = chatRequest({ user: ['task'], tools: ['t9'] });
  assert.ok(sharedPrefix(ta, requestText(c)) < 40);
});

test('M4 the digest is stable, ignores key order, and tells different values apart', () => {
  assert.equal(digestOf({ a: 1, b: [1, 2] }), digestOf({ b: [1, 2], a: 1 }));
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
  assert.match(digestOf('x'), /^[0-9a-f]{16}$/);
});

test('M5 an acknowledgement is a whole message from a closed list, never a request with a verb', () => {
  for (const t of ['thanks', 'Thank you!', 'ok', 'OK.', 'okay', 'got it', 'great, thanks', 'yes', 'cool', 'perfect']) assert.equal(isAcknowledgement(t), true, t);
  for (const t of ['ok run the tests', 'yes please add a function', 'thanks, now fix the bug', 'hello', '', 'fix it']) assert.equal(isAcknowledgement(t), false, t);
});

test('M6 sections: characters per labelled block, in order, from the growth of the prompt', () => {
  const run = createSpineRun({ measure: measureLike, prompt: 'task text', entry: 'interactive', project: '/p' });
  let prompt = 'task text';
  run.grew('request', prompt);
  prompt += '\n\nINSTRUCTIONS HERE';
  run.grew('instructions', prompt);
  run.grew('skills', prompt); // nothing was added: no entry
  prompt += '\nMEMORY';
  run.grew('memory', prompt);
  const rec = run.finish({});
  assert.deepEqual(rec.sections, [{ label: 'request', chars: 9 }, { label: 'instructions', chars: 19 }, { label: 'memory', chars: 7 }]);
  assert.equal(rec.sectionChars, 35);
});

test('M7 a provider wrapper records the request size, the prefix, the reply and the usage split per call; it never changes the request or the reply', async () => {
  const seen = [];
  const reply = { content: 'ok', toolCalls: [], wantsTools: false, finishReason: 'stop', usage: { totalTokens: 55, input: 10, cachedRead: 40, cachedWrite: 3, output: 2, source: 'usage' }, model: 'm' };
  const inner = { name: 'fake', async chat(req) { seen.push(req); return reply; } };
  const run = createSpineRun({ measure: measureLike, prompt: 'p', entry: 'interactive', project: '/p' });
  let kind = 'door';
  const wrapped = run.wrapProvider(inner, () => kind);
  await wrapped.chat(chatRequest({ system: 'DOOR', user: ['door text'] }));
  kind = 'run';
  const r1 = chatRequest({ user: ['one'], tools: ['t1'] });
  const out1 = await wrapped.chat(r1);
  const r2 = chatRequest({ user: ['one'], tools: ['t1'], more: [['assistant', 'x'], ['tool', 'y']] });
  const out2 = await wrapped.chat(r2);
  assert.equal(out1, reply, 'the reply object is handed back as it came');
  assert.equal(out2, reply);
  assert.equal(seen[1], r1, 'the request object is passed through untouched');
  assert.equal(seen[2], r2);
  const rec = run.finish({});
  assert.deepEqual(rec.calls.map((c) => c.kind), ['door', 'run', 'run']);
  assert.equal(rec.calls[0].prefixChars, 0, 'the first request shares nothing');
  assert.equal(rec.calls[1].prefixChars, 0, 'the first RUN request shares nothing with the door call: they are two conversations');
  assert.ok(rec.calls[2].prefixChars > 0 && rec.calls[2].prefixChars < rec.calls[2].totalChars);
  assert.ok(rec.calls[2].cacheEligibleShare > 0 && rec.calls[2].cacheEligibleShare < 1);
  assert.deepEqual(rec.calls[1].tokensEstimate, { value: Math.ceil(rec.calls[1].totalChars / 4), label: 'ESTIMATE' });
  assert.deepEqual(rec.calls[1].promptParts, measureLike(r1));
  assert.deepEqual(rec.calls[1].usage, { input: 10, cachedRead: 40, cachedWrite: 3, output: 2, source: 'usage' }, 'the ACP split, as the provider reported it');
  assert.equal(rec.calls[1].usageSource, 'reported');
  assert.equal(rec.calls[1].replyDigest, digestOf({ content: 'ok', toolCalls: [] }));
});

test('M8 a usage with no cache fields is recorded as not split, never as zero cache', async () => {
  const inner = { name: 'plain', async chat() { return { content: 'ok', toolCalls: [], usage: { promptTokens: 7, completionTokens: 2, totalTokens: 9 } }; } };
  const run = createSpineRun({ measure: measureLike, prompt: 'p', entry: 'interactive', project: '/p' });
  await run.wrapProvider(inner, () => 'run').chat(chatRequest({ user: ['a'] }));
  const rec = run.finish({});
  assert.equal(rec.calls[0].usage, null);
  assert.equal(rec.calls[0].usageSource, 'not_split');
  assert.deepEqual(rec.calls[0].usageTotals, { promptTokens: 7, completionTokens: 2, totalTokens: 9 });
});

test('M9 counts: first round goal only, rounds after a read, tool_search only rounds, acknowledgement, the tool-call args and result digests', async () => {
  const run = createSpineRun({ measure: measureLike, prompt: 'thanks', entry: 'interactive', project: '/p', riskOf: (n) => (n === 'file.read' || n === 'file.search' ? 'read' : 'write') });
  const replies = [
    { content: null, toolCalls: [{ id: '1', name: 'goal.set', args: { program: 'done :- ran("x").' } }] },
    { content: null, toolCalls: [{ id: '2', name: 'file.read', args: { path: 'a' } }] },
    { content: null, toolCalls: [{ id: '3', name: 'tool_search', args: { query: 'x' } }] },
    { content: null, toolCalls: [{ id: '4', name: 'file.write', args: { path: 'b', content: 'c' } }] },
    { content: 'done', toolCalls: [] },
  ];
  let i = 0;
  const w = run.wrapProvider({ name: 'f', async chat() { return replies[i++]; } }, () => 'run');
  for (let n = 0; n < replies.length; n++) await w.chat(chatRequest({ user: ['u' + n] }));
  const counts = countsOf(run.finish({}));
  assert.equal(counts.modelRounds, 5);
  assert.equal(counts.firstRoundGoalOnly, true);
  assert.equal(counts.toolSearchOnlyRounds, 1);
  assert.equal(counts.roundsAfterReadOnly, 1, 'only round 3 follows a read-only tool (file.read); tool_search and writes are not read-only');
  assert.equal(counts.acknowledgement, true);
});

test('M10 O12: a fault inside the meter is recorded as a fault and never reaches the run', async () => {
  assert.equal(guarded(() => { throw new Error('boom'); }, 'x'), undefined, 'guarded returns nothing for a throw');
  const faults = [];
  const run = createSpineRun({ measure: () => { throw new Error('measure broke'); }, prompt: 'p', entry: 'interactive', project: '/p', onFault: (f) => faults.push(f) });
  const reply = { content: 'ok', toolCalls: [] };
  const out = await run.wrapProvider({ name: 'f', async chat() { return reply; } }, () => 'run').chat(chatRequest({ user: ['a'] }));
  assert.equal(out, reply, 'the reply still arrives');
  run.grew('request', 'abc');
  const rec = run.finish({});
  assert.ok(rec.faults.length >= 1, 'the fault is in the record');
  assert.match(rec.faults[0].stage, /measure|call/);
  assert.ok(faults.length >= 1);
  // a sink that throws does not escape finish either
  const run2 = createSpineRun({ measure: measureLike, prompt: 'p', entry: 'interactive', project: '/p', sink: () => { throw new Error('sink broke'); } });
  assert.doesNotThrow(() => run2.finish({}));
});

test('M11 ReplayDiverged names the position and what was asked', () => {
  const e = new ReplayDiverged({ stage: 'provider', kind: 'door', position: 0, why: 'no recorded reply' });
  assert.ok(e instanceof Error);
  assert.equal(e.detail.position, 0);
  assert.match(e.message, /door/);
});

test('M12 the gateway patch: a recorded call holds no project path, a replay in ANOTHER folder gets the recorded result with its own path, and the real gateway is never reached', async () => {
  let reached = 0;
  const gw = { async invokeResolved(tool, args) { reached += 1; return { outcome: 'success', value: { path: args.path, text: 'hello from ' + args.path } }; } };
  const rec = createSpineRun({ measure: measureLike, prompt: 'edit /tmp/x/proj/a.txt', project: ['/tmp/x/proj'] });
  rec.attachGateway(gw);
  const live = await gw.invokeResolved('file.read', { path: '/tmp/x/proj/a.txt' }, {});
  assert.equal(live.value.path, '/tmp/x/proj/a.txt', 'recording hands the real result back untouched');
  const record = rec.finish({});
  assert.equal(reached, 1);
  assert.equal(record.counters.realGateway, 1, 'in a recording the call is a real one and is counted');
  assert.equal(JSON.stringify(record).includes('/tmp/x/proj'), false, 'no project path in the record');
  assert.match(JSON.stringify(record), /<PROJECT>\/a\.txt/);
  // replay in another folder, on a gateway whose real function would count
  reached = 0;
  const gw2 = { async invokeResolved() { reached += 1; throw new Error('the real gateway was reached in a replay'); } };
  const rep = createSpineRun({ measure: measureLike, prompt: 'x', project: ['/tmp/y/other'], replay: record });
  rep.attachGateway(gw2);
  const out = await gw2.invokeResolved('file.read', { path: '/tmp/y/other/a.txt' }, {});
  assert.deepEqual(out, { outcome: 'success', value: { path: '/tmp/y/other/a.txt', text: 'hello from /tmp/y/other/a.txt' } }, 'the recorded result, with this replay\'s own path');
  assert.equal(reached, 0);
  const done = rep.finish({});
  assert.equal(done.counters.realGateway, 0);
  assert.equal(done.replay.completed, true, 'every recorded ask (one gateway call, no model call) was served');
  assert.equal(done.replay.positions.gateway, 1);
  // a call with no current run goes straight to the real gateway, untouched
  rep.finish({});
  const gw3 = { async invokeResolved() { return 'real'; } };
  const r3 = createSpineRun({ replay: record });
  const detach = r3.attachGateway(gw3);
  r3.finish({});
  assert.equal(await gw3.invokeResolved('x', {}, {}), 'real', 'after finish the patch passes straight through');
});

test('M13 a project reached by two spellings (the path as given and its realpath, e.g. /tmp and /private/tmp) is put back in the SAME spelling it was recorded in, so a replayed result has the recorded length', async () => {
  const gw = { async invokeResolved(tool, args) { return { outcome: 'success', value: { given: '/tmp/x/proj/a.txt', real: '/private/tmp/x/proj/a.txt' } }; } };
  const rec = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/tmp/x/proj', '/private/tmp/x/proj'] });
  rec.attachGateway(gw);
  await gw.invokeResolved('file.read', {}, {});
  const record = rec.finish({});
  assert.equal(JSON.stringify(record).includes('/tmp/x/proj'), false);
  const gw2 = { async invokeResolved() { throw new Error('real'); } };
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/tmp/y/other-folder', '/private/tmp/y/other-folder'], replay: record });
  rep.attachGateway(gw2);
  const out = await gw2.invokeResolved('file.read', {}, {});
  assert.deepEqual(out.value, { given: '/tmp/y/other-folder/a.txt', real: '/private/tmp/y/other-folder/a.txt' });
});

test('M14 calls that run at the same time are recorded in the order they STARTED, which is the order a replay asks for them', async () => {
  const done = [];
  const gw = { async invokeResolved(tool) { await new Promise((r) => setTimeout(r, tool === 'slow' ? 30 : 1)); done.push(tool); return { outcome: 'success', value: tool }; } };
  const rec = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'] });
  rec.attachGateway(gw);
  await Promise.all([gw.invokeResolved('slow', {}, {}), gw.invokeResolved('fast', {}, {})]);
  assert.deepEqual(done, ['fast', 'slow'], 'the fast one finished first');
  const record = rec.finish({});
  assert.deepEqual(record.gateway.map((g) => g.tool), ['slow', 'fast'], 'but the record lists them by start');
  const gw2 = { async invokeResolved() { throw new Error('real'); } };
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], replay: record });
  rep.attachGateway(gw2);
  const out = await Promise.all([gw2.invokeResolved('slow', {}, {}), gw2.invokeResolved('fast', {}, {})]);
  assert.deepEqual(out.map((o) => o.value), ['slow', 'fast']);
  assert.equal(rep.finish({}).replay.completed, true);
});

test('M15 a replay that is asked for one more round than was recorded has served every recorded ask but has not completed', async () => {
  const recRun = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'] });
  await recRun.wrapProvider({ name: 'f', async chat() { return { content: 'a', toolCalls: [], usage: null }; } }, () => 'run').chat(chatRequest({ user: ['u'] }));
  const record = recRun.finish({});
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], replay: record });
  const w = rep.wrapProvider(rep.standInProvider(), () => 'run');
  assert.equal((await w.chat(chatRequest({ user: ['u'] }))).content, 'a');
  await assert.rejects(() => w.chat(chatRequest({ user: ['u', 'again'] })), (e) => e instanceof ReplayDiverged);
  const done = rep.finish({});
  assert.equal(done.replay.served, true);
  assert.equal(done.replay.completed, false);
  assert.deepEqual(done.replay.diverged, { stage: 'provider', kind: 'run', position: 1, why: 'no recorded reply at this position' });
});

test('M16 a call that THREW when recorded throws the same message when replayed (never a value that looks like a result)', async () => {
  const gw = { async invokeResolved() { throw new Error('COMMAND_REFUSED: the sandbox did not run it'); } };
  const rec = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'] });
  rec.attachGateway(gw);
  await assert.rejects(() => gw.invokeResolved('shell.run', { command: 'x' }, {}), /COMMAND_REFUSED/);
  const record = rec.finish({});
  assert.equal(record.gateway[0].state, 'THREW');
  const gw2 = { async invokeResolved() { throw new Error('real'); } };
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], replay: record });
  rep.attachGateway(gw2);
  await assert.rejects(() => gw2.invokeResolved('shell.run', { command: 'x' }, {}), (e) => e.message === 'COMMAND_REFUSED: the sandbox did not run it');
  assert.equal(rep.finish({}).replay.completed, true);
});

test('M17 the layer (below the run monitor): a recorded call is the result the layers above see; a replay answers it without calling anything below, and the gateway under it is not reached twice', async () => {
  let below = 0;
  let reachedGateway = 0;
  const gw = { async invokeResolved(tool) { reachedGateway += 1; return { outcome: 'success', value: 'inner ' + tool }; } };
  const tools = { async invoke(tool, args) { below += 1; const r = await gw.invokeResolved(tool, args); return { ...r, note: 'rehearsal said ok' }; } };
  const holder = { run: null };
  const layer = spineLayer(() => holder.run);
  // a call with no current run goes straight down
  const none = await (await layer(tools, {})).invoke('file.read', { path: 'a' }, {});
  assert.equal(none.note, 'rehearsal said ok');
  assert.equal(below, 1);
  // record
  const rec = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'] });
  rec.attachGateway(gw); // the public path is patched too: a call made BY the layer must not be recorded twice
  holder.run = rec;
  const live = await (await layer(tools, {})).invoke('file.read', { path: '/p/x/a' }, {});
  assert.equal(live.note, 'rehearsal said ok', 'the layers above see exactly what the layers below returned');
  const record = rec.finish({});
  assert.equal(record.gateway.length, 1, 'one call, one record, not one per layer');
  assert.equal(record.gateway[0].result.note, 'rehearsal said ok', 'the recorded result is the one AFTER the rehearsal layer, which is what the model reads');
  assert.equal(JSON.stringify(record).includes('/p/x/'), false);
  // replay
  below = 0; reachedGateway = 0;
  const gw2 = { async invokeResolved() { reachedGateway += 1; throw new Error('real'); } };
  const tools2 = { async invoke() { below += 1; throw new Error('below'); } };
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/q/y'], replay: record });
  rep.attachGateway(gw2);
  holder.run = rep;
  const out = await (await layer(tools2, {})).invoke('file.read', { path: '/q/y/a' }, {});
  assert.equal(out.note, 'rehearsal said ok');
  assert.equal(below, 0, 'nothing below the layer ran: no rehearsal, no ask, no checkpoint, no sandbox');
  assert.equal(reachedGateway, 0);
  assert.equal(rep.finish({}).counters.realGateway, 0);
});

test('M18 a model call made INSIDE a tool call (the large-file reader asks a model) is recorded as nested: it is real spend, but a replay never makes it (the tool is not executed), so it is not part of the run\'s call sequence or its prefix chain', async () => {
  const run = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'] });
  const provider = run.wrapProvider({ name: 'f', async chat() { return { content: 'ok', toolCalls: [], usage: null }; } }, () => 'run');
  const tools = { async invoke() { await provider.chat(chatRequest({ system: 'RLM SYSTEM', user: ['read this big file'] })); return { outcome: 'success', value: 'x' }; } };
  const layer = spineLayer(() => run);
  await provider.chat(chatRequest({ user: ['one'], tools: ['t1'] }));
  await (await layer(tools, {})).invoke('file.read', {}, {});
  await provider.chat(chatRequest({ user: ['one'], tools: ['t1'], more: [['assistant', 'x'], ['tool', 'y']] }));
  const rec = run.finish({});
  assert.deepEqual(rec.calls.map((c) => c.kind), ['run', 'nested', 'run']);
  assert.ok(rec.calls[2].prefixChars > 0, 'the second run call is compared with the first RUN call, not with the nested one');
  const counts = countsOf(rec);
  assert.equal(counts.modelRounds, 2);
  assert.equal(counts.nestedCalls, 1);
  // a replay: only the two run calls are asked for
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], replay: rec });
  const w = rep.wrapProvider(rep.standInProvider(), () => 'run');
  await w.chat(chatRequest({ user: ['one'] }));
  await (await spineLayer(() => rep)({ async invoke() { throw new Error('below'); } }, {})).invoke('file.read', {}, {});
  await w.chat(chatRequest({ user: ['two'] }));
  assert.equal(rep.finish({}).replay.served, true);
});

test('M19 a tool call made inside another tool call (a helper agent\'s own steps) is not listed: the outer call is the one a replay answers', async () => {
  const run = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'] });
  const holder = { run };
  const layer = spineLayer(() => holder.run);
  let inner;
  const tools = { async invoke(tool) { if (tool === 'agent.delegate') await inner.invoke('file.read', {}, {}); return { outcome: 'success', value: tool }; } };
  inner = await layer(tools, {});
  await inner.invoke('agent.delegate', {}, {});
  const rec = run.finish({});
  assert.deepEqual(rec.gateway.map((g) => g.tool), ['agent.delegate']);
});

test('M20 O12: a throw inside noteDuration is a recorded fault, never a throw into the learning hook that calls it', () => {
  const run = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], onDuration: () => { throw new Error('meter broke in noteDuration'); } });
  assert.doesNotThrow(() => run.noteDuration('learnToolsFromProvenRun', 5));
  const rec = run.finish({});
  assert.ok(rec.faults.some((f) => f.stage === 'duration' && /noteDuration/.test(f.message)));
});

test('M21 a record file over the size cap keeps counts and digests and drops the result bodies; a replay of it says so instead of guessing; old files are pruned', async () => {
  const { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'spine-cap-'));
  const old = join(dir, 'spine-0001-old.json');
  writeFileSync(old, '{}');
  const past = new Date(Date.now() - 30 * 86_400_000);
  utimesSync(old, past, past);
  const gw = { async invokeResolved() { return { outcome: 'success', value: 'x'.repeat(MAX_RECORD_BYTES + 10) }; } };
  const run = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], dir });
  run.attachGateway(gw);
  await gw.invokeResolved('file.read', {}, {});
  const mem = run.finish({});
  const files = readdirSync(dir);
  assert.deepEqual(files.filter((f) => f.includes('old')), [], 'a file older than the retention is removed');
  assert.equal(files.length, 1);
  assert.ok(statSync(join(dir, files[0])).size < MAX_RECORD_BYTES, 'the file is under the cap');
  const onDisk = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
  assert.equal(onDisk.truncated, true);
  assert.equal(onDisk.gateway[0].result, undefined);
  assert.equal(onDisk.gateway[0].resultDigest, mem.gateway[0].resultDigest, 'the digest stays');
  const rep = createSpineRun({ measure: measureLike, prompt: 'p', project: ['/p/x'], replay: onDisk });
  const gw2 = { async invokeResolved() { throw new Error('real'); } };
  rep.attachGateway(gw2);
  await assert.rejects(() => gw2.invokeResolved('file.read', {}, {}), (e) => e instanceof ReplayDiverged && /size cap/.test(e.message));
});
