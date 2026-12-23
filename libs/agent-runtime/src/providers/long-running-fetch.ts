import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

/**
 * A `fetch` for calls where the server legitimately sends nothing for minutes.
 *
 * Node's built-in fetch (undici) gives up on a response that has not started
 * after 300 s (UND_ERR_HEADERS_TIMEOUT). A non-streaming reasoning model on a
 * large prompt can think longer than that before its first byte, and the call
 * was reported as "Sarvam API timeout" although nothing was wrong. This
 * transport has no idle limit of its own: the caller's AbortSignal (an
 * explicit, configured deadline) is the only thing that ends the wait.
 *
 * Only what the Sarvam client uses is supported: POST/GET with a string body.
 */
const CONNECT_TIMEOUT_MS = 30_000;

export const longRunningFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) return reject(signal.reason);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const body = typeof init?.body === 'string' ? init.body : undefined;
    if (init?.body != null && body === undefined) return reject(new TypeError('longRunningFetch supports string bodies only'));
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));

    const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
    const req = send(url, { method: init?.method ?? 'GET', headers }, (res) => {
      signal?.removeEventListener('abort', onAbort);
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(key, v));
        else if (value !== undefined) responseHeaders.set(key, value);
      }
      const status = res.statusCode ?? 502;
      const noBody = status === 204 || status === 205 || status === 304;
      resolve(new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
        status, statusText: res.statusMessage ?? '', headers: responseHeaders,
      }));
    });
    const onAbort = () => req.destroy();
    const settleAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    // Only the connection phase is bounded; once connected the wait is the caller's to end.
    req.setTimeout(CONNECT_TIMEOUT_MS, () => req.destroy(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })));
    req.on('socket', (socket) => {
      const clear = () => req.setTimeout(0);
      if (socket.connecting) socket.once('connect', clear); else clear();
    });
    req.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return settleAbort();
      reject(Object.assign(new TypeError('fetch failed'), { cause: error }));
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
