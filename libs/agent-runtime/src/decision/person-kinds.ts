// eight person-only kinds, the one list. The commit rule re-exports it unchanged; the server browser's hand-off reason
// map types its person kinds by it. A leaf with no imports, so a module that needs only the kinds does not pull the
// commit rule into its program (the backend's looser compiler settings cannot read the rule's boolean-discriminant
// narrowing).

/** eight person-only kinds, reused whole. */
export const PERSON_KINDS = Object.freeze(['sign_in', 'password', 'one_time_code', 'api_key', 'captcha', 'payment',
  'terms_consent', 'screen_access'] as const);
export type PersonKind = typeof PERSON_KINDS[number];
