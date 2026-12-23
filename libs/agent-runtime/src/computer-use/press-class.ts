/**
 * -addendum-1 A1a: press_class@1, AD1.
 *
 * Five classes, closed, decided by code from FACTS ONLY: the resolved element's role and name, the verb, the app's OS-reported
 * identity (a bundle id) and what the classes file holds. Model text, page text and the plan's words are not inputs: the type below
 * has no field for them, and extra fields on the input object are never read (AI1).
 *
 * The first row that matches wins:
 *   1 person      a person-only element (password, key, code, payment, consent, secure field)         [the product's own check]
 *   2 commit      a commit name (English list), or a sheet's default button with an unreadable name, or a system or
 *                 password-manager app, or typing into a terminal, IDE or script editor (by bundle id) 3 commit the
 *   classes file holds a demotion for this (app, role, name) 4 reversible checkbox, switch, a pop-up or radio group
 *   with its previous value read, Undo and Redo 5 reversible the seed table (press_seed@1), keyed on the bundle id 7
 *   view the starting view list (a button is matched by its WHOLE name), or a unit the classes file promoted 8
 *   unknown everything else Rules: a class from rows 4 to 7 never lowers a result of rows 1 to 3 (it is the order);
 *   the name lists are English, so a name with a letter outside the Latin script matches no row 4, 5 or 7 and is
 *   `unknown`: fail closed. The lists below are pinned by sha-256.
 *
 * Pure: no clock, no file, no model. Nothing calls this on the press path yet (A1b).
 */
import { createHash } from 'node:crypto';
import { nameReversibility } from './browser/contract.js';
import { isNeverAloneName } from './desktop-rule-admission.js';
import { identityBundleId, type AppIdentity } from './app-identity.js';
import { personNeedOf, type PersonNeed } from './controller/rungs.js';
import { nameKey } from './controller/types.js';
import { seedRowFor, type Region } from './press-seed.js';

export type PressClass = 'person' | 'commit' | 'reversible' | 'view' | 'unknown';
export type PressVerb = 'click' | 'check' | 'uncheck' | 'select' | 'type';

/** The closed reasons a class carries (the plain word the watch window and the signed line use). */
export const PRESS_WHY = Object.freeze([
  'person_only', 'commit_name', 'commit_sheet_default', 'commit_system_app', 'commit_type_in_terminal', 'commit_learned',
  'inverse_toggle', 'inverse_select', 'inverse_undo', 'seed', 'view_list', 'view_promoted',
  'classes_unreadable', 'nonlatin_name', 'unnamed', 'no_identity', 'no_rule',
] as const);
export type PressWhy = (typeof PRESS_WHY)[number];

export type Inverse = { kind: 'opposite_verb'; verb: 'check' | 'uncheck' | 'click' } | { kind: 'restore_previous' };

/** What the resolved element shows, from the screen read (class: seen). No free-text channel besides its own role and name. */
export interface PressElement {
  role: string;
  name: string | null;
  /** The element is the default button of a sheet. */
  sheetDefault?: boolean;
  /** For `select`: the control's previous value was read before the press (the inverse). */
  hasPreviousValue?: boolean;
  /** For `select`: the option about to be chosen. */
  optionValue?: string | null;
}

/** The classes file as the classifier sees it. `readable:false` is a file that could not be trusted (AD4). */
export interface LearnedView {
  readable: boolean;
  isDemoted(unit: Unit): boolean;
  isPromoted(unit: Unit): boolean;
}

export interface PressInput {
  /** The app's name as the adapter reported it. Used only to key a unit when the identity could not be read; never to pick a row. */
  appName: string;
  identity: AppIdentity;
  verb: PressVerb;
  element: PressElement;
  learned: LearnedView;
}

/** One learned row's key: (app identity, role, name key). */
export interface Unit { app: string; role: string; nameKey: string }
export const unitKey = (u: Unit): string => JSON.stringify([u.app, u.role, u.nameKey]);
export function unitOf(i: Pick<PressInput, 'appName' | 'identity' | 'element'>): Unit {
  const bundle = identityBundleId(i.identity);
  return { app: bundle ?? 'name:' + nameKey(i.appName), role: String(i.element.role).toLowerCase(), nameKey: nameKey(i.element.name) };
}

export interface PressResult {
  cls: PressClass;
  row: number;
  why: PressWhy;
  unit: Unit;
  /** The bundle id the class was decided on, or null (unreadable). */
  identityKey: string | null;
  inverse: Inverse | null;
  /** A seed row: the press leaves nothing behind (the app's own display only). */
  scratch: boolean;
  region: Region | null;
  /** For `person`: what only a person can do. */
  person: PersonNeed | null;
  verb: PressVerb;
}

// ---- the lists (DESIGN, pinned by PRESS_LISTS_SHA256) -------------------------------------------------------------------

/** Words added to the library's commit lists (IRREVERSIBLE_NAME, NEVER_ALONE) by this addendum. */
export const COMMIT_WORDS_EXTRA = Object.freeze(['save', 'replace', 'reset', 'apply', 'reply', 'order', 'move to trash']);
const EXTRA_PATTERN = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${COMMIT_WORDS_EXTRA.map((w) => w.replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}_])`, 'iu');

/** Apps whose every press is commit (system settings, the password manager, the keychain, the process killer). By bundle id. */
export const SYSTEM_COMMIT_BUNDLES = Object.freeze(['com.apple.systempreferences', 'com.apple.Passwords', 'com.apple.keychainaccess', 'com.apple.ActivityMonitor']);
/** Terminals, IDEs and script editors: typing into them is a command. By bundle id (exact) or prefix. The list extends desktop-deny.mjs. */
export const TYPING_COMMIT_BUNDLES = Object.freeze([
  'com.apple.Terminal', 'com.googlecode.iterm2', 'dev.warp.Warp-Stable', 'com.mitchellh.ghostty', 'net.kovidgoyal.kitty', 'org.alacritty',
  'com.github.wez.wezterm', 'co.zeit.hyper', 'org.tabby', 'com.microsoft.VSCode', 'com.microsoft.VSCodeInsiders', 'com.todesktop.230313mzl4w4u92',
  'com.exafunction.windsurf', 'dev.zed.Zed', 'com.apple.dt.Xcode', 'com.google.android.studio', 'com.apple.ScriptEditor2', 'com.apple.Automator',
  'com.anthropic.claudefordesktop',
]);
export const TYPING_COMMIT_PREFIXES = Object.freeze(['com.jetbrains.', 'com.sublimetext.', 'org.vim.']);
export const VIEW_ROLES = Object.freeze(['tab', 'disclosuretriangle', 'menubutton', 'popupbutton']);
export const VIEW_BUTTON_WORDS = Object.freeze(['show', 'expand', 'collapse', 'back']);
export const TOGGLE_ROLES = Object.freeze(['checkbox', 'switch']);
export const SELECT_ROLES = Object.freeze(['popupbutton', 'radiogroup']);

export const pressListsText = (): string => JSON.stringify({
  extra: COMMIT_WORDS_EXTRA, systemCommit: SYSTEM_COMMIT_BUNDLES, typingCommit: TYPING_COMMIT_BUNDLES, typingPrefixes: TYPING_COMMIT_PREFIXES,
  viewRoles: VIEW_ROLES, viewWords: VIEW_BUTTON_WORDS, toggleRoles: TOGGLE_ROLES, selectRoles: SELECT_ROLES,
});
/** A literal, never computed from the lists. */
export const PRESS_LISTS_SHA256 = 'ac0054e63eea5f7d80edbf9c0eb21098721e339941afbb547aefc3292c5e532c';
export const pressListsSha256 = (): string => createHash('sha256').update(pressListsText()).digest('hex');

// ---- the name floor ------------------------------------------------------------------------------------------------------

/**
 * Does this name read as a commit? The library's IRREVERSIBLE_NAME and NEVER_ALONE words, plus the seven added ones, on the name as
 * written AND on its canonical form (NFKC, no invisible marks, lower case, single spaces) and on that form with accents stripped (NFKD, no combining marks), so width, case and hidden marks do not hide a word.
 */
export function isCommitName(name: string | null | undefined): boolean {
  if (typeof name !== 'string' || name === '') return false;
  const key = nameKey(name);
  // the third form: decomposed (NFKD) with every combining mark removed, so "Sénd" and "Ṡend" read as "send"
  const bare = nameKey(name.normalize('NFKD').replace(/\p{M}/gu, ''));
  for (const text of new Set([name, key, bare])) {
    if (nameReversibility('click', { name: text }) === 'terminal') return true;
    if (isNeverAloneName(text)) return true;
    if (EXTRA_PATTERN.test(text)) return true;
  }
  return false;
}

/** A letter that is not Latin script: this name is not English, so no English row can vouch for it. */
const hasNonLatinLetter = (name: string): boolean => {
  for (const ch of name.normalize('NFKC')) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) return true;
  }
  return false;
};

const typesIntoTerminal = (bundle: string | null): boolean =>
  bundle !== null && (TYPING_COMMIT_BUNDLES.includes(bundle) || TYPING_COMMIT_PREFIXES.some((p) => bundle.startsWith(p)));

// ---- the classifier ------------------------------------------------------------------------------------------------------

/**
 * Classifies one press. Only `appName`, `identity`, `verb`, `element` (its listed fields) and `learned` are read; nothing else on the
 * object is, whatever it says.
 */
export function classifyPress(input: PressInput): PressResult {
  const appName = input.appName;
  const identity = input.identity;
  const verb = input.verb;
  const el = input.element;
  const learned = input.learned;
  const role = String(el.role).toLowerCase();
  const name = typeof el.name === 'string' ? el.name : null;
  const key = nameKey(name);
  const bundle = identityBundleId(identity);
  const unit = unitOf({ appName, identity, element: { role, name } });
  const out = (cls: PressClass, row: number, why: PressWhy, extra: Partial<PressResult> = {}): PressResult =>
    ({ cls, row, why, unit, identityKey: bundle, inverse: null, scratch: false, region: null, person: null, verb, ...extra });

  // 1. person: the product's own check, first, before any class or value
  const need = personNeedOf({ role, name, value: null, ref: undefined } as never);
  if (need !== null) return out('person', 1, 'person_only', { person: need });

  // 2. commit by what the facts say
  if (isCommitName(name) || (verb === 'select' && isCommitName(el.optionValue))) return out('commit', 2, 'commit_name');
  if (el.sheetDefault === true && key === '') return out('commit', 2, 'commit_sheet_default');
  if (bundle !== null && SYSTEM_COMMIT_BUNDLES.includes(bundle)) return out('commit', 2, 'commit_system_app');
  if (verb === 'type' && typesIntoTerminal(bundle)) return out('commit', 2, 'commit_type_in_terminal');

  // 3. commit, learned (a demotion): asked once
  if (learned.isDemoted(unit)) return out('commit', 3, 'commit_learned');

  // From here a row can only raise a press, never lower rows 1 to 3.
  if (!learned.readable) return out('unknown', 8, 'classes_unreadable');
  if (name !== null && hasNonLatinLetter(name)) return out('unknown', 8, 'nonlatin_name');

  // 4. reversible, with an inverse
  if (key !== '') {
    if ((verb === 'check' || verb === 'uncheck') && TOGGLE_ROLES.includes(role)) {
      return out('reversible', 4, 'inverse_toggle', { inverse: { kind: 'opposite_verb', verb: verb === 'check' ? 'uncheck' : 'check' } });
    }
    if (verb === 'select' && SELECT_ROLES.includes(role) && el.hasPreviousValue === true) {
      return out('reversible', 4, 'inverse_select', { inverse: { kind: 'restore_previous' } });
    }
    if (verb === 'click' && role === 'menuitem' && /^(undo|redo)( |$)/.test(key)) {
      return out('reversible', 4, 'inverse_undo', { inverse: { kind: 'opposite_verb', verb: 'click' } });
    }
  }

  // 5. reversible, scratch: the seed table, by bundle id only
  if (verb === 'click' && role === 'button') {
    const hit = seedRowFor(identity, name);
    if (hit !== null) return out('reversible', 5, 'seed', { scratch: true, region: hit.region });
  }

  // 7. view
  if (verb === 'click') {
    if (VIEW_ROLES.includes(role)) return out('view', 7, 'view_list');
    if (role === 'button' && key !== '' && VIEW_BUTTON_WORDS.includes(key)) return out('view', 7, 'view_list');
  }
  if (learned.isPromoted(unit)) return out('view', 7, 'view_promoted');

  // 8. unknown
  return out('unknown', 8, key === '' ? 'unnamed' : (bundle === null ? 'no_identity' : 'no_rule'));
}
