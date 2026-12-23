// The addon is resolved by src/native.mjs resolveNative: inside an installed version only (hash-checked against
// native.json), or a checkout's own build in dev. reach.ts's own look-up (a walk up to 8 folders) is never used: it
// gets the resolved path.
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerLogic as answerWith, type LogicQuery, type LogicResult } from '../../../libs/agent-runtime/src/logic/reach.js';
// @ts-ignore plain JS module shipped as is (src/)
import { resolveNative } from '../src/native.mjs';

const logicRel = (): string => `crates/scarloop-logic/scarloop-logic.${process.platform}-${process.arch}.node`;
// dist/runtime.mjs (installed or staged) and runtime/native-logic.ts (checkout) both sit one folder below the root.
const versionRoot = (): string => dirname(dirname(fileURLToPath(import.meta.url)));

/** Where the logic addon is, as resolveNative says (for the doctor). */
export function logicAddonPath(env: Record<string, string | undefined> = process.env): { ok: boolean; mode?: string; path?: string; why?: string; variable?: string } {
  return resolveNative(versionRoot(), logicRel(), env) as { ok: boolean; mode?: string; path?: string; why?: string; variable?: string };
}

/** The CLI's logic engine: the addon is resolved by resolveNative (inside an installed version only, hash-checked; a checkout's build in dev), never by reach.ts's folder walk. */
export function answerLogic(query: LogicQuery, env: Record<string, string | undefined> = process.env): LogicResult {
  const r = logicAddonPath(env);
  if (!r.ok || !r.path) return { status: 'unknown', reason: 'addon_not_found', detail: r.why ?? 'the logic addon was not found' };
  return answerWith(query, { SCARLOOP_LOGIC_ADDON: r.path });
}
