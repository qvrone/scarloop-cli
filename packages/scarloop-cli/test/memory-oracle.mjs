// bench (a): a plain-code oracle for the memory pick. It does NOT import memory-chain: it reasons over the doc's rules
// directly, slowly and obviously. Not a test file.
//
//   - a message about L also needs every note about T when some note has needed_for L and about T (one step);
//   - two steps: L -> M -> T, with neither M nor T a message word;
//   - a fact note is used when one of its about words is a message word, or one or two steps away;
//   - a preference note is always used; every other note is skipped ("other");
//   - a message word is a gap when no note is about it and no note is needed for it; gaps show on talk only;
//   - lessons only on work (and only when there are lessons).
const RANK = { direct: 0, link: 1, link2: 2, always: 3 };

export function oraclePick({ kind, about = [], notes = [], lessons = [] }) {
  const msg = new Set(about);
  // every (L, T) link, from every note
  const links = [];
  for (const n of notes) for (const l of n.needed_for ?? []) for (const t of n.about ?? []) links.push([l, t]);

  // how each topic word is reached: a list of every way, then the closest one counts
  const ways = new Map();
  const reach = (t, how) => { ways.set(t, [...(ways.get(t) ?? []), how]); };
  for (const t of msg) reach(t, 'direct');
  for (const [l, t] of links) if (msg.has(l) && !msg.has(t)) reach(t, 'link');
  for (const [l, m] of links) {
    for (const [m2, t] of links) {
      if (m2 === m && msg.has(l) && !msg.has(t) && !msg.has(m)) reach(t, 'link2');
    }
  }

  const used = [];
  const skipped = [];
  for (const n of notes) {
    if (n.kind === 'preference') { used.push({ name: n.name, how: 'always' }); continue; }
    let best = null;
    if (n.kind === 'fact') {
      for (const t of n.about ?? []) for (const how of ways.get(t) ?? []) if (best === null || RANK[how] < RANK[best]) best = how;
    }
    if (best === null) skipped.push({ name: n.name, why: 'other' });
    else used.push({ name: n.name, how: best });
  }
  used.sort((a, b) => RANK[a.how] - RANK[b.how] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  skipped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const gaps = [];
  if (kind === 'talk') {
    for (const t of msg) {
      const aboutIt = notes.some((n) => (n.about ?? []).includes(t));
      const neededForIt = links.some(([l]) => l === t);
      if (!aboutIt && !neededForIt) gaps.push(t);
    }
  }
  gaps.sort();
  return { used, skipped, gaps, useLessons: kind === 'work' && lessons.length > 0 };
}
