// Secret hand-off, the computer's half. The env.set tool itself is runtime/env-set-tool.ts (it runs through the gate).
// This module is how it fetches a value: from the cloud secret store, over this device's own signed channel, for this
// device's owner only. The value goes to the tool and nowhere else: it is never put in an error, a log line or a
// return the model sees.
import { signB64url } from './device-login.mjs';
import { isLocal, NO_SERVER_WORDS } from './local-identity.mjs';

export const RESOLVE_TIMEOUT_MS = 10_000;
// One pattern, the backend's HANDLE in secret-handle.ts and runtime/env-set-tool.ts ENV_HANDLE say the same.
export const HANDLE = /^vault:[a-z0-9][a-z0-9._-]{0,39}\/[a-z0-9][a-z0-9._-]{0,59}$/;

export const secretResolveMessage = (deviceId, workspaceId, timestampMs, handle) =>
  `qvrone.secret-resolve.v1\n${deviceId}\n${workspaceId}\n${timestampMs}\n${handle}`;

/**
 * opts: {signIn: {apiOrigin, workspaceId, deviceId}, privateKey, fetch, now}. Returns resolve(handle) -> {value, fingerprint}.
 * Every request carries a timestamp strictly later than the last one sent (the cloud refuses an older or equal one).
 */
export function createSecretResolver(opts) {
  let lastTimestamp = 0;
  const url = `${opts.signIn.apiOrigin}/api/secret-store-device/devices/${encodeURIComponent(opts.signIn.deviceId)}/resolve`;
  return async function resolve(handle) {
    if (typeof handle !== 'string' || !HANDLE.test(handle)) throw new Error('not a key handle');
    if (isLocal(opts.signIn)) throw new Error('stored keys are kept by a Qvrone server, and ' + NO_SERVER_WORDS);
    const timestamp = Math.max(opts.now(), lastTimestamp + 1);
    lastTimestamp = timestamp;
    const signature = signB64url(opts.privateKey, secretResolveMessage(opts.signIn.deviceId, opts.signIn.workspaceId, timestamp, handle));
    let res;
    try {
      res = await opts.fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
        body: JSON.stringify({ workspaceId: opts.signIn.workspaceId, timestamp, handle, signature }),
      });
    } catch { throw new Error('the cloud could not be reached'); }
    if (res.status === 404) throw new Error('no key is stored under that handle for you');
    if (res.status !== 200) throw new Error('the cloud refused (' + res.status + ')');
    let body;
    try { body = await res.json(); } catch { throw new Error('the cloud answered with something unreadable'); }
    if (typeof body?.value !== 'string' || typeof body?.fingerprint !== 'string') throw new Error('the cloud answered with something unreadable');
    return { value: body.value, fingerprint: body.fingerprint };
  };
}
