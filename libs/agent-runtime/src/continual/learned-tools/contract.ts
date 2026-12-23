/**
 * The symbolic contract check.
 *
 * A learned tool's effects are exactly its steps (`program.ts`), so what it can reach is decidable from the spec and
 * the catalog of existing tools: the union of each step tool's tables and connectors, its strongest risk class and
 * its weakest reversibility. The check refuses the spec unless that union is inside the contract, the contract lists
 * every step tool, every step tool is known, and the declared risk class and reversibility are no weaker than what
 * the steps do. It never trusts the learner's own contract: the catalog decides what a step touches.
 */
import type { ReversibilityClass, RiskClass } from '../../types.js';
import { frozenHits } from './frozen.js';
import { REVERSIBILITY_ORDER, RISK_ORDER, type LearnedToolSpec } from './spec.js';

export interface CatalogEntry {
  riskClass: RiskClass;
  reversibility: ReversibilityClass;
  tables: readonly string[];
  connectors: readonly string[];
  /** The tool that takes a reversible write back. */
  undo?: string;
}
export type ToolCatalog = Readonly<Record<string, CatalogEntry>>;

export interface ContractVerdict {
  ok: boolean;
  violations: string[];
  /** What the steps actually reach, per the catalog. */
  reach: { tables: string[]; connectors: string[]; riskClass: RiskClass; reversibility: ReversibilityClass };
}

export function checkContract(spec: LearnedToolSpec, catalog: ToolCatalog): ContractVerdict {
  const violations: string[] = [];
  for (const hit of frozenHits(spec)) violations.push(`frozen: ${hit}`);
  const tables = new Set<string>();
  const connectors = new Set<string>();
  let risk = 0;
  let rev = 0;
  for (const [i, step] of spec.steps.entries()) {
    const entry = Object.prototype.hasOwnProperty.call(catalog, step.tool) ? catalog[step.tool] : undefined;
    if (!entry) { violations.push(`steps.${i}: ${step.tool} is not a known tool`); continue; }
    if (!spec.contract.tools.includes(step.tool)) violations.push(`steps.${i}: ${step.tool} is not in the contract's tools`);
    for (const t of entry.tables) tables.add(t);
    for (const c of entry.connectors) connectors.add(c);
    risk = Math.max(risk, RISK_ORDER.indexOf(entry.riskClass));
    rev = Math.max(rev, REVERSIBILITY_ORDER.indexOf(entry.reversibility));
  }
  // A reversible learned write is taken back by one tool: exactly one write step, and the spec's undo is that step's.
  const own = (t: string) => (Object.prototype.hasOwnProperty.call(catalog, t) ? catalog[t] : undefined);
  const writes = spec.steps.filter((s) => own(s.tool) && own(s.tool)!.riskClass !== 'read');
  if (spec.riskClass === 'reversible_write') {
    const expected = writes.length === 1 ? own(writes[0]!.tool)!.undo : undefined;
    if (!expected) violations.push('a reversible learned write needs exactly one write step whose tool has an undo');
    else if (spec.undo?.toolName !== expected) violations.push(`undo must be ${expected}, the write step's own`);
    else if (!spec.contract.tools.includes(expected)) violations.push(`undo ${expected} is not in the contract's tools`);
  } else if (spec.undo) violations.push('undo is only for a reversible_write tool');
  for (const t of tables) if (!spec.contract.tables.includes(t)) violations.push(`reaches table ${t}, not in the contract`);
  for (const c of connectors) if (!spec.contract.connectors.includes(c)) violations.push(`reaches connector ${c}, not in the contract`);
  if (RISK_ORDER.indexOf(spec.riskClass) < risk) violations.push(`riskClass ${spec.riskClass} is weaker than its steps (${RISK_ORDER[risk]})`);
  if (REVERSIBILITY_ORDER.indexOf(spec.reversibility) < rev) {
    violations.push(`reversibility ${spec.reversibility} is weaker than its steps (${REVERSIBILITY_ORDER[rev]})`);
  }
  return {
    ok: violations.length === 0,
    violations,
    reach: { tables: [...tables].sort(), connectors: [...connectors].sort(), riskClass: RISK_ORDER[risk]!, reversibility: REVERSIBILITY_ORDER[rev]! },
  };
}
