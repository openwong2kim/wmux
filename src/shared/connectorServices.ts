import type { Connector, ConnectorDraft } from './botConnector';

/** Endpoint configuration authored from vendor documentation, checked 2026-10-20.
 * No vendor server code is bundled. Hosted services retain their own terms.
 * Entries are setup recipes, not claims of account-level E2E certification.
 */
export interface ConnectorService {
  id: string;
  name: string;
  category: 'communication' | 'productivity' | 'files' | 'development' | 'design' | 'business';
  url: string;
  documentation: string;
  setup: 'oauth' | 'google' | 'slack' | 'client' | 'paypal';
  /** Where its sign-in goes, from its public sign-in metadata, read
   *  2026-12-25. A sign-in that finds exactly these needs no second question
   *  (main/connectors/connectorOAuth.ts). */
  signIn?: { issuer: string; authorizationOrigin: string; tokenOrigin: string };
  /** Of the rights its metadata lists, the ones to ask for when nothing is to
   *  be changed there. Absent: it offers no such choice (Sentry lists none for
   *  reading issues). Taken from the metadata, not tried with an account. */
  readScopes?: readonly string[];
  /** Its address serves reading only, so there are no changes to ask for:
   *  what it lists beyond `readScopes` is never asked for (Supabase:
   *  secrets:read, and environment:read, whose branch details hold the
   *  database password by its API description). */
  readsOnly?: true;
  /** The service's page for ending an app's access, or its help on that:
   *  only where the address was found in its own documentation or, for
   *  Google, in several guides (2026-12-25). */
  accessPage?: string;
}
/** Whose service it is: those of one sign-in belong together. Pure. */
export const serviceVendor = (s: Pick<ConnectorService, 'signIn' | 'url'>): string => s.signIn?.issuer ?? s.url;

export const CONNECTOR_SERVICES: readonly ConnectorService[] = [
  {"id": "gmail", "name": "Gmail", "category": "communication", "url": "https://gmailmcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-calendar", "name": "Google Calendar", "category": "productivity", "url": "https://calendarmcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-drive", "name": "Google Drive", "category": "files", "url": "https://drivemcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-docs", "name": "Google Docs", "category": "files", "url": "https://docsmcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-sheets", "name": "Google Sheets", "category": "files", "url": "https://sheetsmcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-slides", "name": "Google Slides", "category": "files", "url": "https://slidesmcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-chat", "name": "Google Chat", "category": "communication", "url": "https://chatmcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-contacts", "name": "Google Contacts", "category": "productivity", "url": "https://people.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "google-classroom", "name": "Google Classroom", "category": "productivity", "url": "https://classroommcp.googleapis.com/mcp/v1", "documentation": "https://developers.google.com/workspace/guides/configure-mcp-servers", "setup": "google", "signIn": {"issuer": "https://accounts.google.com", "authorizationOrigin": "https://accounts.google.com", "tokenOrigin": "https://oauth2.googleapis.com"}, "accessPage": "https://myaccount.google.com/connections"},
  {"id": "slack", "name": "Slack", "category": "communication", "url": "https://mcp.slack.com/mcp", "documentation": "https://docs.slack.dev/ai/slack-mcp-server/", "setup": "slack", "signIn": {"issuer": "https://mcp.slack.com", "authorizationOrigin": "https://slack.com", "tokenOrigin": "https://slack.com"}},
  {"id": "notion", "name": "Notion", "category": "productivity", "url": "https://mcp.notion.com/mcp", "documentation": "https://developers.notion.com/guides/mcp/get-started-with-mcp", "setup": "oauth", "signIn": {"issuer": "https://mcp.notion.com", "authorizationOrigin": "https://mcp.notion.com", "tokenOrigin": "https://mcp.notion.com"}, "accessPage": "https://www.notion.com/help/notion-mcp"},
  {"id": "linear", "name": "Linear", "category": "development", "url": "https://mcp.linear.app/mcp", "documentation": "https://linear.app/docs/mcp", "setup": "oauth", "signIn": {"issuer": "https://mcp.linear.app", "authorizationOrigin": "https://mcp.linear.app", "tokenOrigin": "https://mcp.linear.app"}, "readScopes": ["read"], "accessPage": "https://linear.app/docs/security-and-access"},
  {"id": "atlassian", "name": "Atlassian (Jira, Confluence, Bitbucket)", "category": "development", "url": "https://mcp.atlassian.com/v2/mcp", "documentation": "https://atlassian.github.io/atlassian-mcp-server/", "setup": "oauth", "signIn": {"issuer": "https://auth.atlassian.com/VCeDsk8ZHncYF1g234fKtc4lNipbBhu3", "authorizationOrigin": "https://auth.atlassian.com", "tokenOrigin": "https://auth.atlassian.com"}, "readScopes": ["read:me", "read:account", "email", "read:jira:agent-interface", "search:jira:agent-interface", "read:confluence:agent-interface", "search:confluence:agent-interface", "search:rovo:agent-interface", "search:code:agent-interface", "read:jsm:agent-interface", "read:all:twg", "read:goals:agent-interface", "read:projects:agent-interface", "read:bitbucket:agent-interface", "read:loom:agent-interface", "read:talent:agent-interface", "read:jira-align:agent-interface", "read:teams:agent-interface", "read:artifacts:agent-interface", "read:capacity-planning:agent-interface", "read:focus:agent-interface", "read:assets:agent-interface", "read:trello:agent-interface"], "accessPage": "https://id.atlassian.com/manage-profile/apps"},
  {"id": "figma", "name": "Figma", "category": "design", "url": "https://mcp.figma.com/mcp", "documentation": "https://help.figma.com/hc/en-us/articles/39216419318551-Get-started-with-the-Figma-MCP-server", "setup": "oauth", "signIn": {"issuer": "https://api.figma.com", "authorizationOrigin": "https://www.figma.com", "tokenOrigin": "https://api.figma.com"}},
  {"id": "asana", "name": "Asana", "category": "productivity", "url": "https://mcp.asana.com/v2/command/mcp", "documentation": "https://developers.asana.com/docs/using-asanas-command-mcp-server", "setup": "client", "signIn": {"issuer": "https://app.asana.com", "authorizationOrigin": "https://app.asana.com", "tokenOrigin": "https://app.asana.com"}},
  {"id": "sentry", "name": "Sentry", "category": "development", "url": "https://mcp.sentry.dev/mcp", "documentation": "https://mcp.sentry.dev/", "setup": "oauth", "signIn": {"issuer": "https://mcp.sentry.dev", "authorizationOrigin": "https://mcp.sentry.dev", "tokenOrigin": "https://mcp.sentry.dev"}},
  {"id": "stripe", "name": "Stripe", "category": "business", "url": "https://mcp.stripe.com", "documentation": "https://docs.stripe.com/mcp", "setup": "oauth", "signIn": {"issuer": "https://access.stripe.com/mcp", "authorizationOrigin": "https://access.stripe.com", "tokenOrigin": "https://access.stripe.com"}},
  {"id": "vercel", "name": "Vercel", "category": "development", "url": "https://mcp.vercel.com", "documentation": "https://vercel.com/docs/agent-resources/vercel-mcp", "setup": "oauth", "signIn": {"issuer": "https://vercel.com", "authorizationOrigin": "https://vercel.com", "tokenOrigin": "https://api.vercel.com"}},
  {"id": "supabase", "name": "Supabase", "category": "development", "url": "https://mcp.supabase.com/mcp?read_only=true", "documentation": "https://supabase.com/docs/guides/ai-tools/mcp", "setup": "oauth", "signIn": {"issuer": "https://api.supabase.com", "authorizationOrigin": "https://api.supabase.com", "tokenOrigin": "https://api.supabase.com"}, "readScopes": ["organizations:read", "projects:read", "database:read", "analytics:read", "edge_functions:read", "storage:read"], "readsOnly": true, "accessPage": "https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/manage-oauth-app-access"},
  {"id": "cloudflare", "name": "Cloudflare", "category": "development", "url": "https://mcp.cloudflare.com/mcp", "documentation": "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/", "setup": "oauth", "signIn": {"issuer": "https://mcp.cloudflare.com", "authorizationOrigin": "https://mcp.cloudflare.com", "tokenOrigin": "https://mcp.cloudflare.com"}},
  {"id": "canva", "name": "Canva", "category": "design", "url": "https://mcp.canva.com/mcp", "documentation": "https://www.canva.dev/docs/apps/mcp/verify-app/", "setup": "oauth", "signIn": {"issuer": "https://mcp.canva.com", "authorizationOrigin": "https://mcp.canva.com", "tokenOrigin": "https://mcp.canva.com"}, "readScopes": ["profile:read", "design:meta:read", "design:content:read", "folder:read", "brandtemplate:content:read", "brandtemplate:meta:read", "comment:read", "asset:read", "brandkit:read", "help:answers:read"]},
  {"id": "hubspot", "name": "HubSpot", "category": "business", "url": "https://mcp.hubspot.com", "documentation": "https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server", "setup": "client", "signIn": {"issuer": "https://mcp.hubspot.com", "authorizationOrigin": "https://mcp.hubspot.com", "tokenOrigin": "https://mcp.hubspot.com"}},
  {"id": "paypal", "name": "PayPal Sandbox", "category": "business", "url": "https://mcp.sandbox.paypal.com/http", "documentation": "https://developer.paypal.com/ai-tools/mcp-server", "setup": "paypal"},
  {"id": "dropbox", "name": "Dropbox", "category": "files", "url": "https://mcp.dropbox.com/mcp", "documentation": "https://help.dropbox.com/integrations/connect-dropbox-mcp-server", "setup": "oauth", "signIn": {"issuer": "https://www.dropbox.com", "authorizationOrigin": "https://www.dropbox.com", "tokenOrigin": "https://api.dropboxapi.com"}, "readScopes": ["account_info.read", "file_requests.read", "files.content.read", "files.metadata.read", "sharing.read"], "accessPage": "https://help.dropbox.com/integrations/third-party-apps"},
 ];

/** The catalog's entry for an endpoint. Pure. */
export function connectorServiceAt(url: string | undefined): ConnectorService | undefined {
  return CONNECTOR_SERVICES.find((s) => s.url === url);
}

/** A connection of a listed app with tools the owner ticked, and no key of its
 *  own: the reader uses a sign-in. Pure. */
export const isAppOf = (c: Pick<Connector, 'transport' | 'secrets' | 'remote' | 'tools'>, s: ConnectorService): boolean => c.transport === 'http' && c.secrets.length === 0 && c.remote?.url === s.url && c.tools.mode === 'listed' && c.tools.allowed.length > 0;

/** Whether a connection is a sign-in service of the catalog (its endpoint is
 *  a CONNECTOR_SERVICES one, and it holds no key of its own): such a
 *  connection reaches a worker only through the gateway
 *  (main/connectors/workerGateway.ts), never directly. Pure. */
export function isSignInService(c: Pick<Connector, 'transport' | 'remote' | 'secrets'>): boolean {
  if (c.transport !== 'http' || !c.remote || c.secrets.length > 0) return false;
  if (Object.keys(c.remote.headers).some((h) => /authorization|cookie/i.test(h))) return false;
  return CONNECTOR_SERVICES.some((s) => s.url === c.remote!.url);
}

/** A recipe grants no tools or bot access and never installs a server. */
export function serviceConnectorDraft(service: ConnectorService): ConnectorDraft {
  return {
    name: service.id, transport: 'http', remote: { url: service.url, headers: {} },
    secrets: [], tools: { mode: 'listed', allowed: [] },
    scope: { kind: 'bots', botIds: [] },
    enabled: false,
  };
}
