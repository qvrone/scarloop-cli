import { decodeUtf8, parseCsv, type CsvLayoutRow } from './csv.js';
import { readPinned } from './files.js';
import { checkLicenceGate, isModuleLicence, licenceRecordFor, type LicenceRecord } from './licences.js';
import { recordRelationName } from './names.js';
import { SeedError, SOURCE_LICENCE, type SeedLicence, type SeedSource } from './types.js';

/**
 * The lossless CSV converter. Every data record is kept with every cell exactly as the file has it; the header is
 * kept once as columns; the file's framing (BOM, line ending, final line ending, size) is kept; and a quoting
 * exception is kept wherever a cell's quoting is not the minimal one. From that, `library-files.ts` rebuilds the file
 * byte for byte. No trimming, no number parsing, no mapping.
 */

// Measured 2026-11-24 (slice-fits-engine): P1 max 26.9 ms, P2 22.0 ms at 150 facts; P1 101.2 ms, P2 90.9 ms at 300 facts (limit 100 ms), so caps are 100 for 2x headroom.
// The gate on the caps is ENGINE_STEP_CEILING (work units, which do not depend on load), not the wall clock.
/** Most records one slice returns. `sliceWhere` never returns more, whatever cap it is given. */
export const SLICE_CAP = 100;
/** Most observed facts one evaluation gets. */
export const EVAL_CAP = 100;
/**
 * Most engine work units (`Evaluation.steps`) one reference program may spend on a slice at the caps. Measured
 * 2026-11-24 on this Mac: the join and recursive reference programs use about 2*n^2 steps (81k at 200 facts, 181k at
 * 300). The 100 ms limit was hit at about 215k steps on a quiet machine, so 100k is about half of that.
 */
export const ENGINE_STEP_CEILING = 100_000;

/** The minimal quoting rule: a cell needs quotes when it holds a comma, a quote, or a line break character. */
export function needsQuote(v: string): boolean {
  return /[,"\r\n]/.test(v);
}

export type Eol = '\r\n' | '\n';
/** The quoting summary of a file: "minimal" when every cell, header included, is quoted by the minimal rule. */
export type Quoting = 'minimal' | 'exceptions';

export interface ConvertedColumn { index: number; name: string; quoted: boolean }
export interface ConvertedRecord { rec: string; cells: string[] }
/** A cell whose quoting breaks the minimal rule. `rec` '1' is the header. */
export interface QuoteException { rec: string; index: number; quoted: boolean }
/** Counts of the data records only (the header row is not counted, nor its exceptions). */
export interface ConvertedCounts { rows: number; cells: number; quotedCells: number; emptyCells: number; exceptions: number }

export interface ConvertedCsv {
  source: SeedSource;
  licence: SeedLicence;
  relPath: string;
  sha256: string;
  relation: string;
  bom: boolean;
  eol: Eol;
  finalEol: boolean;
  bytes: number;
  /** "minimal" exactly when there are 0 exceptions, header exceptions included (N3). */
  quoting: Quoting;
  columns: ConvertedColumn[];
  records: ConvertedRecord[];
  exceptions: QuoteException[];
  counts: ConvertedCounts;
}

const bomAt = (b: Uint8Array, at: number): boolean => b.length >= at + 3 && b[at] === 0xef && b[at + 1] === 0xbb && b[at + 2] === 0xbf;

const showTerm = (t: string): string => (t === '\r\n' ? 'CRLF' : t === '\n' ? 'LF' : 'no line break');

/** One line ending for the whole file; only the last record may have none. Anything else is refused by line. */
function lineEndings(header: CsvLayoutRow, rows: readonly CsvLayoutRow[], relPath: string): { eol: Eol; finalEol: boolean } {
  const all = [header, ...rows];
  const eol = (header.term === '' ? '\n' : header.term) as Eol;
  all.forEach((r, k) => {
    if (r.term === eol) return;
    if (k === all.length - 1 && r.term === '') return;
    throw new SeedError('bad_csv', `${relPath} line ${r.line}: mixed line endings (${showTerm(r.term)} where the file uses ${showTerm(eol)})`);
  });
  return { eol, finalEol: all[all.length - 1]!.term !== '' };
}

function exceptionsOf(row: CsvLayoutRow, rec: string): QuoteException[] {
  const out: QuoteException[] = [];
  row.fields.forEach((v, i) => {
    if (row.quoted[i] !== needsQuote(v)) out.push({ rec, index: i, quoted: row.quoted[i]! });
  });
  return out;
}

/**
 * Convert one pinned CSV file. The licence gate runs first (`opts.licence` replaces the source's record, for tests
 * only). Refuses a double BOM and mixed line endings, plus everything `parseCsv` refuses.
 */
export function convertCsv(
  root: string,
  source: SeedSource,
  pin: { relPath: string; sha256: string },
  expectedHeader: readonly string[],
  opts: { licence?: LicenceRecord } = {},
): ConvertedCsv {
  // 16.1 M1 (code review M3): a module licence source is never converted to plain CSV records, licence record or not.
  if (isModuleLicence(SOURCE_LICENCE[source])) throw new SeedError('bad_licence', `${source} is under ${SOURCE_LICENCE[source]}, a module licence source: convertCsv refuses it (its records live only in its own module)`);
  checkLicenceGate(root, opts.licence ?? licenceRecordFor(source), source);
  const bytes = readPinned(root, pin.relPath, pin.sha256);
  const bom = bomAt(bytes, 0);
  if (bom && bomAt(bytes, 3)) throw new SeedError('bad_csv', `${pin.relPath}: double BOM (two byte order marks at the start)`);
  const p = parseCsv(decodeUtf8(bytes, pin.relPath), pin.relPath, expectedHeader, { layout: true });
  const { eol, finalEol } = lineEndings(p.header, p.rows, pin.relPath);
  const exceptions = exceptionsOf(p.header, '1');
  const columns = p.header.fields.map((name, index) => ({ index, name, quoted: p.header.quoted[index]! }));
  const records: ConvertedRecord[] = [];
  const counts: ConvertedCounts = { rows: 0, cells: 0, quotedCells: 0, emptyCells: 0, exceptions: 0 };
  for (const row of p.rows) {
    const rec = String(row.line);
    records.push({ rec, cells: row.fields });
    const ex = exceptionsOf(row, rec);
    exceptions.push(...ex);
    counts.rows += 1;
    counts.cells += row.fields.length;
    counts.quotedCells += row.quoted.filter((q) => q).length;
    counts.emptyCells += row.fields.filter((v) => v === '').length;
    counts.exceptions += ex.length;
  }
  return {
    source,
    licence: SOURCE_LICENCE[source],
    relPath: pin.relPath,
    sha256: pin.sha256,
    relation: recordRelationName(source, pin.relPath),
    bom,
    eol,
    finalEol,
    bytes: bytes.length,
    quoting: exceptions.length === 0 ? 'minimal' : 'exceptions',
    columns,
    records,
    exceptions,
    counts,
  };
}
