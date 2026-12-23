/**
 * walk fix: what T7 is told about the screen, and how the model's raw answer is kept for diagnosis. Pure: no file, no
 * clock, no model. The screen it reads was redacted by the snapshot; every string is redacted again here, so what
 * leaves for the model and what is recorded on the device passes the same rules.
 */
import { findCredential, inlineSecretOf, redactionPlaceholder } from '../redact.js';
import { clearElementOf } from './effects.js';
import { nameKey, type Elem, type Screen } from './types.js';

/** The raw T7 answer kept on the device is cut to about this many characters, after redaction. */
export const RAW_PLAN_CAP = 2000;
const MAX_ELEMENTS = 60;
const MAX_SHOWN = 6;
const NAME_CAP = 40;
const VALUE_CAP = 80;

/** Text as the screen's own text is redacted: a credential-shaped token or a labelled secret becomes the placeholder. Fails closed on a secret that spans tokens. */
export function redactText(text: string): string {
  const mark = redactionPlaceholder('credential_pattern');
  let out = text.replace(/[^\s"',{}[\]:]+/g, (tok) => (findCredential(tok) !== null ? mark : tok));
  const inline = inlineSecretOf(out);
  if (inline !== null && inline.value !== '' && inline.value !== mark) out = out.split(inline.value).join(mark);
  return findCredential(out) !== null ? mark : out;
}

/** What is kept of the model's answer: redacted first, then cut, so a secret cannot be half-visible at the cut. */
export const recordRaw = (answer: unknown): string => {
  let text: string;
  try { text = typeof answer === 'string' ? answer : JSON.stringify(answer) ?? ''; } catch { text = ''; }
  return redactText(text).slice(0, RAW_PLAN_CAP);
};

export interface ScreenFacts {
  app: string | null;
  /** role and exact name of the named elements, redacted */
  elements: Array<{ role: string; name: string }>;
  /** what the screen shows now: elements that carry a value (a display, a field), redacted */
  shown: Array<{ role: string; name: string | null; value: string }>;
  /** the exact name of the app's clear control, or null when the screen shows none */
  clear: string | null;
}

const PRESSABLE = new Set(['button', 'menubutton', 'popupbutton']);
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export function screenFactsOf(screen: Screen): ScreenFacts {
  const named = screen.elements.filter((e): e is Elem & { name: string } => typeof e.name === 'string' && e.name !== '');
  const seen = new Set<string>();
  const elements: ScreenFacts['elements'] = [];
  for (const e of named) {
    const k = `${nameKey(e.role)}|${nameKey(e.name)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    elements.push({ role: e.role, name: cut(redactText(e.name), NAME_CAP) });
    if (elements.length >= MAX_ELEMENTS) break;
  }
  const shown: ScreenFacts['shown'] = [];
  for (const e of screen.elements) {
    if (PRESSABLE.has(nameKey(e.role)) || typeof e.value !== 'string' || e.value === '') continue;
    shown.push({ role: e.role, name: typeof e.name === 'string' && e.name !== '' ? cut(redactText(e.name), NAME_CAP) : null, value: cut(redactText(e.value), VALUE_CAP) });
    if (shown.length >= MAX_SHOWN) break;
  }
  const hit = clearElementOf(named);
  const clear: string | null = hit && typeof hit.name === 'string' ? cut(redactText(hit.name), NAME_CAP) : null;
  return { app: screen.app, elements, shown, clear };
}

/** A payload's `screen`, read defensively (a fake or an older caller may send none). */
export function factsOfPayload(p: unknown): ScreenFacts | null {
  if (typeof p !== 'object' || p === null) return null;
  const o = p as Partial<ScreenFacts>;
  if (!Array.isArray(o.elements) || !Array.isArray(o.shown)) return null;
  return { app: typeof o.app === 'string' ? o.app : null, elements: o.elements, shown: o.shown, clear: typeof o.clear === 'string' ? o.clear : null };
}

/**
 * One short example of the plan shape, built from this screen's own names: open the app, press the clear control and a few keys
 * the screen shows. It shows the SHAPE only; the prompt says it is not this task's plan.
 */
export function exampleSteps(f: ScreenFacts, apps: readonly string[]): string {
  const buttons = f.elements.filter((e) => PRESSABLE.has(nameKey(e.role)));
  const prefer = ['1', '2', 'add', 'equals'];
  const picked: typeof buttons = [];
  const take = (e: (typeof buttons)[number] | undefined) => { if (e && !picked.includes(e) && nameKey(e.name) !== nameKey(f.clear)) picked.push(e); };
  for (const p of prefer) take(buttons.find((b) => nameKey(b.name) === p));
  for (const b of buttons) { if (picked.length >= 3) break; take(b); }
  const steps: unknown[] = [];
  const app = apps[0] ?? f.app;
  if (app) steps.push({ verb: 'open', role: 'application', name: app, slot: null });
  const clear = f.clear === null ? undefined : buttons.find((b) => b.name === f.clear);
  if (clear) steps.push({ verb: 'press', role: clear.role, name: clear.name, slot: null });
  for (const b of picked.slice(0, 3)) steps.push({ verb: 'press', role: b.role, name: b.name, slot: null });
  return JSON.stringify(steps);
}
