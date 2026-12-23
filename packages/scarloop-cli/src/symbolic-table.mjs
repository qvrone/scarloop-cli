// 2.4 `table`: the door's table read two ways: the console's own 480-point matcher (C of self-check) and the runtime's
// table prover (dead rows, uncovered inputs, whether `ask` is reachable). Compared, never merged.
import { closed } from './symbolic-chain.mjs';

const RT = './symbolic-' + 'runtime.mjs';
export const tableOf = (jdm) => jdm.nodes.find((n) => n.type === 'decisionTableNode').content;
const field = (t, f) => t.outputs.find((o) => o.field === f).id;
const text = (t, r, f) => JSON.parse(r[field(t, f)]);

// the 480-point walk; `guard` is the all-blank catch-all row
export function sweep(jdm, skipGuard = false) {
  const t = tableOf(jdm);
  const props = JSON.parse(jdm.nodes.find((n) => n.id === 'input').content.schema).properties;
  const guard = t.rules.findLast((r) => t.inputs.every((i) => !r[i.id]));
  const rows = skipGuard ? t.rules.filter((r) => r !== guard) : t.rules;
  const hit = (r, p) => t.inputs.every((i) => !r[i.id] || r[i.id] === JSON.stringify(p[i.field]));
  const dom = t.inputs.map((i) => props[i.field].enum);
  const out = { points: 0, fired: new Set(), multi: 0, none: 0, ask: 0, guard: guard?._id, guardFires: 0, rows: t.rules.length };
  const walk = (i, p) => {
    if (i === dom.length) {
      out.points += 1;
      const all = rows.filter((r) => hit(r, p));
      const real = all.filter((r) => r !== guard);
      if (real.length > 1) out.multi += 1;
      if (!real.length) out.none += 1;
      if (all[0]) {
        if (all[0] === guard) out.guardFires += 1; else out.fired.add(all[0]._id);
        if (text(t, all[0], 'verdict') === 'ask') out.ask += 1;
      }
      return;
    }
    for (const v of dom[i]) walk(i + 1, { ...p, [t.inputs[i].field]: v });
  };
  walk(0, {});
  return out;
}

export async function run(S) {
  const { FRONT_DOOR_JDM } = await closed();
  const jdm = S.deps.symbolicSeams?.table?.(structuredClone(FRONT_DOOR_JDM)) ?? FRONT_DOOR_JDM;
  const t = tableOf(jdm);
  const rt = await (await import(RT)).loadRuntime();
  const rep = rt.checkLocalTables([]);
  rep.tables = rep.tables.filter((x) => ['front_door','local_files','ask_or_act'].includes(x.name));
  const found = S.deps.rulesReport(rep);
  S.say('THE DECISION TABLES THE CLI OWNS', ...found.stdout.trim().split('\n').map((l) => '  ' + l),
    `front_door: ${t.rules.length} rows (first match wins; blank = any):`, ...t.rules.map((r) => {
      const cells = t.inputs.filter((i) => r[i.id]).map((i) => `${i.field}=${r[i.id].replace(/^"|"$/g, '')}`).join(' ') || '(any)';
      return `  ${r._id}: ${cells}  ->  ${text(t, r, 'verdict')} / ${text(t, r, 'say')}`;
    }));
  const c = sweep(jdm);
  const g = c.guard ?? 'no guard row';
  const dead = rt.deadRows(t);
  const readable = dead.supported && !dead.cannotProve.length;
  const why = dead.reason ?? dead.cannotProve[0]?.reason ?? 'a cell the checker cannot read';
  const proof = (label, v, yes) => (!readable || v.verdict === 'cannot_prove' ? `${label}: NOT PROVEN (${v.reason ?? why})` : yes(v));
  const reach = (w) => rt.canReach(t, (o) => o.verdict === JSON.stringify(w));
  const [unc, ask, plan, open] = [rt.uncovered(t), reach('ask'), reach('plan'), sweep(jdm, true)];
  S.say(`480-point domain: ${c.fired.size} of ${c.rows} rows fire; the guard row ${g} ${c.guardFires ? `FIRES on ${c.guardFires} point(s) no other row covers` : 'never fires'}`
    + `${c.multi ? `; ${c.multi} points match several rows` : ''}${c.ask ? `; ask is answered ${c.ask} times` : ''}`,
  `table-prove: ${dead.live.length} of ${c.rows} rows live, ${dead.dead.length} dead${dead.dead.length ? ' (' + dead.dead.map((d) => d.rule).join(', ') + ')' : ''}`
    + (readable ? '' : `; NOT PROVEN for ${dead.cannotProve.length || c.rows} rows (${why})`),
  'the set the 480-point sweep fires is a subset of the live set: the guard row is live, but its region lies wholly outside the 480-point enum domain',
  proof('uncovered', unc, (v) => (v.verdict === 'unreachable' ? `uncovered: 0 (by construction: the guard row ${g} covers every input)` : `uncovered: an input gets no row, e.g. ${JSON.stringify(v.example)}`)),
  `without the guard row ${g}: ${open.none} inputs inside the 480-point domain get no row`,
  proof('ask', ask, (v) => (v.verdict === 'unreachable' ? 'ask: unreachable (proved)' : `ask: reachable (row ${v.row}, e.g. ${JSON.stringify(v.example)})`)),
  plan.verdict === 'reachable' ? 'plan: reachable (control)' : `plan: ${plan.verdict} (the control failed: the proof tool cannot be trusted)`);
  const v = S.key.vectors;
  const by = (w) => v.filter((x) => x.verdict === w).length;
  S.say(`${v.length} flag points (lm=ok, chain=ok): plan ${by('plan')}, cannot ${by('cannot')}, unavailable ${by('unavailable')}; ${v.filter((x) => x.typeable).length} can be typed, the rest are STRUCTURED ONLY`);
  const red = c.guardFires || c.multi || c.ask || dead.dead.length || open.none || ask.verdict === 'reachable' || plan.verdict !== 'reachable';
  S.exit = Math.max(S.exit, found.code, red ? 7 : 0, [unc, ask].some((x) => x.verdict === 'cannot_prove') || !readable ? 1 : 0);
}
