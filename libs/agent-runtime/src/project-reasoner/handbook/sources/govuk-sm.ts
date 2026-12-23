/**
 * `govuk-sm`, the GOV.UK Service Manual source, as DATA. It is today's behaviour, value for value: the four phase
 * pages (a phase per page), the `gsm` prefixes, the `h1`/`h2` title and `h2`/`h3` heading markers of `pageText`, the
 * §11 minor 6 exit phrases, the kind `govuk-service` (rank 7) and the OGL attribution. With this config every output
 * of the pipeline is byte-identical to: `govuk-unchanged.spec.ts` pins the bytes.
 *
 * The lists are the §8 hand-written LINT lists, moved here unchanged; none produces a rule.
 */
import type { HandbookSource } from '../source.js';

const PAGES = ['discovery', 'alpha', 'beta', 'live'] as const;

export const GOVUK_SM: HandbookSource = Object.freeze({
  id: 'govuk-sm',
  kind: 'govuk-service',
  rank: 7,
  prefix: 'gsm.',
  factPrefix: 'gsm_',
  slug: 'gsm',
  pages: Object.freeze([...PAGES]),
  phases: Object.freeze(PAGES.map((p) => Object.freeze({ name: p, page: p, section: null }))),
  phaseWords: Object.freeze([...PAGES]),
  phaseWordsAnyCase: true,
  headingMarkers: Object.freeze({ title: Object.freeze(['h1', 'h2']), heading: Object.freeze(['h2', 'h3']) }),
  nestedItems: false,
  exitPhrases: Object.freeze({
    anywhere: Object.freeze(['finished when', "you'll need to be confident that"]),
    sentenceStart: Object.freeze(['to move on to', 'if you do decide to move on to', 'before the service goes live']),
  }),
  sequenceCues: Object.freeze([]),
  short: 'GOV.UK Service Manual',
  attribution: 'Contains public sector information licensed under the Open Government Licence v3.0.',
  fetchedOn: '2026-11-24',
  pageUrlTemplate: 'https://www.gov.uk/service-manual/agile-delivery/how-the-{page}-phase-works',
  // §12.3: the sample project (`golden.ts` SAMPLE_PROJECT), unchanged; `wholeItemQuoteMinWords` is unset (3)
  sampleProject: 'an online service for people to report a broken streetlight',
});

/** The literal page slugs of `govuk-sm`. */
export const GOVUK_SM_PAGES = PAGES;
