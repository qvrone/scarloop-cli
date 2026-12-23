// The harness's own record of the interactive sessions it is serving. A live run that belongs to a session is owned by
// the harness, not by the terminal that started it: closing the terminal leaves the run going (every step still goes
// through the gate, is read back and lands in the signed audit), and `scarloop attach` picks it up again: the events so
// far, then the live ones. Runs without a session keep the old rule (a client that leaves cancels its run). In memory
// only, per harness lifetime; the saved turns are in sessions/<id>.jsonl.

/** Events kept per live run for a later attach (the first `run` line is always kept; past the cap the oldest go). */
export const MAX_BACKLOG_EVENTS = 2000;
/** Sessions remembered by a harness (idle ones past this are forgotten, oldest first; running ones never). */
export const MAX_HUB_SESSIONS = 50;
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class SessionBusy extends Error {}

/** `isAskOpen(id)`: whether an `ask` line can still be answered (the harness's pending questions). */
export function createSessionHub({ now, isAskOpen = () => false }) {
  const sessions = new Map(); // id -> { id, project, startedAt, lastActiveAt, live }

  const trim = () => {
    if (sessions.size <= MAX_HUB_SESSIONS) return;
    const idle = [...sessions.values()].filter((x) => !x.live).sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    for (const x of idle.slice(0, sessions.size - MAX_HUB_SESSIONS)) sessions.delete(x.id);
  };
  const view = (x) => ({
    id: x.id, project: x.project, state: x.live ? 'running' : 'idle', startedAt: x.startedAt, lastActiveAt: x.lastActiveAt,
    ...(x.live ? { task: x.live.task, runStartedAt: x.live.startedAt, steps: x.live.steps, attached: x.live.listeners.size } : {}),
  });

  return {
    /** Starts a session's live run. Throws SessionBusy when the session already has one. */
    begin(id, { project = null, task = '', cancelToken }) {
      const at = now();
      let x = sessions.get(id);
      if (x?.live) throw new SessionBusy('this session already has a task running');
      if (!x) { x = { id, project, startedAt: at, lastActiveAt: at, live: null }; sessions.set(id, x); }
      x.project = project ?? x.project;
      x.lastActiveAt = at;
      x.live = { task: String(task).slice(0, 200), startedAt: at, cancelToken, events: [], dropped: 0, steps: 0, listeners: new Set() };
      trim();
      return x.live;
    },
    /** One event of a session's live run: kept for a later attach and sent to everyone attached. */
    emit(id, event) {
      const live = sessions.get(id)?.live;
      if (!live) return;
      if (event?.type === 'step' && event.state !== 'PENDING') live.steps += 1;
      live.events.push(event);
      if (live.events.length > MAX_BACKLOG_EVENTS) { live.events.splice(1, 1); live.dropped += 1; }
      for (const l of [...live.listeners]) { try { l.send(event); } catch { live.listeners.delete(l); } }
    },
    /** The run ended (its `result` was emitted): everyone attached is ended; the session is idle. */
    end(id) {
      const x = sessions.get(id);
      if (!x?.live) return;
      const listeners = [...x.live.listeners];
      x.live = null;
      x.lastActiveAt = now();
      for (const l of listeners) { try { l.end(); } catch { /* the client left */ } }
      trim();
    },
    /**
     * Attach a listener ({send(event), end()}). A running session replays its backlog (questions already answered or
     * timed out are left out: they can no longer be answered) and keeps the listener until the run ends; returns a
     * detach function. An idle or unknown session returns null.
     */
    attach(id, listener) {
      const live = sessions.get(id)?.live;
      if (!live) return null;
      const backlog = live.events.filter((e) => e?.type !== 'ask' || isAskOpen(e.id));
      if (live.dropped) backlog.splice(1, 0, { type: 'gap', dropped: live.dropped });
      for (const e of backlog) listener.send(e);
      live.listeners.add(listener);
      return () => live.listeners.delete(listener);
    },
    running: (id) => Boolean(sessions.get(id)?.live),
    get: (id) => (sessions.has(id) ? view(sessions.get(id)) : null),
    /** Newest activity first. */
    list: () => [...sessions.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt).map(view),
  };
}
