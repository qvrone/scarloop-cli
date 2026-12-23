// checkpoints. Before an agent changes a file (file.write, file.edit, file.patch), the file's bytes are saved once per
// run; after the change, what the run left there is recorded. `scarloop undo` puts a run's files back exactly
// (sha256-checked) and removes the files it created.
//
// Never loses later work: a file is put back only if it still holds exactly what the run left. A file changed since
// (by the person or a later run) is skipped and named. A restore saves what it overwrites as a checkpoint of its own,
// so an undo can itself be undone. Commands' own file changes (shell.run) are NOT covered: their before-state is
// not known before they run. Stored under the harness data folder, never inside the project.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { insideProject, runKeyOf, CODE_FILES_TABLE } from './coding-tools.js';
import { changedPathsOf } from './step-monitor.js';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';

export const CHECKPOINT_KEEP = 20;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const safe = (k: string) => k.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);

export interface CheckpointEntry { path: string; existed: boolean; before: string | null; after: string | null }
export interface CheckpointManifest { runKey: string; root: string; at: number; files: CheckpointEntry[] }
export interface RestoreResult { run: string; restored: string[]; removed: string[]; skipped: { path: string; why: string }[]; undoOf: string }

export function checkpointStore(dir: string, now: () => number = Date.now) {
  const blobs = join(dir, 'blobs');
  const fileOf = (runKey: string) => join(dir, 'runs', safe(runKey) + '.json');
  const load = (runKey: string): CheckpointManifest | null => { try { return JSON.parse(readFileSync(fileOf(runKey), 'utf8')); } catch { return null; } };
  const save = (m: CheckpointManifest) => {
    mkdirSync(join(dir, 'runs'), { recursive: true, mode: 0o700 });
    const f = fileOf(m.runKey);
    writeFileSync(f + '.tmp', JSON.stringify(m), { mode: 0o600 });
    renameSync(f + '.tmp', f);
  };
  const putBlob = (bytes: Buffer): string => {
    const h = sha(bytes);
    mkdirSync(blobs, { recursive: true, mode: 0o700 });
    const f = join(blobs, h);
    if (!existsSync(f)) writeFileSync(f, bytes, { mode: 0o600 });
    return h;
  };
  const list = (): CheckpointManifest[] => {
    let names: string[] = [];
    try { names = readdirSync(join(dir, 'runs')).filter((n) => n.endsWith('.json')); } catch { return []; }
    return names.map((n) => { try { return JSON.parse(readFileSync(join(dir, 'runs', n), 'utf8')) as CheckpointManifest; } catch { return null; } })
      .filter((m): m is CheckpointManifest => m !== null && m.files.some((f) => f.after !== null)).sort((a, b) => b.at - a.at);
  };
  const prune = () => {
    for (const m of list().slice(CHECKPOINT_KEEP)) rmSync(fileOf(m.runKey), { force: true });
    const used = new Set(list().flatMap((m) => m.files.map((f) => f.before).filter(Boolean) as string[]));
    try { for (const b of readdirSync(blobs)) if (!used.has(b)) rmSync(join(blobs, b), { force: true }); } catch { /* no blobs yet */ }
  };
  const api = {
    /** Before a change: save each file's bytes the first time this run touches it. */
    before(runKey: string, root: string, paths: string[]): void {
      const m = load(runKey) ?? { runKey, root, at: now(), files: [] };
      for (const p of paths) {
        let rel: string; let abs: string;
        try { ({ rel, abs } = insideProject(root, p)); } catch { continue; }
        if (m.files.some((f) => f.path === rel)) continue;
        const existed = existsSync(abs) && statSync(abs).isFile();
        m.files.push({ path: rel, existed, before: existed ? putBlob(readFileSync(abs)) : null, after: null });
      }
      save(m);
    },
    /** After a change that succeeded: record what the run left in each file. */
    after(runKey: string, root: string, paths: string[]): void {
      const m = load(runKey);
      if (!m) return;
      for (const p of paths) {
        let rel: string; let abs: string;
        try { ({ rel, abs } = insideProject(root, p)); } catch { continue; }
        const e = m.files.find((f) => f.path === rel);
        if (e) e.after = existsSync(abs) ? sha(readFileSync(abs)) : null;
      }
      m.at = now();
      save(m);
      prune();
    },
    list,
    /** Put a run's files back; the newest run when no key is given. */
    /** Put a run's files back; the newest run when no key is given; only `only` (project paths) when given. */
    restore(runKey?: string, only?: string[]): RestoreResult {
      const m = runKey ? load(runKey) : list()[0] ?? null;
      if (!m) throw new Error(runKey ? `NOT_FOUND: no checkpoint for run ${runKey}` : 'NOT_FOUND: no run has a checkpoint yet');
      const root = realpathSync(m.root);
      const undoKey = 'undo-of-' + m.runKey + '-' + now();
      const plan: { e: CheckpointEntry; abs: string }[] = [];
      const skipped: { path: string; why: string }[] = [];
      for (const e of m.files) {
        // E1 slice 2: reject one file in the editor = put back only that file.
        if (only && !only.includes(e.path)) continue;
        if (e.after === null && !e.existed) continue;
        let abs: string;
        try { abs = insideProject(root, e.path).abs; } catch (err) { skipped.push({ path: e.path, why: (err as Error).message }); continue; }
        const cur = existsSync(abs) ? sha(readFileSync(abs)) : null;
        if (cur === e.before) continue; // already as it was
        if (cur !== e.after) { skipped.push({ path: e.path, why: 'changed since the run: left as it is now' }); continue; }
        if (e.existed && (!e.before || !existsSync(join(blobs, e.before)))) { skipped.push({ path: e.path, why: 'its saved copy is missing' }); continue; }
        plan.push({ e, abs });
      }
      // The restore is a change too: what it overwrites is saved first, so it can be undone.
      api.before(undoKey, root, plan.map((x) => x.e.path));
      const restored: string[] = [];
      const removed: string[] = [];
      for (const { e, abs } of plan) {
        if (!e.existed) { rmSync(abs, { force: true }); removed.push(e.path); continue; }
        const bytes = readFileSync(join(blobs, e.before!));
        if (sha(bytes) !== e.before) { skipped.push({ path: e.path, why: 'its saved copy is damaged' }); continue; }
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs + '.scarloop-tmp', bytes);
        renameSync(abs + '.scarloop-tmp', abs);
        if (sha(readFileSync(abs)) !== e.before) { skipped.push({ path: e.path, why: 'did not read back as saved' }); continue; }
        restored.push(e.path);
      }
      api.after(undoKey, root, plan.map((x) => x.e.path));
      return { run: m.runKey, restored, removed, skipped, undoOf: undoKey };
    },
  };
  return api;
}
export type CheckpointStore = ReturnType<typeof checkpointStore>;

/** The runtime wrapper: innermost, so only a step every outer check let through is saved. */
export function checkpointSteps(store: CheckpointStore, root: () => string | null) {
  return async (tools: any) => ({
    ...tools,
    invoke: async (toolName: string, args: Record<string, unknown>, context: any, options?: any) => {
      const r = root();
      const paths = r ? changedPathsOf(toolName, tools.exposeArgs(toolName, args)) : [];
      if (!r || paths.length === 0) return tools.invoke(toolName, args, context, options);
      const real = realpathSync(r);
      const key = runKeyOf(context) ?? 'run-unknown';
      try { store.before(key, real, paths); } catch { /* a checkpoint never blocks a change; the restore reports what it lacks */ }
      const result = await tools.invoke(toolName, args, context, options);
      if (result?.outcome === 'success') { try { store.after(key, real, paths); } catch { /* as above */ } }
      return result;
    },
  });
}

/** checkpoint.list (read) and checkpoint.restore (a change, undone by another restore). */
export function checkpointTools(store: CheckpointStore): ToolDefinition<any>[] {
  const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };
  return [{
    name: 'checkpoint.list',
    description: 'The runs whose file changes can be undone, newest first: run key, time, and the files each changed.',
    argsSchema: z.object({ ...SCOPED }).strict() as unknown as ToolDefinition['argsSchema'],
    vendor: 'scarloop', riskClass: 'read', reversibility: 'reversible', timeoutMs: 10_000,
    handler: async () => ({ runs: store.list().map((m) => ({ run: m.runKey, at: new Date(m.at).toISOString(), root: m.root,
      files: m.files.filter((f) => f.after !== null || f.existed).map((f) => f.path) })) }),
  }, {
    name: 'checkpoint.restore',
    description: 'Put back the files a run changed (the newest run when run is not given). A file changed since the run is skipped.',
    // The field is `run`, not runKey: a name ending in Key reads as a labelled secret to the outbound guard.
    argsSchema: z.object({ run: z.string().min(1).max(200).optional(), paths: z.array(z.string().min(1).max(400)).min(1).max(100).optional(), ...SCOPED }).strict() as unknown as ToolDefinition['argsSchema'],
    vendor: 'scarloop', riskClass: 'reversible_write', reversibility: 'reversible', governedBy: CODE_FILES_TABLE, timeoutMs: 30_000,
    // A restore saves what it overwrites (undoOf), so restoring that key undoes the undo.
    undo: { toolName: 'checkpoint.restore' },
    handler: async ({ args: a }: { args: { run?: string; paths?: string[] } }) => {
      const r = store.restore(a.run, a.paths);
      return { ...r, verification: { status: r.skipped.length ? 'partial' : 'confirmed', proof: 'sha256 of every restored file matched its saved copy' } };
    },
  }];
}
