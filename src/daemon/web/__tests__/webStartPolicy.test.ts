import { describe, expect, it } from 'vitest';
import type { WebTlsConfig } from '../../../shared/web';
import type { WebPersistedState } from '../webStateStore';
import {
  decideWebStartPolicy,
  plaintextNetworkInputRefusal,
  resolveWebAllowPlaintextInput,
  resolveWebInlineImages,
  resolveWebStartGrants,
  resolveWebGitWriteLogin,
  type WebStartPolicyInput,
} from '../webStartPolicy';

const TLS: WebTlsConfig = {
  certPath: '/absolute/certificate.pem',
  keyPath: '/absolute/private-key.pem',
};

function previous(overrides: Partial<WebPersistedState> = {}): WebPersistedState {
  return {
    version: 1,
    enabled: true,
    port: 7681,
    host: '127.0.0.1',
    allowInput: false,
    allowUpload: false,
    allowedHosts: [],
    tailscale: false,
    token: 'previous-token',
    ...overrides,
  };
}

function decide(overrides: Partial<WebStartPolicyInput> = {}) {
  return decideWebStartPolicy({
    requestedTls: undefined,
    live: undefined,
    previous: previous(),
    previousTransportInvalid: false,
    host: '127.0.0.1',
    tailscale: false,
    newToken: false,
    ...overrides,
  });
}

describe('web start transport and credential policy', () => {
  it('keeps the token for ordinary HTTP-to-HTTP reconfiguration', () => {
    expect(decide({ requestedTls: false })).toEqual({
      tls: undefined,
      token: 'previous-token',
      rotateCredentials: false,
    });
  });

  it('keeps every paired device when a restarted daemon re-runs the same loopback server (SSH host)', () => {
    // The daemon came back (idle exit, crash, reboot) with nothing live, and
    // bootstrap re-runs `wmux web --allow-input` on the same loopback port.
    expect(decide({ live: undefined, previous: previous({ allowInput: true }) })).toEqual({
      tls: undefined,
      token: 'previous-token',
      rotateCredentials: false,
    });
    // Over a server that is still running, with the same flags: the same.
    const live = { tls: undefined, tailscale: false, host: '127.0.0.1', token: 'live-token' };
    expect(decide({ live })).toEqual({ tls: undefined, token: 'live-token', rotateCredentials: false });
  });

  it('preserves persisted native TLS for an option-only caller', () => {
    expect(decide({ previous: previous({ tls: TLS }) })).toEqual({
      tls: TLS,
      token: 'previous-token',
      rotateCredentials: false,
    });
  });

  it('rotates every credential on native HTTPS-to-HTTP downgrade', () => {
    expect(
      decide({ requestedTls: false, previous: previous({ tls: TLS }) }),
    ).toEqual({ tls: undefined, token: undefined, rotateCredentials: true });
  });

  it('rotates every credential on HTTP-to-native-HTTPS upgrade', () => {
    expect(decide({ requestedTls: TLS })).toEqual({
      tls: TLS,
      token: undefined,
      rotateCredentials: true,
    });
  });

  it('keeps credentials while moving between encrypted native and Tailscale fronts', () => {
    expect(
      decide({
        tailscale: true,
        previous: previous({ tls: TLS }),
      }),
    ).toEqual({ tls: undefined, token: 'previous-token', rotateCredentials: false });

    expect(
      decide({
        requestedTls: TLS,
        previous: previous({ tailscale: true }),
      }),
    ).toEqual({ tls: TLS, token: 'previous-token', rotateCredentials: false });
  });

  it('does not treat an exposed Tailscale backend as encrypted-only', () => {
    expect(
      decide({
        tailscale: true,
        host: '0.0.0.0',
        previous: previous({ tls: TLS }),
      }),
    ).toEqual({ tls: undefined, token: undefined, rotateCredentials: true });
  });

  it('rejects option-only fallback from malformed persisted TLS', () => {
    expect(() =>
      decide({
        previous: previous({ enabled: false }),
        previousTransportInvalid: true,
      }),
    ).toThrow('persisted web TLS configuration is invalid');
  });

  it('lets an explicit HTTP choice repair malformed TLS and rotates credentials', () => {
    expect(
      decide({
        requestedTls: false,
        previous: previous({ enabled: false }),
        previousTransportInvalid: true,
      }),
    ).toEqual({ tls: undefined, token: undefined, rotateCredentials: true });
  });

  it('rotates credentials when explicit native TLS repairs an invalid record', () => {
    expect(
      decide({
        requestedTls: TLS,
        previous: previous({ enabled: false }),
        previousTransportInvalid: true,
      }),
    ).toEqual({ tls: TLS, token: undefined, rotateCredentials: true });
  });

  it('uses the live transport and token when persisted state is stale', () => {
    expect(
      decide({
        previous: previous(),
        live: {
          tls: TLS,
          tailscale: false,
          host: '127.0.0.1',
          token: 'live-token',
        },
      }),
    ).toEqual({ tls: TLS, token: 'live-token', rotateCredentials: false });

    expect(
      decide({
        previous: previous({ tls: TLS }),
        live: {
          tls: undefined,
          tailscale: false,
          host: '127.0.0.1',
          token: 'live-http-token',
        },
      }),
    ).toEqual({
      tls: undefined,
      token: 'live-http-token',
      rotateCredentials: false,
    });
  });

  it('always rotates on --new-token without changing the transport', () => {
    expect(decide({ requestedTls: false, newToken: true })).toEqual({
      tls: undefined,
      token: undefined,
      rotateCredentials: true,
    });
  });

  it('leaves token generation to the server when disabled state has no token', () => {
    expect(
      decide({
        requestedTls: false,
        previous: previous({ enabled: false, token: '' }),
      }),
    ).toEqual({ tls: undefined, token: undefined, rotateCredentials: false });
  });

  it('rejects native TLS combined with Tailscale', () => {
    expect(() => decide({ requestedTls: TLS, tailscale: true })).toThrow(
      'native TLS cannot be combined with the Tailscale transport',
    );
  });
});

describe('web start grant resolution', () => {
  const liveGrants = {
    allowInput: false,
    allowUpload: true,
    allowTranscript: true,
    allowDangerousLaunch: true,
    allowGitWrite: true,
  };

  it('keeps the CLI contract: an absent grant is off unless the caller opts into inheritance', () => {
    expect(
      resolveWebStartGrants({ allowInput: true }, liveGrants, previous({ allowTranscript: true })),
    ).toEqual({
      allowInput: true,
      allowUpload: false,
      allowTranscript: false,
      allowDangerousLaunch: false,
      allowGitWrite: false,
    });
  });

  it('a desktop start over a running server keeps the grants it does not send', () => {
    expect(
      resolveWebStartGrants(
        { allowInput: true, allowUpload: false, inheritUnsetGrants: true },
        liveGrants,
        previous(),
      ),
    ).toEqual({
      allowInput: true,
      allowUpload: false,
      allowTranscript: true,
      allowDangerousLaunch: true,
      allowGitWrite: true,
    });
  });

  it('a desktop start with no live server inherits the persisted, still-enabled record', () => {
    expect(
      resolveWebStartGrants(
        { allowInput: false, inheritUnsetGrants: true },
        undefined,
        previous({ allowUpload: true, allowTranscript: true, allowDangerousLaunch: true }),
      ),
    ).toEqual({
      allowInput: false,
      allowUpload: true,
      allowTranscript: true,
      allowDangerousLaunch: true,
      allowGitWrite: false,
    });
  });

  it('inherits nothing from a record an operator stop has disabled', () => {
    expect(
      resolveWebStartGrants(
        { inheritUnsetGrants: true },
        undefined,
        previous({ enabled: false, allowTranscript: true, allowDangerousLaunch: true }),
      ),
    ).toEqual({
      allowInput: false,
      allowUpload: false,
      allowTranscript: false,
      allowDangerousLaunch: false,
      allowGitWrite: false,
    });
  });

  it('never coerces a non-boolean grant into a decision', () => {
    expect(
      resolveWebStartGrants(
        { allowTranscript: 'yes', allowDangerousLaunch: 1 },
        undefined,
        previous(),
      ),
    ).toEqual({
      allowInput: false,
      allowUpload: false,
      allowTranscript: false,
      allowDangerousLaunch: false,
      allowGitWrite: false,
    });
  });
});

describe('inline images switch (#1641)', () => {
  const on = { inlineImages: true };
  const off = { inlineImages: false };

  it('is on for a fresh server', () => {
    expect(resolveWebInlineImages(undefined, undefined, on)).toBe(true);
  });

  it('an explicit value always wins', () => {
    expect(resolveWebInlineImages(false, { inlineImages: true }, on)).toBe(false);
    expect(resolveWebInlineImages(true, { inlineImages: false }, off)).toBe(true);
  });

  it('a re-run that does not say keeps the running server\'s choice', () => {
    expect(resolveWebInlineImages(undefined, { inlineImages: false }, on)).toBe(false);
    expect(resolveWebInlineImages(undefined, { inlineImages: true }, off)).toBe(true);
  });

  it('with nothing running (a restart, or after --stop) the saved preference decides', () => {
    expect(resolveWebInlineImages(undefined, undefined, off)).toBe(false);
  });
});

describe('web start git write login', () => {
  it('takes an explicit login, keeps the running one, then the enabled record, and refuses a bad one', () => {
    expect(resolveWebGitWriteLogin('octo', { gitWriteLogin: 'other' }, previous())).toBe('octo');
    expect(resolveWebGitWriteLogin(undefined, { gitWriteLogin: 'other' }, previous({ gitWriteLogin: 'saved' }))).toBe('other');
    expect(resolveWebGitWriteLogin(undefined, undefined, previous({ gitWriteLogin: 'saved' }))).toBe('saved');
    expect(resolveWebGitWriteLogin(undefined, undefined, previous({ enabled: false, gitWriteLogin: 'saved' }))).toBeUndefined();
    expect(() => resolveWebGitWriteLogin('not a login', undefined, previous())).toThrow();
    expect(() => resolveWebGitWriteLogin(42, undefined, previous())).toThrow();
  });
});

describe('plain-HTTP network input refusal', () => {
  const refuse = (o: Partial<Parameters<typeof plaintextNetworkInputRefusal>[0]> = {}) =>
    plaintextNetworkInputRefusal({ host: '0.0.0.0', tls: undefined, allowInput: true, allowPlaintextInput: false, ...o });

  it('refuses input on a wildcard or LAN bind over plain HTTP', () => {
    expect(refuse()).toMatch(/plain HTTP/);
    expect(refuse({ host: '192.168.1.5' })).toMatch(/192\.168\.1\.5/);
    expect(refuse({ host: '::' })).not.toBeNull();
  });

  it('allows loopback, native TLS, read-only, and the explicit opt-in', () => {
    expect(refuse({ host: '127.0.0.1' })).toBeNull();
    expect(refuse({ host: '::1' })).toBeNull();
    expect(refuse({ tls: TLS })).toBeNull();
    expect(refuse({ allowInput: false })).toBeNull();
    expect(refuse({ allowPlaintextInput: true })).toBeNull();
  });

  it('names the ways forward', () => {
    expect(refuse()).toContain('--allow-plaintext-input');
    expect(refuse()).toContain('--tls-cert');
  });
});

describe('plain-HTTP input opt-in resolution', () => {
  it('an explicit value wins', () => {
    expect(resolveWebAllowPlaintextInput(true, undefined, previous())).toBe(true);
    expect(resolveWebAllowPlaintextInput(false, { allowPlaintextInput: true }, previous({ allowPlaintextInput: true }))).toBe(false);
  });

  it('otherwise keeps the running server, else the still-enabled record', () => {
    expect(resolveWebAllowPlaintextInput(undefined, { allowPlaintextInput: true }, previous())).toBe(true);
    expect(resolveWebAllowPlaintextInput(undefined, { allowPlaintextInput: false }, previous({ allowPlaintextInput: true }))).toBe(false);
    expect(resolveWebAllowPlaintextInput(undefined, undefined, previous({ allowPlaintextInput: true }))).toBe(true);
    expect(resolveWebAllowPlaintextInput(undefined, undefined, previous({ enabled: false, allowPlaintextInput: true }))).toBe(false);
    expect(resolveWebAllowPlaintextInput(undefined, undefined, previous())).toBe(false);
  });
});
