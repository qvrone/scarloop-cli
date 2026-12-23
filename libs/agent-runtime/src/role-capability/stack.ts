import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resolveName, type RoleData } from './facts.js';

/**
 * The §4 repository reader, with E10 and §15. All by code, no model. Each file is read by its reader (package.json,
 * pyproject, requirements, Dockerfile FROM, *.tf), and EVERY file is also matched by its Linguist filename or extension.
 * A name resolves only by E5 (`resolveName`); an unresolved name is a fact (`unresolved_name`), never dropped.
 */

export const STACK_LIMITS = Object.freeze({ fileBytes: 1024 * 1024, files: 5000 });
/** The fixed, listed skip rule. */
export const STACK_SKIP_DIRS: readonly string[] = Object.freeze(['node_modules', '.git', 'dist', 'build']);

export interface StackUse { tech: string; file: string; quote: string; how: 'primary' | 'alias' | 'filename' | 'extension' }
export interface StackRead {
  uses: StackUse[];
  unresolved: Array<{ name: string; file: string }>;
  ambiguousNames: Array<{ name: string; file: string; techs: string[] }>;
  extAmbiguous: Array<{ ext: string; file: string; techs: string[] }>;
  skipped: Array<{ path: string; why: string }>;
  /** True when the file limit stopped the walk. */
  truncated: boolean;
  files: number;
}

/** PEP 508: the distribution name before any version, extra, marker or space. */
export function pep508Name(line: string): string | null {
  const m = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/.exec(line);
  return m ? m[1]! : null;
}

/** Dockerfile FROM: the repository part, without registry, tag or digest. Returns null for `scratch` or a stage name. */
export function fromImage(ref: string, stages: ReadonlySet<string>): string | null {
  let s = ref;
  const at = s.indexOf('@');
  if (at >= 0) s = s.slice(0, at); // digest
  const parts = s.split('/');
  if (parts.length > 1 && (parts[0]!.includes('.') || parts[0]!.includes(':') || parts[0] === 'localhost')) parts.shift(); // registry
  const last = parts[parts.length - 1]!;
  const colon = last.indexOf(':');
  if (colon >= 0) parts[parts.length - 1] = last.slice(0, colon);
  const repo = parts.join('/');
  if (repo === '' || repo === 'scratch' || stages.has(ref) || stages.has(repo)) return null;
  return repo;
}

/** Why a manifest file gave no names (review M4: a file that does not parse is stated, never silent). */
export const NOT_VALID_JSON = 'not valid JSON';

function namesOfFile(rel: string, text: string, skip: (why: string) => void = () => {}): string[] {
  const base = basename(rel);
  const out: string[] = [];
  if (base === 'package.json') {
    let j: unknown;
    try { j = JSON.parse(text); } catch { skip(NOT_VALID_JSON); return out; }
    const obj = j as Record<string, unknown>;
    for (const k of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = obj[k];
      if (deps && typeof deps === 'object' && !Array.isArray(deps)) out.push(...Object.keys(deps));
    }
    return out;
  }
  if (base === 'pyproject.toml') {
    let section = '';
    let inDeps = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\s+#.*$/, '');
      const sec = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (sec) { section = sec[1]!.trim(); inDeps = false; continue; }
      if (section === 'project') {
        if (/^\s*dependencies\s*=\s*\[/.test(line)) { inDeps = true; }
        if (inDeps) {
          for (const m of line.matchAll(/"([^"]*)"|'([^']*)'/g)) { const n = pep508Name(m[1] ?? m[2] ?? ''); if (n) out.push(n); }
          // Review M3: only a `]` OUTSIDE quotes ends the list (`"uvicorn[standard]"` holds one).
          if (line.replace(/"[^"]*"|'[^']*'/g, '').includes(']')) inDeps = false;
        }
      } else if (section === 'tool.poetry.dependencies') {
        const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/.exec(line);
        if (m) out.push(m[1]!);
      }
    }
    return out;
  }
  if (/^requirements.*\.txt$/.test(base)) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/(^|\s)#.*$/, '').trim();
      if (line === '' || line.startsWith('-')) continue;
      const n = pep508Name(line);
      if (n) out.push(n);
    }
    return out;
  }
  if (/^Dockerfile/.test(base)) {
    const stages = new Set<string>();
    for (const raw of text.split(/\r?\n/)) {
      const m = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(raw);
      if (!m) continue;
      const img = fromImage(m[1]!, stages);
      if (img) out.push(img);
      if (m[2]) stages.add(m[2]);
    }
    return out;
  }
  if (base.endsWith('.tf')) {
    for (const m of text.matchAll(/^\s*provider\s+"([^"]+)"/gm)) out.push(m[1]!);
    for (const m of text.matchAll(/^\s*resource\s+"([^"_]+)(?:_[^"]*)?"/gm)) out.push(m[1]!);
    return out;
  }
  return out;
}

/** The candidate extensions of a file name, longest first (".d.ts" before ".ts"); the 42 two-dot extensions are read. */
export function extensionsOf(name: string): string[] {
  const out: string[] = [];
  for (let i = name.indexOf('.', 1); i > 0; i = name.indexOf('.', i + 1)) out.push(name.slice(i));
  return out;
}

export function readStack(d: RoleData, root: string): StackRead {
  const r: StackRead = { uses: [], unresolved: [], ambiguousNames: [], extAmbiguous: [], skipped: [], truncated: false, files: 0 };
  const files: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel)).sort()) {
      const p = rel ? `${rel}/${e}` : e;
      const st = lstatSync(join(root, p));
      if (st.isSymbolicLink()) { r.skipped.push({ path: p, why: 'symlink (never followed)' }); continue; }
      if (st.isDirectory()) {
        if (STACK_SKIP_DIRS.includes(e)) { r.skipped.push({ path: p, why: 'skipped folder (fixed rule)' }); continue; }
        walk(p);
        continue;
      }
      if (!st.isFile()) continue;
      if (files.length >= STACK_LIMITS.files) { r.truncated = true; r.skipped.push({ path: p, why: `over ${STACK_LIMITS.files} files` }); continue; }
      if (st.size > STACK_LIMITS.fileBytes) { r.skipped.push({ path: p, why: 'over 1 MB' }); continue; }
      files.push(p);
    }
  };
  walk('');
  r.files = files.length;
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    for (const name of namesOfFile(file, text, (why) => r.skipped.push({ path: file, why }))) {
      // A scoped `@a/b`: the full name, then the scope `a`.
      const tries = name.startsWith('@') && name.includes('/') ? [name, name.slice(1, name.indexOf('/'))] : [name];
      let done = false;
      for (const t of tries) {
        const res = resolveName(d, t);
        if (res.kind === 'primary' || res.kind === 'alias') { r.uses.push({ tech: res.tech, file, quote: name, how: res.kind }); done = true; break; }
        if (res.kind === 'ambiguous') { r.ambiguousNames.push({ name: t, file, techs: res.techs }); done = true; break; }
      }
      if (!done) r.unresolved.push({ name, file });
    }
    const base = basename(file);
    const byName = d.filenames.get(base);
    if (byName && byName.size === 1) { r.uses.push({ tech: [...byName][0]!, file, quote: base, how: 'filename' }); continue; }
    if (byName && byName.size > 1) { r.extAmbiguous.push({ ext: base, file, techs: [...byName].sort() }); continue; }
    for (const ext of extensionsOf(base)) {
      const set = d.extensions.get(ext);
      if (!set) continue;
      if (set.size === 1) r.uses.push({ tech: [...set][0]!, file, quote: ext, how: 'extension' });
      else r.extAmbiguous.push({ ext, file, techs: [...set].sort() });
      break;
    }
  }
  return r;
}
