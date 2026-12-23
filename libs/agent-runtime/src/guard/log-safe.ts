// What a log line may say about a thrown value (GD-5, attempt 3). A database error's `message` and `detail` carry the
// row that failed (a unique violation names the key), and a provider or config error can echo its input. A `name` or
// `code` field is data too: a value can be written into it, and a value that is shaped like an identifier is not a
// class name. So a name or a code is printed only when it is on a list of names and codes this codebase defines.
// The ratchet in log-safe.spec.ts fails when a new error class's `this.name = '…'` is not added here.
const STANDARD_NAMES = [
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError',
  'AbortError', 'TimeoutError', 'DatabaseError',
];

const PROJECT_NAMES = [
  // Lane P; registered after the integration merge brought the ratchet.
  'LearnedToolContractError', 'LearnedToolIoError', 'LearnedToolRegistryError', 'LearnedToolNotApprovedError',
  'LearnedToolSpecError', 'LoopProgramRuntimeError', 'LoopProgramSchemaError', 'LoopProgramRegistryError', 'RuleGateRefusal',
  // Merge of lane/linear-gaps into ui-redesign-bc (2026-11-16): the goal and plan JSON validators' own error classes.
  'GoalJsonError', 'PlanJsonError',
  'AccessibilityPermissionError', 'ActionRoutingRefusedError', 'ApprovalBindingError', 'ApprovalConflictError',
  'ApprovalRequiredError', 'AuditUnavailableError', 'AutomationPlanError', 'AutonomyCapExceededError',
  'AutonomyLevelTooLowError', 'BubbleContextError', 'BudgetExceededError', 'ConnectionPinError',
  'ConnectorContractError', 'ConnectorDisabledError', 'ConnectorEndpointError', 'ConnectorSchemaError',
  'ContractDraftError', 'CorpusError', 'GovernedPerformRefusedError', 'GuardAmbiguousError', 'GuardBlockedError',
  'GuardBudgetError', 'GuardInputError', 'GuardScopeError', 'GuardVaultFullError', 'IsolatedExecutionError',
  'McpUnauthorizedError', 'MissingWorkspaceContextError', 'MissionLeaseFencedError', 'ModelRouteUnavailableError',
  'ModelUnavailableError', 'OrchestratorContextError', 'OutboundGuardError', 'ParityError', 'PlanCompilationError',
  'PlanningStoreError', 'PlaybookValidationError', 'PriceTableIncompleteError', 'ProviderContinuationError',
  'ProviderError', 'ProviderIdentityMismatchError', 'PublicSurfaceToolsRequiredError', 'RecipeCorruptError',
  'RecipeKeyError', 'RecipeNotFoundError', 'RecipeTooLargeError', 'RecipeTriggerError', 'RepositoryToolError',
  'SandboxRunnerDisabledError', 'SandboxRunnerError', 'ScorerError', 'TerminalToolNotBypassEligibleError', 'ToolExecutionError', 'ToolTimeoutError',
  'ToolValidationError', 'UnknownModelError', 'UnverifiableActionError', 'UsageLimitError', 'WorkspaceBudgetError',
  'WorkspaceContextMismatchError', 'WorldFactError',
  // Error classes the other lanes define (C, H, I, K, P, R, S, T, X, Z), registered on the integration line.
  'AutomationDraftLimitError', 'AutomationRunContextError', 'AutomationTestFencedError', 'BenchmarkIntegrityError',
  'BrowserActionError', 'ComputerUseRefusedError', 'ComputerUseSurfaceError', 'ContextToolError', 'ContextTurnError',
  'CustomConnectorError', 'GovernedCommandError', 'LearnerReapPendingError', 'PatchParseError', 'PrReviewGitHubError',
  'ProbeFailure', 'ProfileError', 'ReplySealError', 'RepositoryError', 'ReviewerOutputError', 'RevokePolicyError',
  'RevokeStepError', 'RlmGatewayBypassError', 'SandboxUnavailableError', 'ToolCapError',
  'AppRefusedAccessError',
  // Error classes the lanes added since AT-0b (B, C, D, E, F, K, P, R, T, W, X, Y, Z), registered on the integration
  // line.
  'AdvisoryUnavailableError', 'ArgRolesError', 'CallError', 'ChangeSetError', 'ChangeVerdictError',
  'CodeModeRunError', 'CodeModeSdkError', 'ConnectorIdentityError', 'DesignReviewError', 'DoneTestVerdictError',
  'ExactlyOnceManualError', 'FindingError', 'GitError', 'GitHubActionsNotConnectedError', 'GitHubActionsReadError',
  'GitHubActionsRefusedError', 'GitLabError', 'GitLabShapeError', 'GitLabTokenMintError', 'LandError',
  'LiveToolsCheckError', 'OpenApiDocumentError', 'OutsideGrantError', 'ProofSandboxError', 'QaActError',
  'QaBenchmarkIntegrityError', 'QaFlowsError', 'QaHarnessError', 'RecipeError', 'RepairExistsError',
  'ResolverOutputError', 'SealedArgsError', 'SecurityReviewerOutputError', 'ShopifyNotConnectedError',
  'ShopifyReadError', 'ShopifyUnauthorizedError', 'SimulatorSeedError', 'TargetMovedError',
  'ToolSwitchChangedError', 'TwinClosedError', 'TwinEscapeError', 'TwinLeakError', 'TwinOpenError',
  'UnjustifiedAlertError', 'UnrunAffectedTestError',
  // And the classes T, Z, Y and W added after lane G was merged onto the line.
  'BoardSealedError', 'ContractMismatchError', 'ContractNotSealedError', 'CrewGrantError', 'CrewScopeError',
  'EvidenceMissingError', 'InvalidDeliberationError',
  'PlanSearchStartError', 'RecipeAgeingError', 'RunnerError',
  'ToolExposureError', 'TwoWritersError',
  'PassWriteScopeError', 'RlmToolError',
  // Error classes lanes B, E, K, L, N, R, T, X and Z added since AT-0c, registered on the integration line.
  'ActorUnnamedError', 'ContextBudgetError', 'ContractFirstSealError',
  'ForecastProvenanceError', 'HarnessPortRefusal', 'PluginManifestError',
  'SurfaceParityError', 'TestTheTestError', 'TrendParseError', 'TwinCommandCapError',
  // Lane N's TS-1 build router (code-rank/build-routing.ts), registered on the integration line.
  'UnroutedModelCallError',
  // The playbook suspension guard (bypass/suspension-guard.ts) on the live gateway.
  'PlaybookSuspendedError',
  'PiiVectorRefused', 'RetrievalLedgerError', // crew/retrieval/pii.ts, ledger.ts.
  // r1 (2026-11-12): the classes wave B and the release line added since, registered for the release candidate.
  'AgentDesktopRefusedError', 'AgentDesktopContractError', 'AgentDesktopCallRejectedError', 'AgentDesktopTransportError',
  'AgentDesktopNotDeliveredError', 'AgentDesktopTransportFailedError', 'AgentDesktopRetryRefusedError',
  'AgentDesktopTargetError', 'AgentDesktopAccessibilityError', 'LoopbackFixtureError', 'DeclaredContractError',
  'McpHttpError', 'ListDeadlineError', 'CrewBackgroundError', 'ChildWorktreeError', 'AutomationTestModeError',
  'ToolCommitFailedError', 'DatalogError',
  // CS lane (coding-agent-scale, merged 2026-11-16): coding-worker/checkpoint-history.ts.
  'CheckpointRestoreError',
  // ACP model (2026-11-15): the harness error for a call through the person's own agent (providers/acp-error.ts).
  'AcpHarnessError',
  // procedure-fit merge (2026-11-17): the procedure seed library's parse and pin refusals (procedure-seed/types.ts).
  'SeedError',
];

/** Error class names this codebase defines or the runtime throws. A name outside this set is never printed. */
export const RECOGNISED_ERROR_NAMES: ReadonlySet<string> = new Set([...STANDARD_NAMES, ...PROJECT_NAMES]);

/** Machine codes: the SQLSTATEs the runtime handles, and the codes its error classes set. */
const SQLSTATE_CODES = [
  '23505', '23503', '23502', '23514', '22P02', '22001', '40001', '40P01', '57014', '42501', '42P01', '53300',
];

const PROJECT_CODES = [
  'AUDIT_UNAVAILABLE', 'AUTOMATION_PLAN_INVALID', 'AUTONOMY_CAP_EXCEEDED', 'AUTONOMY_LEVEL_TOO_LOW', 'BUDGET_EXCEEDED',
  'CONNECTOR_DISABLED', 'GUARD_BLOCKED', 'GUARD_SCOPE_MISSING', 'MISSION_LEASE_FENCED', 'MODEL_ROUTE_UNAVAILABLE',
  'MODEL_UNAVAILABLE', 'ORCHESTRATOR_CONTEXT_MISSING', 'PRICE_TABLE_INCOMPLETE', 'PROVIDER_CONTINUATION_INVALID',
  'PROVIDER_IDENTITY_MISMATCH', 'TERMINAL_NOT_BYPASS_ELIGIBLE', 'UNKNOWN_MODEL',
];

export const RECOGNISED_ERROR_CODES: ReadonlySet<string> = new Set([...SQLSTATE_CODES, ...PROJECT_CODES]);

/**
 * A field of a thrown object, or undefined. A getter or a Proxy trap can throw, and a sink must not fail because a
 * value it logs has a hostile accessor: the error would otherwise escape the logger.
 */
function readField(error: object, key: 'name' | 'code'): unknown {
  try {
    return (error as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * `Name` or `Name CODE` for an error: its class name, and its `code` when the code is registered. Never the message,
 * stack, detail or cause. An unregistered name is `Error`; an unregistered code is omitted. A non-object is named
 * by its type only.
 */
export function logSafeError(error: unknown): string {
  if (error === null || typeof error !== 'object') return typeof error;
  const name = readField(error, 'name');
  const code = readField(error, 'code');
  const safeName = typeof name === 'string' && RECOGNISED_ERROR_NAMES.has(name) ? name : 'Error';
  const safeCode = typeof code === 'string' && RECOGNISED_ERROR_CODES.has(code) ? ` ${code}` : '';
  return `${safeName}${safeCode}`;
}
