// Model keys live in the OS keychain. No mode writes a key to a file. Ephemeral mode reads a key from the environment
// and never persists it.

export const SERVICE = 'Scarloop';
// One key per model provider /login offers (providers.mjs PROVIDERS).
export const KEY_NAMES = Object.freeze(['SARVAM_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_COMPAT_API_KEY']);
// Scarloop's Composio PROJECT key, a service key for the owner's own install only (`scarloop key set COMPOSIO_API_KEY`).
// Not a model key: KEY_NAMES (the harness's model-key loop) stays model-only. The local launcher
// (tools/runtime/local-api.mjs) reads it from the keychain into the backend process env; it never goes on a customer
// machine.
export const SERVICE_KEY_NAMES = Object.freeze(['COMPOSIO_API_KEY']);
// The device's Ed25519 private key. The keystore accepts it; `scarloop key …` does not (it checks KEY_NAMES and
// SERVICE_KEY_NAMES).
export const DEVICE_KEY_NAME = 'SCARLOOP_DEVICE_KEY';
const CHECK_NAME = 'SCARLOOP_KEYCHAIN_CHECK';
const STORE_NAMES = Object.freeze([...KEY_NAMES, ...SERVICE_KEY_NAMES, DEVICE_KEY_NAME, CHECK_NAME]);
export const MAX_VALUE_BYTES = 4096;
export const EXEC_TIMEOUT_MS = 5000;

export class KeystoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function assertKeyName(name) {
  if (!KEY_NAMES.includes(name) && !SERVICE_KEY_NAMES.includes(name)) throw new KeystoreError('UNKNOWN_KEY', 'unknown key name');
}

// An OAuth MCP server's tokens (mcp-oauth.mjs), one item per server name (mcp-client.mjs SERVER_NAME). Like the device
// key, the keystore accepts them and `scarloop key ...` does not.
const MCP_OAUTH_NAME = /^MCP_OAUTH_[a-z0-9][a-z0-9-]{0,23}$/;

function assertStoreName(name) {
  if (!STORE_NAMES.includes(name) && !MCP_OAUTH_NAME.test(String(name))) throw new KeystoreError('UNKNOWN_KEY', 'unknown key name');
}

export function assertValue(value) {
  if (typeof value !== 'string' || value === '') throw new KeystoreError('BAD_VALUE', 'empty value');
  if (Buffer.byteLength(value) > MAX_VALUE_BYTES) throw new KeystoreError('BAD_VALUE', 'value too long');
  // Control characters would break the line protocol of `security -i` and hide input.
  if (/[\x00-\x1f\x7f]/.test(value)) throw new KeystoreError('BAD_VALUE', 'value contains control characters');
}

export function chooseBackend({ platform, which }) {
  if (platform === 'darwin' && which('security')) return 'macos-security';
  if (platform === 'linux' && which('secret-tool')) return 'linux-secret-tool';
  return null;
}

// Each backend gets the secret on stdin only, never in argv. `run` is
// exec(file, args, {input, timeoutMs}) -> {code, stdout}.
const BACKENDS = {
  'linux-secret-tool': {
    async store(name, value, run) {
      const r = await run('secret-tool', ['store', '--label=' + SERVICE, 'service', SERVICE, 'account', name], value);
      if (r.code !== 0) throw new KeystoreError('KEYCHAIN_ERROR', 'secret-tool store failed (exit ' + r.code + ')');
    },
    async lookup(name, run) {
      const r = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', name], '');
      if (r.code === 1) return null; // secret-tool exits 1 when the item is absent
      if (r.code !== 0) throw new KeystoreError('KEYCHAIN_ERROR', 'secret-tool lookup failed (exit ' + r.code + ')');
      return r.stdout.replace(/\n$/, '');
    },
    async clear(name, run) {
      const r = await run('secret-tool', ['clear', 'service', SERVICE, 'account', name], '');
      if (r.code !== 0 && r.code !== 1) throw new KeystoreError('KEYCHAIN_ERROR', 'secret-tool clear failed (exit ' + r.code + ')');
    },
  },
  // Verified on macOS 2026-11-11 (Darwin 25): `scarloop key set` stored a key in the login keychain, `key status` read
  // it as present, the stored value matched the source exactly, and the harness used it for real model runs.
  // The value travels on stdin of `security -i`, never in argv.
  'macos-security': {
    async store(name, value, run) {
      const quoted = '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
      const line = 'add-generic-password -U -s ' + SERVICE + ' -a ' + name + ' -w ' + quoted + '\n';
      const r = await run('security', ['-i'], line);
      if (r.code !== 0) throw new KeystoreError('KEYCHAIN_ERROR', 'security store failed (exit ' + r.code + ')');
    },
    async lookup(name, run) {
      const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], '');
      if (r.code === 44) return null; // errSecItemNotFound
      if (r.code !== 0) throw new KeystoreError('KEYCHAIN_ERROR', 'security lookup failed (exit ' + r.code + ')');
      return r.stdout.replace(/\n$/, '');
    },
    async clear(name, run) {
      const r = await run('security', ['delete-generic-password', '-s', SERVICE, '-a', name], '');
      if (r.code !== 0 && r.code !== 44) throw new KeystoreError('KEYCHAIN_ERROR', 'security delete failed (exit ' + r.code + ')');
    },
  },
};

// `allowEphemeral: false` is used by `key set`, which must refuse rather than
// pretend to store a key when no keychain exists.
export function createKeystore({ platform, env = {}, exec, which, allowEphemeral = true }) {
  const backendName = chooseBackend({ platform, which });
  if (backendName) {
    const backend = BACKENDS[backendName];
    const run = (file, args, input) => runWithTimeout(exec, file, args, input);
    return {
      mode: 'keychain',
      backend: backendName,
      async has(name) {
        assertStoreName(name);
        return (await backend.lookup(name, run)) !== null;
      },
      async read(name) {
        assertStoreName(name);
        return backend.lookup(name, run);
      },
      async set(name, value) {
        assertStoreName(name);
        assertValue(value);
        await backend.store(name, value, run);
      },
      async remove(name) {
        assertStoreName(name);
        await backend.clear(name, run);
      },
    };
  }
  const refuse = async () => {
    throw new KeystoreError('NO_KEYCHAIN', 'no keychain on this computer; use ephemeral mode (set the environment variable) or install a keychain');
  };
  if (allowEphemeral) {
    return {
      mode: 'ephemeral',
      backend: 'env',
      async has(name) {
        assertStoreName(name);
        return Boolean(env[name]);
      },
      async read(name) {
        assertStoreName(name);
        return env[name] || null;
      },
      set: refuse,
      remove: refuse,
    };
  }
  return {
    mode: 'none',
    backend: null,
    async has() { return false; },
    async read() { return null; },
    set: refuse,
    remove: refuse,
  };
}

/**
 * The keystore for model keys: the keychain when there is one that works, else the environment. On Linux the keychain program
 * can be installed with nothing behind it (a server, SSH, WSL): every store fails, and `lookup` answers as if the item were
 * absent. So it counts only when it holds this computer's signing key already, or keeps a test item (removed at once).
 */
export async function modelKeystore(deps) {
  const ks = deps.makeKeystore({ allowEphemeral: true });
  if (ks.mode !== 'keychain' || ks.backend !== 'linux-secret-tool') return ks;
  try {
    if (await ks.has(DEVICE_KEY_NAME)) return ks;
    await ks.set(CHECK_NAME, 'ok');
    const kept = await ks.read(CHECK_NAME);
    await ks.remove(CHECK_NAME);
    if (kept === 'ok') return ks;
  } catch { /* it does not work: the same as none */ }
  return deps.makeKeystore({ allowEphemeral: true, noKeychain: true });
}

// exec may hang on a keychain prompt; the CLI must not hang with it.
async function runWithTimeout(exec, file, args, input) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new KeystoreError('KEYCHAIN_TIMEOUT', 'keychain did not answer in time')), EXEC_TIMEOUT_MS);
  });
  try {
    return await Promise.race([exec(file, args, { input, timeoutMs: EXEC_TIMEOUT_MS }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
