// Talks to a running harness over its unix socket. Returns {status, body}; status 0 = no harness answered.
import { request } from 'node:http';

// `extraHeaders`: e.g. the watch window's secret header; never logged here.
export function harnessRequest(socketPath, method, path, body, timeoutMs = 15_000, extraHeaders = undefined) {
  return new Promise((resolve) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    // agent: false — a kept-alive socket would outlive a stopped harness and fail with EPIPE.
    const req = request({ socketPath, path, method, agent: false, timeout: timeoutMs, headers: { ...(extraHeaders ?? {}), 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = {}; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.once('error', () => resolve({ status: 0, body: {} }));
    req.once('timeout', () => { req.destroy(); resolve({ status: 0, body: {} }); });
    req.end(payload);
  });
}

// A live run: posts {..., stream: true} and calls onEvent for each `step`, `text` and `run` line as it arrives.
// Resolves with the final {status, body} (the `result` line), or status 0 when no harness answered or the stream ended
// without a result. allEvents: the ACP server shows or names every event; other callers keep the allowlist. signal:
// its abort closes the request (status 0 unless the result already came); already aborted: nothing is sent.
export function harnessStream(socketPath, path, body, onEvent, timeoutMs = 300_000, { allEvents = false, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ status: 0, body: {} });
    const payload = JSON.stringify({ ...body, stream: true });
    let final = null;
    let buf = '';
    const req = request({ socketPath, path, method: 'POST', agent: false, timeout: timeoutMs, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { let parsed = {}; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = {}; } resolve({ status: res.statusCode, body: parsed }); });
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let o;
          try { o = JSON.parse(line); } catch { continue; }
          if (o === null || typeof o !== 'object') continue; // S2a-5: a null, number or string line is not an event
          // (design 3.10.1 (j) change 5: `started` is passed on)
          if (allEvents && o.type !== 'result') { try { onEvent(o); } catch { /* a view fault never stops the run */ } }
          else if (o.type === 'started' || o.type === 'step' || o.type === 'text' || o.type === 'run' || o.type === 'ask' || o.type === 'attached' || o.type === 'gap' || o.type === 'autonomous' || o.type === 'acp' || o.type === 'front' || o.type === 'stage' || o.type === 'warning' || o.type === 'tick' || o.type === 'reason'
            // The rules in plain words reach the person
            || o.type === 'solver') { try { onEvent(o); } catch { /* a view fault never stops the run */ } }
          else if (o.type === 'result') final = { status: o.status, body: o.body };
        }
      });
      res.on('end', () => resolve(final ?? { status: 0, body: {} }));
      // A harness that dies mid-stream (kill -9) neither ends the response nor errors the request: the response is
      // aborted. Without these two the caller waited for a result that could never come.
      res.on('error', () => resolve(final ?? { status: 0, body: {} }));
      res.on('close', () => resolve(final ?? { status: 0, body: {} }));
    });
    req.once('error', () => resolve(final ?? { status: 0, body: {} }));
    req.once('timeout', () => { req.destroy(); resolve(final ?? { status: 0, body: {} }); });
    // S2a-m2: an abort destroys the request; the error/close handlers above resolve it.
    if (signal) signal.addEventListener('abort', () => req.destroy(), { once: true });
    req.end(payload);
  });
}

// P1 `scarloop attach`: reconnects to a session's live run. Resolves {attached, status, body}: `attached` is the harness's
// first line ({state: running | idle | unknown}, or null when no harness answered); status/body are the run's result
// when it was running and ended while attached (status 0 when the stream ended without one).
export async function harnessAttach(socketPath, sessionId, onEvent, timeoutMs = 300_000) {
  let attached = null;
  const r = await harnessStream(socketPath, '/v1/sessions/attach', { sessionId }, (e) => {
    if (e.type === 'attached') { attached = e; return; }
    onEvent(e);
  }, timeoutMs);
  return { attached, ...r };
}
