import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RawElement, RedactionReason, TreeAdapter } from '../types.js';
import { redactRawTree } from '../redact.js';

const run = promisify(execFile);

/**
 * macOS accessibility-tree adapter.
 *
 * Reads AXUIElement through System Events via JXA (JavaScript for Automation)
 * rather than AppleScript, for one reason: JXA can emit JSON directly, so the
 * tree crosses the process boundary as data instead of as a string that this
 * side would have to parse back into a shape. Measured at ~0.5s for a
 * three-level window walk.
 *
 * DELIBERATELY THIN. The spec says not to hand-write OS bindings, and
 * everything of value in Stage 1 --- pruning, refs, ancestor paths, coverage ---
 * lives in `snapshot.ts` as pure functions over `RawElement`. This file is the
 * only part that cannot be unit-tested without a granted machine, and it is
 * kept small for exactly that reason. If this is later replaced by a native
 * binding or an off-the-shelf library, nothing above it changes.
 *
 * ACCESSIBILITY PERMISSION IS REQUIRED and its absence is reported, never
 * guessed at. Process NAMES are readable without any grant, which makes it easy
 * to believe the API is working when the part that matters is refused:
 *
 *   ...name of first process...       -> "Terminal"                    (allowed)
 *   ...every button of front window   -> "not allowed assistive access" (refused)
 *
 * A capture that failed because of permission and a capture that failed because
 * the app has no window are different facts, and `AccessibilityPermissionError`
 * exists so a caller cannot conflate them.
 *
 * MEASUREMENT BASELINE ONLY --- not a production capture path, and not exported from the package. Beyond being slow,
 * it has a REDACTION BLIND SPOT, measured live by `live-redaction-probe.ts` on 2026-09-23: System Events cannot
 * resolve `AXTitleUIElement`, so a plain field whose only secret-like cue is a separate label ("PIN" beside it) keeps
 * its value here. The native adapter reads that label and redacts it. Use `NativeMacOSTreeAdapter` for anything that
 * is not an equivalence measurement.
 */

/** The grant is missing. Distinct from "nothing to capture". */
export class AccessibilityPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessibilityPermissionError';
  }
}

export interface MacOSAdapterOptions {
  /** How deep to walk. Guards against pathological trees, not against apps. */
  maxDepth?: number;
  /** Children read per node, before the walker stops descending that branch. */
  maxChildrenPerNode?: number;
  /** Hard stop for the whole capture. */
  timeoutMs?: number;
}

const DEFAULTS = { maxDepth: 12, maxChildrenPerNode: 60, timeoutMs: 15_000 };

/**
 * The JXA walker, as source.
 *
 * Every attribute read is individually wrapped: System Events throws rather
 * than returning undefined for attributes an element does not implement, and a
 * single unguarded `.value()` on the wrong node aborts the entire capture. The
 * per-attribute try/catch is what makes a partial tree partial rather than
 * absent.
 *
 * Config arrives as a JSON literal rather than string interpolation, so an
 * application name can never be concatenated into executable source.
 */
const WALKER = `
function run(argv) {
  var cfg = JSON.parse(argv[0]);
  var se = Application('System Events');
  var proc;
  try { proc = se.processes[cfg.app]; proc.name(); }
  catch (e) { return JSON.stringify({ error: 'no_process', detail: String(e) }); }

  var win;
  try { win = proc.windows[0]; win.name(); }
  catch (e) { return JSON.stringify({ error: 'no_window', detail: String(e) }); }

  function attr(el, fn) { try { var v = fn(el); return v === undefined ? null : v; } catch (e) { return null; } }

  function walk(el, depth) {
    var role = attr(el, function (x) { return x.role(); });
    if (role === null) return null;

    var node = { role: String(role) };
    var name = attr(el, function (x) { return x.name(); });
    if (name !== null) node.name = String(name);
    // Spec §2.4: a password field is AXTextField + subrole AXSecureTextField.
    // Read the subrole on text fields only (one Apple Event each), and never
    // read a secure field's value, so it cannot reach this script's stdout.
    var secure = false;
    if (String(role) === 'AXTextField') {
      var subrole = attr(el, function (x) { return x.subrole(); });
      if (subrole !== null) {
        node.subrole = String(subrole);
        secure = /secure/i.test(node.subrole);
      }
    }
    if (!secure) {
      var value = attr(el, function (x) { return x.value(); });
      if (value !== null && typeof value !== 'object') node.value = String(value);
    }
    // Rule-2 input: the placeholder text, on text-entry roles only. (The
    // LABEL element, AXTitleUIElement, is not reachable through System
    // Events --- measured live, it returns null --- so this walker cannot
    // supply one; see the class docstring.)
    var r = String(role);
    if (r === 'AXTextField' || r === 'AXTextArea' || r === 'AXComboBox') {
      var placeholder = attr(el, function (x) { return x.attributes['AXPlaceholderValue'].value(); });
      if (placeholder !== null && typeof placeholder !== 'object') node.placeholder = String(placeholder);
    }
    var enabled = attr(el, function (x) { return x.enabled(); });
    if (enabled !== null) node.enabled = !!enabled;
    var focused = attr(el, function (x) { return x.focused(); });
    if (focused !== null) node.focused = !!focused;
    var selected = attr(el, function (x) { return x.selected(); });
    if (selected !== null) node.selected = !!selected;

    if (depth < cfg.maxDepth) {
      var kids = [];
      try { kids = el.uiElements(); } catch (e) { kids = []; }
      if (kids.length) {
        node.children = [];
        var limit = Math.min(kids.length, cfg.maxChildrenPerNode);
        for (var i = 0; i < limit; i++) {
          var child = walk(kids[i], depth + 1);
          if (child) node.children.push(child);
        }
      }
    }
    return node;
  }

  var windowName = attr(win, function (x) { return x.name(); });
  return JSON.stringify({
    window: windowName === null ? null : String(windowName),
    root: walk(win, 0),
  });
}
`;

type WalkerResult =
  | { error: string; detail: string }
  | { window: string | null; root: RawElement | null };

export class MacOSTreeAdapter implements TreeAdapter {
  readonly platform = 'macos';

  constructor(private readonly options: MacOSAdapterOptions = {}) {}

  async capture(
    app: string,
  ): Promise<{ app: string; window: string | null; root: RawElement; windowRedacted?: RedactionReason } | null> {
    const cfg = { ...DEFAULTS, ...this.options, app };

    let stdout: string;
    try {
      const result = await run(
        'osascript',
        ['-l', 'JavaScript', '-e', WALKER, JSON.stringify(cfg)],
        { timeout: cfg.timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      );
      stdout = result.stdout;
    } catch (error) {
      const text = `${(error as { stderr?: string }).stderr ?? ''}${(error as Error).message ?? ''}`;
      // Surfaced as its own error type: "we were refused" and "there was
      // nothing there" must never look the same to a caller.
      if (/not allowed assistive access|osascript is not allowed/i.test(text)) {
        throw new AccessibilityPermissionError(
          'macOS accessibility permission is not granted to the host process. ' +
            'System Settings > Privacy & Security > Accessibility.',
        );
      }
      throw error;
    }

    return parseWalkerOutput(app, stdout);
  }
}

/**
 * The walker's stdout -> what `capture()` returns. Exported so the redaction
 * step is testable without osascript or an Accessibility grant.
 *
 * Spec §2.4 / the TreeAdapter contract: nothing leaves `capture()` raw.
 * Password-labelled and credential-shaped strings DO cross osascript's stdout
 * into this process (only secure-field values are withheld inside the
 * walker); they are redacted here, before any caller can see them.
 */
export function parseWalkerOutput(
  app: string,
  stdout: string,
): { app: string; window: string | null; root: RawElement; windowRedacted?: RedactionReason } | null {
  const parsed = JSON.parse(stdout.trim()) as WalkerResult;
  // A missing process or window is an absence, not a failure: null says "no
  // tree here", and the caller decides whether that matters.
  if ('error' in parsed) return null;
  if (!parsed.root) return null;
  return { app, ...redactRawTree(parsed.root, parsed.window) };
}
