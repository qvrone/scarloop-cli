# Material from others

Scarloop itself is Apache-2.0. The parts below keep their own licences.

## In this repository

| What | Where | Licence |
| --- | --- | --- |
| Public Suffix List (merged and sorted, from the npm package psl 1.15.0) | `packages/scarloop-cli/src/site-memory/public_suffix_list.txt` | Mozilla Public License 2.0, https://mozilla.org/MPL/2.0/. Original: https://publicsuffix.org/list/public_suffix_list.dat |
| Short quotes from the PostgreSQL documentation | `libs/agent-runtime/src/project-reasoner/knowledge/` | PostgreSQL Licence, kept in `sources-text/notices/postgresql-LICENSE.txt` there |
| Short quotes from the Google Cloud Architecture Center and Framework | same folder | CC BY 4.0, https://creativecommons.org/licenses/by/4.0/. Portions are reproduced from work created and shared by Google. Text was cut into short fragments |
| Short quotes from GitHub Docs and the OpenTelemetry documentation | same folder | CC BY 4.0. Text was cut into short fragments |
| Short quotes from the GOV.UK Service Manual | same folder | Contains public sector information licensed under the Open Government Licence v3.0 |
| Control wording from NIST SP 800-53 Rev. 5.2.0 | same folder | Public domain (CC0 1.0) |

The page, address and date of every quote are in the `sources.json` files of that folder. None of these projects or
publishers has reviewed or endorsed Scarloop.

Some rows point to pages with no open licence (Anthropic and OpenAI documentation, CRISP-DM 1.0, The ML Test Score).
Only the pointer is here, not the words.

## Packages

The packages Scarloop uses are listed in `package-lock.json` and `Cargo.lock` and are downloaded when you build. All of them
allow this use: MIT, Apache-2.0, ISC, BSD, 0BSD, Zlib, Unlicense or Unicode-3.0. The build bundles `zod` (MIT),
`@modelcontextprotocol/client` (Apache-2.0) and the small packages it needs into `dist/`.
