// proof guard: the one real proof run goes through the owner's Claude over ACP and must NEVER spend Scarloop's own
// model. This module is imported by that proof script (under /tmp, not shipped) and is tested, red and green, by
// test/front-acp-guard.test.mjs, so each of its five refusals is shown to be able to fail.
//   isAcpModelId(id)                 'acp:claude'-style ids only
//   GuardViolation                   every refusal throws this
//   createGuard({ sessionCap = 80 }) -> { makeProvider, guarded, wrapOpenSession, assertBalanced, recorded, sessions, stopped }
//   assertArmOptions(arm, options)   the door, off and rewording arms: mode 'read', 4 iterations, 60,000 tokens
//   assertKeystoreEmpty(keychain)    the proof's fake keystore holds NO key, so no Scarloop model can be reached

export class GuardViolation extends Error {
  constructor(message) { super(message); this.name = 'GuardViolation'; }
}

export const isAcpModelId = (id) => typeof id === 'string' && /^acp:[a-z][a-z0-9_-]*$/.test(id);

export const ARMS = Object.freeze(['door', 'off', 'rewording']);
export const ARM_OPTIONS = Object.freeze({ mode: 'read', maxIterations: 4, maxSpend: 60_000 });

export function createGuard({ sessionCap = 80 } = {}) {
  const g = { recorded: [], sessions: 0, stopped: false };
  const stop = (why) => { g.stopped = true; throw new GuardViolation(why); };
  /** A provider whose every chat() is recorded FIRST; a name other than 'acp' latches the guard and the proof stops. */
  g.guarded = (provider) => ({
    name: provider.name,
    async chat(request) {
      if (g.stopped) throw new GuardViolation('the guard has stopped the proof');
      g.recorded.push({ name: provider.name, at: g.recorded.length });
      if (provider.name !== 'acp') stop('a call went to provider "' + provider.name + '", not acp: the proof stops here');
      return provider.chat(request);
    },
  });
  g.makeProvider = ({ model }, factory) => {
    if (!isAcpModelId(model)) stop('model "' + model + '" is not an acp id: Scarloop\'s own model is never called');
    return g.guarded(factory());
  };
  /** Counts SESSIONS (one chat can open several), and stops past the cap. */
  g.wrapOpenSession = (open) => async (...args) => {
    if (g.stopped) throw new GuardViolation('the guard has stopped the proof');
    g.sessions += 1;
    if (g.sessions >= sessionCap) stop('the session cap of ' + sessionCap + ' was reached');
    return open(...args);
  };
  /** A chat the wrapper did not see (an unwrapped door call) makes the two counts differ. */
  g.assertBalanced = (providerChatCalls) => {
    if (g.recorded.length !== providerChatCalls) throw new GuardViolation('the provider served ' + providerChatCalls + ' calls but the guard recorded ' + g.recorded.length + ': a call bypassed it');
  };
  return g;
}

export function assertArmOptions(arm, options) {
  if (!ARMS.includes(arm)) throw new GuardViolation('unknown arm: ' + arm);
  if (options?.mode !== ARM_OPTIONS.mode) throw new GuardViolation(arm + ': mode must be "read"');
  if (options?.budget?.maxIterations !== ARM_OPTIONS.maxIterations) throw new GuardViolation(arm + ': maxIterations must be ' + ARM_OPTIONS.maxIterations);
  if (options?.budget?.maxSpend !== ARM_OPTIONS.maxSpend) throw new GuardViolation(arm + ': maxSpend must be ' + ARM_OPTIONS.maxSpend);
}

export function assertKeystoreEmpty(keychain) {
  if (!keychain?.items || keychain.items.size !== 0) throw new GuardViolation('the proof keystore holds a key: it must be empty');
}
