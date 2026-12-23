// How an outside agent (Claude Code, Codex, ...) is shown where its work appears: by its name in plain words, never by its
// maker's logo or symbol.
import { agentMark } from './acp-client.mjs';

/** Pictures are never drawn. */
export const terminalImages = () => null;
export const agentBadge = (name) => agentMark(name);
