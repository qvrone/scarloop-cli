// The plan this computer's workspace is on, for `scarloop plan`, `scarloop status` and GET /v1/plan on the harness socket.
//
// The harness asks the cloud for the plan at boot and every 10 minutes, signed with the device key it already holds for
// heartbeats (device-login.mjs), over its own message prefix:
//   qvrone.device-plan.v1\n{deviceId}\n{workspaceId}\n{timestamp}
// The answer is what the cloud's GET /billing/status computes (same function, backend billing-status.ts), cut down to
// plan name, state, renewal, limits and budget. It is kept in memory and in <SCARLOOP_HOME>/plan.json (mode 0600). Only
// those fields are ever written: no key, token or signature, and nothing from the cloud outside the whitelist.
//
// No work is gated by the plan here. If the cloud does not answer, the saved plan is shown with its age, and says so.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signB64url } from './device-login.mjs';
import { isLocal, NO_SERVER_WORDS } from './local-identity.mjs';

export const PLAN_REFRESH_MS = 10 * 60_000;
export const PLAN_TIMEOUT_MS = 10_000;
export const planFile = (home) => join(home, 'plan.json');
export const devicePlanMessage = (deviceId, workspaceId, timestampMs) => `qvrone.device-plan.v1\n${deviceId}\n${workspaceId}\n${timestampMs}`;

export const ACP_PLAN_NOTE = 'Outside agents (Claude Code, Codex, Gemini CLI and the rest) use your own subscription with them; Scarloop does not charge for it.';

const text = (v, max = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, max) : null);
const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** Whitelist: anything the cloud sends beyond these fields is dropped, so a cache file can never hold a secret. */
export function cleanPlan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const planName = text(raw.planName);
  if (!planName) return null;
  const renews = typeof raw.renewsAt === 'string' && !Number.isNaN(Date.parse(raw.renewsAt)) ? new Date(raw.renewsAt).toISOString() : null;
  const b = raw.budget && typeof raw.budget === 'object' ? raw.budget : null;
  return {
    planId: text(raw.planId),
    planName,
    status: text(raw.status, 40) ?? 'unknown',
    renewsAt: renews,
    limits: { messages: count(raw.limits?.messages) },
    budget: b ? { unit: text(b.unit, 20) ?? 'messages', spent: count(b.spent) ?? 0, limit: count(b.limit) } : null,
  };
}

export function readPlanCache(home) {
  try {
    const f = JSON.parse(readFileSync(planFile(home), 'utf8'));
    const plan = f?.v === 1 && Number.isFinite(f.fetchedAt) ? cleanPlan(f.plan) : null;
    return plan ? { plan, fetchedAt: f.fetchedAt } : null;
  } catch { return null; }
}

function writePlanCache(home, record) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = planFile(home);
  const tmp = path + '.tmp-' + process.pid;
  writeFileSync(tmp, JSON.stringify({ v: 1, fetchedAt: record.fetchedAt, plan: record.plan }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/**
 * One feed per harness. start() loads the saved plan, asks the cloud once, then every PLAN_REFRESH_MS (deps.setInterval).
 * handle(req, res, send) answers GET /v1/plan and returns true when it did.
 */
export function createPlanFeed({ signIn, privateKey, deps }) {
  let record = readPlanCache(deps.scarloopHome);
  let lastError = null;
  let timer = null;
  let stopped = false;

  async function refresh() {
    if (stopped) return false;
    const timestamp = deps.now();
    try {
      const signature = signB64url(privateKey, devicePlanMessage(signIn.deviceId, signIn.workspaceId, timestamp));
      const res = await deps.fetch(`${signIn.apiOrigin}/api/computers/devices/${signIn.deviceId}/plan`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ workspaceId: signIn.workspaceId, timestamp, signature }), signal: AbortSignal.timeout(PLAN_TIMEOUT_MS),
      });
      if (res.status !== 200) { lastError = res.status === 401 ? 'the cloud did not accept this computer' : 'the cloud answered ' + res.status; return false; }
      const plan = cleanPlan(await res.json().catch(() => null));
      if (!plan) { lastError = 'the cloud sent a plan this version cannot read'; return false; }
      record = { plan, fetchedAt: timestamp };
      lastError = null;
      try { writePlanCache(deps.scarloopHome, record); } catch { /* kept in memory; the next refresh writes again */ }
      return true;
    } catch {
      lastError = 'the Qvrone cloud did not answer';
      return false;
    }
  }

  const view = () => (isLocal(signIn) ? { plan: null, fetchedAt: null, offline: false, local: true } : { plan: record?.plan ?? null, fetchedAt: record?.fetchedAt ?? null, offline: lastError !== null, ...(lastError ? { reason: lastError } : {}) });

  return {
    refresh,
    view,
    start() { void refresh(); timer = deps.setInterval(() => { refresh().catch(() => undefined); }, PLAN_REFRESH_MS); return this; },
    stop() { stopped = true; if (timer) deps.clearInterval(timer); },
    handle(req, res, send) {
      if (req.method !== 'GET' || req.url !== '/v1/plan') return false;
      send(res, 200, view());
      return true;
    },
  };
}

const two = (n) => String(n).padStart(2, '0');
const clock = (ms) => { const d = new Date(ms); return two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + ' UTC'; };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (iso) => { const d = new Date(iso); return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear(); };
function age(ms) {
  if (ms < 90_000) return 'less than 2 minutes';
  if (ms < 3_600_000) return Math.round(ms / 60_000) + ' minutes';
  if (ms < 86_400_000) return Math.round(ms / 3_600_000) + ' hours';
  return Math.round(ms / 86_400_000) + ' days';
}

/** The plan in plain words. `v` is a feed view; `now` is the clock in ms. */
export function planLines(v, now) {
  if (v?.local) return ['No plan: ' + NO_SERVER_WORDS + '.', 'You use your own model and pay its maker, not Scarloop.', ACP_PLAN_NOTE];
  if (!v?.plan) {
    return ['No plan is known yet on this computer.' + (v?.reason ? ' (' + v.reason + ')' : ''), 'Once signed in and online, run scarloop plan again.', ACP_PLAN_NOTE];
  }
  const p = v.plan;
  const lines = ['Plan: ' + p.planName + ' (' + p.status + ')'];
  lines.push('Renews: ' + (p.renewsAt ? day(p.renewsAt) : 'no renewal date on this plan'));
  if (p.budget) {
    if (p.budget.limit === null) lines.push('Budget: ' + p.budget.spent + ' ' + p.budget.unit + ' used, no limit on this plan');
    else lines.push('Budget: ' + p.budget.spent + ' of ' + p.budget.limit + ' ' + p.budget.unit + ' used, ' + Math.max(0, p.budget.limit - p.budget.spent) + ' left');
  } else lines.push('Budget: not known');
  lines.push('As of ' + clock(v.fetchedAt));
  if (v.offline) lines.push('Offline: ' + (v.reason ?? 'the cloud did not answer') + '. This is the saved plan, ' + age(now - v.fetchedAt) + ' old.');
  lines.push(ACP_PLAN_NOTE);
  return lines;
}

/** One line for `scarloop status`. */
export function planStatusLine(v, now) {
  if (v?.local) return '  plan: none needed (no Qvrone server)';
  if (!v?.plan) return '  plan: not known yet (scarloop plan)';
  const p = v.plan;
  return '  plan: ' + p.planName + ', ' + p.status + (p.renewsAt ? ', renews ' + day(p.renewsAt) : '')
    + (v.offline ? ' (saved ' + age(now - v.fetchedAt) + ' ago; the cloud did not answer)' : ', as of ' + clock(v.fetchedAt));
}

/** The view for the CLI: the running harness's, else the saved file with offline = true. */
export async function readPlanView({ home, socket, request, now }) {
  const r = await request(socket, 'GET', '/v1/plan', undefined, 5000);
  if (r.status === 200 && r.body && typeof r.body === 'object') {
    const plan = cleanPlan(r.body.plan);
    return { plan, fetchedAt: Number.isFinite(r.body.fetchedAt) ? r.body.fetchedAt : null, offline: Boolean(r.body.offline), ...(r.body.reason ? { reason: text(r.body.reason, 120) } : {}), ...(r.body.local === true ? { local: true } : {}) };
  }
  const saved = existsSync(planFile(home)) ? readPlanCache(home) : null;
  return { plan: saved?.plan ?? null, fetchedAt: saved?.fetchedAt ?? null, offline: true, reason: 'the harness is not running' };
}

export async function planCommand(deps, { harnessRequest, socket }) {
  const v = await readPlanView({ home: deps.scarloopHome, socket, request: harnessRequest, now: deps.now() });
  return { code: 0, stdout: planLines(v, deps.now()).join('\n') + '\n', stderr: '' };
}

export async function planStatusLines(deps, { harnessRequest, socket }) {
  const v = await readPlanView({ home: deps.scarloopHome, socket, request: harnessRequest, now: deps.now() });
  return [planStatusLine(v, deps.now())];
}
