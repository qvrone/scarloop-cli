// 3.1: the host side of a local mini screen, bundled by scripts/build-runtime.mjs into dist/browser-host.mjs and
// loaded only by src/browser-local.mjs. The adapter (whose guarded perform spends a gate receipt before anything
// reaches the runner), the gate that mints receipts, and the reply seal come from this ONE bundle: a receipt is
// spendable only in the module instance that minted it.
export { BrowserDomAdapter, BrowserActionError, isAllowedNavigation, originOf, samePageIdentity }
  from '../../../libs/agent-runtime/src/computer-use/browser/dom-adapter.js';
export { evaluateGate, GateReceiptError, resolveActionTarget } from '../../../libs/agent-runtime/src/computer-use/gate.js';
export { buildSnapshot } from '../../../libs/agent-runtime/src/computer-use/snapshot.js';
export { keyLine, newReplyKey, openLine } from '../../../libs/agent-runtime/src/computer-use/browser/reply-seal.js';
// r3 (3.5, 3.6): the hand-off rules the sign-up loop reuses, not rebuilt: which screens are the person's, which
// presses cannot be undone, the signed-in marker and the watch timings.
export { checkPersonOnly, detectHandoff, nameReversibility }
  from '../../../libs/agent-runtime/src/computer-use/browser/contract.js';
export { detectHandoffScreen, hasSignedInMarker, HANDOFF_LIMITS }
  from '../../../libs/agent-runtime/src/computer-use/browser/handoff.js';
// The redactor's credential check, so the browse host judges the landed address with the SAME rule the runner used on
// a link's address (`nameRedactionReason`), never a copy of it.
export { nameRedactionReason } from '../../../libs/agent-runtime/src/computer-use/redact.js';
