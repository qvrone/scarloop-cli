// The connector facts the CLI's door may print in its "Nearest" lines. Plain data read from the registry and the
// reviewed contracts; nothing is called, nothing is connected. A connector with no reviewed contract has `tools: null`
// (the door then says "no reviewed tool list" and never prints a count).
import { CONNECTORS } from '../../../libs/agent-runtime/src/connectors/registry.js';
import { getConnectorContract } from '../../../libs/agent-runtime/src/connectors/contracts/index.js';

export interface FrontConnectorFact {
  id: string;
  name: string;
  route: string;
  contract: boolean;
  tools: { name: string; effect: 'read' | 'write' }[] | null;
}

export function connectorFacts(): FrontConnectorFact[] {
  return CONNECTORS.map((c) => {
    const contract = getConnectorContract(c.id);
    return {
      id: c.id, name: c.name, route: c.route, contract: Boolean(contract),
      tools: contract ? Object.entries(contract.tools).map(([name, t]) => ({ name, effect: t.riskClass === 'read' ? ('read' as const) : ('write' as const) })) : null,
    };
  });
}
