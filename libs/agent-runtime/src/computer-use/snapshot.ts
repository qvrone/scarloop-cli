import type {
  Coverage, RawElement, RedactionReason, Snapshot, SnapshotElement, SnapshotRedaction, SnapshotStats,
} from './types.js';
import { adapterRedactionReason, labelledNameReason, labelledValueReason, nameRedactionReason, redactionPlaceholder, secretLabelContexts, valueRedactionReason } from './redact.js';

/**
 * Raw tree -> pruned, addressable snapshot.
 *
 * The token win comes from PRUNING, not from the tree being a tree. A raw
 * accessibility tree of a real application is mostly scaffolding: nested groups
 * that exist for layout, decorative images, and static text that repeats what a
 * neighbouring control already says. Handing that to a model costs more than a
 * screenshot and reads worse.
 *
 * Two rules govern everything below:
 *
 *   Never drop an interactive element, even an unnamed one. An unnamed
 *      button that disappears is invisible to the coverage ratio, and the ratio
 *      is the only thing that can tell you the flow is being driven blind.
 *   Never invent a name. If the platform exposed nothing, the name is null
 *      and the coverage ratio falls. Filling the gap with a role, a label
 *      guessed from a sibling, or an index would make an unusable screen look
 *      usable.
 *
 * And one rule that overrides both: REDACT AT CAPTURE. Every value, name and the window title passes through the
 * redactor here, unconditionally --- there is no option to disable it, because this function is the only way a
 * `Snapshot` is made and an opt-out would be a path to an unredacted one. A redacted name is a placeholder, not an
 * invented name: it is still recorded as redacted, per element and in `snapshot.redaction`.
 */

/**
 * Roles a user can act on. Anything here survives pruning unconditionally and
 * counts toward coverage.
 *
 * Deliberately a broad, cross-platform superset: macOS AX*, Windows UIA and
 * ARIA all name the same widgets differently, and an adapter normalises to
 * lowercase words. A role we fail to recognise is treated as non-interactive,
 * so the cost of missing one is an element pruned away --- which the raw-vs-kept
 * counts in `stats` will show.
 */
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textfield', 'textarea', 'searchfield', 'securetextfield',
  'checkbox', 'radiobutton', 'radio', 'combobox', 'popupbutton', 'menubutton',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'switch',
  'stepper', 'spinbutton', 'listitem', 'row', 'cell', 'disclosuretriangle',
  'colorwell', 'datepicker', 'incrementor', 'option',
  // The browser runner's synthetic address bar (`navigate` target).
  'addressbar',
]);

/**
 * Roles that give an element MEANING for policy even though nobody clicks them.
 * A rule like "never act inside a dialog titled Delete" needs the dialog in the
 * ancestor path, so these are kept as structure when they carry a name.
 */
const STRUCTURAL_ROLES = new Set([
  'window', 'dialog', 'sheet', 'alert', 'popover', 'menu', 'menubar',
  'toolbar', 'tabgroup', 'table', 'list', 'outline', 'form', 'group',
]);

/** Containers whose children are repetitive enough to cap. */
const LIST_LIKE = new Set(['list', 'table', 'outline', 'menu', 'tabgroup']);

export interface SnapshotOptions {
  /** Children kept per list-like container before eliding. */
  maxListChildren?: number;
  /**
   * Off only to prove pruning is doing something. If disabling this does not
   * materially raise the token count, pruning was never working and any
   * "pruning reduces tokens" result was passing for the wrong reason.
   */
  prune?: boolean;
}

const DEFAULTS = { maxListChildren: 12, prune: true };

/**
 * The options an EXPECTED EFFECT is judged on: the caller's, unpruned. Pruning drops plain text (`statictext`), so
 * an effect on text (Calculator's display) held "absent" before and after and could never be verified (live
 * 2026-11-10). Judging only: the gate, target resolution, the perform's binding and the model's view stay pruned.
 * Redaction is unconditional in `buildSnapshotWithSources`, so nothing unredacted becomes visible.
 */
export function effectSnapshotOptions(options: SnapshotOptions = {}): SnapshotOptions {
  return { ...options, prune: false };
}

const normaliseRole = (role: string) => role.toLowerCase().replace(/^ax/, '').replace(/[\s_-]/g, '');

/** A name that is absent, blank, or whitespace is no name at all. */
function usableName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}

function statesOf(el: RawElement): string[] {
  const state: string[] = [];
  if (el.enabled === false) state.push('disabled');
  else if (el.enabled === true) state.push('enabled');
  if (el.focused) state.push('focused');
  if (el.selected) state.push('selected');
  if (el.expanded === true) state.push('expanded');
  if (el.expanded === false) state.push('collapsed');
  return state;
}

export function buildSnapshot(
  input: { app: string; window: string | null; root: RawElement; windowRedacted?: unknown },
  options: SnapshotOptions = {},
): Snapshot {
  return buildSnapshotWithSources(input, options).snapshot;
}

/**
 * `buildSnapshot`, plus the raw node each element came from (`sources[i]`
 * produced `snapshot.elements[i]`). For an adapter that must find the live
 * control behind an approved element (the browser runner) using exactly the
 * pruning, naming and path rules the gate saw --- not a second copy of them.
 */
export function buildSnapshotWithSources(
  input: { app: string; window: string | null; root: RawElement; windowRedacted?: unknown },
  options: SnapshotOptions = {},
): { snapshot: Snapshot; sources: RawElement[] } {
  const { maxListChildren, prune } = { ...DEFAULTS, ...options };

  const elements: SnapshotElement[] = [];
  const sources: RawElement[] = [];
  const redaction: SnapshotRedaction = {
    count: 0,
    byReason: { secure_field: 0, password_like_field: 0, credential_pattern: 0 },
  };
  const recordRedaction = (reason: RedactionReason) => {
    redaction.count += 1;
    redaction.byReason[reason] += 1;
  };
  let rawNodes = 0;
  let elidedChildren = 0;
  let interactive = 0;
  let named = 0;
  let seq = 0;

  // CU-3 attempt 2: every element's governing secret label, from the page structure.
  const contexts = secretLabelContexts(input.root);
  const visit = (el: RawElement, path: string[]) => {
    rawNodes += 1;

    const role = normaliseRole(el.role);
    const rawName = usableName(el.name);
    // Redacted BEFORE the name is used anywhere --- element, coverage and the
    // descendants' path segments all see the same, already-redacted string.
    // An adapter's own marker wins (the name it sent is already a placeholder).
    const nameReason = adapterRedactionReason(el.redacted?.name) ?? nameRedactionReason(rawName)
      ?? labelledNameReason(contexts, el);
    const name = nameReason === null ? rawName : redactionPlaceholder(nameReason);
    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isStructural = STRUCTURAL_ROLES.has(role);

    // Coverage counts what a user could act on, named or not. Counting only
    // named elements would make every screen look perfectly named.
    if (isInteractive) {
      interactive += 1;
      if (name) named += 1;
    }

    const keep = !prune || isInteractive || (isStructural && name !== null);

    if (keep) {
      seq += 1;
      const element: SnapshotElement = {
        ref: `@e${seq}`,
        role,
        name,
        state: statesOf(el),
        path: [...path],
      };
      const value = usableName(el.value);
      // Judged on the platform's RAW name: a field labelled with a credential
      // is still password-like even though its displayed name is a placeholder.
      const valueReason = adapterRedactionReason(el.redacted?.value)
        ?? valueRedactionReason({ role: el.role, subrole: el.subrole, name: rawName, placeholder: el.placeholder, label: el.label }, value)
        ?? labelledValueReason(contexts, el);
      if (valueReason !== null) {
        element.value = redactionPlaceholder(valueReason);
        element.redacted = { value: valueReason };
        recordRedaction(valueReason);
      } else if (value !== null) {
        element.value = value;
      }
      if (nameReason !== null) {
        element.redacted = { ...element.redacted, name: nameReason };
        recordRedaction(nameReason);
      }
      elements.push(element);
      sources.push(el);
    }

    const children = el.children ?? [];
    // Cap repetitive containers. The count is still reported, so "50 rows" does
    // not silently become "12 rows" in the model's view of the screen.
    const limit = LIST_LIKE.has(role) && prune ? maxListChildren : children.length;
    const kept = children.slice(0, limit);
    elidedChildren += children.length - kept.length;

    // Structure only enters the path when it is identifiable. An unnamed
    // layout group adds depth and no meaning.
    const nextPath = isStructural && name !== null ? [...path, `${role} "${name}"`] : path;
    kept.forEach((child) => visit(child, nextPath));

    // Elided children are still counted as raw nodes --- otherwise a capped list
    // would understate the raw tree and flatter the pruning ratio.
    rawNodes += children.length - kept.length;
  };

  visit(input.root, []);

  const windowReason = adapterRedactionReason(input.windowRedacted) ?? nameRedactionReason(input.window);
  if (windowReason !== null) {
    redaction.window = windowReason;
    recordRedaction(windowReason);
  }
  const window = windowReason === null ? input.window : redactionPlaceholder(windowReason);

  const coverage: Coverage = {
    interactive,
    named,
    ratio: interactive === 0 ? 1 : named / interactive,
  };
  const stats: SnapshotStats = { rawNodes, keptNodes: elements.length, elidedChildren };

  return { snapshot: { app: input.app, window, elements, coverage, stats, redaction }, sources };
}

/**
 * The snapshot as the model sees it.
 *
 * One line per element, refs first, because the ref is what an action must
 * target. Unnamed elements render as `(unnamed)` rather than being omitted --- a
 * model that can see an unnamed control can say "I cannot identify the confirm
 * button", which is a far better failure than confidently clicking the wrong one.
 */
export function renderForModel(snapshot: Snapshot): string {
  const lines: string[] = [];
  lines.push(`app: ${snapshot.app}${snapshot.window ? ` — window: ${snapshot.window}` : ''}`);

  let lastPath = '';
  for (const el of snapshot.elements) {
    const path = el.path.join(' > ');
    // Print an ancestor chain only when it changes, rather than on every line.
    if (path && path !== lastPath) lines.push(`  in ${path}`);
    lastPath = path;

    const parts = [el.ref, el.role, el.name === null ? '(unnamed)' : `"${el.name}"`];
    if (el.value !== undefined) parts.push(`= "${el.value}"`);
    if (el.state.length) parts.push(el.state.join(','));
    lines.push(`  ${parts.join(' ')}`);
  }

  if (snapshot.stats.elidedChildren > 0) {
    lines.push(`  (${snapshot.stats.elidedChildren} more item(s) not shown)`);
  }
  // Said out loud, so the model reads "[REDACTED:…]" as withheld rather than
  // as the field's real content, and does not try to "fix" it by retyping.
  if (snapshot.redaction.count > 0) {
    const reasons = Object.entries(snapshot.redaction.byReason)
      .filter(([, n]) => n > 0)
      .map(([reason, n]) => `${reason}=${n}`)
      .join(', ');
    lines.push(`  (${snapshot.redaction.count} field(s) redacted at capture: ${reasons})`);
  }
  return lines.join('\n');
}

/**
 * Rough token count for comparing perception costs.
 *
 * chars/4 is an ESTIMATE, not a tokenizer, and is used only to compare two
 * representations of the same screen under the same estimator --- where the
 * systematic error cancels. Do not quote it as an absolute token cost, and do
 * not compare it against a number produced by a real tokenizer.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
