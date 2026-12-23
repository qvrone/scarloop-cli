// What CODE reads in a folder for routeTask's checks (the FolderPort of route-task.ts), from the finders the step
// procedures' slots already use (step-slots.mjs). It never reads the words. Read-only.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { slotCandidates, createTables, tableColumns } from './step-slots.mjs';
import { locateRunner } from './sandbox.mjs';

/** The runtime's scratch database looks here; a test pins the two equal. */
export const SCRATCH_PG_BIN = '/opt/homebrew/opt/postgresql@14/bin';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * `ALTER TABLE [IF EXISTS] [ONLY] [<schema>.]<table> ... ENABLE ROW LEVEL SECURITY`, that table only (its name ends there), the
 * ENABLE in the same statement (a multi-action ALTER TABLE; never past a `;`).
 */
export const rlsPattern = (table) => new RegExp(`ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(?:"?[A-Za-z_][A-Za-z0-9_]*"?\\.)?"?${esc(table)}"?(?![A-Za-z0-9_])[^;]*?\\bENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i');

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const names = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

/** The FolderPort: migrations folders, their tables and columns, the file that turns row security on, and the scratch-database fact. */
export function folderPort(folder, host = {}) {
  return {
    migrationsDirs: () => slotCandidates(folder, 'migrations_dir', {}, host).map((c) => c.value),
    tables: (dir) => createTables(folder, dir),
    columns: (dir, table) => tableColumns(folder, dir, table).columns,
    rlsFile: (dir, table) => {
      const re = rlsPattern(table);
      for (const name of names(join(folder, dir))) {
        if (!name.endsWith('.sql') || !isFile(join(folder, dir, name))) continue;
        const text = read(join(folder, dir, name));
        if (text !== null && re.test(text)) return `${dir}/${name}`;
      }
      return null;
    },
    scratchDb: host.scratchDb === true,
  };
}

/**
 * The checks runScratchDbTest makes before it starts (macOS, the sandbox runner, the scratch Postgres binaries); D3.4 reads it as
 * the scratch database being available.
 */
export function scratchDbReady({ env = process.env, scarloopHome = null, sandboxBinary = undefined, platform = process.platform, exists = existsSync } = {}) {
  if (platform !== 'darwin') return false;
  const bin = sandboxBinary !== undefined ? sandboxBinary : locateRunner(env, scarloopHome, exists);
  if (!bin || !exists(bin)) return false;
  return ['initdb', 'pg_ctl', 'postgres'].every((x) => exists(join(SCRATCH_PG_BIN, x)));
}
