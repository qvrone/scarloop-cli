/**
 * UK Government Digital and Data Profession Capability Framework (OGL v3), the snapshot fetched 2026-11-24. Three CSV
 * files, converted as lossless records only: they make no curated facts. Each file starts with a UTF-8 BOM, ends
 * every record with CRLF, and holds LF line breaks inside quoted cells; all of it is kept exactly.
 *
 * What a consumer of the records must know:
 * - A record's `rec` is the line it STARTS on, and cells span lines, so record numbers are NOT consecutive (the last
 *   records start on lines 23889, 2191 and 591). Never compute `rec` as row index + 2.
 * - In roles.csv the 28 `Skill Level = "NOT IN USE"` rows are exactly the 28 `Role Type = "Senior Civil Service"`
 *   rows, and they are kept.
 * - In skills.csv `Roles that require Skill` is one comma-separated cell; it is not split.
 * - The record relations are `ddat_framework_2026_11_24_roles`, `ddat_framework_2026_11_24_skills` and
 *   `ddat_framework_2026_11_24_changelog`. The fetch date is part of the name, so a re-fetch (a new source id) renames
 *   them, and every rule written against them.
 */

/** The exact headers of the three files, as the files have them. */
export const DDAT_HEADERS = Object.freeze({
  roles: [
    'Role Family', 'Role', 'Role Description', 'Role Level', 'Role Level Description', 'Skill Name', 'Skill Description', 'Skill Level',
    'Skill Level Description', 'Role Type',
  ],
  skills: ['Skill Name', 'Skill Description', 'Awareness', 'Working', 'Practitioner', 'Expert', 'Roles that require Skill'],
  changelog: ['Timestamp', 'Page', 'Change note'],
} as const);

export type DdatKey = keyof typeof DDAT_HEADERS;
