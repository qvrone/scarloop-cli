/**
 * The Project Reasoner's closed schemas: what a knowledge row is, what the person (or the model's one word-to-facts
 * turn) may say about a project, and the lists those are checked against. Plain TypeScript, no zod: every refusal
 * says WHICH rule was broken, because the same checks run in the admission step and in tests.
 */

/**
 * The relations a knowledge row may use, and each one's arity. `id` and `src` are NOT tuple arguments. `open_end(P)`
 * means only "the source says work in P continues" (never "P has no end"). It is here, not in `PROC_RELATION_ARITY`,
 * so `knowledgeTuples` emits it to the program; admission accepts it only under E1 (a) to (f).
 */
export const RELATION_ARITY = Object.freeze({
  fact_key: 1, external: 1, phase_of: 3, dep: 2, needs: 2, makes: 2, needs_when: 3, phase_when: 2, check: 2, check_when: 2,
  open_end: 1,
} as const);
export type Relation = keyof typeof RELATION_ARITY;
export const RELATIONS = Object.keys(RELATION_ARITY) as Relation[];
/**
 * pass-0 relations. They are knowledge rows like the ones, but program never reads them: `knowledgeTuples` skips them
 * and `procTuples` (select-program.ts) reads them. `retry_cap`'s second argument is a number (1 to 3). `uses` is read
 * only by the safety layer and by `need_cap`'s author.
 */
export const PROC_RELATION_ARITY = Object.freeze({
  serves: 2, refines: 2, app_when: 2, excl_when: 2, goal_of: 2, need_cap: 2, blames: 2, doubts: 2, retry_cap: 2, uses: 2, keeps: 2,
} as const);
export type ProcRelation = keyof typeof PROC_RELATION_ARITY;
export const PROC_RELATIONS = Object.keys(PROC_RELATION_ARITY) as ProcRelation[];
/** §8.4 / §9.3: relations admitted ONLY in a `step-procedure` file. Neither program reads them (knowledgeTuples skips them). */
export const STEP_PROC_RELATION_ARITY = Object.freeze({ proc_for: 2, action: 5, action_why: 2, pre: 3, stop_when: 2, slot: 3 } as const);
export const STEP_PROC_RELATIONS = Object.keys(STEP_PROC_RELATION_ARITY);
export const STEP_TOOLS = Object.freeze(['file.write', 'file.edit', 'file.read', 'code.search', 'shell.run', 'db.scratch_test'] as const);
export const STEP_PROBES = Object.freeze(['file_matches', 'command_ran_ok', 'test_red_then_green', 'guard_sabotage'] as const);
/** The number of string args each step probe takes in `CheckDef.args`. */
export const STEP_PROBE_ARITY: Readonly<Record<string, number>> = Object.freeze({ file_matches: 2, command_ran_ok: 1, test_red_then_green: 1, guard_sabotage: 2 });
/** Where code finds a slot's candidates (U4 implements them). A `person` slot has finder ''. */
export const SLOT_FINDERS = Object.freeze(['migrations_dir', 'next_migration', 'create_table_names', 'table_columns', 'test_cmd', 'migrate_cmd', 'new_test_file', 'run_written_migration'] as const);
export const PRE_KINDS = Object.freeze(['slot_filled', 'tool_available', 'phase_done', 'person_yes'] as const);
/** Every relation a knowledge row may use. */
export const ALL_RELATION_ARITY: Readonly<Record<string, number>> = Object.freeze({ ...RELATION_ARITY, ...PROC_RELATION_ARITY, ...STEP_PROC_RELATION_ARITY });
export type AnyRelation = Relation | ProcRelation | keyof typeof STEP_PROC_RELATION_ARITY;
/** The only rows a bridge file may hold: they cross kinds. It may never hold `makes`. */
export const BRIDGE_RELATIONS: readonly Relation[] = ['needs', 'needs_when', 'dep'];

/**
 * The kinds the product knows by name. Only the ones with a shipped, admitted file are planned; the rest are refused
 * on the card. `software-service` joins in the commit that ships `knowledge/software-service.json`, never before.
 */
export const KNOWN_KINDS = Object.freeze(['ml-model', 'llm-app', 'fde-deploy', 'software-service'] as const);
/** The tie-break rank of the total order, a shipped constant so the order never depends on the order the model listed kinds. */
// `govuk-service` has a rank and a prefix here, but it is NOT in KNOWN_KINDS (the model's turn cannot name it).
// `pm2-project` likewise (rank 9, prefix `pm2.`), NOT in KNOWN_KINDS (it is not shipped). `software-service` (rank 10,
// prefix `ss.`) IS in KNOWN_KINDS since it ships; `govuk-service` and `pm2-project` are the only registered project
// kinds outside it.
export const KIND_RANK: Readonly<Record<string, number>> = Object.freeze({ 'ml-model': 1, 'llm-app': 2, 'fde-deploy': 3, 'govuk-service': 7, 'pm2-project': 9, 'software-service': 10 });
/** Phase id prefix a kind owns. */
export const KIND_PREFIX: Readonly<Record<string, string>> = Object.freeze({ 'ml-model': 'ml.', 'llm-app': 'llm.', 'fde-deploy': 'fde.', 'govuk-service': 'gsm.', 'pm2-project': 'pm2.', 'software-service': 'ss.' });

/** What kind of instrument the validator session writes for a check. */
export const CHECK_SHAPES = Object.freeze([
  'sets_disjoint', 'metric_ge_baseline', 'file_exists', 'metric_ge_threshold', 'rollback_runs', 'schema_valid', 'privacy_checked',
  'canary_passes',
] as const);
export const CHECK_EVIDENCE = Object.freeze(['exit0', 'stdout_contains'] as const);
/** How a procedure's check is evidenced: a goal over the world's observed relations, a closed code predicate over the run history, or a code scan. */
export const EVIDENCE_KINDS = Object.freeze(['datalog', 'history', 'probe'] as const);
export const HISTORY_PREDICATES = Object.freeze(['test_fail_before_change', 'test_pass_after_change'] as const);
export const PROBES = Object.freeze(['secret_scan', 'item_scope'] as const);
/** E2: a `scheme` file's checks are evidenced by the person's answer only (a question is never checked against the world). */
export const SCHEME_EVIDENCE_KINDS = Object.freeze(['answer'] as const);
export const ANSWER_PREDICATES = Object.freeze(['answered', 'all_closed'] as const);

/** Limits 2.3 (kind readiness) and 2.4: the PROJECT scale. makes them per scale (registry.ts `SCALE_LIMITS`). */
export const MIN_PHASES_PER_KIND = 4;
export const MAX_PHASES_PER_KIND = 8;
export const MAX_QUOTE_WORDS = 15;

export interface FactSrc {
  id: string;
  locator: string;
  quote: string;
  /** `stated` (a quote of at most 15 words), `inferred`; adds `practitioner` (a named practice and the date read, no text), `catalogue` (Scarloop's own tool rows) and `person` (a person's own procedure). The quote rule binds `stated` only. */
  basis: 'stated' | 'inferred' | 'practitioner' | 'catalogue' | 'person';
  inferred_from?: string[];
}
export const BASES = Object.freeze(['stated', 'inferred', 'practitioner', 'catalogue', 'person'] as const);
export interface KnowledgeRow { id: string; rel: AnyRelation; args: Array<string | number>; src: FactSrc }
/** A project check names its `evidence` and `shape`; a procedure check names its `evidence_kind` (and the goal, predicate or probe). */
export interface CheckDef {
  behaviour: string;
  evidence?: (typeof CHECK_EVIDENCE)[number];
  shape?: (typeof CHECK_SHAPES)[number];
  evidence_kind?: (typeof EVIDENCE_KINDS)[number] | (typeof SCHEME_EVIDENCE_KINDS)[number];
  /** datalog: the body of a goal clause over the world's observed relations (parsed at admission; the runner evaluates it in a later slice). */
  goal?: string;
  /** history: a closed predicate id. probe: a closed probe id. */
  predicate?: string;
  /** A step probe's arguments (globs and templates may hold {slot} names). */
  args?: string[];
}
/** The words a person is shown: one fixed `says` sentence per step and one `ask_text` per fact key, at most 100 characters, written at WRITE time and validated. */
export interface KindTexts { says: Record<string, string>; ask_text: Record<string, string> }
export interface KindFile {
  kind: string; kindRank: number; covers: string; check_def: Record<string, CheckDef>; facts: KnowledgeRow[];
  /** `procedure` (a shipped procedure) or `person`; absent means `project`. */
  scale?: import('./registry.js').KindScale;
  prefix?: string;
  texts?: KindTexts;
  /** §3: a step-procedure's closed table of regexes, flags 'im', for file_matches and sabotages */
  patterns?: Record<string, string>;
  /** §8.3: guard_sabotage edits: remove the lines matching pattern id remove_pattern from the file matching file_glob */
  sabotages?: Record<string, { file_glob: string; remove_pattern: string }>;
}
export interface BridgeFile { kind: 'bridge'; facts: KnowledgeRow[] }
export interface SourceEntry {
  id: string; short?: string; title: string; url: string; fetched_on: string; file: string; sha256: string;
  /** §3.8: the notice the licence asks for, printed on the card when the source is used (for example the OGL sentence). */
  attribution?: string;
  /** §1: the licence of the source (for example `CC-BY-4.0`, `PostgreSQL`). */
  licence?: string;
  /** §1: a notice file the licence asks to keep with the text, relative to `knowledge/sources-text/`. */
  notice_file?: string;
}
export interface PendingPhase { id: string; kind: string; reason: string }
export interface SourcesFile { sources: SourceEntry[]; pending: PendingPhase[] }

/** The knowledge the engine is given: every shipped kind file and the bridge, always. */
export interface KnowledgeSet {
  kinds: KindFile[];
  bridge: BridgeFile;
  sources: SourcesFile;
}

/**
 * What the model may say about a project, in ONE tool-less turn: `{v:1, project, kinds[], has[], lacks[]}`. Nothing
 * else: not `skip_phase`, `done`, `off`, `denied`, a verdict or a rule. An unknown key is refused, never coerced.
 */
export interface LmFacts { v: 1; project: string; kinds: string[]; has: string[]; lacks: string[] }

/** Who stated a project fact: the model's one word-to-facts turn, or the person. */
export type FactSource = 'model' | 'person';
/** Where each `has`, `lacks` and `kinds` entry came from. */
export interface FactOrigins {
  has: Record<string, FactSource>;
  lacks: Record<string, FactSource>;
  kinds: Record<string, FactSource>;
  /** What the person changed that the AI had stated, in order (printed on the card as "you corrected"). */
  corrections: Array<{ fact: string; was: 'has' | 'lacks' }>;
}

/** The facts of one project as the engine sees them. */
export interface ProjectFacts {
  project: string;
  kinds: string[];
  has: string[];
  lacks: string[];
  /** Said by the person: "skip data collection" (printed on the card as "skipped by you"). */
  skip: string[];
  /** The runner's signed record that a phase's checks passed. */
  done: string[];
  /** `off`. */
  off: string[];
  /** `denied`, from the safety layer. */
  denied: string[];
  /** Where each fact came from. Optional: facts without it behave exactly as before. */
  origins?: FactOrigins;
}

export const emptyFacts = (project: string): ProjectFacts => ({ project, kinds: [], has: [], lacks: [], skip: [], done: [], off: [], denied: [] });

/** One thing the person says after seeing the card. */
export type Answer =
  | { has: string }
  | { lacks: string }
  | { skip_phase: string }
  | { unskip_phase: string }
  | { done: string }
  /** The person confirms the kinds the model chose (no-op on facts without origins). */
  | { confirm_kinds: true };

export class SchemaError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'SchemaError';
  }
}
