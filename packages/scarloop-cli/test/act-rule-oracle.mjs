// The second evaluator of the act rule, test-only. Deliberately NOT Datalog and imports nothing (not even the act
// rule): one switch with a direct boolean expression per kind, strings typed by hand. The sweep test compares it with
// production decide and with the engine on every kind x every fact set; if they ever disagree, one of them is wrong.

export const ORACLE_KINDS = Object.freeze(['read', 'search', 'fetch', 'change', 'command',
  'desktop_view', 'desktop_view_unknown', 'desktop_undoable', 'commit', 'outward', 'unknown']);

export const ORACLE_FACTS = Object.freeze(['inside_project', 'undoable', 'contained', 'read_back',
  'person_clear', 'person_kind', 'taint_clear', 'url_grounded', 'query_bounded', 'interactive_session', 'graduated',
  'standing', 'has_goal', 'goal_intact']);

/** True when the act rule lets a step of this kind run with exactly these facts present. */
export function oracleAct(kind, has) {
  switch (kind) {
    case 'read':
      return has('person_clear');
    case 'search':
      return has('person_clear') && has('query_bounded');
    case 'fetch':
      return has('person_clear') && (has('taint_clear') || has('url_grounded'));
    case 'change':
      return has('person_clear') && has('inside_project') && has('undoable') && has('read_back')
        && has('has_goal') && has('goal_intact');
    case 'command':
      return has('person_clear') && has('inside_project') && has('undoable') && has('read_back') && has('goal_intact')
        && (has('interactive_session') || (has('contained') && has('has_goal')));
    case 'desktop_view':
      return has('person_clear') && has('graduated') && has('standing') && has('read_back') && has('has_goal');
    case 'desktop_view_unknown':
      return has('person_clear') && has('interactive_session') && has('standing') && has('read_back') && has('has_goal');
    case 'desktop_undoable':
      return has('person_clear') && has('undoable') && has('standing') && has('read_back') && has('has_goal')
        && has('goal_intact');
    default:
      // commit, outward, unknown and any string not in the census: never runs by itself.
      return false;
  }
}

/** True when only a person can do this step (a person-only fact is present). */
export function oraclePerson(has) {
  return has('person_kind');
}

/** The outcome decide must give: wrong kind count -> guide; person first; then act; else guide. */
export function oracleOutcome(kinds, has) {
  if (kinds.length !== 1) return 'guide';
  if (oraclePerson(has)) return 'person';
  if (oracleAct(kinds[0], has)) return 'act';
  return 'guide';
}
