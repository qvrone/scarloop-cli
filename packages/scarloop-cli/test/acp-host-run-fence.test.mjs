import './temp-root.mjs';
// The host-run fence. A builder run in auto mode never edits a path this computer runs or obeys by itself. Row
// auto_builder_edit_host_run (before edit_outside_run) decides it from facts: the run is confined, and some path of
// the request has a segment (any depth, case-insensitive, whole segments only) equal to an entry, as named or as
// resolved through symlinks, judged relative to the run root (the root's own location is never judged). Every auto run
// is confined, whatever the request says. The module is imported as a namespace, so a name that does not exist yet
// fails by assertion, not by a load error. No real agent, no network, no model: the scripted fake agent
// (fixtures/fake-acp-agent.mjs) and a real harness. Fix round: R4 seven more entries (21), R2 the refusal says "an
// --auto run", M1 a handed-over write is judged by the table even when an allowed edit request left an allowance, M2 a
// symlink to an absent target is followed (at most 8 hops; a cycle or a longer chain is refused), R1 a path whose
// first segment starts with '~' is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as client from '../src/acp-client.mjs';
import { harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { setupHarness } from './acp-codes-helpers.mjs';

const script = (steps) => JSON.stringify(steps);
const freshDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const ENTRIES = ['.claude/', '.husky/', '.envrc', '.vscode/', '.gitattributes', '.gitmodules', '.mcp.json', 'CLAUDE.md', 'AGENTS.md', '.npmrc',
  '.cargo/', '.pre-commit-config.yaml', 'lefthook.yml', '.devcontainer/',
  // Added in the fix round, in this order.
  '.cursor/', '.codex/', '.gemini/', 'GEMINI.md', '.zed/', '.idea/', '.yarnrc.yml'];
const NEW_ENTRIES = ['.cursor/', '.codex/', '.gemini/', 'GEMINI.md', '.zed/', '.idea/', '.yarnrc.yml'];
/** The words of a host-run refusal. */
const HOST_WORDS = 'so an --auto run does not edit it';
const isDir = (e) => e.endsWith('/');
const bare = (e) => (isDir(e) ? e.slice(0, -1) : e);
/** A path that names entry e under prefix: a file inside a folder entry, the file itself for a file entry. */
const pathFor = (e, prefix = '', name = bare(e)) => (isDir(e) ? `${prefix}${name}/settings.json` : `${prefix}${name}`);
const mixed = (s) => [...s].map((ch, i) => (i % 2 ? ch.toUpperCase() : ch.toLowerCase())).join('');
const DEPTHS = ['', 'apps/', 'apps/x/y/'];

const HOST = (entry) => ({ rule: 'auto_builder_edit_host_run', decision: 'deny', entry });
const OUTSIDE = { rule: 'edit_outside_run', decision: 'deny' };
const AUTO = { rule: 'edit_auto', decision: 'allow' };

test('host-run list: HOST_RUN_PATHS is one frozen list of exactly the 21 entries, in order, written in acp-client.mjs only', () => {
  assert.ok(Array.isArray(client.HOST_RUN_PATHS), 'HOST_RUN_PATHS is exported as an array');
  assert.ok(Object.isFrozen(client.HOST_RUN_PATHS), 'frozen');
  assert.deepEqual([...client.HOST_RUN_PATHS], ENTRIES);
  assert.equal(client.HOST_RUN_PATHS.length, 21);
  assert.deepEqual([...client.HOST_RUN_PATHS].slice(14), NEW_ENTRIES, 'the seven new entries come after the first 14, in order');
  // One list, not two: of every src/*.mjs file, only acp-client.mjs writes the quoted name 'lefthook.yml'.
  const srcDir = fileURLToPath(new URL('../src/', import.meta.url));
  const holders = readdirSync(srcDir).filter((f) => f.endsWith('.mjs'))
    .filter((f) => /['"`]lefthook\.yml['"`]/.test(readFileSync(join(srcDir, f), 'utf8')));
  assert.deepEqual(holders, ['acp-client.mjs']);
});

test('host-run table: row auto_builder_edit_host_run (auto, edit, hostRun) denies and sits before edit_outside_run', () => {
  const table = client.ACP_PERMISSION_TABLE;
  const at = table.findIndex((r) => r._id === 'auto_builder_edit_host_run');
  assert.ok(at >= 0, 'the row exists');
  assert.deepEqual(table[at], { _id: 'auto_builder_edit_host_run', mode: ['auto'], kind: ['edit'], hostRun: true, decision: 'deny' });
  const outside = table.findIndex((r) => r._id === 'edit_outside_run');
  assert.ok(outside >= 0, 'edit_outside_run is still there');
  assert.ok(at < outside, 'before edit_outside_run');
  assert.equal(table.filter((r) => r._id === 'auto_builder_edit_host_run').length, 1, 'one row');
});

test('host-run matcher: hostRunEntryOf matches whole segments at any depth in any case and returns the entry as listed', () => {
  assert.equal(typeof client.hostRunEntryOf, 'function', 'hostRunEntryOf is exported');
  const of = client.hostRunEntryOf;
  for (const e of ENTRIES) {
    const name = bare(e);
    for (const prefix of ['', 'a/', 'a/b/c/']) {
      for (const n of [name, name.toLowerCase(), name.toUpperCase(), mixed(name)]) {
        assert.equal(of(pathFor(e, prefix, n)), e, `${prefix}${n} (as a path to a file)`);
        assert.equal(of(prefix + n), e, `${prefix}${n} (last segment)`);
      }
    }
    // As a middle segment, folder entry or file entry alike.
    assert.equal(of(`${name}/x`), e, `${name}/x`);
    assert.equal(of(`a/${name}/b/c`), e, `a/${name}/b/c`);
  }
  // The entry string exactly as listed.
  assert.equal(of('.CLAUDE/x'), '.claude/');
  assert.equal(of('apps/x/claude.MD'), 'CLAUDE.md');
  assert.equal(of('.cargo/config.toml'), '.cargo/');
  assert.equal(of('CLAUDE.md/x'), 'CLAUDE.md', 'a file entry as a middle segment');
  assert.equal(of('a/.npmrc/b'), '.npmrc');
  assert.equal(of('sub/.Husky/pre-commit'), '.husky/');
  assert.equal(of('.devcontainer/devcontainer.json'), '.devcontainer/');
  assert.equal(of('pkg/LEFTHOOK.YML'), 'lefthook.yml');
  // The new entries, as listed.
  assert.equal(of('.Cursor/mcp.json'), '.cursor/');
  assert.equal(of('a/b/.CODEX/config.toml'), '.codex/');
  assert.equal(of('.gemini/settings.json'), '.gemini/');
  assert.equal(of('docs/gemini.md'), 'GEMINI.md');
  assert.equal(of('.ZED/settings.json'), '.zed/');
  assert.equal(of('x/.idea/workspace.xml'), '.idea/');
  assert.equal(of('.YarnRC.yml'), '.yarnrc.yml');
  // Near names: whole segments only.
  const near = ['.claudeignore', 'CLAUDE.md.bak', '.npmrc.example', '.vscodeignore', 'a.claude/x', 'husky/x', '.github/workflows/ci.yml', 'src/claude.ts',
    'claude/x', '.claude.json', 'x.claude', 'AGENTS.md.orig', 'agents.mdx', 'my.envrc', '.envrc.local', 'envrc', 'lefthook.yaml', 'lefthook-local.yml',
    '.cargo-cache/x', 'cargo/config.toml', '.devcontainers/x', 'devcontainer.json', '.pre-commit-config.yml', '.gitattributes.bak', 'x.gitmodules',
    '.mcp.jsonc', 'mcp.json', '.husky-old/x', 'vscode/settings.json', 'README.md', 'src/a.js', '.git/config', '.env', '.gitignore', 'docs/CLAUDE.md.txt',
    'cursor/x', '.cursor-old/x', '.codex.bak/x', 'codex/x', 'gemini/x', 'GEMINI.md.orig', 'gemini.mdx', '.idea-old/x', 'idea/x', 'zed/settings.json', '.zed.bak',
    'yarnrc.yml', '.yarnrc.yml.bak', '.yarnrc.yaml', ''];
  for (const p of near) assert.equal(of(p), null, JSON.stringify(p));
});

test('host-run decision: every entry by every key shape at every depth is denied by the host-run row under confine in auto, and nothing else changes', () => {
  const root = freshDir('qhr-dec-');
  const decide = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], ...o });
  const shapes = {
    file_path_abs: (rel) => ({ rawInput: { file_path: join(root, rel) } }),
    filePath_rel: (rel) => ({ rawInput: { filePath: rel } }),
    path: (rel) => ({ rawInput: { path: rel } }),
    notebook_path: (rel) => ({ rawInput: { notebook_path: join(root, rel) } }),
    locations: (rel) => ({ rawInput: {}, locations: [{ path: join(root, rel) }] }),
    toolCall_locations: (rel) => ({ toolCall: { rawInput: {}, locations: [{ path: join(root, rel) }] } }),
  };
  for (const e of ENTRIES) {
    for (const prefix of DEPTHS) {
      const rel = pathFor(e, prefix);
      for (const [how, shape] of Object.entries(shapes)) {
        const req = shape(rel);
        const tag = `${how} ${rel}`;
        assert.deepEqual(decide({ confine: true, ...req }), HOST(e), 'confine: ' + tag);
        assert.deepEqual(decide({ confine: false, ...req }), AUTO, 'confine false: ' + tag);
        assert.deepEqual(decide({ ...req }), AUTO, 'no confine: ' + tag);
        assert.deepEqual(decide({ confine: 'yes', ...req }), AUTO, 'only confine === true: ' + tag);
        assert.deepEqual(decide({ mode: 'ask', confine: true, ...req }), { rule: 'ask_mode_rest', decision: 'ask' }, 'ask mode keeps its rows: ' + tag);
      }
    }
    // Case does not matter; the entry comes back as listed.
    for (const prefix of DEPTHS) {
      for (const n of [bare(e).toUpperCase(), mixed(bare(e))]) {
        assert.deepEqual(decide({ confine: true, rawInput: { file_path: join(root, pathFor(e, prefix, n)) } }), HOST(e), `other case ${prefix}${n} (file_path)`);
        assert.deepEqual(decide({ confine: true, rawInput: { path: pathFor(e, prefix, n) } }), HOST(e), `other case ${prefix}${n} (path)`);
        assert.deepEqual(decide({ confine: true, rawInput: {}, locations: [{ path: join(root, pathFor(e, prefix, n)) }] }), HOST(e), `other case ${prefix}${n} (locations)`);
      }
    }
  }
  // A normal file: allowed. Steps and read mode: their own tables.
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: join(root, 'src', 'a.js') } }), AUTO);
  assert.deepEqual(decide({ confine: true, rawInput: { path: 'src/a.js' } }), AUTO);
  assert.deepEqual(decide({ mode: 'steps', confine: true, rawInput: { file_path: join(root, 'src', 'a.js') } }), { rule: 'steps_edit_inside', decision: 'allow' });
  assert.notEqual(decide({ mode: 'steps', confine: true, rawInput: { file_path: join(root, '.claude', 'settings.json') } }).rule, 'auto_builder_edit_host_run', 'never in steps mode');
  assert.deepEqual(decide({ mode: 'read', confine: true, rawInput: { file_path: join(root, '.claude', 'settings.json') } }), { rule: 'read_mode_rest', decision: 'deny' });
  // Other kinds keep their rows.
  assert.deepEqual(decide({ kind: 'read', confine: true, rawInput: { file_path: join(root, '.claude', 'settings.json') } }), { rule: 'looks_act', decision: 'allow' });
  assert.deepEqual(decide({ kind: 'execute', confine: true, rawInput: { path: join(root, '.claude', 'settings.json') } }), { rule: 'auto_rest', decision: 'deny' });
  // .git and .env stay with edit_outside_run.
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: '.git/config' } }), OUTSIDE);
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: '.env' } }), OUTSIDE);
  // One inside normal file and one host-run path in the same request: denied by the host-run row.
  assert.deepEqual(decide({ confine: true, rawInput: { file_path: join(root, 'src', 'a.js') }, locations: [{ path: join(root, 'CLAUDE.md') }] }), HOST('CLAUDE.md'));
});

test('host-run decision: the root\'s own location is not judged, symlinks are judged as named and as resolved, outside host-run names are denied', () => {
  // A root under a .claude/worktrees/x parent is an ordinary folder.
  const holder = freshDir('qhr-wt-');
  const nested = join(holder, '.claude', 'worktrees', 'x');
  mkdirSync(nested, { recursive: true });
  const wt = realpathSync(nested);
  const inWt = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root: wt, protect: [], confine: true, ...o });
  assert.deepEqual(inWt({ rawInput: { file_path: join(wt, 'src', 'a.js') } }), AUTO, 'an ordinary edit under a .claude parent');
  assert.deepEqual(inWt({ rawInput: { path: 'src/a.js' } }), AUTO);
  assert.deepEqual(inWt({ rawInput: {}, locations: [{ path: join(wt, 'src', 'a.js') }] }), AUTO);
  assert.deepEqual(inWt({ rawInput: { file_path: join(wt, '.claude', 'settings.json') } }), HOST('.claude/'), '.claude inside that root');
  assert.deepEqual(inWt({ rawInput: { path: '.claude/settings.json' } }), HOST('.claude/'));

  const root = freshDir('qhr-link-');
  const outside = freshDir('qhr-out-');
  const decide = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], confine: true, ...o });
  // A link inside the folder that resolves to a .claude folder inside it.
  mkdirSync(join(root, '.claude'));
  writeFileSync(join(root, '.claude', 'settings.json'), '{}\n');
  symlinkSync(join(root, '.claude'), join(root, 'link'));
  assert.deepEqual(decide({ rawInput: { file_path: join(root, 'link', 'settings.json') } }), HOST('.claude/'), 'folder link to .claude, existing file');
  assert.deepEqual(decide({ rawInput: { file_path: 'link/new.json' } }), HOST('.claude/'), 'folder link to .claude, new file');
  symlinkSync(join(root, '.claude', 'settings.json'), join(root, 'settings-link.json'));
  assert.deepEqual(decide({ rawInput: { file_path: 'settings-link.json' } }), HOST('.claude/'), 'file link into .claude');
  // A link NAMED as an entry, pointing at an ordinary folder inside: judged as named.
  mkdirSync(join(root, 'plain'));
  symlinkSync(join(root, 'plain'), join(root, '.vscode'));
  assert.deepEqual(decide({ rawInput: { file_path: join(root, '.vscode', 'settings.json') } }), HOST('.vscode/'), 'named .vscode, resolved plain/');
  // A link to an outside folder: outside the run.
  symlinkSync(outside, join(root, 'out-link'));
  assert.deepEqual(decide({ rawInput: { file_path: join(root, 'out-link', 'x.txt') } }), OUTSIDE);
  // Outside files that name an entry: denied (either row).
  writeFileSync(join(outside, 'CLAUDE.md'), '# x\n');
  assert.equal(decide({ rawInput: { file_path: join(outside, 'CLAUDE.md') } }).decision, 'deny', 'outside CLAUDE.md');
  assert.equal(decide({ rawInput: { file_path: join(outside, '.claude', 'settings.json') } }).decision, 'deny', 'outside .claude');
  // And the host-run row must exist for these to be its answers: an inside host-run path is never edit_outside_run.
  assert.deepEqual(decide({ rawInput: { file_path: join(root, '.claude', 'settings.json') } }), HOST('.claude/'));
});

test('host-run agent shapes: Claude Write and Edit, opencode, Codex (toolCall and locations), Antigravity, for inside, outside, host-run and path-less edits', () => {
  const root = freshDir('qhr-shape-');
  const outside = freshDir('qhr-shape-out-');
  const files = { inside: join(root, 'src', 'a.js'), outside: join(outside, 'b.txt'), hostRun: join(root, '.claude', 'settings.json'), pathless: null };
  const expected = { inside: AUTO, outside: OUTSIDE, hostRun: HOST('.claude/'), pathless: OUTSIDE };
  const shapes = {
    // claude-agent-acp 0.107.0, measured.
    claudeWrite: (p) => ({ title: p ? 'Write ' + p : 'Write',
      toolCall: { kind: 'edit', title: p ? 'Write ' + p : 'Write', rawInput: p ? { file_path: p, content: 'hi' } : { content: 'hi' }, ...(p ? { locations: [{ path: p }] } : {}) } }),
    claudeEdit: (p) => ({ title: p ? 'Edit ' + p : 'Edit',
      toolCall: { kind: 'edit', title: p ? 'Edit ' + p : 'Edit', rawInput: { ...(p ? { file_path: p } : {}), old_string: 'a', new_string: 'b', replace_all: false }, ...(p ? { locations: [{ path: p }] } : {}) } }),
    // opencode: filePath.
    opencode: (p) => ({ title: 'edit', rawInput: p ? { filePath: p } : {} }),
    // codex-acp 2.6.0: no rawInput; locations only, or nothing before it has seen the file-change item.
    codexToolCall: (p) => ({ title: 'Editing files', toolCall: { kind: 'edit', title: 'Editing files', ...(p ? { locations: [{ path: p }] } : {}) } }),
    codexLocations: (p) => ({ title: 'Editing files', ...(p ? { locations: [{ path: p }] } : {}) }),
    // Antigravity: not measured; the generic shapes.
    antigravity: (p) => ({ title: 'edit', rawInput: p ? { path: p } : {}, ...(p ? { locations: [{ path: p }] } : {}) }),
  };
  for (const [agent, shape] of Object.entries(shapes)) {
    for (const [what, p] of Object.entries(files)) {
      const got = client.acpPermissionDecision({ kind: 'edit', mode: 'auto', root, protect: [], confine: true, ...shape(p) });
      assert.deepEqual(got, expected[what], `${agent} ${what}`);
    }
  }
  // The case a wholesale refusal of locations-only requests would break: Codex inside, allowed.
  assert.deepEqual(client.acpPermissionDecision({ kind: 'edit', mode: 'auto', root, protect: [], confine: true, toolCall: { kind: 'edit', title: 'Editing files', locations: [{ path: files.inside }] } }), AUTO);
});

test('host-run harness: every auto run is confined (no confine, confine false), Codex shapes, and a handed-over write still works', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  const outsideDir = join(c.userHome, 'elsewhere');
  mkdirSync(outsideDir);
  const outsideFile = join(outsideDir, 'x.txt');
  const deniedEdits = (r) => r.events.filter((e) => e.type === 'step' && e.tool === 'acp.edit' && e.state === 'DENIED');

  // (a) auto, NO confine field, an edit outside the folder: refused by edit_outside_run.
  const a = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: { file_path: outsideFile } }]) });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.permissions.refusedBy.edit_outside_run, 1, JSON.stringify(a.body.permissions));
  assert.equal(a.body.permissions.allowed, 0);
  const aDenied = deniedEdits(a);
  assert.equal(aDenied.length, 1, JSON.stringify(a.events.filter((e) => e.type === 'step')));
  assert.match(aDenied[0].reason, /row edit_outside_run/);

  // (b) the same with confine: false: still refused.
  const b = await c.run({ agent: 'fake', mode: 'auto', confine: false, prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: { file_path: outsideFile } }]) });
  assert.equal(b.status, 200, 'confine: false is still accepted');
  assert.deepEqual(b.body.permissions, { allowed: 0, refused: 1, refusedBy: { edit_outside_run: 1 } });

  // A .git segment, a .env name and no path at all, with no confine field: refused by edit_outside_run.
  const g = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'ask', kind: 'edit', title: 'Edit .git/config', rawInput: { file_path: join(c.proj, '.git', 'config') } },
    { do: 'ask', kind: 'edit', title: 'Edit .env', rawInput: { file_path: join(c.proj, '.env') } },
    { do: 'ask', kind: 'edit', title: 'Edit something' },
  ]) });
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.deepEqual(g.body.permissions, { allowed: 0, refused: 3, refusedBy: { edit_outside_run: 3 } });

  // (e) Codex-shaped: locations only and an empty rawInput, inside: allowed; no locations at all: refused.
  const inside = join(c.proj, 'src', 'a.js');
  const e1 = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'edit', title: 'Editing files', rawInput: {}, locations: [{ path: inside }] }]) });
  assert.equal(e1.status, 200, JSON.stringify(e1.body));
  assert.deepEqual(e1.body.permissions, { allowed: 1, refused: 0, refusedBy: {} }, 'Codex inside edit, locations only');
  const e2 = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'edit', title: 'Editing files', rawInput: {} }]) });
  assert.equal(e2.status, 200, JSON.stringify(e2.body));
  assert.deepEqual(e2.body.permissions, { allowed: 0, refused: 1, refusedBy: { edit_outside_run: 1 } }, 'Codex path-less edit');
  assert.match(deniedEdits(e2)[0]?.reason ?? '', /row edit_outside_run/);

  // (g) a handed-over write of a file in the folder still works in auto (no confine field).
  const w = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'write', path: 'README.md', content: '# demo\nThe first line.\n' }]) });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.deepEqual(w.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text), ['write: ok']);
  assert.equal(readFileSync(join(c.proj, 'README.md'), 'utf8'), '# demo\nThe first line.\n');

  // confine must still be true or false.
  for (const bad of ['yes', 1, null, {}]) {
    const r = await c.run({ agent: 'fake', mode: 'auto', confine: bad, prompt: script([]) });
    assert.equal(r.status, 400, 'refused: ' + JSON.stringify(bad));
    assert.equal(r.body.error, 'confine must be true or false');
  }
});

test('host-run harness: host-run edits are refused by their row with the entry named in the signed step; inside edits pass; ask mode is unchanged', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());

  // (c) three host-run edits in one auto run (no confine field).
  const targets = [
    [join(c.proj, '.claude', 'settings.json'), '".claude/"'],
    [join(c.proj, 'apps', 'x', 'CLAUDE.md'), '"CLAUDE.md"'],
    [join(c.proj, '.NPMRC'), '".npmrc"'],
  ];
  const h = await c.run({ agent: 'fake', mode: 'auto', prompt: script(targets.map(([p]) => ({ do: 'ask', kind: 'edit', title: 'Write ' + p, rawInput: { file_path: p, content: 'x' }, locations: [{ path: p }] }))) });
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.deepEqual(h.body.permissions, { allowed: 0, refused: 3, refusedBy: { auto_builder_edit_host_run: 3 } });
  const denied = h.events.filter((e) => e.type === 'step' && e.tool === 'acp.edit' && e.state === 'DENIED');
  assert.equal(denied.length, 3, JSON.stringify(h.events.filter((e) => e.type === 'step')));
  denied.forEach((d, i) => {
    assert.ok(typeof d.reason === 'string' && d.reason.includes('row auto_builder_edit_host_run'), d.reason);
    assert.ok(d.reason.includes(targets[i][1]), `${d.reason} names ${targets[i][1]}`);
    // The words name an --auto run, never a "builder run".
    assert.ok(d.reason.includes(`${targets[i][1]} is run or obeyed by this computer by itself, ${HOST_WORDS}`), `R2 words: ${d.reason}`);
    assert.ok(!d.reason.includes('builder run'), `no "builder run": ${d.reason}`);
  });

  // The same with confine: true: the same row.
  const hc = await c.run({ agent: 'fake', mode: 'auto', confine: true, prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit', rawInput: { file_path: targets[0][0] } }]) });
  assert.deepEqual(hc.body.permissions, { allowed: 0, refused: 1, refusedBy: { auto_builder_edit_host_run: 1 } });

  // (d) an inside edit of an ordinary file: allowed.
  const inside = join(c.proj, 'src', 'a.js');
  const d = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'ask', kind: 'edit', title: 'Write ' + inside, rawInput: { file_path: inside, content: 'x' }, locations: [{ path: inside }] }]) });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.deepEqual(d.body.permissions, { allowed: 1, refused: 0, refusedBy: {} });

  // (f) ask mode without confine: an outside edit still reaches the person, as before.
  const outsideDir = join(c.userHome, 'elsewhere');
  mkdirSync(outsideDir);
  let token = null;
  const events = [];
  const r = await harnessStream(c.h.socketPath, '/v1/acp-runs', { cwd: c.proj, agent: 'fake', mode: 'ask',
    prompt: script([{ do: 'ask', kind: 'edit', title: 'Edit x.txt', rawInput: { file_path: join(outsideDir, 'x.txt') } }]) }, (o) => {
    events.push(o);
    if (o.type === 'run') token = o.cancelToken;
    if (o.type === 'ask') harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/answer', { id: o.id, cancelToken: token, allow: false });
  }, 60_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(events.filter((e) => e.type === 'ask').length, 1, 'an outside edit in ask mode without confine is put to the person');
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: 1, refusedBy: { ask_mode_rest: 1 } });
});

test('host-run harness (R4, R2): every entry, at depth 0, 1 and 3 and in other case, is refused in an auto run with the entry and the --auto words', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  const cases = [];
  for (const e of ENTRIES) {
    for (const prefix of DEPTHS) cases.push([e, join(c.proj, pathFor(e, prefix))]);
    cases.push([e, join(c.proj, pathFor(e, 'apps/', mixed(bare(e))))]);
  }
  const r = await c.run({ agent: 'fake', mode: 'auto', prompt: script(cases.map(([, p]) => ({ do: 'ask', kind: 'edit', title: 'Write ' + p, rawInput: { file_path: p, content: 'x' }, locations: [{ path: p }] }))) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, { allowed: 0, refused: cases.length, refusedBy: { auto_builder_edit_host_run: cases.length } });
  const denied = r.events.filter((e) => e.type === 'step' && e.tool === 'acp.edit' && e.state === 'DENIED');
  assert.equal(denied.length, cases.length);
  denied.forEach((d, i) => {
    const [e] = cases[i];
    assert.ok(typeof d.reason === 'string' && d.reason.includes('row auto_builder_edit_host_run'), d.reason);
    assert.ok(d.reason.includes(`: "${e}" is run or obeyed by this computer by itself, ${HOST_WORDS}`), `${e}: ${d.reason}`);
    assert.ok(!d.reason.includes('builder run'), d.reason);
  });
  for (const e of NEW_ENTRIES) assert.ok(denied.some((d) => d.reason.includes(`"${e}"`)), 'a new entry is refused: ' + e);
});

test('host-run harness (M1): a handed-over write is judged by the table even when an allowed edit request left an allowance', async (t) => {
  const c = await setupHarness();
  t.after(() => c.h.stop());
  for (const d of ['src', '.claude', join('apps', 'x'), '.vscode', '.cursor']) mkdirSync(join(c.proj, d), { recursive: true });
  const said = (r) => r.events.filter((e) => e.type === 'acp' && e.kind === 'text').map((e) => e.text);
  const deniedEdits = (r) => r.events.filter((e) => e.type === 'step' && e.tool === 'acp.edit' && e.state === 'DENIED');
  const inside = join(c.proj, 'src', 'a.js');
  const targets = [['.claude/settings.json', '".claude/"'], ['apps/x/CLAUDE.md', '"CLAUDE.md"'], ['.vscode/settings.json', '".vscode/"'], ['.cursor/mcp.json', '".cursor/"']];

  // An allowed edit request (paths inside the folder), then four handed-over host-run writes: all four refused by the row.
  const m = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'ask', kind: 'edit', title: 'Edit src/a.js', rawInput: { file_path: inside, old_string: 'a', new_string: 'b' }, locations: [{ path: inside }] },
    ...targets.map(([p]) => ({ do: 'write', path: p, content: 'x\n' })),
  ]) });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(said(m)[0], 'ask: once', 'the edit request itself is allowed: ' + JSON.stringify(said(m)));
  const writesSaid = said(m).filter((s) => s.startsWith('write:'));
  assert.equal(writesSaid.length, 4, JSON.stringify(said(m)));
  writesSaid.forEach((s, i) => assert.ok(s.startsWith('write: error'), `${targets[i][0]}: ${s}`));
  for (const [p] of targets) assert.equal(existsSync(join(c.proj, ...p.split('/'))), false, 'not written: ' + p);
  assert.equal(m.body.permissions.refusedBy.auto_builder_edit_host_run, 4, JSON.stringify(m.body.permissions));
  const denied = deniedEdits(m);
  assert.equal(denied.length, 4, JSON.stringify(m.events.filter((e) => e.type === 'step')));
  denied.forEach((d, i) => {
    assert.ok(d.reason.includes('row auto_builder_edit_host_run'), d.reason);
    assert.ok(d.reason.includes(targets[i][1]), `${d.reason} names ${targets[i][1]}`);
    assert.ok(d.reason.includes(HOST_WORDS), d.reason);
  });

  // The allowance still serves a legitimate write: an allowed edit request, then the handed-over write of that file.
  const ok = await c.run({ agent: 'fake', mode: 'auto', prompt: script([
    { do: 'ask', kind: 'edit', title: 'Edit src/b.js', rawInput: { file_path: join(c.proj, 'src', 'b.js') }, locations: [{ path: join(c.proj, 'src', 'b.js') }] },
    { do: 'write', path: 'src/b.js', content: 'x' },
  ]) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(said(ok), ['ask: once', 'write: ok']);
  assert.equal(readFileSync(join(c.proj, 'src', 'b.js'), 'utf8'), 'x');
  assert.equal(ok.body.permissions.refused, 0, JSON.stringify(ok.body.permissions));

  // A handed-over host-run write with no allowance pending: refused, as before.
  const n = await c.run({ agent: 'fake', mode: 'auto', prompt: script([{ do: 'write', path: '.claude/settings.json', content: 'x\n' }]) });
  assert.equal(n.status, 200, JSON.stringify(n.body));
  assert.equal(said(n).length, 1);
  assert.ok(said(n)[0].startsWith('write: error'), said(n)[0]);
  assert.equal(existsSync(join(c.proj, '.claude', 'settings.json')), false);
  assert.deepEqual(n.body.permissions, { allowed: 0, refused: 1, refusedBy: { auto_builder_edit_host_run: 1 } });
  assert.ok(deniedEdits(n)[0]?.reason.includes('".claude/"'), deniedEdits(n)[0]?.reason);
});

test('host-run decision (M2): a symlink to a target that does not exist yet is followed under confine (chains, relative targets; a cycle or over 8 hops is refused)', () => {
  const root = freshDir('qhr-dangle-');
  const outside = freshDir('qhr-dangle-out-');
  const decide = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], confine: true, ...o });
  const shapes = {
    file_path: (abs) => ({ rawInput: { file_path: abs } }),
    locations: (abs) => ({ rawInput: {}, locations: [{ path: abs }] }),
  };
  const each = (abs, want, tag) => {
    for (const [how, shape] of Object.entries(shapes)) assert.deepEqual(decide(shape(abs)), want, `${tag} (${how})`);
  };
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'sub'));
  symlinkSync(join(root, 'CLAUDE.md'), join(root, 'notes.md'));
  each(join(root, 'notes.md'), HOST('CLAUDE.md'), '(a) notes.md -> absent CLAUDE.md');
  // (b) a link to an absent file outside the root.
  symlinkSync(join(outside, 'absent.rc'), join(root, 'rc.txt'));
  each(join(root, 'rc.txt'), OUTSIDE, '(b) rc.txt -> absent outside file');
  // (c) a chain l1 -> l2 -> <root>/.claude/x (absent, and .claude absent too).
  symlinkSync(join(root, '.claude', 'x'), join(root, 'l2'));
  symlinkSync(join(root, 'l2'), join(root, 'l1'));
  each(join(root, 'l1'), HOST('.claude/'), '(c) l1 -> l2 -> absent .claude/x');
  each(join(root, 'l2'), HOST('.claude/'), '(c) l2 -> absent .claude/x');
  // (d) a relative target, read from the link's own folder.
  symlinkSync('../AGENTS.md', join(root, 'sub', 'n.md'));
  each(join(root, 'sub', 'n.md'), HOST('AGENTS.md'), '(d) sub/n.md -> ../AGENTS.md');
  // (e) a cycle, and a chain of 12 links that ends at an absent ordinary file: both refused.
  symlinkSync(join(root, 'b'), join(root, 'a'));
  symlinkSync(join(root, 'a'), join(root, 'b'));
  each(join(root, 'a'), OUTSIDE, '(e) a -> b -> a');
  for (let i = 0; i < 12; i++) symlinkSync(i < 11 ? join(root, `c${i + 1}`) : join(root, 'src', 'deep.js'), join(root, `c${i}`));
  each(join(root, 'c0'), OUTSIDE, '(e) a chain of 12 links');
  // (f) controls: a link to an absent ordinary file, and a link to an existing ordinary file, stay allowed.
  symlinkSync(join(root, 'src', 'new.js'), join(root, 'ok.md'));
  each(join(root, 'ok.md'), AUTO, '(f) ok.md -> absent src/new.js');
  writeFileSync(join(root, 'src', 'real.js'), 'x\n');
  symlinkSync(join(root, 'src', 'real.js'), join(root, 'real-link.js'));
  each(join(root, 'real-link.js'), AUTO, '(f) real-link.js -> existing src/real.js');
});

test('host-run decision (R1): under confine a path whose first segment starts with "~" is refused; a "~" later in the path is not', () => {
  const root = freshDir('qhr-tilde-');
  const decide = (o) => client.acpPermissionDecision({ kind: 'edit', mode: 'auto', title: 'edit', root, protect: [], ...o });
  const shapes = {
    file_path: (p) => ({ rawInput: { file_path: p } }),
    path: (p) => ({ rawInput: { path: p } }),
    locations: (p) => ({ rawInput: {}, locations: [{ path: p }] }),
  };
  for (const p of ['~/.zshrc', '~', '~root/x', '~/src/a.js']) {
    for (const [how, shape] of Object.entries(shapes)) assert.deepEqual(decide({ confine: true, ...shape(p) }), OUTSIDE, `${JSON.stringify(p)} (${how})`);
  }
  for (const p of ['src/~tmp.txt', join(root, 'src', '~x'), 'a~', 'src/a~']) {
    for (const [how, shape] of Object.entries(shapes)) assert.deepEqual(decide({ confine: true, ...shape(p) }), AUTO, `${JSON.stringify(p)} (${how})`);
  }
});
