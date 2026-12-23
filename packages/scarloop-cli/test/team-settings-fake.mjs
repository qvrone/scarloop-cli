// What a harness answers for GET /v1/team-settings when the person has saved nothing and the fetch just worked (fresh,
// no layers). The team tests that fake the harness answer with this so their teams run as they did before the settings
// existed.
export const FRESH_SETTINGS = Object.freeze({ status: 200, body: Object.freeze({ fresh: true, source: 'server', savedAt: '2026-11-26T10:00:00.000Z', workspace: null, personal: null }) });
