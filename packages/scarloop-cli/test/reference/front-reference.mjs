// reference model: front-door.mjs covers, checkNeeds and decide, copied VERBATIM (the old rules the chain must equal).
// Pinned by sha256 in test/front-chain-spec.json (reference). Do not edit; a change is a finding about or the spec.
export const covers = (row, n) => (row.covers.includes(n.reach) || (n.reach === 'outside' && n.effect === 'read' && !n.account && row.covers.includes('web_read'))) && (n.effect !== 'write' || row.effect === 'write');

/** The state of each need. The verdict reads only typed fields, the rows and `by`. */
export function checkNeeds(goal, cat) {
  const byId = new Map(cat.rows.map((r) => [r.id, r]));
  const out = { states: [], unverified: [], unknownIds: [], mismatch: [] };
  for (const n of goal.needs) {
    let st = null;
    for (const id of n.by) {
      const row = byId.get(id);
      if (!row) { out.unknownIds.push(id); continue; }
      if (!covers(row, n)) { out.mismatch.push({ facet: n.facet, id }); continue; }
      if (!st && row.ready) { st = { s: 'SAT', via: row.kind, id }; if (row.kind === 'mcp') out.unverified.push(id); }
    }
    if (!st && n.reach === 'files') st = { s: 'SAT', via: 'local' };
    if (!st) { const off = n.by.map((id) => byId.get(id)).find((r) => r && covers(r, n) && Array.isArray(r.off) && r.off.length); if (off) st = { s: 'UNAVAILABLE', id: off.id, why: off.off, named: true }; }
    if (!st && n.reach === 'outside' && n.effect === 'read' && !n.account && cat.web) st = { s: 'SAT', via: 'web' };
    if (!st && cat.overflow > 0 && n.reach !== 'files' && cat.rows.some((r) => r.kind === 'mcp' && r.ready && !cat.listed.includes(r.id) && covers(r, n))) { st = { s: 'SAT', via: 'mcp-unlisted' }; out.unverified.push('mcp-unlisted'); }
    // D3: a need still BLOCKED while a trusted MCP row that is only off for this run covers its class is UNAVAILABLE, not absent,
    // even when the AI did not name it. A class check on typed fields (reach, effect), never word matching, and only after every
    // other way to meet the need has failed (so one unrelated ready tool cannot hide it, and a ready tool still wins).
    if (!st) { const off = cat.rows.find((r) => r.kind === 'mcp' && Array.isArray(r.off) && r.off.length && covers(r, n)); if (off) st = { s: 'UNAVAILABLE', id: off.id, why: off.off, named: false }; }
    out.states.push({ facet: n.facet, ...(st ?? { s: 'BLOCKED' }) });
  }
  return out;
}

/** The decision table: CANNOT only when nothing the door could not classify is in the way and every need is absent. */
export function decide(goal, chk, cat) {
  const blocked = chk.states.filter((s) => s.s === 'BLOCKED');
  const unavailable = chk.states.filter((s) => s.s === 'UNAVAILABLE');
  const sat = chk.states.some((s) => s.s === 'SAT');
  if (cat.unclassified.length || goal.kind === 'talk' || sat || !chk.states.length) return 'plan';
  return blocked.length === chk.states.length ? 'cannot' : unavailable.length ? 'unavailable' : 'plan';
}
