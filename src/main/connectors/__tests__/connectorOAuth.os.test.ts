import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectorOAuth, scopeToAsk } from '../connectorOAuth';
import { ConnectorOAuthStore } from '../oauthStore';
import type { Connector } from '../../../shared/botConnector';
import type { ConnectorService } from '../../../shared/connectorServices';
import type { SecretCrypto } from '../../factory/secretStore';

const resources: Array<() => void> = [];
afterEach(() => { for (const clean of resources.splice(0).reverse()) clean(); });
const crypto: SecretCrypto = { state: () => 'ok', encrypt: (s) => Buffer.from(Buffer.from(s).toString('base64')), decrypt: (b) => Buffer.from(b.toString(), 'base64').toString() };
type Answer = { status: number; body?: unknown } | 'silent';
async function fixture(timeoutMs?: number, scopes: { offered?: string[]; revocation?: string; page?: string; auth?: string[]; read?: string[]; readsOnly?: true; granted?: string; known?: Partial<NonNullable<ConnectorService['signIn']>> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-oauth-'));
  resources.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  let origin = '';
  let challenge = '';
  let redirect = '';
  let refreshes = 0;
  let registrations = 0;
  let registeredScope: string | undefined;
  const revoked: Array<Record<string, string>> = [];
  let revoke: (n: number) => Answer = () => ({ status: 200 });
  let registrationExtra: Record<string, unknown> = {};
  let mode: 'ok' | 'invalid-grant' | 'delay' = 'ok';
  let cutToken: (() => void) | undefined;
  let finishToken: (() => void) | undefined;
  let tokenStarted!: () => void;
  const tokenRequest = new Promise<void>((r) => { tokenStarted = r; });
  const server: Server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const send = (body: unknown) => res.end(JSON.stringify(body));
    if (req.url?.startsWith('/.well-known/oauth-protected-resource')) return send({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: scopes.offered ?? ['read'] });
    if (req.url?.startsWith('/.well-known/oauth-authorization-server')) return send({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, ...(scopes.revocation ? { revocation_endpoint: scopes.revocation.replace('ORIGIN', origin) } : {}), response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: scopes.auth ?? ['none'], authorization_response_iss_parameter_supported: true });
    let body = ''; for await (const b of req) body += b;
    if (req.url === '/register') { registrations++; const metadata = JSON.parse(body); registeredScope = metadata.scope; redirect = metadata.redirect_uris[0]; return send({ ...metadata, client_id: 'test-client', ...registrationExtra }); }
    if (req.url === '/revoke') { revoked.push({ ...Object.fromEntries(new URLSearchParams(body)), ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) }); const answer = revoke(revoked.length - 1); if (answer !== 'silent') { res.statusCode = answer.status; send(answer.body ?? {}); } return; }
    if (req.url === '/token') {
      tokenStarted();
      const params = new URLSearchParams(body);
      if (params.get('resource') !== `${origin}/mcp`) { res.statusCode = 400; return send({ error: 'invalid_target' }); }
      if (params.get('grant_type') === 'authorization_code') {
        if (params.get('code') !== 'test-code' || createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') !== challenge || params.get('redirect_uri') !== redirect) { res.statusCode = 400; return send({ error: 'invalid_grant' }); }
      } else refreshes++;
      if (mode === 'invalid-grant') { res.statusCode = 400; return send({ error: 'invalid_grant' }); }
      const finish = () => send({ access_token: `access-token-${refreshes}`, token_type: 'Bearer', refresh_token: `refresh-token-${refreshes}`, expires_in: 3600, ...(scopes.granted && refreshes === 0 ? { scope: scopes.granted } : {}) });
      if (mode === 'delay') { finishToken = finish; cutToken = () => req.socket.destroy(); return; }
      finish(); return;
    }
    res.statusCode = 404; send({});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  resources.push(() => { server.closeAllConnections(); server.close(); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let connector: Connector | undefined = { id: 'con-12345678', name: 'test-service', transport: 'http', remote: { url: `${origin}/mcp`, headers: {} }, secrets: [], tools: { mode: 'listed', allowed: [] }, scope: { kind: 'bots', botIds: [] }, offFor: [], enabled: true, createdAt: 1, updatedAt: 1 };
  let opened!: (url: URL) => Promise<void>;
  const store = new ConnectorOAuthStore(dir, crypto);
  const service = () => (scopes.read || scopes.known || scopes.page ? { ...(scopes.page ? { accessPage: scopes.page } : {}), ...(scopes.read ? { readScopes: scopes.read } : {}), ...(scopes.readsOnly ? { readsOnly: true as const } : {}), ...(scopes.known ? { signIn: { issuer: origin, authorizationOrigin: origin, tokenOrigin: origin, ...scopes.known } } : {}) } : undefined);
  const manager = new ConnectorOAuth({ timeoutMs, revokeTimeoutMs: 300, service, store, getConnector: () => connector, openBrowser: async (raw) => {
    const url = new URL(raw); challenge = url.searchParams.get('code_challenge') ?? '';
    await opened(url);
  } });
  let approve = true;
  const approval = setInterval(() => { if (approve && manager.status('con-12345678').status === 'confirm') manager.approve('con-12345678', manager.status('con-12345678').consent!.id); }, 5);
  resources.push(() => { clearInterval(approval); manager.dispose(); });
  const callback = async (url: URL, overrides: Record<string, string> = {}) => {
    const target = new URL(url.searchParams.get('redirect_uri') ?? '');
    target.search = new URLSearchParams({ state: url.searchParams.get('state') ?? '', code: 'test-code', iss: origin, ...overrides }).toString();
    return fetch(target);
  };
  opened = async (url) => { await callback(url); };
  return { manager, store, setApprove: (value: boolean) => { approve = value; }, dir, origin, callback, tokenRequest, id: 'con-12345678', setOpen: (fn: typeof opened) => { opened = fn; }, setMode: (value: typeof mode) => { mode = value; }, setRegistration: (value: Record<string, unknown>) => { registrationExtra = value; }, release: () => finishToken?.(), remove: () => { connector = undefined; }, change: (c: Partial<Connector>) => { if (connector) connector = { ...connector, ...c }; }, getConnector: () => connector, refreshes: () => refreshes, registrations: () => registrations, registeredScope: () => registeredScope, revoked, /** The service turned the tokens over, and its answer never arrives. */ cut: () => cutToken?.(), setRevoke: (value: typeof revoke) => { revoke = value; } };
}
it('authorizes with state and PKCE, persists encrypted credentials and refreshes after restart', async () => {
  const f = await fixture();
  expect(await f.manager.connect(f.id)).toEqual({ status: 'authorized' });
  expect(f.manager.status(f.id)).toEqual({ status: 'authorized' });
  expect(fs.readFileSync(path.join(f.dir, `${f.id}.json`), 'utf8')).not.toContain('access-token');
  const saved = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, { ...saved, expiresAt: 0 });
  const restarted = new ConnectorOAuth({ store: new ConnectorOAuthStore(f.dir, crypto), getConnector: f.getConnector, openBrowser: async () => { throw new Error('Must not open browser for refresh'); } });
  expect(await restarted.accessToken(f.id)).toBe('access-token-1');
  expect(f.refreshes()).toBe(1);
  expect(restarted.disconnect(f.id)).toEqual({ status: 'signed-out', ended: 'asking' });
  expect(f.store.read(f.id, `${f.origin}/mcp`)).toBeUndefined();
});
it('ignores wrong state and issuer before accepting the one valid callback', async () => {
  const f = await fixture();
  f.setOpen(async (url) => {
    expect((await f.callback(url, { state: 'wrong' })).status).toBe(400);
    expect((await f.callback(url, { iss: 'https://wrong.example' })).status).toBe(400);
    expect((await f.callback(url)).status).toBe(200);
    expect((await f.callback(url)).status).toBe(400);
  });
  expect(await f.manager.connect(f.id)).toEqual({ status: 'authorized' });
});
it('does not persist a late token after disconnect or deletion', async () => {
  for (const remove of [false, true]) {
    const f = await fixture(); f.setMode('delay');
    const pending = f.manager.connect(f.id);
    await f.tokenRequest;
    if (remove) f.remove(); else f.manager.disconnect(f.id);
    f.release();
    expect(await pending).toEqual({ status: 'failed' });
    expect(f.store.read(f.id, `${f.origin}/mcp`)).toBeUndefined();
  }
});
it('cancels browser waiting without storing a token and refuses overlapping attempts', async () => {
  const f = await fixture();
  f.setOpen(async () => {
    expect(await f.manager.connect(f.id)).toEqual({ status: 'busy' });
    f.manager.cancel(f.id);
  });
  expect(await f.manager.connect(f.id)).toEqual({ status: 'failed' });
  expect(f.store.read(f.id, `${f.origin}/mcp`)).toBeUndefined();
});
it('never uses an expired token after refresh refusal or silently opens a browser', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  const saved = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, { ...saved, expiresAt: 0 }); f.setMode('invalid-grant');
  f.setOpen(async () => { throw new Error('Unexpected browser'); });
  await expect(f.manager.accessToken(f.id)).rejects.toThrow();
  expect(f.manager.status(f.id)).toEqual({ status: 'expired' });
});
it('renews a token the service did not take, and knows when the sign-in is over', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  expect(await f.manager.accessToken(f.id)).toBe('access-token-0');
  expect(await f.manager.accessToken(f.id, 'access-token-0')).toBe('access-token-1');
  // Said of an older one: the new one is not renewed for it.
  expect(await f.manager.accessToken(f.id, 'access-token-0')).toBe('access-token-1');
  f.setMode('invalid-grant');
  await expect(f.manager.accessToken(f.id, 'access-token-1')).rejects.toThrow();
  expect(f.manager.refusedByService(f.id)).toBe(true);
  f.setMode('ok'); await f.manager.connect(f.id);
  expect(f.manager.refusedByService(f.id)).toBe(false);
  // None to renew it with.
  const saved = f.store.read(f.id, null)!;
  f.store.write(f.id, { ...saved, tokens: { ...saved.tokens, refresh_token: undefined } });
  // One 401 may be a slip: the same token once more, and nobody's sign-in ends.
  expect(await f.manager.accessToken(f.id, saved.tokens.access_token)).toBe(saved.tokens.access_token);
  expect(f.manager.refusedByService(f.id)).toBe(false);
  // Said of a token that is not the stored one any more: nothing ends.
  f.manager.notTakenAgain(f.id, 'an-older-one');
  expect(f.manager.refusedByService(f.id)).toBe(false);
  f.manager.notTakenAgain(f.id, saved.tokens.access_token);
  expect(f.manager.refusedByService(f.id)).toBe(true);
});

it('refuses plaintext storage and binds records to their saved endpoint', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  expect(f.store.read(f.id, 'https://different.example/mcp')).toBeUndefined();
  const locked = new ConnectorOAuthStore(f.dir, { ...crypto, state: () => 'basic_text' });
  expect(() => locked.read(f.id, `${f.origin}/mcp`)).toThrow();
});

it('expires an abandoned authorization and reports persistence failure without claiming success', async () => {
  const timed = await fixture(1000);
  timed.setOpen(async () => undefined);
  expect(await timed.manager.connect(timed.id)).toEqual({ status: 'failed' });
  expect(timed.store.read(timed.id, `${timed.origin}/mcp`)).toBeUndefined();
  const broken = await fixture();
  broken.setOpen(async (url) => {
    fs.rmSync(broken.dir, { recursive: true }); fs.writeFileSync(broken.dir, 'not a directory');
    await broken.callback(url);
  });
  expect(await broken.manager.connect(broken.id)).toEqual({ status: 'failed' });
});

it('does not let a registration response weaken mandatory callback issuer validation', async () => {
  const f = await fixture();
  f.setRegistration({ issuer: f.origin, authorization_endpoint: `${f.origin}/authorize`, authorization_response_iss_parameter_supported: false });
  f.setOpen(async (url) => {
    const target = new URL(url.searchParams.get('redirect_uri') ?? '');
    target.search = new URLSearchParams({ state: url.searchParams.get('state') ?? '', code: 'test-code' }).toString();
    expect((await fetch(target)).status).toBe(400);
    await f.callback(url);
  });
  expect(await f.manager.connect(f.id)).toEqual({ status: 'authorized' });
});

it('requires consent before registration or browser launch and binds it to the resource and issuer', async () => {
  const f = await fixture(); f.setApprove(false);
  const opened = vi.fn(); f.setOpen(opened);
  const pending = f.manager.connect(f.id);
  await vi.waitFor(() => expect(f.manager.status(f.id)).toEqual({ status: 'confirm', consent: { id: expect.any(String), resource: `${f.origin}/mcp`, issuer: f.origin, authorizationOrigin: f.origin } }), { timeout: 5000 });
  f.manager.approve(f.id, 'stale-confirmation');
  expect(f.manager.status(f.id).status).toBe('confirm');
  expect(opened).not.toHaveBeenCalled();
  expect(f.registrations()).toBe(0);
  f.manager.cancel(f.id);
  expect(await pending).toEqual({ status: 'failed' });
  expect(f.store.read(f.id, `${f.origin}/mcp`)).toBeUndefined();
});
it('purges removed and changed endpoints, including orphaned records after restart', async () => {
  for (const removed of [false, true]) {
    const f = await fixture(); await f.manager.connect(f.id);
    const original = f.getConnector()!.remote!.url;
    if (removed) f.remove(); else f.getConnector()!.remote!.url += '/changed';
    const revision = f.manager.revision(f.id);
    f.manager.reconcile();
    expect(f.manager.revision(f.id)).toBeGreaterThan(revision);
    expect(f.store.ids()).toEqual([]);
    if (!removed) { f.getConnector()!.remote!.url = original; expect(await f.manager.accessToken(f.id)).toBeUndefined(); }
  }
  const f = await fixture(); await f.manager.connect(f.id); f.remove();
  const restarted = new ConnectorOAuth({ store: f.store, getConnector: f.getConnector, openBrowser: async () => undefined });
  restarted.reconcile(); expect(f.store.ids()).toEqual([]);
});

it('revokes persisted OAuth when the library switches to static credentials', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  f.getConnector()!.remote!.headers.Authorization = 'Bearer static';
  f.manager.reconcile();
  expect(f.store.ids()).toEqual([]);
  delete f.getConnector()!.remote!.headers.Authorization;
  expect(await f.manager.accessToken(f.id)).toBeUndefined();
});

it('preserves encrypted records on transient keychain and decryption failures, but still revokes definitive edits', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  let locked = true; let broken = false;
  const store = new ConnectorOAuthStore(f.dir, { ...crypto, state: () => locked ? 'unavailable' : 'ok', decrypt: (value) => { if (broken) throw new Error('Keychain denied'); return crypto.decrypt(value); } });
  const restarted = new ConnectorOAuth({ store, getConnector: f.getConnector, openBrowser: async () => undefined });
  restarted.reconcile(); expect(store.ids()).toEqual([f.id]);
  locked = false; broken = true;
  restarted.reconcile(); expect(store.ids()).toEqual([f.id]);
  await expect(restarted.accessToken(f.id)).rejects.toThrow();
  broken = false;
  expect(await restarted.accessToken(f.id)).toBe('access-token-0');
  locked = true;
  f.getConnector()!.remote!.url += '/changed';
  restarted.reconcile(); expect(store.ids()).toEqual([]);
});

it('still revokes known endpoint changes when the credential directory cannot be listed', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  const listing = vi.spyOn(f.store, 'ids').mockImplementation(() => { throw new Error('Temporary directory read failure'); });
  f.manager.reconcile();
  expect(await f.manager.accessToken(f.id)).toBe('access-token-0');
  f.getConnector()!.remote!.url += '/changed';
  f.manager.reconcile();
  listing.mockRestore(); expect(f.store.ids()).toEqual([]);
});

it('shares one refresh between concurrent callers, never opening a browser for it', async () => {
  const f = await fixture(); await f.manager.connect(f.id);
  const saved = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, { ...saved, expiresAt: 0 }); f.setMode('delay');
  f.setOpen(async () => { throw new Error('Unexpected browser'); });
  const first = f.manager.accessToken(f.id);
  const second = f.manager.accessToken(f.id);
  await vi.waitFor(() => expect(f.refreshes()).toBe(1), { timeout: 10_000 });
  f.release();
  expect(await first).toBe('access-token-1');
  expect(await second).toBe('access-token-1');
  expect(f.refreshes()).toBe(1);
});

it('says whether a sign-in is stored and tells listeners when one is replaced or removed', async () => {
  const f = await fixture();
  const bumped: string[] = [];
  const off = f.manager.onRevision((id) => bumped.push(id));
  expect(f.manager.hasRecord(f.id)).toBe(false);
  await f.manager.connect(f.id);
  expect(f.manager.hasRecord(f.id)).toBe(true);
  expect(bumped).toEqual([f.id]);
  f.manager.disconnect(f.id);
  expect(f.manager.hasRecord(f.id)).toBe(false);
  expect(bumped).toEqual([f.id, f.id]);
  off();
  await f.manager.connect(f.id);
  expect(bumped).toHaveLength(2);
  const unavailable = vi.spyOn(f.store, 'available').mockReturnValue(false);
  expect(f.manager.hasRecord(f.id)).toBe('unknown');
  unavailable.mockRestore();
});

const ALL = ['read', 'write', 'delete', 'offline_access'];
const askedOf = async (f: Awaited<ReturnType<typeof fixture>>, changes = false) => {
  let asked: string | null = null;
  f.setOpen(async (url) => { asked = url.searchParams.get('scope'); await f.callback(url); });
  const result = await f.manager.connect(f.id, undefined, changes);
  return { asked, result };
};
it('asks a service with separate reading rights for those only, or for all when the owner wants changes too', async () => {
  const f = await fixture(undefined, { offered: ALL, read: ['read', 'offline_access', 'gone'] });
  expect(await askedOf(f)).toEqual({ asked: 'read offline_access', result: { status: 'authorized' } });
  expect(f.registeredScope()).toBe('read offline_access');
  expect(await askedOf(f, true)).toEqual({ asked: ALL.join(' '), result: { status: 'authorized', changes: true } });
  expect(f.registeredScope()).toBe(ALL.join(' '));
  const other = await fixture(undefined, { offered: ALL });
  expect((await askedOf(other)).asked).toBe(ALL.join(' '));
});
it('reads a sign-in from before the rights were noted as one that may change things, so the next one keeps them', async () => {
  const f = await fixture(undefined, { offered: ALL, read: ['read'] });
  await askedOf(f, true);
  const { askedScope: _a, changes: _c, ...old } = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, old);
  expect(f.manager.status(f.id)).toEqual({ status: 'authorized', changes: true });
});
it('never asks an address that only reads for more', async () => {
  const f = await fixture(undefined, { offered: ['read', 'secrets:read'], read: ['read'], readsOnly: true });
  expect(await askedOf(f, true)).toEqual({ asked: 'read', result: { status: 'authorized' } });
  // One from before may hold it: said, and gone with the next sign-in.
  const { askedScope: _a, ...old } = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, old);
  expect(f.manager.status(f.id)).toEqual({ status: 'authorized', older: true });
  expect((await askedOf(f)).result).toEqual({ status: 'authorized' });
});
it('starts no sign-in when the service offers none of the reading rights any more', async () => {
  const f = await fixture(undefined, { offered: ['write', 'offline_access'], read: ['read', 'offline_access'] });
  expect(await askedOf(f)).toEqual({ asked: null, result: { status: 'failed' } });
});
it('says which rights the service gave beyond the ones asked for, also after a refresh', async () => {
  const f = await fixture(undefined, { offered: ALL, read: ['read'], granted: 'read write openid' });
  expect((await askedOf(f)).result).toEqual({ status: 'authorized', wider: ['write'] });
  const saved = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, { ...saved, expiresAt: 0 });
  expect(await f.manager.accessToken(f.id)).toBe('access-token-1');
  expect(f.manager.status(f.id)).toEqual({ status: 'authorized', wider: ['write'] });
});
it.each([
  ['exactly the known addresses', {}, false],
  ['another issuer', { issuer: 'https://issuer.example' }, true],
  ['another sign-in page', { authorizationOrigin: 'https://login.example' }, true],
  ['another token address', { tokenOrigin: 'https://tokens.example' }, true],
])('with %s: asks about the addresses first = %s', async (_what, known, asks) => {
  const f = await fixture(undefined, { known });
  f.setApprove(false);
  const pending = f.manager.connect(f.id);
  if (asks) {
    await vi.waitFor(() => expect(f.manager.status(f.id).status).toBe('confirm'), { timeout: 5_000 });
    f.manager.cancel(f.id);
  }
  expect(await pending).toEqual({ status: asks ? 'failed' : 'authorized' });
});
it.each([
  ['given to a bot', { scope: { kind: 'bots', botIds: ['bot-00000001'] }, updatedAt: 9 }, true],
  ['with other tools', { tools: { mode: 'listed', allowed: ['read'] } }, true],
  ['at another address', { remote: { url: 'https://other.example/mcp', headers: {} } }, false],
] as Array<[string, Partial<Connector>, boolean]>)('a refresh under way, the connection %s: the new tokens are kept = %s', async (_what, change, kept) => {
  const f = await fixture(); await f.manager.connect(f.id);
  const saved = f.store.read(f.id, `${f.origin}/mcp`)!;
  f.store.write(f.id, { ...saved, expiresAt: 0 }); f.setMode('delay');
  const token = f.manager.accessToken(f.id).catch(() => 'refused');
  await vi.waitFor(() => expect(f.refreshes()).toBe(1), { timeout: 5_000 });
  f.change(change); f.manager.reconcile(); f.release();
  expect(await token).toBe(kept ? 'access-token-1' : 'refused');
  expect(f.store.read(f.id, `${f.origin}/mcp`)?.tokens.refresh_token).toBe(kept ? 'refresh-token-1' : undefined);
});
it('asks to stay signed in where the service offers it, wherever it says so', () => {
  const reads = { readScopes: ['read'] };
  expect(scopeToAsk(reads, false, ['read', 'write'], ['read', 'offline_access'])).toBe('read offline_access');
  expect(scopeToAsk(reads, false, undefined, undefined)).toBe('read');
  expect(scopeToAsk(undefined, false, ['openid'], ['openid', 'offline_access'])).toBe('openid offline_access');
  expect(scopeToAsk(undefined, false, undefined, ['offline_access'])).toBeUndefined();
});
it('names at most ten further rights, shortened, and counts the rest', async () => {
  const many = Array.from({ length: 12 }, (_, i) => `right-${i}-${'x'.repeat(i === 0 ? 90 : 1)}`);
  const f = await fixture(undefined, { granted: ['read', 'https://www.googleapis.com/auth/userinfo.email', ...many].join(' ') });
  const { wider, widerMore } = (await askedOf(f)).result;
  expect(wider).toHaveLength(10);
  expect(wider![0]).toBe(`${many[0].slice(0, 60)}…`);
  expect(widerMore).toBe(2);
});

const REVOKES = { revocation: 'ORIGIN/revoke' };
type Fix = Awaited<ReturnType<typeof fixture>>;
const said = async (f: Fix) => { await vi.waitFor(() => expect(f.manager.status(f.id).ended).not.toBe('asking'), { timeout: 5_000 }); return f.manager.status(f.id); };
it('ends a sign-in here and at the service, the lasting token first', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  // Gone here before the service was asked.
  expect(f.manager.disconnect(f.id)).toEqual({ status: 'signed-out', ended: 'asking' });
  expect(f.store.read(f.id, null)).toBeUndefined();
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'yes' });
  await vi.waitFor(() => expect(f.revoked).toHaveLength(2), { timeout: 5_000 });
  expect(f.revoked).toEqual([
    { token: 'refresh-token-0', token_type_hint: 'refresh_token', client_id: 'test-client' },
    { token: 'access-token-0', token_type_hint: 'access_token', client_id: 'test-client' },
  ]);
  // Kept for the row until the next sign-in.
  expect(f.manager.disconnect(f.id)).toEqual({ status: 'signed-out', ended: 'yes' });
  expect(await f.manager.connect(f.id)).toEqual({ status: 'authorized' });
});
it('takes the lasting token as ended whatever the service says of the other', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  f.setRevoke((n) => (n === 0 ? { status: 200 } : { status: 400, body: { error: 'invalid_token' } }));
  f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'yes' });
});
it.each([
  ['no address for it', {}, { status: 200 }, 0],
  ['an address on another host', { revocation: 'https://elsewhere.example/revoke' }, { status: 200 }, 0],
  ['a refusal', REVOKES, { status: 400, body: { error: 'invalid_request' } }, 2],
  ['no answer', REVOKES, 'silent', 1],
] as const)('says the service did not confirm when it has %s, and is signed out here', async (_what, opts, answer, asked) => {
  const f = await fixture(undefined, { ...opts }); await f.manager.connect(f.id);
  f.setRevoke(() => answer as Answer);
  f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'unconfirmed' });
  expect(f.revoked).toHaveLength(asked);
});
it('proves the client as it did at the token address', async () => {
  const f = await fixture(undefined, { ...REVOKES, auth: ['client_secret_basic'] });
  f.setRegistration({ client_secret: 'ab+c/d=' });
  await f.manager.connect(f.id); f.manager.disconnect(f.id); await said(f);
  expect(f.revoked[0]).toEqual({ token: 'refresh-token-0', token_type_hint: 'refresh_token', authorization: `Basic ${Buffer.from('test-client:ab+c/d=').toString('base64')}` });
  const g = await fixture(undefined, { ...REVOKES, auth: ['client_secret_post'] });
  g.setRegistration({ client_secret: 'ab+c/d=' });
  await g.manager.connect(g.id); g.manager.disconnect(g.id); await said(g);
  expect(g.revoked[0]).toMatchObject({ client_id: 'test-client', client_secret: 'ab+c/d=' });
});
it('ends the tokens a refresh under way brings, and a new sign-in waits for that', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  const saved = f.store.read(f.id, null)!;
  f.store.write(f.id, { ...saved, expiresAt: 0 }); f.setMode('delay');
  const token = f.manager.accessToken(f.id).catch(() => 'refused');
  await vi.waitFor(() => expect(f.refreshes()).toBe(1), { timeout: 5_000 });
  expect(f.manager.disconnect(f.id)).toEqual({ status: 'signed-out', ended: 'asking' });
  expect(f.manager.status(f.id)).toEqual({ status: 'signed-out', ended: 'asking' });
  const again = f.manager.connect(f.id);
  expect(f.manager.status(f.id).status).toBe('authorizing');
  f.setMode('ok'); f.release();
  expect(await again).toEqual({ status: 'authorized' });
  expect(await token).toBe('refused');
  expect(f.revoked.map((r) => r.token)).toEqual(['refresh-token-1', 'access-token-1']);
  expect(f.store.read(f.id, null)?.tokens.access_token).toBeDefined();
});
it('a sign-in that waits for an ending can be canceled', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  f.setRevoke(() => 'silent'); f.manager.disconnect(f.id);
  const again = f.manager.connect(f.id);
  expect(f.manager.cancel(f.id).status).toBe('signed-out');
  expect((await again).status).toBe('signed-out');
  expect(f.store.read(f.id, null)).toBeUndefined();
});
it('does not ask the service when another connection signs in with the same client of the owner', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  const saved = f.store.read(f.id, null)!;
  const own = { ...saved, suppliedClient: { clientId: 'test-client', issuer: f.origin, tokenEndpoint: `${f.origin}/token`, callbackPort: 42813, tokenAuthMethod: 'none' as const } };
  f.store.write(f.id, own); f.store.write('con-87654321', { ...own, endpoint: 'https://calendar.example/mcp' });
  f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'shared' });
  expect(f.revoked).toEqual([]);
});
it('a connection that is removed is ended at the service too', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  f.remove(); f.manager.reconcile();
  await vi.waitFor(() => expect(f.revoked).toHaveLength(2), { timeout: 5_000 });
});
it.each(['during', 'before'] as const)('does not take a yes for the old token when a refresh %s Disconnect brought no answer', async (when) => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  f.store.write(f.id, { ...f.store.read(f.id, null)!, expiresAt: 0 }); f.setMode('delay');
  const token = f.manager.accessToken(f.id).catch(() => 'refused');
  await vi.waitFor(() => expect(f.refreshes()).toBe(1), { timeout: 5_000 });
  if (when === 'during') f.manager.disconnect(f.id);
  f.cut(); await token;
  if (when === 'before') f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'unconfirmed' });
  expect(await token).toBe('refused');
  // Asked all the same.
  expect(f.revoked[0]?.token).toBe('refresh-token-0');
  // The next sign-in starts clean.
  f.setMode('ok'); await f.manager.connect(f.id); f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'yes' });
});
it.each(['cancel', 'disconnect', 'remove'] as const)('ends what the service gave for a code after %s, and a new sign-in waits for that', async (how) => {
  const f = await fixture(undefined, REVOKES); f.setMode('delay');
  const pending = f.manager.connect(f.id);
  await f.tokenRequest;
  if (how === 'remove') f.remove(); else f.manager[how](f.id);
  const again = how === 'remove' ? undefined : f.manager.connect(f.id);
  f.setMode('ok'); f.release();
  expect(await pending).toEqual({ status: 'failed' });
  if (again) expect(await again).toEqual({ status: 'authorized' });
  expect(f.revoked.map((r) => r.token)).toEqual(['refresh-token-0', 'access-token-0']);
  expect(!!f.store.read(f.id, null)).toBe(!!again);
});
it.each([[200, 'yes'], [503, 'unconfirmed']] as const)('says what came of a code\'s tokens after the connection is gone (%s), and nothing when none came', async (status, ended) => {
  const f = await fixture(undefined, { ...REVOKES, page: 'https://service.example/apps' }); f.setMode('delay'); f.setRevoke(() => ({ status }));
  const pending = f.manager.connect(f.id);
  await f.tokenRequest;
  f.remove(); f.manager.reconcile();
  expect(f.manager.disconnect(f.id)).toMatchObject({ ended: 'asking' });
  f.setMode('ok'); f.release(); await pending;
  expect(f.manager.status(f.id)).toEqual({ status: 'signed-out', ended, page: 'https://service.example/apps' });
  const g = await fixture(undefined, REVOKES);
  g.setOpen(async () => { g.manager.disconnect(g.id); });
  await g.manager.connect(g.id);
  expect(g.manager.status(g.id)).toEqual({ status: 'signed-out' });
});
it('counts a client a service gives to everyone as shared too', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  f.store.write('con-87654321', { ...f.store.read(f.id, null)!, endpoint: 'https://other.example/mcp' });
  f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'shared' });
  expect(f.revoked).toEqual([]);
});
it('a refresh stores where an earlier sign-in can be ended', async () => {
  const f = await fixture(undefined, REVOKES); await f.manager.connect(f.id);
  const { revocation: _none, ...earlier } = f.store.read(f.id, null)!;
  f.store.write(f.id, { ...earlier, expiresAt: 0 });
  await f.manager.accessToken(f.id);
  expect(f.store.read(f.id, null)?.revocation).toEqual({ url: `${f.origin}/revoke`, auth: 'none' });
  f.manager.disconnect(f.id);
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'yes' });
});
it('still tells of a removed connection, with the page of its service', async () => {
  const f = await fixture(undefined, { ...REVOKES, page: 'https://service.example/apps' }); await f.manager.connect(f.id);
  f.setRevoke(() => ({ status: 503 }));
  f.remove(); f.manager.reconcile();
  expect(await said(f)).toEqual({ status: 'signed-out', ended: 'unconfirmed', page: 'https://service.example/apps' });
});
