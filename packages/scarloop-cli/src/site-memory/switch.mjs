// The `sites` switch, read from SCARLOOP_SITES. Only the exact words 'shadow' and 'on' turn the site memory on; unset,
// empty, a different case or any other word is 'off', so a typo can never start writing a store nobody asked for, and
// the live run path stays exactly as it is until the switch is set on purpose.

/** @param {Record<string, string | undefined>} [env] @returns {'off' | 'shadow' | 'on'} */
export function sitesSwitch(env) {
  const v = env !== null && typeof env === 'object' ? env.SCARLOOP_SITES : undefined;
  return v === 'on' || v === 'shadow' ? v : 'off';
}
