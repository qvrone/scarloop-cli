import { homedir } from 'node:os';
import { join } from 'node:path';
import { DDAT_HEADERS, type DdatKey } from './ddat.js';
import type { EpfPin } from './epf.js';
import { ONET_HEADERS, ONET_MORE_HEADERS, type OnetFile, type OnetPins } from './onet.js';

/**
 * The exact files the loader accepts, by sha256 (also in `~/.scarloop/seed-sources/SHA256SUMS`, made when they were
 * downloaded on 2026-11-14). A file with one changed byte is refused by name. To move to a newer release, download it,
 * review the change, and change the pin and the version in the source id together; never one without the other.
 */
export const REAL_EPF_PIN: EpfPin = Object.freeze({
  relPath: 'epf-1.5.1.5/zip/epf_practices_library_1.5.1.5_20121212.zip',
  sha256: '6c768d73d4416c50c60d8b98ddac6c58f4cdef80f7ceca504b4efe95f2445b28',
});

/**
 * The EPF licence files: `about.htm` taken byte-equal out of the pinned zip, and the EPL-1.0 text fetched 2026-11-24
 * with `curl -sS -f -L -o EPL-1.0.html https://www.eclipse.org/legal/epl-v10.html`. The module's LICENSE.html must
 * equal `epl` byte for byte.
 */
export const REAL_EPF_LICENCE_PINS = Object.freeze({
  about: Object.freeze({ relPath: 'epf-1.5.1.5/extracted/epf_prac_1515/about.htm', sha256: '7d5fd357f2b6d0d6460f9192f0edc540b91bdb9afe842e1d90399584c71859b9', bytes: 1473 }),
  epl: Object.freeze({ relPath: 'epf-1.5.1.5/EPL-1.0.html', sha256: 'a40741b59364cc49449255e9b9bfe1fcfe6a2e7ab4d37ca89db3bacbfb14e9d2', bytes: 12637 }),
});

/**
 * 16.1 B1 and B2 on the real module (code review M4: moved here from records.real.spec.ts, so code, not only a test,
 * refuses a real module whose records lost or doubled a row). B1 was MEASURED by the reviewer with three readers that
 * agree; the builder does not adjust these. `declFiles` counts files whose declaration is exactly EPF_XML_DECL.
 * `assertEpfModule` (epf-records.ts) compares them when the module's zip pin is REAL_EPF_PIN.
 */
export const REAL_EPF_XMI_PINS = Object.freeze({
  b1: Object.freeze({
    files: 719, bytes: 6_880_417, nonAsciiFiles: 53, bomFiles: 0, declFiles: 719, crlfOnlyFiles: 719,
    startTags: 5381, emptyTags: 9456, endTags: 5381, elements: 14_837, maxDepth: 9,
    attributes: 44_871, rawValueBytes: 1_369_464, valuesWithGt: 76, valuesWithTabCrLf: 0, singleQuoted: 0,
    textRuns: 20_937, nonBlank: 1557, nonBlankRawBytes: 4_444_527, nonBlankDecodedBytes: 3_874_185, blank: 19_380, outsideRoot: 1438,
    mixedElements: 0, tokens: 41_874,
    entities: Object.freeze({ '&lt;': 51_534, '&quot;': 50_566, '&#xD;': 35_083, '&amp;': 6657, '&#xA;': 92, '&#x9;': 10 }),
    ampersands: 143_942,
  }),
  /** 16.1 B2: the two value digests. */
  digests: Object.freeze({
    attributes: 'b817240f945eac7c146e5dd50f592671c2d1e6efa1b093d5fb496a5a22ff7e91',
    text: '47e37570a309d91b8753af57cf6f4c3e9f4c0bc7ea5edb45ec9fc6bd2d7ed785',
  }),
});

export const REAL_ONET_PINS: OnetPins = Object.freeze({
  occupations: { relPath: 'onet-31.0/occupation_data.csv', sha256: 'a09eae1d6609686e44e05b7290993a1c8b523d8ca224bc0eedc194c855c3ee02' },
  tasks: { relPath: 'onet-31.0/task_statements.csv', sha256: '4568e14d8db6f05551ad37e056e909b13ebae4a26bcb5ff915bb5f281d582c57' },
  taskActivities: { relPath: 'onet-31.0/tasks_to_dwas.csv', sha256: '15624d31acb85627736a87dc7c485edffe30361262571c8242fad4ae9e7678a6' },
  hierarchy: { relPath: 'onet-31.0/gwas_to_iwas_to_dwas.csv', sha256: 'ae4e9f166187bfe8e6328a21470689ed188e7ed831090ace2a21c66cebb31a49' },
});

/** The four more O*NET 31.0 files (lossless records only; they make no curated facts). */
export interface OnetMorePins {
  relatedOccupations: OnetFile;
  taskRatings: OnetFile;
  emergingTasks: OnetFile;
  softwareSkills: OnetFile;
}

/** Downloaded 2026-11-24 from the same O*NET 31.0 CSV download; also in `SRC/SHA256SUMS`. */
export const REAL_ONET_MORE_PINS: OnetMorePins = Object.freeze({
  relatedOccupations: { relPath: 'onet-31.0/related_occupations.csv', sha256: 'fc2a719a21dbd3805ddfb6d510c013c9e0c366b46273701b88c683a50ef3fe6b' },
  // deferred: needs a streaming writer
  taskRatings: { relPath: 'onet-31.0/task_ratings.csv', sha256: '52ee4ad320f1ca3c3865795aefc7393d422a9bfbfea3a5b5d9eaf2928c10eafe' },
  emergingTasks: { relPath: 'onet-31.0/emerging_tasks.csv', sha256: '7b7f304c456617083150cb7b09eb2be885dc11351fce1dbcc33bf0839d6dbfac' },
  softwareSkills: { relPath: 'onet-31.0/software_skills.csv', sha256: '6aabb96b464288db849580e6510530efff3f80e25dde2bb23f1fc36bb526b016' },
});

/** The keys of the files that are converted; task_ratings is deferred, so it is not one of them. */
export type OnetKey = keyof OnetPins | Exclude<keyof OnetMorePins, 'taskRatings'>;

/** One pinned O*NET file: its key, its pin, and the exact header it must have. */
export interface OnetEntry {
  key: OnetKey;
  pin: OnetFile;
  header: readonly string[];
}

/**
 * ONE list of every converted O*NET 31.0 file (review M2 of section 14): the 4 pilot files and 3 more. task_ratings
 * is not in it. Every real-file loop in records.real.spec.ts is driven by it, and `all-seven:` checks it has 7
 * entries.
 */
const ALL: OnetEntry[] = [
  { key: 'occupations', pin: REAL_ONET_PINS.occupations, header: ONET_HEADERS.occupations },
  { key: 'tasks', pin: REAL_ONET_PINS.tasks, header: ONET_HEADERS.tasks },
  { key: 'taskActivities', pin: REAL_ONET_PINS.taskActivities, header: ONET_HEADERS.taskActivities },
  { key: 'hierarchy', pin: REAL_ONET_PINS.hierarchy, header: ONET_HEADERS.hierarchy },
  { key: 'relatedOccupations', pin: REAL_ONET_MORE_PINS.relatedOccupations, header: ONET_MORE_HEADERS.relatedOccupations },
  { key: 'emergingTasks', pin: REAL_ONET_MORE_PINS.emergingTasks, header: ONET_MORE_HEADERS.emergingTasks },
  { key: 'softwareSkills', pin: REAL_ONET_MORE_PINS.softwareSkills, header: ONET_MORE_HEADERS.softwareSkills },
];
export const REAL_ONET_ALL: readonly OnetEntry[] = Object.freeze(ALL);

/**
 * The three DDaT framework CSVs, fetched 2026-11-24 with `curl -sS -f -o <file> "$B/download/<file>"`; also in
 * `SRC/SHA256SUMS`. The site has no release number: a re-fetch is a new source id, never an edit of these pins.
 */
export const REAL_DDAT_PINS: Readonly<Record<DdatKey, OnetFile>> = Object.freeze({
  roles: { relPath: 'ddat-framework-2026-11-24/roles.csv', sha256: '3c7ed73ccc2118e593a81c5e5a5651645eeb0aa86c5e7bcd3998aa990b7971b2' },
  skills: { relPath: 'ddat-framework-2026-11-24/skills.csv', sha256: '50c3402574907ee52c045850a27be81a6c1e1705346702cb9df24519cc768c1a' },
  changelog: { relPath: 'ddat-framework-2026-11-24/changelog.csv', sha256: '2ff93e1d615ef2fc0f2dc26d1a68ba527239f0a50c60b54c6fbeb1ffa64635c2' },
});

/** One pinned DDaT file: its key, its pin, and the exact header it must have. */
export interface DdatEntry {
  key: DdatKey;
  pin: OnetFile;
  header: readonly string[];
}

/**
 * ONE list of the DDaT files. Every DDaT loop in records.real.spec.ts is driven by it, and `ddat all-three:` checks
 * it has 3 entries.
 */
const DDAT_ALL: DdatEntry[] = [
  { key: 'roles', pin: REAL_DDAT_PINS.roles, header: DDAT_HEADERS.roles },
  { key: 'skills', pin: REAL_DDAT_PINS.skills, header: DDAT_HEADERS.skills },
  { key: 'changelog', pin: REAL_DDAT_PINS.changelog, header: DDAT_HEADERS.changelog },
];
export const REAL_DDAT_ALL: readonly DdatEntry[] = Object.freeze(DDAT_ALL);

/**
 * and 17.1. Every pinned file of the two GitHub sources is a member; also in `SRC/SHA256SUMS`. The 1,279 explore
 * topic files are pinned by that file's lines (`github-explore-6ffcdaf4/topics/…`); their count and total bytes are
 * pinned here. The counts and digests below were MEASURED by the reviewer with PyYAML BaseLoader and Ruby Psych, not
 * by the repo reader; the builder never adjusts them.
 */
export const REAL_LINGUIST_PINS = Object.freeze({
  members: Object.freeze([
    Object.freeze({ path: 'LICENSE', sha256: '7717070c5a8c85440ff2312930bb30dd19002ab5bc235c9800042767f6f5242f', bytes: 1056 as number | null }),
    Object.freeze({ path: 'SOURCE.txt', sha256: 'ec5199c0c3541a3495f7a3beed8b9ca7744e79006302c1c18848599498841081', bytes: 155 as number | null }),
    Object.freeze({ path: 'languages.yml', sha256: '05e20bd736808a9e468ae1546e1a3b518b95fa215ee6f746903f7e164a9fd37b', bytes: 168_360 as number | null }),
  ]),
  counts: Object.freeze({
    bytes: 168_360, lines: 9814, headerLines: 36, docStart: 1, entries: 849, fieldLines: 6101, scalars: 4841, listHeads: 1260,
    itemLines: 2827, quotedItems: 1919, plainItems: 908,
    keys: Object.freeze({ ace_mode: 849, language_id: 849, tm_scope: 849, type: 849, extensions: 802, color: 707, codemirror_mime_type: 310, codemirror_mode: 309, aliases: 261, filenames: 109, interpreters: 88, group: 86, wrap: 30, fs_name: 2, searchable: 1 }),
    items: Object.freeze({ extensions: 1766, aliases: 449, filenames: 435, interpreters: 177 }),
    extensions: Object.freeze({ distinct: 1505, shared: 174 }),
    filenames: Object.freeze({ distinct: 431, shared: 4 }),
  }),
  digest: Object.freeze({ lines: 7668, bytes: 221_411, sha256: '5f27fa7748843d5978ab2217c1f4cd42d63834d3af1ef2af1eba94397c91c853' }),
});

export const REAL_EXPLORE_PINS = Object.freeze({
  members: Object.freeze([
    Object.freeze({ path: 'LICENSE.txt', sha256: '7e7170e3cebf88a9f60c7b8421418323c09304da1af4d5e90f4da1dc1c8a2661' }),
    Object.freeze({ path: 'README.md', sha256: 'b6452113ea4b5eb3729e4300528795e3f7570055bcee61f8f5b21f1e2b9b28b2' }),
    Object.freeze({ path: 'SOURCE.txt', sha256: 'c7d13427ea4866ad22d0c9537eb770a6a386853c7b3de48c770d7b690e7acb6f' }),
    Object.freeze({ path: 'notices.md', sha256: '6ec0955a3f787cb45310147565f4119a4d9efccd82662a52f4251756a5260a9f' }),
  ]),
  /** The topic files: pinned one by one in SRC/SHA256SUMS; here their number and total size. */
  topics: Object.freeze({ sumsFile: 'SHA256SUMS', prefix: 'github-explore-6ffcdaf4/topics/', files: 1279 }),
  counts: Object.freeze({
    files: 1279, bytes: 854_491, fmBytes: 432_160, bodyBytes: 422_331, crlfFiles: 52, lfFiles: 1227, mixedFiles: 0,
    noFinalNewline: 248, emptyBody: 2, nonAsciiFiles: 145,
    filesByKey: Object.freeze({ display_name: 1279, short_description: 1279, topic: 1279, wikipedia_url: 930, aliases: 854, related: 842, url: 776, logo: 757, created_by: 692, released: 620, github_url: 598 }),
    keyLines: 9907, continuationLines: 55, blankLines: 23, commentLines: 1,
    items: Object.freeze({ aliases: 2114, related: 3393 }),
    lists: Object.freeze({ aliases: 848, aliasesEmpty: 6, related: 841, relatedEmpty: 1 }),
    continuationItems: 16, continuationItemLines: 6, relatedNotTopic: 1838,
    valueRecordsByKey: Object.freeze({ topic: 1279, display_name: 1279, aliases: 2114, related: 3393 }),
    valueKeys: Object.freeze(['aliases', 'display_name', 'related', 'topic']),
  }),
  digest: Object.freeze({ lines: 8065, bytes: 254_397, sha256: '33007f7bf1f9fb064f434cff0f4a9ee4f36ebb53e99eb5a6babf825634fe51b6' }),
});

/** The folder the real files were downloaded to: $SEED_SOURCES_DIR when set, else ~/.scarloop/seed-sources (expanded, never a literal "~"). */
export function defaultSeedRoot(env: Record<string, string | undefined> = process.env): string {
  const set = env.SEED_SOURCES_DIR;
  return set !== undefined && set !== '' ? set : join(homedir(), '.scarloop', 'seed-sources');
}
