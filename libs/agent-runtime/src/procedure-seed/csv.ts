import { SeedError } from './types.js';

/**
 * A strict CSV reader (RFC 4180). Quoted fields may hold commas, doubled quotes and line breaks. It refuses what the
 * O*NET files never contain, so a damaged file is a refusal and not a quiet misread: a quote in the middle of an
 * unquoted field, text after a closing quote, a quote that never closes, a row with a different number of fields than
 * the header, and a header that is not the one expected.
 */
export interface CsvRow {
  /** Physical line where the record starts; the header is line 1. */
  line: number;
  fields: string[];
}

/** How one record ended: the line break as it appeared, or '' (no break: only the last record of a file). */
export type CsvTerm = '\r\n' | '\n' | '';

/** A row with its layout: which fields were read inside quotes, and the record's own terminator. */
export interface CsvLayoutRow extends CsvRow {
  quoted: boolean[];
  term: CsvTerm;
}

export interface CsvLayout {
  header: CsvLayoutRow;
  rows: CsvLayoutRow[];
}

export function decodeUtf8(bytes: Uint8Array, file: string): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    throw new SeedError('bad_csv', `${file} is not valid UTF-8`);
  }
}

/**
 * Without options: the data rows (the header is checked, not returned), exactly as before. With `{ layout: true }`:
 * the header and the rows, each with `quoted` and `term`. The refusals are the same either way.
 */
export function parseCsv(text: string, file: string, expectedHeader: readonly string[]): CsvRow[];
export function parseCsv(text: string, file: string, expectedHeader: readonly string[], opts: { layout: true }): CsvLayout;
export function parseCsv(text: string, file: string, expectedHeader: readonly string[], opts?: { layout: true }): CsvRow[] | CsvLayout {
  const records: CsvLayoutRow[] = [];
  let fields: string[] = [];
  let quoted: boolean[] = [];
  let field = '';
  let line = 1;
  let recordLine = 1;
  let i = 0;
  const n = text.length;
  let atRecordStart = true;

  const fail = (why: string): never => {
    throw new SeedError('bad_csv', `${file} line ${line}: ${why}`);
  };
  const endRecord = (term: CsvTerm) => {
    records.push({ line: recordLine, fields, quoted, term });
    fields = [];
    quoted = [];
    atRecordStart = true;
  };

  while (i < n) {
    if (atRecordStart) {
      recordLine = line;
      atRecordStart = false;
    }
    const ch = text[i]!;
    if (field === '' && ch === '"') {
      // A quoted field.
      i++;
      let closed = false;
      while (i < n) {
        const c = text[i]!;
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          closed = true;
          i++;
          break;
        }
        if (c === '\n') line++;
        field += c;
        i++;
      }
      if (!closed) fail('a quoted field never closes');
      const after = text[i];
      if (after !== undefined && after !== ',' && after !== '\n' && after !== '\r') fail('text after a closing quote');
      fields.push(field);
      quoted.push(true);
      field = '';
      if (after === ',') {
        i++;
        if (i >= n) { fields.push(''); quoted.push(false); endRecord(''); }
        continue;
      }
      // end of record
      const term: CsvTerm = text[i] === '\r' ? '\r\n' : text[i] === '\n' ? '\n' : '';
      if (text[i] === '\r') {
        if (text[i + 1] !== '\n') fail('a bare carriage return');
        i++;
      }
      if (text[i] === '\n') { i++; line++; }
      endRecord(term);
      continue;
    }
    if (ch === ',') {
      fields.push(field);
      quoted.push(false);
      field = '';
      i++;
      if (i >= n) { fields.push(''); quoted.push(false); endRecord(''); }
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      const term: CsvTerm = ch === '\r' ? '\r\n' : '\n';
      if (ch === '\r') {
        if (text[i + 1] !== '\n') fail('a bare carriage return');
        i++;
      }
      i++;
      fields.push(field);
      quoted.push(false);
      field = '';
      endRecord(term);
      line++;
      continue;
    }
    if (ch === '"') fail('a quote in the middle of an unquoted field');
    field += ch;
    i++;
  }
  if (!atRecordStart) {
    // The last record had no line break.
    fields.push(field);
    quoted.push(false);
    endRecord('');
  }

  if (records.length === 0) throw new SeedError('bad_header', `${file} is empty`);
  const header = records[0]!.fields;
  if (header.length !== expectedHeader.length || header.some((h, k) => h !== expectedHeader[k])) {
    throw new SeedError('bad_header', `${file} header is [${header.join(' | ')}], expected [${expectedHeader.join(' | ')}]`);
  }
  const rows = records.slice(1);
  for (const r of rows) {
    if (r.fields.length !== expectedHeader.length) {
      throw new SeedError('bad_csv', `${file} line ${r.line}: ${r.fields.length} fields, the header has ${expectedHeader.length}`);
    }
  }
  if (opts && opts.layout === true) return { header: records[0]!, rows };
  return rows.map((r) => ({ line: r.line, fields: r.fields }));
}
