import { describe, expect, it } from 'vitest';
import { plaintextInputRefusal, type PreviousWebShape, type WebStartPlan } from '../webStartPlan';

type Plan = Pick<WebStartPlan, 'explicitHost' | 'expose' | 'tls' | 'grants'>;

function plan(over: Partial<Plan> & { allowInput?: boolean } = {}): Plan {
  const { allowInput = true, ...rest } = over;
  return {
    explicitHost: undefined,
    expose: true,
    tls: false,
    grants: { allowInput, allowUpload: false, allowTranscript: false, allowDangerousLaunch: false, allowGitWrite: false },
    ...rest,
  };
}

function previous(over: Partial<PreviousWebShape> = {}): PreviousWebShape {
  return {
    port: 7681,
    host: '0.0.0.0',
    tailscale: false,
    allowedHosts: [],
    tls: false,
    allowInput: true,
    allowUpload: false,
    allowTranscript: false,
    allowDangerousLaunch: false,
    allowGitWrite: false,
    ...over,
  };
}

const TLS = { certPath: '/c.pem', keyPath: '/k.pem' };

describe('plaintextInputRefusal', () => {
  it('refuses input on an exposed plain-HTTP bind', () => {
    expect(plaintextInputRefusal(['--expose', '--allow-input'], plan(), undefined)).toMatch(/plain HTTP/);
  });

  it('refuses a specific non-loopback --host too', () => {
    expect(plaintextInputRefusal([], plan({ explicitHost: '192.168.1.5', expose: false }), undefined)).not.toBeNull();
  });

  it('allows it with the explicit opt-in flag', () => {
    expect(plaintextInputRefusal(['--expose', '--allow-input', '--allow-plaintext-input'], plan(), undefined)).toBeNull();
  });

  it('allows native TLS, requested now or kept from the running server', () => {
    expect(plaintextInputRefusal([], plan({ tls: TLS }), undefined)).toBeNull();
    expect(plaintextInputRefusal([], plan({ tls: undefined }), previous({ tls: true }))).toBeNull();
  });

  it('refuses when --no-tls drops the running server\'s TLS', () => {
    expect(plaintextInputRefusal(['--no-tls'], plan({ tls: false }), previous({ tls: true, allowInput: false }))).not.toBeNull();
  });

  it('allows loopback and read-only servers', () => {
    expect(plaintextInputRefusal([], plan({ expose: false }), undefined)).toBeNull();
    expect(plaintextInputRefusal([], plan({ allowInput: false }), undefined)).toBeNull();
  });

  it('keeps a server already serving input over plain HTTP on an option-only re-run', () => {
    expect(plaintextInputRefusal(['--allow-upload'], plan({ explicitHost: '0.0.0.0', expose: false, tls: undefined }), previous())).toBeNull();
  });

  it('refuses turning input on for a running read-only plain-HTTP server', () => {
    expect(plaintextInputRefusal(['--allow-input'], plan({ explicitHost: '0.0.0.0', expose: false, tls: undefined }), previous({ allowInput: false }))).not.toBeNull();
  });
});
