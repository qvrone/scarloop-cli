/**
 * ACP model: a call to the person's own agent through ACP that the HARNESS could not complete. It is never the
 * model's answer and never a model failure:
 *
 *   ACP_UNAVAILABLE the ACP client file is missing, the agent could not start or exited, or it is not signed in
 *   ACP_TIMEOUT no answer in time, or the call was stopped (a gateway timeout or a cancel) ACP_TOOL_USED the agent
 *   ran a tool of its own, so the reply may not be its own answer ACP_PROTOCOL the agent broke the protocol (wrong
 *   version, no session, an error answer, no text) ACP_RUN_CAP the CLI's per-run limit on prompts or agent processes
 *   was reached
 *
 * The model router and the gateway pass it through unchanged (no failover to another model, no retry), so it reaches
 * the build, the acceptance draft and test-the-test as the harness error it is. Kept apart from acp.ts (which needs
 * node:fs) so the router can import the class alone.
 */
export type AcpHarnessCode = 'ACP_UNAVAILABLE' | 'ACP_TIMEOUT' | 'ACP_TOOL_USED' | 'ACP_PROTOCOL' | 'ACP_RUN_CAP';

export class AcpHarnessError extends Error {
  /** Read by anything that sorts failures: this one is the harness's, not the model's. */
  readonly harnessError = true;
  constructor(readonly code: AcpHarnessCode, readonly detail: string, options?: { cause?: unknown }) {
    super(`ACP harness error (${code}): ${detail}`.slice(0, 600));
    this.name = 'AcpHarnessError';
    if (options?.cause !== undefined) Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false });
  }
}

export function isAcpHarnessError(error: unknown): error is AcpHarnessError {
  return error instanceof AcpHarnessError;
}
