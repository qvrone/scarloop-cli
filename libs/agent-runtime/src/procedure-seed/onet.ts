import { decodeUtf8, parseCsv, type CsvRow } from './csv.js';
import { readPinned } from './files.js';
import { SeedError, SOURCE_LICENCE, auditFacts, type SeedFact, type SeedRelation } from './types.js';

/**
 * O*NET 31.0 Database (CC BY 4.0): occupations, their task statements, the work-activity ladder
 * (general, intermediate, detailed activity), and which detailed activities each task involves.
 * Four CSV files, each checked against its sha256 and its exact header before any row is read.
 */
export interface OnetFile {
  relPath: string;
  sha256: string;
}
export interface OnetPins {
  occupations: OnetFile;
  tasks: OnetFile;
  taskActivities: OnetFile;
  hierarchy: OnetFile;
}

export const ONET_HEADERS = Object.freeze({
  occupations: ['O*NET-SOC Code', 'Title', 'Description'],
  tasks: ['O*NET-SOC Code', 'Title', 'Task ID', 'Task', 'Task Type', 'Incumbents Responding', 'Date', 'Domain Source'],
  taskActivities: ['O*NET-SOC Code', 'Title', 'Task ID', 'Task', 'DWA Element ID', 'DWA Element Name', 'Date', 'Domain Source'],
  hierarchy: ['GWA Element ID', 'GWA Element Name', 'IWA Element ID', 'IWA Element Name', 'DWA Element ID', 'DWA Element Name'],
} as const);

/**
 * The exact headers of the four more O*NET 31.0 files. They are converted as lossless records only: `loadOnet` does
 * not read them and they make no curated facts.
 */
export const ONET_MORE_HEADERS = Object.freeze({
  relatedOccupations: ['O*NET-SOC Code', 'Title', 'Related O*NET-SOC Code', 'Related Title', 'Relatedness Tier', 'Index'],
  taskRatings: [
    'O*NET-SOC Code', 'Title', 'Task ID', 'Task', 'Scale ID', 'Scale Name', 'Category', 'Data Value', 'N', 'Standard Error',
    'Lower CI Bound', 'Upper CI Bound', 'Recommend Suppress', 'Date', 'Domain Source',
  ],
  emergingTasks: ['O*NET-SOC Code', 'Title', 'Task', 'Category', 'Original Task ID', 'Original Task', 'Date', 'Domain Source'],
  softwareSkills: ['O*NET-SOC Code', 'Title', 'Workplace Example', 'Element ID', 'Element Name', 'Hot Technology', 'In Demand'],
} as const);

export interface OnetUnresolved {
  file: string;
  line: number;
  reason: string;
}

export interface OnetStats {
  /** Data rows in each file (the header is not counted). */
  rows: { occupations: number; tasks: number; taskActivities: number; hierarchy: number };
  facts: Partial<Record<SeedRelation, number>>;
  /** Task statements whose Task Type is empty in the file; they are loaded as 'Unrated'. */
  unratedTasks: number;
  /** Rows that point at something the other files do not have. Counted and listed; no fact is made from them. */
  unresolved: OnetUnresolved[];
}

export interface OnetResult {
  facts: SeedFact[];
  stats: OnetStats;
}

const SOC = /^\d{2}-\d{4}\.\d{2}$/;
const TASK_ID = /^[1-9]\d{0,9}$/;

export function loadOnet(root: string, pins: OnetPins): OnetResult {
  const read = (key: keyof OnetPins): { rows: CsvRow[]; file: OnetFile } => {
    const file = pins[key];
    const bytes = readPinned(root, file.relPath, file.sha256);
    return { rows: parseCsv(decodeUtf8(bytes, file.relPath), file.relPath, ONET_HEADERS[key]), file };
  };
  const bad = (file: OnetFile, line: number, why: string): never => {
    throw new SeedError('bad_onet', `${file.relPath} line ${line}: ${why}`);
  };
  const facts: SeedFact[] = [];
  const add = (relation: SeedRelation, args: (string | number)[], file: OnetFile, line: number) =>
    facts.push({ relation, args, prov: { source: 'onet-31.0', licence: SOURCE_LICENCE['onet-31.0'], file: file.relPath, sha256: file.sha256, locator: `line ${line}` } });
  const unresolved: OnetUnresolved[] = [];

  // Occupations.
  const occ = read('occupations');
  const title = new Map<string, string>();
  for (const { line, fields } of occ.rows) {
    const [soc, t] = fields as [string, string];
    if (!SOC.test(soc)) bad(occ.file, line, `"${soc}" is not an O*NET-SOC code`);
    if (!t.trim()) bad(occ.file, line, `${soc} has no title`);
    if (title.has(soc)) bad(occ.file, line, `${soc} appears twice`);
    title.set(soc, t);
    add('role', [soc, t], occ.file, line);
  }

  // The activity ladder.
  const hier = read('hierarchy');
  const dwaName = new Map<string, string>();
  for (const { line, fields } of hier.rows) {
    const [gwa, , iwa, , dwa, name] = fields as [string, string, string, string, string, string];
    if (!gwa || !iwa || !dwa || !name.trim()) bad(hier.file, line, 'an id or the name is empty');
    if (!iwa.startsWith(`${gwa}.`)) bad(hier.file, line, `IWA ${iwa} is not under GWA ${gwa}`);
    if (!dwa.startsWith(`${iwa}.`)) bad(hier.file, line, `DWA ${dwa} is not under IWA ${iwa}`);
    if (dwaName.has(dwa)) bad(hier.file, line, `DWA ${dwa} appears twice`);
    dwaName.set(dwa, name);
    add('activity', [dwa, name, iwa, gwa], hier.file, line);
  }

  // Task statements.
  const tasks = read('tasks');
  const taskText = new Map<string, string>();
  let unratedTasks = 0;
  for (const { line, fields } of tasks.rows) {
    const [soc, t, idText, text, type] = fields as [string, string, string, string, string];
    if (!TASK_ID.test(idText)) bad(tasks.file, line, `"${idText}" is not a task id`);
    if (!text.trim()) bad(tasks.file, line, `task ${idText} has no text`);
    if (type !== 'Core' && type !== 'Supplemental' && type !== '') bad(tasks.file, line, `Task Type "${type}" is not Core, Supplemental or empty`);
    if (!title.has(soc)) { unresolved.push({ file: tasks.file.relPath, line, reason: `occupation ${soc} is not in ${occ.file.relPath}` }); continue; }
    if (title.get(soc) !== t) bad(tasks.file, line, `title "${t}" differs from "${title.get(soc)}" for ${soc}`);
    const key = `${soc}|${idText}`;
    if (taskText.has(key)) bad(tasks.file, line, `task ${idText} of ${soc} appears twice`);
    taskText.set(key, text);
    if (type === '') unratedTasks++;
    add('task_of', [soc, Number(idText), text, type === '' ? 'Unrated' : type], tasks.file, line);
  }

  // Which detailed activities each task involves.
  const links = read('taskActivities');
  const seen = new Set<string>();
  for (const { line, fields } of links.rows) {
    const [soc, , idText, text, dwa, name] = fields as [string, string, string, string, string, string];
    if (!TASK_ID.test(idText)) bad(links.file, line, `"${idText}" is not a task id`);
    const key = `${soc}|${idText}`;
    if (!taskText.has(key)) { unresolved.push({ file: links.file.relPath, line, reason: `task ${idText} of ${soc} is not in ${tasks.file.relPath}` }); continue; }
    if (taskText.get(key) !== text) bad(links.file, line, `task text differs from the statement for task ${idText}`);
    if (!dwaName.has(dwa)) { unresolved.push({ file: links.file.relPath, line, reason: `activity ${dwa} is not in ${hier.file.relPath}` }); continue; }
    if (dwaName.get(dwa) !== name) bad(links.file, line, `activity name differs from the ladder for ${dwa}`);
    const triple = `${key}|${dwa}`;
    if (seen.has(triple)) bad(links.file, line, `task ${idText} of ${soc} lists ${dwa} twice`);
    seen.add(triple);
    add('task_activity', [soc, Number(idText), dwa], links.file, line);
  }

  auditFacts(facts);
  const counts: Partial<Record<SeedRelation, number>> = {};
  for (const f of facts) counts[f.relation] = (counts[f.relation] ?? 0) + 1;
  return {
    facts,
    stats: {
      rows: { occupations: occ.rows.length, tasks: tasks.rows.length, taskActivities: links.rows.length, hierarchy: hier.rows.length },
      facts: counts,
      unratedTasks,
      unresolved,
    },
  };
}
