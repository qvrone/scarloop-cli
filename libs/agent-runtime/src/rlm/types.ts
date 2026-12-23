/** Checkpoint shape shared by the in-memory and Postgres ledgers. */

/** One sub-call's outcome as the next cell sees it in `/workspace/rlm/results-<n>.json`. */
export type SubcallOutcome = { id: string; status: 'ok'; answer: string } | { id: string; status: 'refused'; code: string };

export interface StartPayload {
  contextSha256: string;
  /** Absolute wall-clock deadline in epoch ms, fixed at the first start and restored on resume. */
  deadlineMs: number;
}

export interface CellPayload {
  cellIndex: number;
  codeSha256: string;
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Every result of this cell in request order, `BAD_REQUEST` lines included. Rebuilds the transcript on resume. */
  results: SubcallOutcome[];
}

export interface SubcallPayload {
  subcallId: string;
  /** null for a sub-call refused before it was admitted as a node (no allowance, depth, the tree's cap). */
  nodeId: string | null;
  /** sha256 of id + prompt + context: a resumed run reuses a paid answer only for the identical request. */
  key: string;
  status: 'ok' | 'refused';
  answer?: string;
  code?: string;
}

export interface Checkpoint {
  seq: number;
  nodeId: string | null;
  kind: 'start' | 'cell' | 'subcall_result' | 'final';
  digest: string;
  payload: StartPayload | CellPayload | SubcallPayload | { answer: string };
}
