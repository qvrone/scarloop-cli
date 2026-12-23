import { readPinned } from './files.js';
import { SeedError, SOURCE_LICENCE, type SeedSource } from './types.js';

/**
 * The licence gate. A source is converted only when its licence is on this list, its licence was read from the
 * primary page, the saved page (pinned by sha256) holds the quote word for word, and the quote or the page names the
 * licence by one of its markers. What the gate proves: the words are on the saved page. That the page governs the
 * files is a person's judgement, signed in each source's own review.
 */
export const ALLOWED_LICENCES = ['CC-BY-4.0', 'CC-BY-3.0', 'CC0-1.0', 'OGL-UK-3.0', 'US-GOV-PD', 'EPL-1.0', 'MIT'] as const;
export type AllowedLicence = (typeof ALLOWED_LICENCES)[number];

/**
 * `plain`: records may live in any library folder. `module`: the source converts ONLY into its own library folder,
 * which holds every member unchanged, LICENSE.html, NOTICE.txt and a MANIFEST.json marked `module`; that folder is
 * kept and (if ever) distributed whole and in this form only, never packed into a Scarloop binary, bundle or database.
 * `openLibrary` and `writeLibrary` enforce it (library-files.ts, epf-members.ts).
 */
export type LicenceClass = 'plain' | 'module';
export const LICENCE_CLASS: Readonly<Record<AllowedLicence, LicenceClass>> = Object.freeze({
  'CC-BY-4.0': 'plain',
  'CC-BY-3.0': 'plain',
  'CC0-1.0': 'plain',
  'OGL-UK-3.0': 'plain',
  'US-GOV-PD': 'plain',
  'EPL-1.0': 'module',
  MIT: 'plain',
});

/** Is this licence (any string) one of the `module` class? An unknown licence is not. */
export function isModuleLicence(licence: string): boolean {
  return Object.prototype.hasOwnProperty.call(LICENCE_CLASS, licence) && LICENCE_CLASS[licence as AllowedLicence] === 'module';
}

/** Words that name each licence. One must occur in the normalised quote or in the raw page. */
export const LICENCE_MARKERS: Readonly<Record<AllowedLicence, readonly string[]>> = Object.freeze({
  // Not the bare name "Eclipse Public License": an EPL-2.0 page holds it too.
  'EPL-1.0': ['Eclipse Public License Version 1.0', 'eclipse.org/legal/epl-v10'],
  'CC-BY-4.0': ['creativecommons.org/licenses/by/4.0', 'Creative Commons Attribution 4.0 International'],
  'CC-BY-3.0': ['creativecommons.org/licenses/by/3.0', 'Creative Commons Attribution 3.0'],
  'CC0-1.0': ['creativecommons.org/publicdomain/zero/1.0'],
  'OGL-UK-3.0': ['Open Government Licence v3.0'],
  'US-GOV-PD': ['not subject to copyright protection'],
  // 17.1 (5): split over two lines in the raw LICENSE, so it is found in the (normalised) quote.
  MIT: ['this permission notice shall be included in all copies or substantial portions of the Software'],
});

export interface LicenceRecord {
  source: SeedSource;
  licence: string;
  /** Verbatim words from the page that tie the licence to the data. */
  quote: string;
  url: string;
  readOn: string;
  /** Must be 'primary': a person or this session opened the official page. */
  readBy: string;
  /** How the page was saved, as a command. */
  fetchedBy: string;
  /** The saved page, as served, relative to the sources folder. */
  textFile: string;
  textSha256: string;
}

export const LICENCE_RECORDS: readonly LicenceRecord[] = Object.freeze([
  Object.freeze({
    source: 'onet-31.0',
    licence: 'CC-BY-4.0',
    quote: 'Except as noted below, the content of the O*NET 31.0 Database is licensed under a Creative Commons Attribution 4.0 International License',
    url: 'https://www.onetcenter.org/license_db.html',
    readOn: '2026-11-23',
    readBy: 'primary',
    fetchedBy: 'curl -sS -L -A scarloop-seed-fetch -o onet-31.0/LICENCE.html https://www.onetcenter.org/license_db.html',
    textFile: 'onet-31.0/LICENCE.html',
    textSha256: 'c5713b54238da9640d7cad86b08ce00aa6e32b78596a40543af35878a10810b3',
  }) as LicenceRecord,
  // and 15.1 M3. The quote is the page footer after licenceText (the space before the comma is the page's tag
  // boundary). The download page carries a per-request nonce, so a re-fetch never matches this pin.
  Object.freeze({
    source: 'ddat-framework-2026-11-24',
    licence: 'OGL-UK-3.0',
    quote: 'All content is available under the Open Government Licence v3.0 , except where otherwise stated',
    url: 'https://understand-digital-data-roles-skills.service.gov.uk/download/',
    readOn: '2026-11-24',
    readBy: 'primary',
    // Run in SRC/ddat-framework-2026-11-24 on 2026-11-24, states it (trailing slash, so no 301).
    fetchedBy: 'B=https://understand-digital-data-roles-skills.service.gov.uk; curl -sS -f -o download-page.html "$B/download/"',
    textFile: 'ddat-framework-2026-11-24/download-page.html',
    textSha256: '2f484165483c51029dd7a85ed86b87330670159c8ac21932d1ef23b841c97a1c',
  }) as LicenceRecord,
  // and 16.1 M2. The page is the Eclipse Foundation's about.htm inside the pinned zip, saved byte-equal beside it
  // (`epf licence-tie:` checks that). pinned the zip on 2026-11-14 without recording its download URL, so `url` says
  // so instead of guessing one.
  Object.freeze({
    source: 'epf-1.5.1.5',
    licence: 'EPL-1.0',
    quote: 'Unless otherwise indicated below, the Content is provided to you under the terms and conditions of the Eclipse Public License Version 1.0 ("EPL")',
    url: 'not recorded: A19 pinned epf-1.5.1.5/zip/epf_practices_library_1.5.1.5_20121212.zip on 2026-11-14 without its download URL; the licence page is epf_prac_1515/about.htm inside that zip',
    readOn: '2026-11-24',
    readBy: 'primary',
    // The exact command was not recorded. The file keeps the zip's 2012-05-30 time, as unzip does, and its sha256
    // equals the zip member's (checked by `epf licence-tie:`).
    fetchedBy: 'not recorded: unpacked from the pinned zip into epf-1.5.1.5/extracted/ on 2026-11-14; byte-equal to the zip member epf_prac_1515/about.htm',
    textFile: 'epf-1.5.1.5/extracted/epf_prac_1515/about.htm',
    textSha256: '7d5fd357f2b6d0d6460f9192f0edc540b91bdb9afe842e1d90399584c71859b9',
  }) as LicenceRecord,
  // and 17.1 (5): the grant and the condition of the pinned MIT LICENSE, its line breaks read as spaces.
  Object.freeze({
    source: 'github-linguist-cfd7a011',
    licence: 'MIT',
    quote: 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), ' +
      'to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, ' +
      'and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: ' +
      'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.',
    url: 'https://raw.githubusercontent.com/github-linguist/linguist/cfd7a0113aa1efab99faeff38756f0ed4d48add8/LICENSE',
    readOn: '2026-11-24',
    readBy: 'primary',
    fetchedBy: 'not recorded as a command: fetched 2026-11-24 from raw.githubusercontent.com at commit cfd7a0113aa1efab99faeff38756f0ed4d48add8 (github-linguist-cfd7a011/SOURCE.txt)',
    textFile: 'github-linguist-cfd7a011/LICENSE',
    textSha256: '7717070c5a8c85440ff2312930bb30dd19002ab5bc235c9800042767f6f5242f',
  }) as LicenceRecord,
  // 17.1 (5): quoted as notices.md has it, raw markdown with the link (licenceText is not taught markdown).
  Object.freeze({
    source: 'github-explore-6ffcdaf4',
    licence: 'CC-BY-4.0',
    quote: 'Content is copyrighted © by Explore content authors, released under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/)',
    url: 'https://github.com/github/explore/blob/6ffcdaf4da016a7d0b442f39bbce3f50ddffbc8a/notices.md',
    readOn: '2026-11-24',
    readBy: 'primary',
    fetchedBy: 'not recorded as a command: sparse, blob-filtered checkout of github/explore at commit 6ffcdaf4da016a7d0b442f39bbce3f50ddffbc8a on 2026-11-24 (github-explore-6ffcdaf4/SOURCE.txt)',
    textFile: 'github-explore-6ffcdaf4/notices.md',
    textSha256: '6ec0955a3f787cb45310147565f4119a4d9efccd82662a52f4251756a5260a9f',
  }) as LicenceRecord,
]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' });

function decodeEntity(whole: string, body: string): string {
  if (body[0] === '#') {
    const hex = body[1] === 'x' || body[1] === 'X';
    const n = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    const ok = Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff);
    return ok ? String.fromCodePoint(n) : whole;
  }
  return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body]! : whole;
}

/**
 * The one normaliser for both sides of the quote check: drop <script>, <style> and comments, turn every tag into a
 * space, decode the common entities once, collapse whitespace, trim. A quote has no tags, so for it only the entity
 * and whitespace steps do anything.
 */
export function licenceText(raw: string): string {
  return raw
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (whole: string, body: string) => decodeEntity(whole, body))
    .replace(/\s+/g, ' ')
    .trim();
}

function refuse(rec: LicenceRecord, why: string): SeedError {
  return new SeedError('bad_licence', `licence gate refuses ${String(rec.source)}: ${why}`);
}

/**
 * Throws unless the record passes every gate rule for `source`, the source being converted. A licence record of
 * another source is refused by name. A changed licence page is refused by its pin (pin_mismatch).
 */
export function checkLicenceGate(root: string, rec: LicenceRecord, source: SeedSource): void {
  if (rec.source !== source) throw refuse(rec, `licence record is for ${String(rec.source)}, not ${String(source)}`);
  if (!(ALLOWED_LICENCES as readonly string[]).includes(rec.licence)) {
    throw refuse(rec, `licence "${rec.licence}" is not one of ${ALLOWED_LICENCES.join(', ')}`);
  }
  if (rec.readBy !== 'primary') throw refuse(rec, `the licence was read by "${rec.readBy}", not from the primary page`);
  const table = (SOURCE_LICENCE as Record<string, string>)[rec.source];
  if (table !== rec.licence) throw refuse(rec, `SOURCE_LICENCE says "${String(table)}" but the licence record says "${rec.licence}"`);
  const raw = readPinned(root, rec.textFile, rec.textSha256).toString('utf8');
  const quote = licenceText(rec.quote);
  if (quote === '') throw refuse(rec, 'the quote is empty');
  if (!licenceText(raw).includes(quote)) throw refuse(rec, `the quote is not on the saved page ${rec.textFile}`);
  const markers = LICENCE_MARKERS[rec.licence as AllowedLicence];
  if (!markers.some((m) => quote.includes(m) || raw.includes(m))) throw refuse(rec, 'neither the quote nor the page holds a marker of ' + rec.licence);
}

/** The one licence record of a source; a source without one is refused. */
export function licenceRecordFor(source: SeedSource): LicenceRecord {
  const rec = LICENCE_RECORDS.find((r) => r.source === source);
  if (!rec) throw new SeedError('bad_licence', `no licence record for source ${String(source)}: it cannot be converted`);
  return rec;
}
