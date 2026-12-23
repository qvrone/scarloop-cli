// Which texts are always content, whatever the counts say, and which JSON keys are content because they differ between
// two responses of the same call. The AI only ever sees in clear what never changes and is never in the data; these
// two checks are the part of that rule that needs no counting.
//
// contentClass is the clear-text rule of facts.mjs (`clearTextClass`), not a second copy: a text the page reader would
// promote is exactly a text facts.mjs accepts as clear, so the two can never disagree (T4 pins it).
import { clearTextClass } from './facts.mjs';

const MAX_DEPTH = 4;
const MAX_PATHS = 5_000;

/**
 * @param {string} text
 * @returns {null | 'email' | 'phone' | 'url' | 'number' | 'date' | 'long'}
 */
export function contentClass(text) {
  if (text === '') return null;
  return clearTextClass(text);
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Every element of an array, merged: the union of the keys of its object elements (or its array elements, flattened). */
function mergeArray(arr) {
  const objs = [];
  const arrs = [];
  for (const el of arr) {
    if (isObj(el)) objs.push(el);
    else if (Array.isArray(el)) for (const e of el) arrs.push(e);
  }
  let obj = null;
  if (objs.length > 0) {
    const keys = new Set();
    for (const o of objs) for (const k of Object.keys(o)) keys.add(k);
    obj = {};
    for (const k of keys) obj[k] = mergeValue(objs, k);
  }
  return { obj, arr: arrs.length > 0 ? arrs : null };
}

/** For a key, the first object value found in the merged elements, so nested key sets are compared as one. */
function mergeValue(objs, k) {
  let obj = null;
  let arr = null;
  let val;
  for (const o of objs) {
    const v = o[k];
    if (v === undefined) continue;
    if (isObj(v)) { obj ??= {}; Object.assign(obj, v); } else if (Array.isArray(v)) { arr ??= []; for (const e of v) arr.push(e); } else if (val === undefined) val = v;
  }
  return obj ?? arr ?? val;
}

/**
 * Key paths of two parsed JSON bodies of the same call: present in both with the same name -> stable; present in only
 * one, or under a map whose key set differs -> varying. Arrays use '[]'; depth at most 4. A map whose key set differs
 * is reported by its own path only: its keys (people's names, ids) are never listed, stable or varying.
 * @returns {{stable: string[], varying: string[]}}
 */
export function jsonKeyVariance(responseA, responseB) {
  const stable = new Set();
  const varying = new Set();
  const full = () => stable.size + varying.size >= MAX_PATHS;

  /** a and b are the values at `path` (path '' = the root); `depth` = the number of keys in path. */
  function walk(a, b, path, depth, isRoot) {
    if (full() || depth >= MAX_DEPTH) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      const ma = mergeArray(a);
      const mb = mergeArray(b);
      const p = path + '[]';
      if (ma.obj && mb.obj) walkObj(ma.obj, mb.obj, p, depth, false);
      else if (ma.arr && mb.arr) walk(ma.arr, mb.arr, p, depth, false);
      return;
    }
    if (isObj(a) && isObj(b)) walkObj(a, b, path, depth, isRoot);
  }

  function walkObj(a, b, path, depth, isRoot) {
    const ka = Object.keys(a);
    const kb = new Set(Object.keys(b));
    const same = ka.length === kb.size && ka.every((k) => kb.has(k));
    if (!same && !isRoot) {
      // A map keyed by data (names, ids): the container is varying; none of its keys is ever listed.
      stable.delete(path);
      varying.add(path);
      return;
    }
    const join = (k) => (path === '' ? k : `${path}.${k}`);
    for (const k of ka) {
      if (full()) return;
      if (!kb.has(k)) { varying.add(join(k)); continue; }
      const p = join(k);
      const va = a[k];
      const vb = b[k];
      const shapeA = Array.isArray(va) ? 'a' : isObj(va) ? 'o' : 'v';
      const shapeB = Array.isArray(vb) ? 'a' : isObj(vb) ? 'o' : 'v';
      if (shapeA !== shapeB && shapeA !== 'v' && shapeB !== 'v') { varying.add(p); continue; }
      stable.add(p);
      if (shapeA === shapeB && shapeA !== 'v') walk(va, vb, p, depth + 1, false);
    }
    for (const k of kb) if (!Object.hasOwn(a, k) && !full()) varying.add(join(k));
  }

  walk(responseA, responseB, '', 0, true);
  return { stable: [...stable].sort(), varying: [...varying].sort() };
}
