// The bundle entry of `scarloop steps` (dist/steps.mjs): the symbolic reasoner (libs/agent-runtime/src/project-reasoner) and nothing else.
// No provider, no gateway, no network: the model turn lives in src/steps-writer.mjs, on the person's own Claude, outside this bundle.
export * from '../../../libs/agent-runtime/src/project-reasoner/steps.js';
// routeTask (words to the procedure that knows how; the folder is read by the CLI's route-folder.mjs).
export * from '../../../libs/agent-runtime/src/project-reasoner/route-task.js';
export { FileSink } from '../../../libs/agent-runtime/src/project-reasoner/trace.js';
export { ProcFileSink } from '../../../libs/agent-runtime/src/project-reasoner/proc-trace.js';
export { detect, maskText } from '../../../libs/agent-runtime/src/guard/detect.js';
export * from '../../../libs/agent-runtime/src/project-reasoner/step-runner.js';
export { deriveProcedure, emptyProcFacts } from '../../../libs/agent-runtime/src/project-reasoner/derive.js';
export { loadShippedProcedures } from '../../../libs/agent-runtime/src/project-reasoner/procedures.js';
// The shipped step procedures (how a project step is done); procedureSlots, fillTemplate, personYesOf and
// isStepProcedure come with step-runner.js above.
export { loadShippedStepProcedures, stepProcedureFor } from '../../../libs/agent-runtime/src/project-reasoner/step-procedures.js';
// slice 2: drafting a procedure from the person's own words. Library side only: every model is an injected ModelPort
// that the CLI builds (src/formalizer-ports.mjs); these modules import no provider, gateway or network
// (formalizer/scan.spec.ts refuses one).
export { splitSpans } from '../../../libs/agent-runtime/src/formalizer/spans.js';
// The verifier's own family table, so the CLI can refuse a same-family pair before any model call (never a copy of it).
export { differentFamilies, familyOf } from '../../../libs/agent-runtime/src/formalizer/family.js';
export { jsonFromText } from '../../../libs/agent-runtime/src/formalizer/prompts.js';
export {
  ATTEMPTS_CAP, DraftStop, FOLDER_CATALOGUE, PortFailure, REPAIR_CAP, RULE_TEXT, TYPER_CAP, draftProcedure, plainReason, typerFromPort,
} from '../../../libs/agent-runtime/src/formalizer/draft.js';
export type {
  AttemptLedger, DraftArgs, DraftEnv, DraftHint, DraftPorts, DraftResult, DraftStats, ModelPort, ModelRequest, PlainReason,
} from '../../../libs/agent-runtime/src/formalizer/draft.js';
export { checkCode, confirmCodeOf, renderConfirmScreen } from '../../../libs/agent-runtime/src/formalizer/confirm.js';
export type { ConfirmScreen, PendingDraft } from '../../../libs/agent-runtime/src/formalizer/confirm.js';
export {
  TRIAL_TEXT, TrialKeyError, confirmTrial, listTrial, loadTrialKinds, readPending, removeTrial, withTrialKinds, writePending,
} from '../../../libs/agent-runtime/src/formalizer/trial.js';
export type { ConfirmResult, TrialLoaded, TrialRefused } from '../../../libs/agent-runtime/src/formalizer/trial.js';
