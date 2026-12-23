/**
 * Symbolic computer use — the types the whole capability is built on.
 *
 * The premise, in one line: an agent that perceives software as NAMED ELEMENTS
 * can be governed, and one that perceives it as pixels cannot. You can write a
 * rule about `button "Confirm" inside dialog "Delete account"`. You cannot write
 * one about `click(847, 392)`.
 *
 * Everything here is deliberately platform-neutral. An adapter turns macOS
 * AXUIElement / Windows UIA / AT-SPI2 / the DOM into `RawElement`, and nothing
 * above this file knows which one it was.
 */

/**
 * What an adapter returns: the tree as the platform exposes it, unpruned and
 * unjudged.
 *
 * Adapters must NOT filter. An adapter that drops what it considers
 * uninteresting removes the evidence needed to report coverage, and a snapshot
 * that cannot say how much it failed to perceive is one that can drive blind
 * while looking clean.
 */
export interface RawElement {
  role: string;
  /**
   * Platform subrole, when the adapter reports one. Needed for redaction:
   * macOS exposes a password field as role `AXTextField` with subrole
   * `AXSecureTextField`, so the role alone cannot say "secure entry".
   */
  subrole?: string | null;
  /**
   * A text field's placeholder text and its label (on macOS, the title of its
   * `AXTitleUIElement`). Inputs to redaction rule 2 ONLY --- "a field labelled
   * Password" is often labelled by a sibling, not by its own name. Never
   * copied into a `SnapshotElement`, and stripped by `redactRawTree`.
   */
  placeholder?: string | null;
  label?: string | null;
  name?: string | null;
  value?: string | null;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  /** Present and false for a collapsed disclosure; absent when inapplicable. */
  expanded?: boolean;
  children?: RawElement[];
  /**
   * Set by an adapter that already redacted this node before it crossed a
   * process boundary (`adapters/ax-helper.py`): the matching field holds a
   * placeholder, and this records why. `buildSnapshot` honours it and redacts
   * again regardless --- a marker can add redaction, never remove it.
   */
  redacted?: ElementRedaction;
}

/** Why a field was replaced by a placeholder. The rules themselves live in `redact.ts`. */
export type RedactionReason = 'secure_field' | 'password_like_field' | 'credential_pattern';

/** Which of an element's fields were redacted, and why. Absent when nothing was. */
export interface ElementRedaction {
  value?: RedactionReason;
  name?: RedactionReason;
}

/**
 * Snapshot-level redaction record. Always present on a snapshot `buildSnapshot` produced: `count: 0` means every
 * field was checked and none matched, which is a different fact from "not checked".
 */
export interface SnapshotRedaction {
  /** Fields replaced: element values + element names + the window title. */
  count: number;
  byReason: Record<RedactionReason, number>;
  /** Set when the window title itself was redacted. */
  window?: RedactionReason;
}

/** One addressable element in a pruned snapshot. */
export interface SnapshotElement {
  /**
   * Stable for the life of ONE snapshot, and the only thing an action may
   * target. Never a coordinate: a re-render moves pixels and leaves names
   * alone, which is the entire reliability argument.
   */
  ref: string;
  role: string;
  /**
   * `null` means the platform exposed no accessible name. Represented, never
   * dropped --- an unnamed element that vanishes from the snapshot is invisible
   * to the coverage ratio, which is how a blind flow reports itself as healthy.
   */
  name: string | null;
  value?: string;
  /** e.g. ['enabled', 'focused']. Absent flags are simply not listed. */
  state: string[];
  /**
   * Ancestor chain, nearest last. Needed for rules of the shape "never act
   * inside a dialog titled Delete" --- a name alone cannot express that.
   * Built from ancestors' names AFTER redaction, so a credential in a
   * dialog title never reaches a path segment.
   */
  path: string[];
  /** Present only when `value` and/or `name` hold a redaction placeholder rather than what the platform exposed. */
  redacted?: ElementRedaction;
}

/**
 * How much of what matters actually carried a name.
 *
 * This is the instrument, not a statistic. `tools/hms-lab/src/locators.ts`
 * established the practice for the web and the reasoning transfers exactly:
 * tree perception is only cheap when the tree is clean, so a snapshot must
 * MEASURE its own cleanliness rather than assume it.
 */
export interface Coverage {
  /** Interactive elements found. */
  interactive: number;
  /** Of those, how many carry a usable name. */
  named: number;
  /** named / interactive. 1 when there is nothing interactive to name. */
  ratio: number;
}

export interface SnapshotStats {
  /** Nodes the adapter returned, before pruning. */
  rawNodes: number;
  /** Nodes that survived into the snapshot. */
  keptNodes: number;
  /** Children elided by the per-container cap, summed. */
  elidedChildren: number;
}

export interface Snapshot {
  app: string;
  window: string | null;
  elements: SnapshotElement[];
  coverage: Coverage;
  stats: SnapshotStats;
  redaction: SnapshotRedaction;
}

/**
 * The platform binding. One method, on purpose.
 *
 * The spec is explicit that the OS bindings should not be hand-written here ---
 * wrap an existing library and own the layer above it. Keeping this interface
 * to a single method is what makes the unwrappable part small: on a machine
 * without accessibility permission, exactly this is untestable and everything
 * else still is.
 */
export interface TreeAdapter {
  readonly platform: string;
  /**
   * Raw tree for the frontmost window of `app`, or null if unreadable.
   *
   * CONTRACT: a platform adapter returns a tree that is ALREADY redacted --- the native helper does it before its
   * stdio pipe, the osascript adapter before `capture()` returns --- with each redaction marked
   * (`RawElement.redacted`, `windowRedacted`). `buildSnapshot` then redacts again. A test double may return raw
   * fixtures; nothing that talks to a real screen may.
   */
  capture(
    app: string,
  ): Promise<{
    app: string;
    window: string | null;
    root: RawElement;
    pid?: number;
    windowCount?: number;
    /** Set when `window` holds a placeholder because the real title was redacted. */
    windowRedacted?: RedactionReason;
  } | null>;
}
