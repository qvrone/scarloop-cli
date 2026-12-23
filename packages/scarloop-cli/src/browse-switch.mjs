// SCARLOOP_BROWSE, the one switch for the model's browse tools. Exactly `on` is on; anything else, and unset, is off, so
// a typo or an old value never turns a browser on. Off: the three tools are not registered, offered or classed
// anywhere, and web.read is exactly as before (D18 applies only while browse is offered in the run).
export const BROWSE_FLAG = 'SCARLOOP_BROWSE';

/** 'on' or 'off'. A test seam (deps.browse.switch) beats the environment. */
export function browseSwitch(env = {}, deps = {}) {
  const seam = deps?.browse?.switch;
  if (seam === 'on' || seam === 'off') return seam;
  return env?.[BROWSE_FLAG] === 'on' ? 'on' : 'off';
}
