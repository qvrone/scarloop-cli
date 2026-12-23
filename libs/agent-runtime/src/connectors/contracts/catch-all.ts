/**
 * The catch-all tools of the dev and ops connectors (and monday, KW-1), by connector id. A catch-all takes an
 * arbitrary request (an API path, GraphQL, raw SQL or code), read or write, so no contract may name one: a read-back
 * cannot compare an arbitrary request. Excluded, never gated as a destructive write.
 *
 * Each name must appear in its vendor's fixture (catch-all.spec.ts), so the
 * exclusion is tested against a real name, not against nothing.
 *
 * Sentry's `execute_sentry_tool` is named by the owner's checklist item, not
 * by a vendor page; it is listed so the guard runs on it (its fixture entry
 * says so). Datadog's `execute_code` and Grafana's three are from the vendor
 * pages (KW-5, read 2026-10-28).
 */
export const CATCH_ALL_TOOLS: Readonly<Record<string, readonly string[]>> = {
  monday: ['all_monday_api', 'all_api_write', 'all_api_read', 'execute_code'],
  sentry: ['execute_sentry_tool'],
  cloudflare: ['execute'],
  supabase: ['execute_sql', 'apply_migration', 'create_project'],
  datadog: ['execute_code'],
  grafana: ['grafana_api_request', 'query_sql', 'query_influxdb'],
  rootly: ['execute'],
  render: ['query_render_postgres'],
  statsig: ['api_read', 'api_write', 'api_destructive'],
};
