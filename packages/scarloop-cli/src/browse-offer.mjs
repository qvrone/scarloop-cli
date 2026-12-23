// (D10 (a), I16): which runs are offered the three browse tools.
//
// Offered only when ALL hold: the switch is on; this Mac can start the browser; the run is a person's own attended
// terminal run (its way in is the interactive stream route: the REPL or the SDK-less terminal client); nobody is away
// (a schedule, a heartbeat, an autonomous turn is `unattended`); it is not a replay or a practice solve; it is not a
// driven desktop run; and the gateway registered the tools. Read mode keeps them (they read and navigate only). A
// helper's own tool list never names them. Not here (named slices): the Code page (W1c-2, acpBrowseOffer below). (D10
// (a), D14): an UNATTENDED terminal run (a schedule, a heartbeat, an autonomous turn: no door of its own, or the
// terminal's) is offered them too, as `offered_unattended`; it has no person text and every load is checked against
// the site's robots.txt (browse-unattended.mjs). Assigned jobs: jobBrowseOffer below.
export const BROWSE_TOOLS = Object.freeze(['browse.read', 'browse.navigate', 'browse.follow']);

/** @returns {{names: string[], why: string}} `why` is a code word, for the probe and the tests. */
export function browseOffer({ switchState, supported, entry, unattended, replayOrPractice = false, driven = false, registered = [] } = {}) {
  const none = (why) => ({ names: [], why });
  if (switchState !== 'on') return none('off');
  if (replayOrPractice === true) return none('replay');
  if (driven === true) return none('driven');
  const alone = unattended === true;
  if (alone ? !(entry === undefined || entry === null || entry === 'interactive') : entry !== 'interactive') return none('door');
  if (supported !== true) return none('unsupported');
  const have = new Set(registered);
  const names = BROWSE_TOOLS.filter((n) => have.has(n));
  return names.length === BROWSE_TOOLS.length ? { names, why: alone ? 'offered_unattended' : 'offered' } : none('not_registered');
}

/**
 * (D10 (c)): whether an ASSIGNED job gets the three browse tools on its Scarloop MCP server. Only an assigned job (a
 * steps job is the person's own plan run and is not named by the design); the switch on and a browser on this Mac. A
 * job is unattended and has no person text (D4 (3)): no issue text grounds anything until row C1 ships.
 * @returns {{offered: boolean, why: string}}
 */
export function jobBrowseOffer({ switchState, supported, mode } = {}) {
  if (switchState !== 'on') return { offered: false, why: 'off' };
  if (mode !== 'assigned') return { offered: false, why: 'not_assigned' };
  if (supported !== true) return { offered: false, why: 'unsupported' };
  return { offered: true, why: 'offered' };
}

/**
 * (D10 (b), I16): whether a Code page run (an ACP run of POST /v1/acp-runs) is opened with Scarloop's MCP server in
 * SCARLOOP_RUN_TOOLS=browse. Offered when the switch is on and this Mac can start the browser, to every plain run in
 * any mode (read mode keeps them: they read and navigate only). A builder run keeps scarloop_run alone; a review run
 * looks at nothing. A run is grounded only by its dock `task` (D4 (2)).
 * @returns {{offered: boolean, why: string}}
 */
export function acpBrowseOffer({ switchState, supported, builder = false, review = false } = {}) {
  if (switchState !== 'on') return { offered: false, why: 'off' };
  if (builder === true) return { offered: false, why: 'builder' };
  if (review === true) return { offered: false, why: 'review' };
  if (supported !== true) return { offered: false, why: 'unsupported' };
  return { offered: true, why: 'offered' };
}
