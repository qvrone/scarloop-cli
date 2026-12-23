/**
 * limits (lane P). Server constants only: the sandbox never reads or writes them. Numbers come from
 * evals/lanes/P/21afcfdc1b/BAR.md §5.
 */
export const RLM_LIMITS = Object.freeze({
  maxDepth: 1,
  /**
   * Child RLMs below the root when recursion is on (RLM.rlm): each child is a whole RLM with its own REPL and a share
   * of its parent's remaining allowance. Off unless the host turns recursion on (the scarloop CLI does).
   */
  maxRecursionDepth: 2,
  /** A child is started only when its share is at least this many tokens. */
  minChildTokens: 4_096,
  maxSubcallsPerTree: 32,
  maxConcurrentSubcalls: 4,
  treeTokenAllowance: 200_000,
  /** Shared monetary allowance per tree, integer micros. Proposed; owner review. */
  treeCostAllowanceMicros: 2_000_000,
  /** A lease is renewed before every cell; a takeover is allowed only after it lapses. */
  leaseTtlMs: 60_000,
  /** Random bytes in a sub-call admission capability. */
  capabilityBytes: 32,
  cellTimeoutMs: 30_000,
  cellOutputCharsToModel: 20_000,
  cellOutputBytesRead: 64 * 1024,
  cellCodeBytes: 16 * 1024,
  subcallPromptChars: 4_000,
  subcallContextChars: 20_000,
  cellsPerTree: 20,
  wallClockMsPerTree: 600_000,
  contextBytes: 2 * 1024 * 1024,
  /** Output reservation for one root proposer turn (admission estimate = transcript bytes + this). */
  turnMaxOutputTokens: 2048,
  /** Output reservation for one sub-call (admission estimate = prompt + context bytes + this). */
  subcallMaxOutputTokens: 1024,
  /** Reserve for the caller's system prompt and tool schema, which the transcript estimate cannot see. */
  promptOverheadBytes: 16 * 1024,
  /** Reserve for the fixed sub-call system text. */
  subcallOverheadBytes: 512,
});
