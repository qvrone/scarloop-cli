// Which tools a desktop run's offer drops.
//
// The question: can the driver use shell.run to get around the person's yes, by starting `agent-desktop` itself or by
// talking to the harness socket? shell.run runs only through the Rust sandbox runner (RS5-SANDBOX-ROUTE-1), whose
// macOS profile is `(deny default)` with one mach service and no network on a shell.run request. That reading is not
// the proof. The proof is test/desktop-shell-sandbox.test.mjs (I36c): with the real runner, a program started by
// shell.run runs the real `agent-desktop snapshot` of the Finder and connects to harness.sock, and both must fail.
//
// The list below is the decision recorded from that measurement:
//   - I36c green (both fail inside the sandbox): [] (the desktop run offers the coding list plus the two desktop tools).
//   - I36c red (either succeeds): ['shell.run'] (design fallback: CODING minus shell.run; I20 pins whichever applies).
// The I36c test asserts that this list matches what it measured, so a stale decision goes red either way.
// The harness (U7) reads it when it builds a desktop run's offer.
//
// Recorded: [] (written 2026-11-23 before the measurement ran; the orchestrator's run of I36c on this Mac confirms
// or flips it. A loud SKIP of I36c decides nothing and keeps the ship gate closed.)
export const DESKTOP_OFFER_DROPS = Object.freeze([]);
