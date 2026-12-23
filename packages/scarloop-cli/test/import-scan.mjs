// Forms read: `import x from 's'`, `import {a} from 's'`, `import * as x from 's'`, `import 's'` (a bare side-effect
// import), `export {a} from 's'`, `export * from 's'`, `export * as x from 's'`, and a dynamic `import('s')`. A
// dynamic import whose argument is not a plain string literal is reported as `<dynamic>`: a guard that cannot see
// where a module is loaded from must not pass it.
const STRING = String.raw`['"]([^'"\n]+)['"]`;

export function importsIn(text) {
  const out = [];
  for (const m of text.matchAll(new RegExp(String.raw`(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\s*` + STRING, 'g'))) out.push(m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`(?:^|\n|;)[ \t]*import[ \t]*` + STRING, 'g'))) out.push(m[1]);
  for (const m of text.matchAll(/\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g)) out.push(m[2]);
  for (const m of text.matchAll(/\bimport\s*\(\s*(?!['"][^'"\n]+['"]\s*\))/g)) out.push('<dynamic>');
  return out;
}

const base = (spec) => spec.replace(/^.*\//, '');

/**
 * Walks the relative imports from `entry`; `read(name)` gives the text of src/<name> (or null when there is no such file). Returns the first chain that
 * reaches a name in `banned`, as an array of file names, or null. A `<dynamic>` import anywhere on the path is a chain of its own.
 */
export function reaches(entry, read, banned, { allowDynamic = false } = {}) {
  const seen = new Set();
  const walk = (name, chain) => {
    if (seen.has(name)) return null;
    seen.add(name);
    const text = read(name);
    if (text === null) return null;
    for (const spec of importsIn(text)) {
      if (spec === '<dynamic>') { if (allowDynamic) continue; return [...chain, name, '<dynamic import>']; }
      if (!spec.startsWith('.')) continue;
      const next = base(spec);
      if (banned.includes(next)) return [...chain, name, next];
      const hit = walk(next, [...chain, name]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(entry, []);
}
