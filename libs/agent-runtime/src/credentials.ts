export interface CredentialResolutionContext {
  workspaceId: string;
  toolName: string;
  vendor: string;
  args: Record<string, unknown>;
  /** The run this call belongs to (AN-8). Set by the gateway from the run context. */
  runId?: string;
  /** The person the run acts for (AN-8 on-behalf-of). */
  userId?: string;
}

export interface CredentialResolver {
  resolve(context: CredentialResolutionContext): Promise<string | undefined>;
}

export class InMemoryCredentialResolver implements CredentialResolver {
  private readonly credentials = new Map<string, string>();

  constructor(entries?: Array<[string, string]>) {
    if (entries) {
      for (const [key, value] of entries) {
        this.credentials.set(key, value);
      }
    }
  }

  async resolve(context: CredentialResolutionContext): Promise<string | undefined> {
    const directKey = `${context.vendor}:${context.toolName}`;
    if (this.credentials.has(directKey)) {
      return this.credentials.get(directKey);
    }
    return this.credentials.get(context.toolName) ?? this.credentials.get(context.vendor);
  }
}
