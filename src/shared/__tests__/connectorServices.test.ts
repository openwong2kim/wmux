import { expect, it } from 'vitest';
import { CONNECTOR_SERVICES, connectorServiceAt, googleClient, guidedByGoogle, serviceConnectorDraft } from '../connectorServices';
import { parseConnectorOAuthClient } from '../connectorOAuth';

it('ships distinct reviewed HTTPS recipes without automatic access', () => {
  expect(CONNECTOR_SERVICES).toHaveLength(24);
  expect(new Set(CONNECTOR_SERVICES.map((s) => s.id)).size).toBe(24);
  expect(CONNECTOR_SERVICES.filter((s) => s.setup === 'google')).toHaveLength(9);
  for (const service of CONNECTOR_SERVICES) {
    expect(new URL(service.url).protocol).toBe('https:');
    expect(new URL(service.documentation).protocol).toBe('https:');
    const draft = serviceConnectorDraft(service);
    expect(draft.enabled).toBe(false);
    expect(draft.scope).toEqual({ kind: 'bots', botIds: [] });
    expect(draft.tools).toEqual({ mode: 'listed', allowed: [] });
    draft.remote!.headers.extra = 'changed';
    expect(serviceConnectorDraft(service).remote!.headers).toEqual({});
  }
});
it('keeps PayPal on sandbox and Supabase read-only by default', () => {
  expect(CONNECTOR_SERVICES.find((s) => s.id === 'paypal')?.url).toBe('https://mcp.sandbox.paypal.com/http');
  expect(CONNECTOR_SERVICES.find((s) => s.id === 'supabase')?.url).toContain('read_only=true');
});
const client = { clientId: 'app', clientSecret: 'secret', issuer: 'https://issuer.example', tokenEndpoint: 'https://tokens.example/token', callbackPort: 42813, tokenAuthMethod: 'client_secret_post' };
it('validates manual clients before any authentication side effect', () => {
  expect(parseConnectorOAuthClient(client)).toMatchObject(client);
  for (const invalid of [
    { clientId: '' }, { clientSecret: '' }, { issuer: 'http://issuer.example' },
    { tokenEndpoint: 'https://u:p@issuer.example/token' }, { tokenEndpoint: 'https://issuer.example/token?secret=x' },
    { callbackPort: 0 }, { callbackPort: 65536 }, { callbackPort: 1.5 },
    { scope: 'read\nwrite' }, { clientSecret: 'secret\r\nheader' }, { tokenAuthMethod: 'unknown' },
  ]) expect(parseConnectorOAuthClient({ ...client, ...invalid })).toBeUndefined();
  expect(parseConnectorOAuthClient({ ...client, clientSecret: '', tokenAuthMethod: 'none', scope: '' })).not.toHaveProperty('clientSecret');
});
it('knows where each one-press service signs in, and asks for no right to change things where it has the choice', () => {
  for (const s of CONNECTOR_SERVICES.filter((x) => x.setup === 'oauth')) {
    expect(new URL(s.signIn!.issuer).protocol, s.id).toBe('https:');
    for (const o of [s.signIn!.authorizationOrigin, s.signIn!.tokenOrigin]) expect(new URL(o).origin, s.id).toBe(o);
    expect((s.readScopes ?? []).filter((x) => /write|delete|manage|secret/.test(x)), s.id).toEqual([]);
  }
  expect(connectorServiceAt('https://mcp.linear.app/mcp')?.readScopes).toEqual(['read']);
  // It registers no client by itself: the owner's own is needed.
  expect(connectorServiceAt('https://mcp.asana.com/v2/command/mcp')?.setup).toBe('client');
});
it('asks Google for reading only, and tries one tool of each service its guided setup covers', () => {
  const google = CONNECTOR_SERVICES.filter((s) => s.setup === 'google');
  for (const s of google) {
    expect(s.readScopes?.length, s.id).toBeGreaterThan(0);
    expect(s.readScopes!.filter((x) => !/\.(readonly|freebusy|profile)$/.test(x)), s.id).toEqual([]);
    expect(!!s.tryTool, s.id).toBe(guidedByGoogle(s));
  }
  expect(google.filter((s) => !guidedByGoogle(s)).map((s) => s.id)).toEqual(['google-classroom']);
  const client = googleClient('1-a.apps.googleusercontent.com', 'GOCSPX-12345678');
  expect(parseConnectorOAuthClient(client)).toEqual(client);
});
