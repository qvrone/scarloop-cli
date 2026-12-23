import type { SeedLicence, SeedSource } from './types.js';

/**
 * The texts the sources require wherever their content is shown to a person. They are fixed strings, checked
 * word for word by a test, because a paraphrase is not the notice the licence asks for.
 */
export interface SeedAttribution {
  source: SeedSource;
  licence: SeedLicence;
  /** The notice, as the source publishes it (the O*NET modification sentence names Scarloop, as O*NET's own template asks). */
  text: string;
  links: ReadonlyArray<{ label: string; url: string }>;
}

/** From https://www.onetcenter.org/license_db.html (the "modified" form, with the version number in the name). */
export const ONET_ATTRIBUTION_TEXT =
  'This page includes information from the O*NET 31.0 Database by the U.S. Department of Labor, Employment and Training Administration (USDOL/ETA). ' +
  'Used under the CC BY 4.0 license. O*NET® is a trademark of USDOL/ETA. ' +
  'Scarloop has modified all or some of this information. USDOL/ETA has not approved, endorsed, or tested these modifications.';

/**
 * The Eclipse Foundation's notice from `epf_prac_1515/about.htm` inside the pinned EPF zip, in full: both of its
 * paragraphs, as a browser shows them (runs of spaces collapsed, `&quot;` shown as `"`, each link shown as its text).
 * Then, as a third paragraph, a plain statement of what Scarloop did with the content. `real.spec.ts` checks the first
 * two paragraphs against the file in the zip; `library.spec.ts` pins the whole text.
 */
export const EPL_ATTRIBUTION_TEXT =
  'The Eclipse Foundation makes available all content in this plug-in ("Content"). Unless otherwise indicated below, the Content is provided to you under ' +
  'the terms and conditions of the Eclipse Public License Version 1.0 ("EPL"). A copy of the EPL is available at http://www.eclipse.org/legal/epl-v10.html. ' +
  'For purposes of the EPL, "Program" will mean the Content.' +
  '\n\n' +
  'If you did not receive this Content directly from the Eclipse Foundation, the Content is being redistributed by another party ("Redistributor") and ' +
  'different terms and conditions may apply to your use of any object code in the Content. Check the Redistributor\'s license that was provided with the ' +
  'Content. If no such license exists, contact the Redistributor. Unless otherwise indicated below, the terms and conditions of the EPL still apply to any ' +
  'source code in the Content and such source code may be obtained at http://www.eclipse.org.' +
  '\n\n' +
  // Word for word.
  'This information is taken from the Eclipse Process Framework Practices Library 1.5.1.5. Scarloop keeps every file of it unchanged in a separate module ' +
  'under the Eclipse Public License Version 1.0, with this notice and a copy of the licence. Scarloop has also made records, names and links between tasks, ' +
  'roles and work products from those files; these are Scarloop\'s changes and are provided under the same licence. Scarloop\'s own software is separate and ' +
  'is not under the EPL.';

/** The two Eclipse paragraphs of `EPL_ATTRIBUTION_TEXT` (the `about.htm` notice), shared with `EPF_NOTICE_TEXT`. */
const EPL_ECLIPSE_PARAGRAPHS = EPL_ATTRIBUTION_TEXT.split('\n\n').slice(0, 2).join('\n\n');

/**
 * The copyright lines of `epf_copyright.xmi` as a browser shows them, in file order. The test `epf attribution:`
 * reads them out of the member in the pinned zip and requires this exact list.
 */
export const EPF_COPYRIGHT_LINES: readonly string[] = Object.freeze([
  '© Copyright IBM Corp. 1987, 2012. All Rights Reserved.',
  '© Copyright Telelogic AB. 2006, 2007. All Rights Reserved.',
  '© Copyright Armstrong Process Group, Inc. 2006. All Rights Reserved.',
  '© Copyright Number Six Software, Inc. 2006, 2007. All Rights Reserved.',
  '© Copyright Xansa plc.2006, 2007. All Rights Reserved.',
  '© Copyright Scaled Agile, Inc. 2011. All Rights Reserved.',
  'And others. All Rights Reserved.',
]);

/** The module's closing paragraph. */
const EPF_MODULE_PARAGRAPH =
  'The files under members/ are the Eclipse Process Framework Practices Library 1.5.1.5, unchanged. The record, index and manifest files beside them ' +
  'were made from those files by Scarloop and are provided under the Eclipse Public License Version 1.0, without warranties or conditions of any kind. ' +
  'Scarloop\'s own software is separate from this module and is not under the EPL.';

/**
 * `NOTICE.txt` of the EPF module, byte for byte (UTF-8, ending in one LF): the two Eclipse paragraphs, the copyright
 * lines (one per line), then the module paragraph, separated by blank lines. `openLibrary` refuses a module whose
 * NOTICE.txt differs from this constant.
 */
export const EPF_NOTICE_TEXT = `${EPL_ECLIPSE_PARAGRAPHS}\n\n${EPF_COPYRIGHT_LINES.join('\n')}\n\n${EPF_MODULE_PARAGRAPH}\n`;

/**
 * OGL v3, "You must (where you do any of the above)": the DDaT download page names no attribution statement of its
 * own, so the licence's default is used. No "modified" sentence: the conversion is lossless. No logo, crest or
 * departmental mark is copied.
 */
export const DDAT_ATTRIBUTION_TEXT =
  'Contains public sector information licensed under the Open Government Licence v3.0. ' +
  'Source: Government Digital and Data Profession Capability Framework, https://understand-digital-data-roles-skills.service.gov.uk/ ' +
  '(© Crown copyright), downloaded on 2026-11-24. Scarloop is not endorsed by, or connected with, the UK Government.';

/** The whole pinned `github-linguist-cfd7a011/LICENSE` (1,056 bytes); a test checks it byte-equal against the pin. */
export const LINGUIST_MIT_LICENSE_TEXT = [
  'Copyright (c) 2017 GitHub, Inc.',
  '',
  'Permission is hereby granted, free of charge, to any person',
  'obtaining a copy of this software and associated documentation',
  'files (the "Software"), to deal in the Software without',
  'restriction, including without limitation the rights to use,',
  'copy, modify, merge, publish, distribute, sublicense, and/or sell',
  'copies of the Software, and to permit persons to whom the',
  'Software is furnished to do so, subject to the following',
  'conditions:',
  '',
  'The above copyright notice and this permission notice shall be',
  'included in all copies or substantial portions of the Software.',
  '',
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,',
  'EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES',
  'OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND',
  'NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT',
  'HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,',
  'WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING',
  'FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR',
  'OTHER DEALINGS IN THE SOFTWARE.',
  '',
].join('\n');

/** 17.1 (5): the MIT notice in full, then the source line. */
export const LINGUIST_ATTRIBUTION_TEXT =
  LINGUIST_MIT_LICENSE_TEXT +
  '\n' +
  'Source: github-linguist/linguist, lib/linguist/languages.yml at commit cfd7a0113aa1efab99faeff38756f0ed4d48add8. ' +
  'Scarloop keeps the file unchanged and has made records from it.';

/** 17.1 (5), word for word (the first sentence is notices.md's own credit line, shown as text). */
export const EXPLORE_ATTRIBUTION_TEXT =
  'Content based on github.com/github/explore used under the CC-BY-4.0 license. Content is copyrighted © by Explore content authors. ' +
  'Scarloop keeps the topic files of commit 6ffcdaf4da016a7d0b442f39bbce3f50ddffbc8a unchanged and has made records of their topic, display_name, ' +
  'aliases and related fields. No trademark or logo is used, and GitHub has not endorsed Scarloop.';

export const SEED_ATTRIBUTIONS: Readonly<Record<SeedSource, SeedAttribution>> = Object.freeze({
  'github-linguist-cfd7a011': Object.freeze({
    source: 'github-linguist-cfd7a011',
    licence: 'MIT',
    text: LINGUIST_ATTRIBUTION_TEXT,
    links: Object.freeze([
      { label: 'github-linguist/linguist', url: 'https://github.com/github-linguist/linguist' },
    ]),
  }),
  'github-explore-6ffcdaf4': Object.freeze({
    source: 'github-explore-6ffcdaf4',
    licence: 'CC-BY-4.0',
    text: EXPLORE_ATTRIBUTION_TEXT,
    links: Object.freeze([
      { label: 'github.com/github/explore', url: 'https://github.com/github/explore' },
      { label: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    ]),
  }),
  'epf-1.5.1.5': Object.freeze({
    source: 'epf-1.5.1.5',
    licence: 'EPL-1.0',
    text: EPL_ATTRIBUTION_TEXT,
    links: Object.freeze([
      { label: 'Eclipse Public License 1.0', url: 'http://www.eclipse.org/legal/epl-v10.html' },
      { label: 'Eclipse Process Framework Project', url: 'https://projects.eclipse.org/projects/technology.epf' },
    ]),
  }),
  'onet-31.0': Object.freeze({
    source: 'onet-31.0',
    licence: 'CC-BY-4.0',
    text: ONET_ATTRIBUTION_TEXT,
    links: Object.freeze([
      { label: 'O*NET 31.0 Database', url: 'https://www.onetcenter.org/database.html' },
      { label: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    ]),
  }),
  'ddat-framework-2026-11-24': Object.freeze({
    source: 'ddat-framework-2026-11-24',
    licence: 'OGL-UK-3.0',
    text: DDAT_ATTRIBUTION_TEXT,
    links: Object.freeze([
      { label: 'Government Digital and Data Profession Capability Framework', url: 'https://understand-digital-data-roles-skills.service.gov.uk/' },
      { label: 'Open Government Licence v3.0', url: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/' },
    ]),
  }),
});
