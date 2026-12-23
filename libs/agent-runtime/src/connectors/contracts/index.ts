import type { ConnectorContract } from '../contract.js';
import { AIRTABLE_CONTRACT } from './airtable.js';
import { GITHUB_CONTRACT } from './github.js';
import { CASHFREE_CONTRACT } from './cashfree.js';
import { ASHBY_CONTRACT } from './ashby.js';
import { FIREFLIES_CONTRACT } from './fireflies.js';
import { FRESHDESK_CONTRACT } from './freshdesk.js';
import { GMAIL_CONTRACT } from './gmail.js';
import { GONG_CONTRACT } from './gong.js';
import { GRANOLA_CONTRACT } from './granola.js';
import { HUBSPOT_CONTRACT } from './hubspot.js';
import { INTERCOM_CONTRACT } from './intercom.js';
import { GOOGLE_CALENDAR_CONTRACT } from './google-calendar.js';
import { GOOGLE_DOCS_CONTRACT } from './google-docs.js';
import { GOOGLE_DRIVE_CONTRACT } from './google-drive.js';
import { GOOGLE_SHEETS_CONTRACT } from './google-sheets.js';
import { MONDAY_CONTRACT } from './monday.js';
import { NOTION_CONTRACT } from './notion.js';
import { CLOUDFLARE_CONTRACT } from './cloudflare.js';
import { DATADOG_CONTRACT } from './datadog.js';
import { GRAFANA_CONTRACT } from './grafana.js';
import { MIXPANEL_CONTRACT } from './mixpanel.js';
import { PAGERDUTY_CONTRACT } from './pagerduty.js';
import { RAZORPAY_CONTRACT } from './razorpay.js';
import { RENDER_CONTRACT } from './render.js';
import { ROOTLY_CONTRACT } from './rootly.js';
import { SENTRY_CONTRACT } from './sentry.js';
import { STATSIG_CONTRACT } from './statsig.js';
import { SUPABASE_CONTRACT } from './supabase.js';
import { ZOHO_CONTRACT } from './zoho.js';

/**
 * Connectors offered under a reviewed contract. A connector listed here gets
 * its allowlist, contract risk classes and read-back on every effect; one not
 * listed keeps the uncontracted behaviour (annotations, owner policy).
 */
export const CONNECTOR_CONTRACTS: ReadonlyMap<string, ConnectorContract> = new Map([
  [RAZORPAY_CONTRACT.connectorId, RAZORPAY_CONTRACT],
  [CASHFREE_CONTRACT.connectorId, CASHFREE_CONTRACT],
  [NOTION_CONTRACT.connectorId, NOTION_CONTRACT],
  [AIRTABLE_CONTRACT.connectorId, AIRTABLE_CONTRACT],
  [MONDAY_CONTRACT.connectorId, MONDAY_CONTRACT],
  [GMAIL_CONTRACT.connectorId, GMAIL_CONTRACT],
  [GOOGLE_CALENDAR_CONTRACT.connectorId, GOOGLE_CALENDAR_CONTRACT],
  [GOOGLE_SHEETS_CONTRACT.connectorId, GOOGLE_SHEETS_CONTRACT],
  [GOOGLE_DRIVE_CONTRACT.connectorId, GOOGLE_DRIVE_CONTRACT],
  [GOOGLE_DOCS_CONTRACT.connectorId, GOOGLE_DOCS_CONTRACT],
  [ZOHO_CONTRACT.connectorId, ZOHO_CONTRACT],
  [GITHUB_CONTRACT.connectorId, GITHUB_CONTRACT],
  [HUBSPOT_CONTRACT.connectorId, HUBSPOT_CONTRACT],
  [FRESHDESK_CONTRACT.connectorId, FRESHDESK_CONTRACT],
  [INTERCOM_CONTRACT.connectorId, INTERCOM_CONTRACT],
  [ASHBY_CONTRACT.connectorId, ASHBY_CONTRACT],
  [GONG_CONTRACT.connectorId, GONG_CONTRACT],
  [GRANOLA_CONTRACT.connectorId, GRANOLA_CONTRACT],
  [FIREFLIES_CONTRACT.connectorId, FIREFLIES_CONTRACT],
  [PAGERDUTY_CONTRACT.connectorId, PAGERDUTY_CONTRACT],
  [RENDER_CONTRACT.connectorId, RENDER_CONTRACT],
  [STATSIG_CONTRACT.connectorId, STATSIG_CONTRACT],
  [SENTRY_CONTRACT.connectorId, SENTRY_CONTRACT],
  [CLOUDFLARE_CONTRACT.connectorId, CLOUDFLARE_CONTRACT],
  [SUPABASE_CONTRACT.connectorId, SUPABASE_CONTRACT],
  [DATADOG_CONTRACT.connectorId, DATADOG_CONTRACT],
  [GRAFANA_CONTRACT.connectorId, GRAFANA_CONTRACT],
  [ROOTLY_CONTRACT.connectorId, ROOTLY_CONTRACT],
  [MIXPANEL_CONTRACT.connectorId, MIXPANEL_CONTRACT],
]);

export function getConnectorContract(connectorId: string): ConnectorContract | undefined {
  return CONNECTOR_CONTRACTS.get(connectorId);
}

export { AIRTABLE_CONTRACT, ASHBY_CONTRACT, CASHFREE_CONTRACT, CLOUDFLARE_CONTRACT, DATADOG_CONTRACT, FIREFLIES_CONTRACT, FRESHDESK_CONTRACT, GITHUB_CONTRACT, GMAIL_CONTRACT, GONG_CONTRACT, GOOGLE_CALENDAR_CONTRACT, GOOGLE_DOCS_CONTRACT, GOOGLE_DRIVE_CONTRACT, GOOGLE_SHEETS_CONTRACT, GRAFANA_CONTRACT, GRANOLA_CONTRACT, HUBSPOT_CONTRACT, INTERCOM_CONTRACT, MIXPANEL_CONTRACT, MONDAY_CONTRACT, NOTION_CONTRACT, PAGERDUTY_CONTRACT, RAZORPAY_CONTRACT, RENDER_CONTRACT, ROOTLY_CONTRACT, SENTRY_CONTRACT, STATSIG_CONTRACT, SUPABASE_CONTRACT, ZOHO_CONTRACT };

/** The reference_id for one payment-link step of one automation run: the vendor-side fence (C2). */
export { razorpayReferenceFor } from './razorpay.js';
