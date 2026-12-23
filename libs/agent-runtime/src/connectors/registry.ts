/**
 * Connector registry.
 *
 * One typed entry per connector, in code and versioned with it. Every fact in an entry was checked against the
 * vendor's own documentation on the date in `verified`; anything not confirmed there is left out and the entry stays
 * `listed`.
 */

import type { ConnectorEventSource } from './event-source.js';
import { COMPOSIO_CONNECTORS } from './composio/registry-entries.js';

export type ConnectorCategory =
  | 'productivity'
  | 'communication'
  | 'sales'
  | 'support'
  | 'finance'
  | 'commerce'
  | 'marketing'
  | 'data'
  | 'engineering'
  | 'design'
  | 'people';

/** How the harness reaches the app. The router prefers mcp, then native, then computer use. */
export type ConnectorRoute = 'mcp' | 'native' | 'computer_use';

export type ConnectorEndpoint =
  /** One URL for every customer. */
  | { kind: 'fixed'; url: string }
  /** A URL with owner-supplied parts, e.g. a Freshdesk subdomain. Each part must match its pattern. */
  | { kind: 'template'; template: string; params: Readonly<Record<string, { label: string; pattern: RegExp }>> }
  /** The owner pastes the URL the vendor generated; its host must end with one of the suffixes. */
  | { kind: 'owner_url'; hostSuffixes: readonly string[]; secretInUrl: boolean }
  /**
   * A Composio connection. The MCP URL and headers come from its Composio session at call time, never from the
   * registry.
   */
  | { kind: 'composio_session' };

export type ConnectorAuth =
  /** OAuth found through the MCP authorization spec (protected resource metadata, CIMD or DCR). */
  | { kind: 'mcp_oauth' }
  /** OAuth with a client Scarloop registered with the vendor; client id and secret come from env. */
  | {
      kind: 'oauth_preregistered';
      clientEnvPrefix: string;
      authorizeUrl?: string;
      tokenUrl?: string;
      scopes: readonly string[];
      /** The vendor derives scopes itself (HubSpot); an empty scope list is then correct, not a gap. */
      scopesInferred?: boolean;
      /** Issuer to compare with an `iss` on the authorization response (RFC 9207), when endpoints are fixed. */
      issuer?: string;
      /** RFC 7009 revocation endpoint, when endpoints are fixed. */
      revokeUrl?: string;
      /** Extra authorize parameters the vendor requires (Google: offline access for a refresh token). */
      extraAuthorizeParams?: Readonly<Record<string, string>>;
    }
  /**
   * An API key sent in a header: as-is, as a bearer token, or after a fixed
   * prefix the vendor documents (PagerDuty: `Token token=<key>`).
   */
  | { kind: 'api_key'; header: string; scheme: 'raw' | 'bearer'; prefix?: string }
  /** HTTP Basic with base64(keyId:keySecret) (Razorpay's merchant token). */
  | { kind: 'basic_key_secret' }
  /** The secret is part of the URL itself (Zoho MCP). The URL is then a credential. */
  | { kind: 'url_secret' }
  /**
   * Scarloop's Composio project key, backend only, held by the session; never stored per connection.
   */
  | { kind: 'composio' }
  | { kind: 'none' };

export type ConnectorStatus = 'certified' | 'beta' | 'listed';

export interface ConnectorEntry {
  id: string;
  name: string;
  category: ConnectorCategory;
  route: ConnectorRoute;
  endpoint?: ConnectorEndpoint;
  auth: ConnectorAuth;
  /** How the app tells us something happened. MCP servers answer calls; events come from our own receivers. */
  events: 'webhook' | 'poll' | 'none';
  /**
   * How the vendor signs a webhook delivery and where its event id and name are, so the one generic door
   * (`verifyDeclaredEvent`) can start an automation from this app's events. Absent: this app's events have no
   * declared door yet. Every fact is from the vendor's own webhook documentation (see `docs`/`eventDocs`).
   */
  eventSource?: ConnectorEventSource;
  /** The vendor page `eventSource` was checked against. */
  eventDocs?: string;
  status: ConnectorStatus;
  timeoutMs: number;
  /** Tools the vendor's hosted server does not offer, per its docs. */
  disabledTools?: readonly string[];
  /**
   * Tools Scarloop reviewed as reads for an app with no contract yet. Only these run without asking; the vendor's own
   * `readOnlyHint` never makes a tool a read (read-pin.ts). None today.
   */
  readTools?: readonly string[];
  /** Refresh tokens are single-use: every refresh returns a new one that must replace the old. */
  refreshTokenRotates?: boolean;
  /** The vendor's documentation the entry was checked against. */
  docs: string;
  verified: string;
  notes?: string;
}

// https://developers.google.com/identity/protocols/oauth2/web-server (checked 2026-09-29)
const GOOGLE_OFFLINE = Object.freeze({ access_type: 'offline', prompt: 'consent' });

const GOOGLE_NOTE =
  'Requires a pre-registered Google Cloud OAuth client and membership of the Google Workspace Developer Preview Program; the product API and its MCP service must be enabled. ' +
  // https://developers.google.com/workspace/preview (read 2026-10-08): "Can I share my integration with my customers before the feature ... becomes generally available? No."
  'Under the Preview terms it may not be offered to customers outside our own company before Google makes it generally available, unless Google grants permission.';

export const CONNECTORS: readonly ConnectorEntry[] = Object.freeze<ConnectorEntry[]>([
  {
    id: 'google-calendar',
    name: 'Google Calendar',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://calendarmcp.googleapis.com/mcp/v1' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_GOOGLE',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      issuer: 'https://accounts.google.com',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      // Without offline access Google issues no refresh token and the connection dies within the hour.
      extraAuthorizeParams: GOOGLE_OFFLINE,
      scopes: [
        'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        'https://www.googleapis.com/auth/calendar.events.freebusy',
        // create_event, update_event and delete_event each name calendar or calendar.events on their reference page;
        // calendar.events (events only, not calendar settings) replaces events.readonly.
        'https://www.googleapis.com/auth/calendar.events',
      ],
    },
    events: 'poll',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server',
    verified: '2026-10-26',
    notes: `${GOOGLE_NOTE} Writes (create_event, update_event, delete_event) need calendar.events per Google's tool reference (2026-10-26); a connection made before then holds the read-only scope and must be reconnected before a write can succeed.`,
  },
  {
    id: 'gmail',
    name: 'Gmail',
    category: 'communication',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://gmailmcp.googleapis.com/mcp/v1' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_GOOGLE',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      issuer: 'https://accounts.google.com',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      // Without offline access Google issues no refresh token and the connection dies within the hour.
      extraAuthorizeParams: GOOGLE_OFFLINE,
      scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose'],
    },
    events: 'poll',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
    verified: '2026-09-29',
    notes: GOOGLE_NOTE,
  },
  {
    id: 'google-sheets',
    name: 'Google Sheets',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://sheetsmcp.googleapis.com/mcp/v1' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_GOOGLE',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      issuer: 'https://accounts.google.com',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      // Without offline access Google issues no refresh token and the connection dies within the hour.
      extraAuthorizeParams: GOOGLE_OFFLINE,
      // Listed for Sheets on Google's Workspace MCP guide (2026-10-08); per-tool needs to confirm at certification.
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    },
    events: 'poll',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers',
    verified: '2026-10-08',
    notes: `${GOOGLE_NOTE} spreadsheets is one of the four scopes Google lists for Sheets (drive.readonly, drive.file, spreadsheets.readonly, spreadsheets); whether it covers every Sheets tool is to be confirmed at certification.`,
  },
  {
    id: 'razorpay',
    name: 'Razorpay',
    category: 'finance',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.razorpay.com/mcp' },
    auth: { kind: 'basic_key_secret' },
    events: 'webhook',
    // X-Razorpay-Signature is HMAC-SHA256 hex of the raw body keyed with the webhook secret. Its x-razorpay-event-id
    // header is not covered by that signature, so the event id is the digest of the signed body instead.
    eventSource: {
      signature: { algorithm: 'hmac-sha256', header: 'x-razorpay-signature', encoding: 'hex', signed: '{body}' },
      secret: { source: 'generated', encoding: 'utf8' },
      eventId: { bodySha256: true },
      eventName: { path: 'event' },
      payload: { event: 'string', payload: 'object' },
    },
    eventDocs: 'https://razorpay.com/docs/webhooks/validate-test/',
    status: 'listed',
    timeoutMs: 15_000,
    disabledTools: ['create_refund', 'close_qr_code', 'create_instant_settlement', 'create_registration_link'],
    docs: 'https://github.com/razorpay/razorpay-mcp-server',
    verified: '2026-09-29',
    notes: 'Payment events arrive through our signed Razorpay webhook receiver, not the MCP server.',
  },
  {
    id: 'github',
    name: 'GitHub',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://api.githubcopilot.com/mcp/' },
    // https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
    // (checked 2026-10-07): a GitHub App's user token carries no scopes (the
    // app's permissions decide), lasts 8 hours, and comes with a 6-month ghr_
    // refresh token that a refresh replaces.
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_GITHUB',
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scopes: [],
      scopesInferred: true,
    },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    refreshTokenRotates: true,
    docs: 'https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md',
    verified: '2026-10-07',
    notes:
      "GitHub's remote MCP server; the OAuth client is Scarloop's GitHub App (5093160). The contract offers no tool that writes code or refs: code reaches GitHub only through the P7.4 delivery broker. GitHub Enterprise hosts are not supported.",
  },
  {
    id: 'cashfree',
    name: 'Cashfree',
    category: 'commerce',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.cashfree.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'none',
    status: 'listed',
    timeoutMs: 15_000,
    disabledTools: ['simulate_payment', 'fetch_simulation'],
    docs: 'https://www.cashfree.com/docs/tools-ai/mcp-server',
    verified: '2026-10-28',
    notes: 'Owner-level merchant login through the Cashfree dashboard. The docs name no environment switch on the hosted server, so test and live accounts are not told apart from the server. Stays listed (not certified) until the owner records a sandbox tools/list (P74). Simulation tools are disabled.',
  },
  {
    id: 'zoho',
    name: 'Zoho (CRM, Books, Invoice, Inventory, Mail)',
    category: 'sales',
    route: 'mcp',
    endpoint: { kind: 'owner_url', hostSuffixes: ['.zohomcp.com', '.zohomcp.in', '.zohomcp.eu'], secretInUrl: true },
    auth: { kind: 'url_secret' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 20_000,
    docs: 'https://help.zoho.com/portal/en/kb/mcp/getting-started/articles/zoho-mcp-help-documentation',
    verified: '2026-09-29',
    notes:
      'The owner creates a server in the Zoho MCP console and pastes its URL, which contains the API key: store it encrypted and never log it. Zoho then asks for OAuth on first connect ("Authorization on Demand").',
  },
  {
    id: 'hubspot',
    name: 'HubSpot',
    category: 'sales',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.hubspot.com' },
    auth: { kind: 'oauth_preregistered', clientEnvPrefix: 'CONNECTOR_HUBSPOT', scopes: [], scopesInferred: true },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    refreshTokenRotates: true,
    docs: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server',
    verified: '2026-09-29',
    notes:
      'OAuth 2.1 with PKCE only (no private app tokens). The client comes from an MCP connector created in HubSpot; whether one connector can serve many customer accounts is to be confirmed before certification.',
  },
  {
    id: 'freshdesk',
    name: 'Freshdesk',
    category: 'support',
    route: 'mcp',
    endpoint: {
      kind: 'template',
      template: 'https://{subdomain}.freshdesk.com/mcp',
      params: { subdomain: { label: 'Freshdesk subdomain', pattern: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/ } },
    },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'raw' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://support.freshdesk.com/support/solutions/articles/50000012670-model-context-protocol-mcp-integration-in-freshdesk-eap-',
    verified: '2026-09-29',
    notes: 'Custom domains are not supported. Per-plan limits: 25/50/100 actions per minute (Growth/Pro/Enterprise).',
  },
  {
    id: 'calendly',
    name: 'Calendly',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.calendly.com' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developer.calendly.com/calendly-mcp-server',
    verified: '2026-10-08',
    notes:
      'OAuth 2.1 with PKCE and Dynamic Client Registration: nobody registers an app. Scopes mcp:scheduling:read and mcp:scheduling:write; no personal access tokens. Its tools carry readOnlyHint/destructiveHint. Booking an invitee needs a paid Calendly plan.',
  },
  {
    id: 'notion',
    name: 'Notion',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.notion.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    refreshTokenRotates: true,
    docs: 'https://developers.notion.com/guides/mcp/build-mcp-client',
    verified: '2026-10-08',
    notes:
      'OAuth 2.0 with PKCE, Dynamic Client Registration and Client ID Metadata Documents. Every refresh rotates the refresh token, and replaying a retired one can revoke the grant: refreshes must be one at a time per connection. No non-interactive sign-in yet.',
  },
  {
    id: 'airtable',
    name: 'Airtable',
    category: 'data',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.airtable.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://airtable.com/developers/agents/mcp/getting-started',
    verified: '2026-10-08',
    notes:
      'OAuth with Dynamic Client Registration; a personal access token with the same scopes also works. Webhooks made with OAuth or personal tokens expire after 7 days unless refreshed. create_automation saves a draft only; it is turned on in Airtable.',
  },
  {
    id: 'stripe',
    name: 'Stripe',
    category: 'finance',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.stripe.com' },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'bearer' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 20_000,
    docs: 'https://docs.stripe.com/mcp',
    verified: '2026-10-08',
    notes:
      'Public preview. The key is an agent API key (a restricted key tagged "Authorizing agent access"); full-access secret keys stop working on 2026-10-31. Stripe itself asks a person to confirm refunds and outbound payments by URL. Every write goes through one generic tool (stripe_api_write), so Stripe needs a contract before any write runs without approval. OAuth is also documented; its client registration is not confirmed.',
  },
  {
    id: 'typeform',
    name: 'Typeform',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://api.typeform.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    // Typeform-Signature is `sha256=` + base64(HMAC-SHA256(secret, raw body)); the secret is the one set on the
    // webhook.
    eventSource: {
      signature: { algorithm: 'hmac-sha256', header: 'typeform-signature', encoding: 'base64', prefix: 'sha256=', signed: '{body}' },
      secret: { source: 'generated', encoding: 'utf8' },
      eventId: { path: 'event_id' },
      eventName: { path: 'event_type' },
      payload: { event_id: 'string', event_type: 'string' },
    },
    eventDocs: 'https://www.typeform.com/developers/webhooks/secure-your-webhooks/',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://www.typeform.com/developers/mcp/core-concepts/',
    verified: '2026-10-08',
    notes:
      'OAuth with Client ID Metadata Documents only (our client.json, so CONNECTIONS_PUBLIC_ORIGIN must be https), PKCE S256, no client secret; offline_access is needed for a refresh token (to confirm on first connect). US data centre only here: EU accounts use api.eu.typeform.com or api.typeform.eu.',
  },
  {
    id: 'intercom',
    name: 'Intercom',
    category: 'support',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.intercom.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    // X-Hub-Signature is `sha1=` + hex(HMAC-SHA1(app client_secret, raw body)); the notification's id and topic are in
    // the body.
    eventSource: {
      signature: { algorithm: 'hmac-sha1', header: 'x-hub-signature', encoding: 'hex', prefix: 'sha1=', signed: '{body}' },
      secret: { source: 'owner_pasted', encoding: 'utf8' },
      eventId: { path: 'id' },
      eventName: { path: 'topic' },
      payload: { type: 'string', id: 'string', topic: 'string' },
    },
    eventDocs: 'https://developers.intercom.com/docs/references/webhooks/webhook-models',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.intercom.com/docs/guides/mcp',
    verified: '2026-10-08',
    notes:
      'OAuth with Dynamic Client Registration, but every redirect URI except localhost must first be allowlisted by Intercom Customer Support: until then sign-in fails. US workspaces only here (EU is mcp.eu.intercom.com; AU is unsupported). The only conversation write is add_internal_note; there is no customer-visible reply tool.',
  },
  {
    id: 'clay',
    name: 'Clay',
    category: 'sales',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://api.clay.com/v3/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'none',
    status: 'listed',
    timeoutMs: 30_000,
    refreshTokenRotates: true,
    docs: 'https://university.clay.com/docs/connect-to-clay-mcp',
    verified: '2026-10-08',
    notes:
      'Open Dynamic Client Registration (no Clay approval); access tokens last one hour and refresh tokens rotate (a refresh under another client id revokes the token). A Clay admin must allow "Unknown" MCP clients. Registration is limited to a burst of four, then ten an hour per IP, and our flow registers on every connect: cache the client before volume. Tools spend the workspace\'s Clay credits.',
  },
  {
    id: 'granola',
    name: 'Granola',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.granola.ai/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'none',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.granola.ai/help-center/sharing/integrations/mcp',
    verified: '2026-10-08',
    notes: 'Dynamic Client Registration ("credentials are handled automatically"). Six tools, all reads (meetings, folders, transcripts). Free plans see the last 30 days of notes; about 100 requests a minute.',
  },
  {
    id: 'ashby',
    name: 'Ashby',
    category: 'people',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.ashbyhq.com/mcp/v1' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.ashbyhq.com/ashby-mcp-server-beta',
    verified: '2026-10-08',
    notes:
      'Beta ("tool inputs and outputs may change without notice"). OAuth per user with Dynamic Client Registration; an Ashby org admin must turn the MCP server on. Candidate records are personal data: read only until rules say otherwise (INTEGRATION-HARNESS people stage).',
  },
  {
    id: 'box',
    name: 'Box',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.box.com' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_BOX',
      authorizeUrl: 'https://account.box.com/api/oauth2/authorize',
      tokenUrl: 'https://api.box.com/oauth2/token',
      scopes: ['root_readwrite', 'ai.readwrite'],
    },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 20_000,
    refreshTokenRotates: true,
    docs: 'https://developer.box.com/guides/box-mcp/setup',
    verified: '2026-10-08',
    notes:
      'Scarloop registers one OAuth app with Box (Developer Console); the customer\'s Box admin enables MCP. Refresh tokens last 60 days and work once. docgen.readwrite is left out (Enterprise Advanced only). Whether one Scarloop app serves every customer enterprise is to be confirmed before certification.',
  },
  {
    id: 'google-drive',
    name: 'Google Drive',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://drivemcp.googleapis.com/mcp/v1' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_GOOGLE',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      issuer: 'https://accounts.google.com',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      extraAuthorizeParams: GOOGLE_OFFLINE,
      // drive.file only: drive.readonly is a Google "restricted scope" that needs a security assessment when data is stored on servers.
      scopes: ['https://www.googleapis.com/auth/drive.file'],
    },
    events: 'poll',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.google.com/workspace/drive/api/guides/configure-mcp-server',
    verified: '2026-10-08',
    notes: `${GOOGLE_NOTE} With drive.file the agent sees only files it created or the user opened with Scarloop, not the whole Drive; whole-Drive search needs drive.readonly and Google's security assessment.`,
  },
  {
    id: 'google-maps',
    name: 'Google Maps',
    category: 'data',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mapstools.googleapis.com/mcp' },
    auth: { kind: 'api_key', header: 'X-Goog-Api-Key', scheme: 'raw' },
    events: 'none',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.google.com/maps/ai/grounding-lite',
    verified: '2026-10-08',
    notes: 'Maps Grounding Lite, generally available. Five lookups (places, weather, routes, names, Maps URLs), no writes. Billed per request to the Google Cloud project that owns the key.',
  },
  {
    id: 'open-weather',
    name: 'Open weather forecasts (ECMWF AIFS, NOAA AIGFS)',
    category: 'data',
    route: 'native',
    auth: { kind: 'none' },
    events: 'none',
    status: 'listed',
    timeoutMs: 60_000,
    docs: 'https://open-meteo.com/en/docs/ecmwf-api',
    verified: '2026-10-30',
    notes:
      'PW-5: weather__forecast (WeatherForecastToolSource), read only. ECMWF AIFS Single and NOAA AIGFS open data through the Open-Meteo mirror; every forecast carries its source, run time (meta.json last_run_initialisation_time) and model version (the dataset id) and is refused by useForecast without them. Open-Meteo\'s free API is for non-commercial use; commercial use needs its paid plan or reading the open data directly (owner question in PW-5 RESULT).',
  },
  {
    id: 'fireflies',
    name: 'Fireflies',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://api.fireflies.ai/mcp' },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'bearer' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.fireflies.ai/getting-started/mcp-configuration',
    verified: '2026-10-08',
    notes:
      'API key as a bearer token; Fireflies also offers OAuth, whose client registration is not confirmed (move to one-click sign-in once it is). Writes: share a meeting (up to 100 email recipients), revoke access, rename, move, create a soundbite.',
  },
  {
    id: 'linear',
    name: 'Linear',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.linear.app/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://linear.app/docs/mcp',
    verified: '2026-10-08',
    notes:
      'OAuth 2.1 with Dynamic Client Registration. Access tokens last 24 hours; a refresh returns a new refresh token. https://mcp.linear.app/mcp/readonly offers read tools only. Webhooks are signed (Linear-Signature).',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.sentry.dev/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.sentry.io/product/sentry-mcp/',
    verified: '2026-10-08',
    notes:
      'The MCP server is its own OAuth provider with Dynamic Client Registration and CIMD (vendor repo). Can be scoped to an organisation or project by path. Its tools carry annotations (update_issue is destructive).',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.supabase.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://supabase.com/docs/guides/ai-tools/mcp',
    verified: '2026-10-08',
    notes:
      'Dynamic Client Registration by default ("you don\'t need to manually create a personal access token or OAuth app"). Writes include execute_sql, apply_migration and deploy_edge_function: Supabase itself advises project_ref and read_only=true before touching production.',
  },
  {
    id: 'rootly',
    name: 'Rootly',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.rootly.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    refreshTokenRotates: true,
    docs: 'https://docs.rootly.com/integrations/mcp-server',
    verified: '2026-10-08',
    notes:
      'Generally available. OAuth with Dynamic Client Registration ("no admin setup required"); access tokens last one hour and refresh tokens rotate on use. About 200 tools generated from the API.',
  },
  {
    id: 'mixpanel',
    name: 'Mixpanel',
    category: 'data',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.mixpanel.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.mixpanel.com/docs/mcp',
    verified: '2026-10-08',
    notes:
      'OAuth with Dynamic Client Registration and PKCE. US data residency here (EU is mcp-eu.mixpanel.com, India mcp-in.mixpanel.com). On accounts created before 2026-08-01 an org admin must enable MCP first.',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.cloudflare.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://github.com/cloudflare/mcp/pull/195',
    verified: '2026-10-08',
    notes:
      'OAuth with CIMD and Dynamic Client Registration as fallback (vendor repo, merged). The API server exposes search and execute: every write (DNS, Workers deploys) is code the model writes for execute, so execute must stay behind approval (factory: always approval).',
  },
  {
    id: 'atlassian',
    name: 'Atlassian (Jira, Confluence)',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.atlassian.com/v2/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 20_000,
    docs: 'https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/',
    verified: '2026-10-08',
    notes:
      'One server for Jira and Confluence (v2: discover, executeRead, executeWrite, executeDestructive). OAuth 2.1; each customer\'s Atlassian org admin must allow Scarloop\'s domain first. Registration mode is not named in Atlassian\'s docs (users report DCR): confirm on first connect. Jira Service Management tools take API tokens only.',
  },
  {
    id: 'monday',
    name: 'monday.com',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.monday.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp',
    verified: '2026-10-08',
    notes:
      'Dynamic Client Registration works for public clients only after monday reviews and registers the integration: apply before sign-in can work. Access tokens last one hour. MCP calls count against the account\'s API limits.',
  },
  {
    id: 'asana',
    name: 'Asana',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.asana.com/v2/mcp' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_ASANA',
      authorizeUrl: 'https://app.asana.com/-/oauth_authorize',
      tokenUrl: 'https://app.asana.com/-/oauth_token',
      revokeUrl: 'https://app.asana.com/-/oauth_revoke',
      extraAuthorizeParams: { resource: 'https://mcp.asana.com/v2' },
      // "MCP apps don't require specific scopes"; an explicit scope is refused.
      scopes: [],
      scopesInferred: true,
    },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.asana.com/docs/using-asanas-mcp-server',
    verified: '2026-10-08',
    notes:
      'Generally available. No Dynamic Client Registration: Scarloop creates one "MCP app" in the Asana developer console (distribution: any workspace). Access tokens last one hour; tokens work only against the MCP server. Actions appear as the user who signed in.',
  },
  {
    id: 'render',
    name: 'Render',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.render.com/mcp' },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'bearer' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://render.com/docs/mcp-server',
    verified: '2026-10-08',
    notes:
      'API key as a bearer token (Render\'s OAuth is offered only to Claude Code, Codex and Cursor). Writes include creating services and updating environment variables (factory: always approval).',
  },
  {
    id: 'statsig',
    name: 'Statsig',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://api.statsig.com/v3/mcp' },
    auth: { kind: 'api_key', header: 'statsig-api-key', scheme: 'raw' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.statsig.com/integrations/mcp/manual-setup',
    verified: '2026-10-08',
    notes:
      'Console API key in the statsig-api-key header (a read-only key can only view). 18 default tools; writes create and update gates, experiments and dynamic configs.',
  },
  {
    id: 'datadog',
    name: 'Datadog',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.datadoghq.com/v1/mcp' },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'bearer' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://docs.datadoghq.com/mcp_server/setup/',
    verified: '2026-10-08',
    notes:
      'Personal or service access token as a bearer token. US1 site only here (EU is mcp.datadoghq.eu; other sites unconfirmed). OAuth needs a redirect URL allowlisted per org and partner signup. "Under significant development"; about 358 tools in 37 toolsets.',
  },
  {
    id: 'coda',
    name: 'Coda (Superhuman Docs)',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://docs.superhuman.com/apis/mcp' },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'bearer' },
    events: 'none',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://help.coda.io/hc/en-us/articles/44722661982989-Connect-to-the-Coda-MCP',
    verified: '2026-10-08',
    notes:
      'Beta. Coda is now Superhuman Docs. A personal API token restricted to "MCP" as a bearer token; its OAuth registration mode is not stated. Free plans get 30 requests a week.',
  },
  // Factory research C.
  {
    id: 'gong',
    name: 'Gong',
    category: 'sales',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.gong.io/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 20_000,
    docs: 'https://help.gong.io/docs/create-an-integration-to-connect-to-the-mcp-server',
    verified: '2026-10-08',
    notes:
      'Each customer\'s Gong tech admin first creates an "MCP server integration" with Scarloop\'s redirect URI, Automatic registration and Personal access; the client then registers itself. Three read-only tools (ask_account, ask_deal, generate_brief) that return synthesised answers. Needs a paid Gong seat and uses Gong credits.',
  },
  {
    id: 'google-docs',
    name: 'Google Docs',
    category: 'productivity',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://docsmcp.googleapis.com/mcp/v1' },
    auth: {
      kind: 'oauth_preregistered',
      clientEnvPrefix: 'CONNECTOR_GOOGLE',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      issuer: 'https://accounts.google.com',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      extraAuthorizeParams: GOOGLE_OFFLINE,
      // read_doc is the only Docs tool offered (update_doc is hidden: owner, Docs read-only). Google's read_doc page
      // accepts documents.readonly (any one of five scopes is sufficient).
      scopes: ['https://www.googleapis.com/auth/documents.readonly'],
    },
    events: 'poll',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://developers.google.com/workspace/docs/api/guides/configure-mcp-server',
    verified: '2026-10-08',
    notes: `${GOOGLE_NOTE} Two tools. update_doc is labelled non-destructive but takes batchUpdate requests that delete content (deleteContentRange, deleteTableRow…): its contract must class it destructive.`,
  },
  {
    id: 'tavily',
    name: 'Tavily',
    category: 'data',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.tavily.com/mcp' },
    auth: { kind: 'mcp_oauth' },
    events: 'none',
    status: 'listed',
    timeoutMs: 30_000,
    docs: 'https://docs.tavily.com/documentation/mcp',
    verified: '2026-10-08',
    notes:
      'OAuth through the MCP flow (metadata discovery, client registration, no client id configured), so the API key never sits in the URL; Tavily also accepts its API key in the URL query, which we do not use. Web search and extraction, reads only. In Factory\'s in-app catalog.',
  },
  // Unlocked 2026-10-12: path parameters in templates (Grafana) and key prefixes (PagerDuty).
  {
    id: 'grafana',
    name: 'Grafana Cloud',
    category: 'engineering',
    route: 'mcp',
    endpoint: {
      kind: 'template',
      template: 'https://mcp.grafana.com/mcp/{stack}.grafana.net',
      params: { stack: { label: 'Grafana Cloud stack (the part before .grafana.net)', pattern: /^[a-z0-9][a-z0-9-]{0,62}$/ } },
    },
    auth: { kind: 'mcp_oauth' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 20_000,
    docs: 'https://grafana.com/docs/grafana-cloud/ai-tools/mcp-servers/cloud-mcp/',
    verified: '2026-10-08',
    notes:
      'Grafana Cloud only. OAuth 2.1; "most MCP clients register automatically". The user needs the Assistant Cloud MCP User role (Editor and above have it); each connected user counts toward Grafana Assistant billing. The consent screen offers Read, Query (raw SQL, can modify data) and Write: Query and Write stay behind approval.',
  },
  {
    id: 'pagerduty',
    name: 'PagerDuty',
    category: 'engineering',
    route: 'mcp',
    endpoint: { kind: 'fixed', url: 'https://mcp.pagerduty.com/mcp' },
    auth: { kind: 'api_key', header: 'Authorization', scheme: 'raw', prefix: 'Token token=' },
    events: 'webhook',
    status: 'listed',
    timeoutMs: 15_000,
    docs: 'https://support.pagerduty.com/main/docs/pagerduty-mcp-server',
    verified: '2026-10-08',
    notes:
      'API key as "Authorization: Token token=<key>" (PagerDuty has no Dynamic Client Registration; its OAuth needs a published app each customer admin installs). US accounts here; EU is mcp.eu.pagerduty.com. 18 tools, each with actions: manage_incidents (create, update, add note, add responders) stays behind approval.',
  },
  {
    id: 'tallyprime',
    name: 'TallyPrime',
    category: 'finance',
    route: 'computer_use',
    auth: { kind: 'none' },
    events: 'poll',
    status: 'listed',
    timeoutMs: 60_000,
    docs: 'https://help.tallysolutions.com/',
    verified: '2026-09-29',
    notes: 'Desktop accounting on the customer PC; reached through a paired computer (doc 59 CU3). Not the tally.so forms tool.',
  },
]);

const BY_ID = new Map(CONNECTORS.map((entry) => [entry.id, entry]));
/** Entries generated from the committed Composio snapshot; the hand-written ones win. */
const COMPOSIO_BY_ID = new Map(COMPOSIO_CONNECTORS.map((entry) => [entry.id, entry]));

export function getConnector(id: string): ConnectorEntry | undefined {
  return BY_ID.get(id) ?? COMPOSIO_BY_ID.get(id);
}

export class ConnectorEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorEndpointError';
  }
}

/**
 * The URL to call for this connector. Throws rather than returning a guess:
 * https only, no userinfo, and the host must be the entry's own host (fixed or
 * template) or end with one of its allowed suffixes (owner URL). That keeps a
 * pasted or templated URL from pointing the backend at an internal address.
 */
export function resolveConnectorEndpoint(entry: ConnectorEntry, input: { params?: Record<string, string>; url?: string } = {}): string {
  const endpoint = entry.endpoint;
  // Before the owner_url branch below could read a passed url as a pasted address.
  if (endpoint?.kind === 'composio_session') {
    throw new ConnectorEndpointError(`${entry.id}: a Composio connection's address comes from its session, never from the registry`);
  }
  if (!endpoint) throw new ConnectorEndpointError(`${entry.id} has no MCP endpoint`);
  let raw: string;
  if (endpoint.kind === 'fixed') {
    raw = endpoint.url;
  } else if (endpoint.kind === 'template' && input.url !== undefined && input.params === undefined) {
    // A URL stored when the connection was made: re-checked below against the
    // template's host, and here against its path.
    raw = input.url.trim();
    let path: string;
    try {
      path = new URL(raw).pathname;
    } catch {
      throw new ConnectorEndpointError(`${entry.id}: the server URL is not a valid URL`);
    }
    // The stored path must be the template's, each parameter one path piece that still matches its pattern.
    const templatePath = new URL(endpoint.template.replace(/\{(\w+)\}/g, 'P$1P')).pathname;
    const names: string[] = [];
    const shape = new RegExp(
      `^${templatePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/P(\w+)P/g, (_, n: string) => (names.push(n), '([^/]+)'))}$`,
    );
    const m = shape.exec(path);
    if (!m || names.some((n, i) => !endpoint.params[n]?.pattern.test(decodeURIComponent(m[i + 1] ?? '')))) {
      throw new ConnectorEndpointError(`${entry.id}: the server URL left its path`);
    }
  } else if (endpoint.kind === 'template') {
    raw = endpoint.template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const spec = endpoint.params[name];
      const value = input.params?.[name];
      if (!spec || typeof value !== 'string' || !spec.pattern.test(value)) {
        throw new ConnectorEndpointError(`${entry.id}: invalid ${spec?.label ?? name}`);
      }
      return value;
    });
  } else {
    if (typeof input.url !== 'string') throw new ConnectorEndpointError(`${entry.id}: the server URL is required`);
    raw = input.url.trim();
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectorEndpointError(`${entry.id}: the server URL is not a valid URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new ConnectorEndpointError(`${entry.id}: the server URL must be plain https`);
  }
  if (endpoint.kind === 'owner_url') {
    const host = url.hostname.toLowerCase();
    if (!endpoint.hostSuffixes.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) {
      throw new ConnectorEndpointError(`${entry.id}: the server URL must be on ${endpoint.hostSuffixes.join(', ')}`);
    }
  } else if (endpoint.kind === 'template') {
    // A leading `{param}.` label may vary under a fixed vendor domain of two or
    // more labels; any other host must be the template's exactly. A template
    // whose whole host is a parameter matches nothing (it used to match any host).
    const templateHost = (/^https:\/\/([^/?#]+)/.exec(endpoint.template)?.[1] ?? '').toLowerCase();
    const host = url.hostname.toLowerCase();
    let ok: boolean;
    if (!templateHost.includes('{')) {
      ok = host === templateHost;
    } else if (/^\{\w+\}(\.[a-z0-9-]+){2,}$/.test(templateHost)) {
      const suffix = templateHost.slice(templateHost.indexOf('.'));
      const label = host.slice(0, host.length - suffix.length);
      ok = host.endsWith(suffix) && label.length > 0 && !label.includes('.');
    } else {
      ok = false;
    }
    if (!ok) throw new ConnectorEndpointError(`${entry.id}: the server URL left its host`);
  }
  return url.toString();
}

/** A URL safe to log: the path is dropped when the entry keeps a secret in it. */
export function redactConnectorEndpoint(entry: ConnectorEntry, url: string): string {
  if ((entry.endpoint?.kind === 'owner_url' && entry.endpoint.secretInUrl) || entry.endpoint?.kind === 'composio_session') {
    try {
      return `${new URL(url).origin}/…`;
    } catch {
      return '[invalid url]';
    }
  }
  return url;
}
