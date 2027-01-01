// @vitest-environment jsdom
// "Connect a PC…": one dialog, three tabs. Opening it or showing a tab changes
// nothing: it starts on Invite only when A2A already listens, and only the
// Create invite button turns A2A on (when it was off) and opens and copies an
// invite; the dialog turns into the new PC's checklist when it joins. Paste reads the clipboard only on its button and
// routes a wmux-a2a:// invite to the A2A join and every remote-host shape to
// the remote-host pairing, never connecting before Connect is pressed.
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../../../stores';
import RemoteConnectDialog, { CONNECT_PAIR_POLL_MS, CONNECT_REDEEM_GRACE_TICKS, maskPasted, pastedKind, pastedParts } from '../RemoteConnectDialog';
import { COPIED_MS } from '../../../hooks/useA2aInvite';

const INVITE = 'wmux-a2a://desk.tail1.ts.net:45660/K7M2QX9P#A7:0D:5E:91';
const HOST = '11111111-1111-4111-8111-111111111111';
const LINK = 'https://office.ts.net/pair#wmux-desktop-code=ABCD2345';
let container: HTMLDivElement;
let root: Root;
let a2a: Record<string, ReturnType<typeof vi.fn>>;
let remote: Record<string, ReturnType<typeof vi.fn>>;
let clipboard: { readText: ReturnType<typeof vi.fn>; writeText: ReturnType<typeof vi.fn> };

function stub(clip: string, enabled = true) {
  a2a = {
    status: vi.fn(async () => ({ enabled, port: 45660, listening: enabled, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null })),
    configure: vi.fn(async () => ({ enabled: true, port: 45660, listening: true, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null })),
    peersList: vi.fn(async () => ({ peers: [] })),
    pairBegin: vi.fn(async () => ({
      invite: INVITE, expiresAt: Date.now() + 600_000,
      addresses: ['desk.tail1.ts.net', '100.101.12.4', '192.168.0.12'], tailnet: ['desk.tail1.ts.net', '100.101.12.4'],
    })),
    pairCancel: vi.fn(async () => ({ ok: true })),
    pairStatus: vi.fn(async () => ({ active: true, expiresAt: null, attemptsLeft: 3, lockedUntil: null })),
    join: vi.fn(async () => ({ ok: true, host: { v: 1, hostId: HOST, name: 'DESK', addresses: [], port: 45660, fingerprint256: 'AA', peerId: 'p', createdAt: '' } })),
    exposureGet: vi.fn(async () => ({ exposure: null })),
    exposureSet: vi.fn(),
  };
  remote = {
    hostsPair: vi.fn(async () => ({ ok: true, host: { id: 'h1', label: 'office', origin: 'https://office.ts.net', addedAt: 1 } })),
    hostsAdd: vi.fn(),
  };
  clipboard = { readText: vi.fn(async () => clip), writeText: vi.fn(async () => undefined) };
  vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote });
  vi.stubGlobal('clipboardAPI', clipboard);
}

const onClose = vi.fn();
const onLinkPane = vi.fn();
async function render(props: { initialTab?: 'invite' | 'paste'; initialShare?: boolean } = {}) {
  await act(async () => root.render(<RemoteConnectDialog onClose={onClose} onLinkPane={onLinkPane} {...props} />));
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}
const q = <E extends Element = HTMLElement>(id: string) => document.querySelector<E>(`[data-testid="${id}"]`);
/** Press Create invite: the only thing that opens an invite. */
async function createInvite() {
  await act(async () => { q<HTMLButtonElement>('remote-connect-create')!.click(); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useStore.setState({ workspaces: [] });
  onClose.mockReset();
  onLinkPane.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('pasted text', () => {
  it('tells an A2A invite from a pairing link, and dots out the secret', () => {
    expect(pastedKind(INVITE)).toBe('a2a');
    expect(pastedKind('https://office.ts.net/pair#wmux-desktop-code=ABCD2345')).toBe('link');
    expect(pastedKind('hello')).toBeNull();
    expect(maskPasted(INVITE)).toBe('wmux-a2a://desk.tail1.ts.net:45660/••••••••#A7:0D:5E:91');
    expect(maskPasted('https://office.ts.net/pair#wmux-desktop-code=ABCD2345')).not.toContain('ABCD2345');
  });

  it('splits a bundled invite into its lines, but keeps an address and a code on two lines as one', () => {
    const bundle = `${INVITE}\r\n${LINK}\n`;
    expect(pastedParts(bundle)).toEqual([INVITE, LINK]);
    expect(pastedKind(bundle)).toBe('bundle');
    expect(maskPasted(bundle)).not.toMatch(/K7M2QX9P|ABCD2345/);
    expect(maskPasted(bundle).split('\n')).toHaveLength(2);
    expect(pastedParts('https://office.ts.net:7681\nABCD2345')).toEqual(['https://office.ts.net:7681\nABCD2345']);
    expect(pastedParts(`${INVITE}\nhello`)).toEqual([`${INVITE}\nhello`]);
    // A stray line drops the bundle back to one piece; every line is still dotted out.
    expect(maskPasted(`${INVITE}\n${LINK}\nhello`)).not.toMatch(/K7M2QX9P|ABCD2345/);
    expect(maskPasted('https://office.ts.net:7681\nABCD2345')).toBe('https://office.ts.net:7681 ••••••••');
  });

  it('splits a bundle that Ctrl+V into the one-line field joined with a space, but not an address and a code', () => {
    // Chromium's <input type=text> turns a pasted newline into a space (measured on Windows 11).
    expect(pastedParts(`${INVITE} ${LINK}`)).toEqual([INVITE, LINK]);
    expect(pastedKind(`${INVITE} ${LINK}`)).toBe('bundle');
    expect(maskPasted(`${INVITE} ${LINK}`)).not.toMatch(/K7M2QX9P|ABCD2345/);
    expect(pastedParts('https://office.ts.net:7681 ABCD2345')).toEqual(['https://office.ts.net:7681 ABCD2345']);
    expect(pastedKind('https://office.ts.net:7681 ABCD2345')).toBe('link');
    expect(pastedParts(`${INVITE} hello`)).toEqual([`${INVITE} hello`]);
  });
});

describe('Connect a PC dialog', () => {
  const tab = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="remote-connect-tabs"] button')].find((b) => b.textContent === label)!;
  const pasteButton = () => q<HTMLButtonElement>('remote-connect-paste-button')!;

  it('with A2A off, opens on Paste with no side effect; the clipboard is read only on Paste, masked, and joins on Connect', async () => {
    stub(INVITE, false);
    await render();
    expect(q('remote-connect-paste')).not.toBeNull();
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(a2a.configure).not.toHaveBeenCalled();
    expect(a2a.pairBegin).not.toHaveBeenCalled();
    await act(async () => { pasteButton().click(); });
    expect(clipboard.readText).toHaveBeenCalledTimes(1);
    expect(q('remote-connect-pasted')?.textContent).not.toContain('K7M2QX9P');
    expect(a2a.join).not.toHaveBeenCalled();
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    expect(a2a.join).toHaveBeenCalledWith(INVITE);
    expect(q('remote-connect-message')?.textContent).toBe('Paired with DESK.');
    act(() => q<HTMLButtonElement>('remote-connect-link-pane')!.click());
    expect(onLinkPane).toHaveBeenCalledWith(HOST);
  });

  it('after an A2A join, says where the next step is: the other PC chooses what it shows, or shares from a pane menu', async () => {
    stub(INVITE, false);
    await render();
    expect(q('remote-connect-next-step')).toBeNull();
    await act(async () => { pasteButton().click(); });
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    expect(q('remote-connect-next-step')?.textContent).toBe("Next, on DESK: choose which panes it shows this PC, or share one from a pane's menu.");
    // A workspace link connected next is not an A2A pairing: the last PC's step goes away.
    clipboard.readText.mockResolvedValue(LINK);
    await act(async () => { pasteButton().click(); });
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    expect(remote.hostsPair).toHaveBeenCalled();
    expect(q('remote-connect-next-step')).toBeNull();
    expect(q('remote-connect-link-pane')).toBeNull();
  });

  it('routes every remote-host shape to the remote-host pairing: a pairing link, a token URL, an address and a code', async () => {
    for (const [text, call, args] of [
      ['https://office.ts.net/pair#wmux-desktop-code=ABCD2345', 'hostsPair', ['https://office.ts.net', 'ABCD2345']],
      ['https://office.ts.net:7681 ABCD2345', 'hostsPair', ['https://office.ts.net:7681', 'ABCD2345']],
      ['https://office.ts.net:7681/?token=tok123', 'hostsAdd', ['https://office.ts.net:7681/?token=tok123']],
    ] as const) {
      stub(text, false);
      remote.hostsAdd.mockResolvedValue({ ok: true, host: { id: 'h2', label: 'office', origin: 'https://office.ts.net:7681', addedAt: 1 } });
      await render();
      await act(async () => { pasteButton().click(); });
      await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
      expect(remote[call]).toHaveBeenCalledWith(...args);
      expect(a2a.join).not.toHaveBeenCalled();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('with A2A off, showing Invite changes nothing; Turn on and create invite turns it on, tells the page, copies the invite, labels tailnet addresses, discards', async () => {
    stub('', false);
    const onA2aStatus = vi.fn();
    await act(async () => root.render(<RemoteConnectDialog onClose={onClose} onLinkPane={onLinkPane} onA2aStatus={onA2aStatus} />));
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
    await act(async () => { tab('Invite this PC').click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
    // Showing the tab only read the listener's state.
    expect(a2a.configure).not.toHaveBeenCalled();
    expect(a2a.pairBegin).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(onA2aStatus).not.toHaveBeenCalled();
    expect(q('remote-connect-turn-on-note')?.textContent).toContain('port 45660');
    expect(q('remote-connect-create')?.textContent).toBe('Turn on and create invite');
    expect(q('remote-connect-create')?.className).toContain('ui-btn-primary');
    await createInvite();
    expect(a2a.configure).toHaveBeenCalledWith({ enabled: true });
    expect(onA2aStatus).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, listening: true }));
    expect(q('remote-connect-turned-on')).not.toBeNull();
    expect(q('remote-connect-code')?.textContent).toBe(INVITE);
    expect(clipboard.writeText).toHaveBeenCalledWith(INVITE);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(q('remote-connect-copy')?.textContent).toBe('Copied');
    expect(q('remote-connect-copy')?.className).toContain('ui-btn-primary');
    const rows = [...q('remote-connect-addresses')!.querySelectorAll('li')].map((li) => li.textContent);
    expect(rows).toEqual(['1desk.tail1.ts.netTailscale', '2100.101.12.4Tailscale', '3192.168.0.12']);
    expect(q('remote-connect-expiry')?.textContent).toMatch(/in (9:5\d|10:00)$/);
    await act(async () => { vi.advanceTimersByTime(COPIED_MS); });
    expect(q('remote-connect-copy')?.textContent).toBe('Copy');
    await act(async () => { q<HTMLButtonElement>('remote-connect-discard')!.click(); });
    expect(a2a.pairCancel).toHaveBeenCalled();
    expect(q('remote-connect-create')?.textContent).toBe('Create invite');
  });

  it('an invite turns on only the listener: never the remote-spawn policy', async () => {
    stub('', false);
    a2a.spawnPolicySet = vi.fn();
    await render({ initialTab: 'invite' });
    expect(a2a.configure).not.toHaveBeenCalled();
    await createInvite();
    expect(q('remote-connect-code')?.textContent).toBe(INVITE);
    expect(a2a.configure.mock.calls).toEqual([[{ enabled: true }]]);
    expect(a2a.spawnPolicySet).not.toHaveBeenCalled();
  });

  it('with A2A already listening, opens on Invite with nothing created; Create invite copies without touching the listener', async () => {
    stub('');
    await render();
    expect(q('remote-connect-invite')).not.toBeNull();
    expect(a2a.pairBegin).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(q('remote-connect-turn-on-note')).toBeNull();
    expect(q('remote-connect-create')?.textContent).toBe('Create invite');
    await createInvite();
    expect(a2a.configure).not.toHaveBeenCalled();
    expect(a2a.pairBegin).toHaveBeenCalledTimes(1);
    expect(clipboard.writeText).toHaveBeenCalledWith(INVITE);
    expect(q('remote-connect-copy')?.textContent).toBe('Copied');
  });

  it('turns into the checklist for the PC that redeemed the invite, with nothing ticked', async () => {
    stub('');
    await render({ initialTab: 'invite' });
    await createInvite();
    expect(a2a.configure).not.toHaveBeenCalled();
    a2a.pairStatus.mockResolvedValue({ active: false, expiresAt: null, attemptsLeft: 3, lockedUntil: null });
    a2a.peersList.mockResolvedValue({ peers: [{ v: 1, peerId: 'p1', hostId: HOST, name: 'DESK', createdAt: '' }] });
    await act(async () => { vi.advanceTimersByTime(CONNECT_PAIR_POLL_MS); });
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
    const joined = q('remote-connect-joined');
    expect(joined?.textContent).toContain('DESK joined');
    expect(joined?.querySelector('[data-testid="a2a-exposure-checklist"]')).not.toBeNull();
    expect(a2a.exposureGet).toHaveBeenCalledWith(HOST);
    expect(a2a.exposureSet).not.toHaveBeenCalled();
    expect([...joined!.querySelectorAll('[role="checkbox"]')].some((c) => c.getAttribute('aria-checked') === 'true')).toBe(false);
  });

  const tick = async () => {
    await act(async () => { vi.advanceTimersByTime(CONNECT_PAIR_POLL_MS); });
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  };
  const redeemed = () => a2a.pairStatus.mockResolvedValue({ active: false, expiresAt: null, attemptsLeft: 0, lockedUntil: null });

  it('a PC that pairs again (same hostId, new pairing) still gets its checklist', async () => {
    stub('');
    // That PC removed this one on its side only: its old pairing here is still live.
    a2a.peersList.mockResolvedValue({ peers: [{ v: 1, peerId: 'p0', hostId: HOST, name: 'DESK', createdAt: '' }] });
    await render({ initialTab: 'invite' });
    await createInvite();
    redeemed();
    a2a.peersList.mockResolvedValue({ peers: [
      { v: 1, peerId: 'p0', hostId: HOST, name: 'DESK', createdAt: '', revokedAt: '2026-10-09T00:00:00.000Z' },
      { v: 1, peerId: 'p1', hostId: HOST, name: 'DESK', createdAt: '' },
    ] });
    await tick();
    expect(q('remote-connect-joined')?.textContent).toContain('DESK joined');
  });

  it('keeps looking when the invite is gone before the new PC is stored', async () => {
    stub('');
    await render({ initialTab: 'invite' });
    await createInvite();
    redeemed();
    // The daemon consumed the code and is still deriving the new PC's key.
    await tick();
    expect(q('remote-connect-joined')).toBeNull();
    expect(q('remote-connect-code')?.textContent).toBe(INVITE);
    a2a.peersList.mockResolvedValue({ peers: [{ v: 1, peerId: 'p1', hostId: HOST, name: 'DESK', createdAt: '' }] });
    await tick();
    expect(q('remote-connect-joined')?.textContent).toContain('DESK joined');
  });

  it('an invite gone with nobody joining is let go after the grace ticks, and at once once it expired', async () => {
    stub('');
    await render({ initialTab: 'invite' });
    await createInvite();
    redeemed();
    for (let i = 0; i < CONNECT_REDEEM_GRACE_TICKS; i++) await tick();
    expect(q('remote-connect-code')).not.toBeNull();
    await tick();
    expect(q('remote-connect-code')).toBeNull();
    expect(q('remote-connect-create')).not.toBeNull();
    expect(q('remote-connect-joined')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    stub('');
    a2a.pairBegin.mockResolvedValue({ invite: INVITE, expiresAt: Date.now() + 1_000, addresses: [], tailnet: [] });
    await render({ initialTab: 'invite' });
    await createInvite();
    redeemed();
    await tick();
    expect(q('remote-connect-code')).toBeNull();
    expect(q('remote-connect-create')).not.toBeNull();
  });

  it('showing each tab only reads: no listener change, no invite, no clipboard, until a button is pressed', async () => {
    stub(INVITE, false);
    const lanlink = {
      status: vi.fn(async () => ({ enabled: false, nic: null, effectivePort: 0, listening: false, nics: [] })),
      pairStatus: vi.fn(async () => ({ active: false, failCount: 0 })),
      pairBegin: vi.fn(),
    };
    vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote, lanlink });
    await render();
    for (const label of ['Invite this PC', 'LAN', 'Paste an invite', 'Invite this PC']) {
      await act(async () => { tab(label).click(); });
      for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
    }
    expect(a2a.configure).not.toHaveBeenCalled();
    expect(a2a.pairBegin).not.toHaveBeenCalled();
    expect(lanlink.pairBegin).not.toHaveBeenCalled();
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });

  it('focuses the first field, not the close button; Connect is secondary until there is something to connect', async () => {
    stub('', false);
    await render();
    const input = q<HTMLInputElement>('remote-connect-input')!;
    expect(document.activeElement).toBe(input);
    const submit = () => q<HTMLButtonElement>('remote-connect-submit')!;
    expect(submit().disabled).toBe(true);
    expect(submit().className).toContain('ui-btn-secondary');
    expect(document.querySelectorAll('.ui-btn-primary')).toHaveLength(0);
    await act(async () => { clipboard.readText.mockResolvedValue(INVITE); pasteButton().click(); });
    expect(submit().disabled).toBe(false);
    expect(submit().className).toContain('ui-btn-primary');

    act(() => root.unmount());
    root = createRoot(container);
    stub('');
    await render({ initialTab: 'invite' });
    expect(document.activeElement).toBe(q('remote-connect-create'));
  });

  it('when the port is taken, Use port N is the one primary and Create invite steps back', async () => {
    stub('', false);
    a2a.configure.mockResolvedValue({ enabled: true, port: 45660, listening: false, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: 'in use', lastErrorCode: 'EADDRINUSE', lastErrorPort: 45660 });
    const netFirewall = { listenProblem: vi.fn(async () => ({ problem: { kind: 'port-in-use', port: 45660 }, holder: null, suggestion: 45661 })) };
    vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote, netFirewall });
    await render({ initialTab: 'invite' });
    await createInvite();
    expect(a2a.pairBegin).not.toHaveBeenCalled();
    const usePort = document.querySelector<HTMLButtonElement>('[data-listen-use-port="45661"]');
    expect(usePort?.className).toContain('ui-btn-primary');
    expect(q('remote-connect-create')?.className).toContain('ui-btn-secondary');
    expect(document.querySelectorAll('.ui-btn-primary')).toHaveLength(1);
    // Turned on but held off its port: the line says the other PC cannot reach this one yet, never that it can.
    expect(q('remote-connect-turned-on')).toBeNull();
    expect(q('remote-connect-turned-on-blocked')?.textContent).toBe('Messages from other PCs are on now, but port 45660 is in use, so the other PC cannot reach this PC until it listens on a free port.');
    // Use port N binds: now it is reachable, and the line says so.
    a2a.configure.mockResolvedValue({ enabled: true, port: 45661, listening: true, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null });
    a2a.status.mockResolvedValue({ enabled: true, port: 45661, listening: true, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null });
    await act(async () => { usePort!.click(); });
    for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); });
    expect(a2a.configure).toHaveBeenLastCalledWith({ port: 45661 });
    expect(q('remote-connect-turned-on-blocked')).toBeNull();
    expect(q('remote-connect-turned-on')?.textContent).toBe('Messages from other PCs were off on this PC. They are on now, so the other PC can reach it.');
  });

  it('opened on Invite before the status read lands: Create invite waits, then says it turns A2A on', async () => {
    stub('', false);
    let answer!: (s: unknown) => void;
    a2a.status.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await render({ initialTab: 'invite' });
    const create = () => q<HTMLButtonElement>('remote-connect-create')!;
    expect(create().getAttribute('aria-disabled')).toBe('true');
    expect(create().className).toContain('ui-btn-secondary');
    expect(document.activeElement).toBe(create());
    await act(async () => { create().click(); });
    expect(a2a.configure).not.toHaveBeenCalled();
    expect(a2a.pairBegin).not.toHaveBeenCalled();
    await act(async () => { answer({ enabled: false, port: 45660, listening: false, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null }); });
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
    expect(create().hasAttribute('aria-disabled')).toBe(false);
    expect(create().textContent).toBe('Turn on and create invite');
    expect(q('remote-connect-turn-on-note')).not.toBeNull();
  });

  it('a status read that failed never shows a plain Create invite: the button says it turns A2A on', async () => {
    stub('', false);
    a2a.status.mockRejectedValueOnce(new Error('daemon away'));
    await render({ initialTab: 'invite' });
    expect(q('remote-connect-create')?.textContent).toBe('Turn on and create invite');
  });

  it('a tab picked while the first status read is pending is kept when it lands', async () => {
    stub('');
    let answer!: (s: unknown) => void;
    a2a.status.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await render({ initialTab: 'paste' });
    await act(async () => { tab('LAN').click(); });
    await act(async () => { answer({ enabled: true, port: 45660, listening: true, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null }); });
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
    expect(tab('LAN').getAttribute('aria-checked')).toBe('true');
  });
});

describe('one invite for A2A and the workspaces', () => {
  const MINE = 'https://mac.tail1.ts.net/pair#wmux-desktop-code=WXYZ6789';
  let web: Record<string, ReturnType<typeof vi.fn>>;
  let writeEphemeral: ReturnType<typeof vi.fn>;
  const pending = () => ({
    running: true, urls: ['https://mac.tail1.ts.net'], pairCode: 'WXYZ6789', pendingDeviceName: 'Computer',
    pendingPairFlow: 'computer', pairExpiresAt: Date.now() + 600_000,
  });
  const idle = () => ({ running: true, urls: ['https://mac.tail1.ts.net'] });
  // The daemon's one pairing slot: pairStart fills it, pairCancel empties it.
  let slot: Record<string, unknown> | null;
  function stubWeb(running = true) {
    slot = null;
    web = {
      status: vi.fn(async () => (running ? { ...idle(), ...slot } : { running: false })),
      deviceList: vi.fn(async () => ({ devices: [] })),
      pairStart: vi.fn(async () => { slot = pending(); return { ...idle(), ...slot }; }),
      pairCancel: vi.fn(async () => { slot = null; return idle(); }),
    };
    writeEphemeral = vi.fn(async () => undefined);
    vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote, web });
    vi.stubGlobal('clipboardAPI', { ...clipboard, writeEphemeral });
  }
  const share = () => q<HTMLButtonElement>('remote-connect-share')!;
  const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };

  it('is off by default; ticking mints a view-only computer link and copies both lines as an expiring credential; unticking cancels it', async () => {
    stub('');
    stubWeb();
    await render({ initialTab: 'invite' });
    await createInvite();
    await settle();
    expect(share().getAttribute('aria-checked')).toBe('false');
    expect(web.pairStart).not.toHaveBeenCalled();
    expect(clipboard.writeText).toHaveBeenCalledWith(INVITE);

    await act(async () => { share().click(); });
    await settle();
    expect(web.pairStart).toHaveBeenCalledWith('Computer', false, 'computer');
    expect(writeEphemeral).toHaveBeenCalledWith(`${INVITE}\n${MINE}`, expect.any(Number));
    expect(writeEphemeral.mock.calls[0][1]).toBeGreaterThan(0);
    expect(q('remote-connect-code')?.textContent).toBe(`${INVITE}\n${MINE}`);

    clipboard.writeText.mockClear();
    await act(async () => { share().click(); });
    await settle();
    expect(web.pairCancel).toHaveBeenCalledTimes(1);
    expect(clipboard.writeText).toHaveBeenCalledWith(INVITE);
    expect(q('remote-connect-code')?.textContent).toBe(INVITE);
  });

  it('opened to share starts ticked, mints nothing before Create invite, then brings the link along', async () => {
    stub('');
    stubWeb();
    await render({ initialTab: 'invite', initialShare: true });
    await settle();
    expect(share().getAttribute('aria-checked')).toBe('true');
    expect(web.pairStart).not.toHaveBeenCalled();
    await createInvite();
    await settle();
    expect(web.pairStart).toHaveBeenCalledWith('Computer', false, 'computer');
    expect(writeEphemeral).toHaveBeenCalledWith(`${INVITE}\n${MINE}`, expect.any(Number));
  });

  it('does not cancel a code Share & pair minted since', async () => {
    stub('');
    stubWeb();
    await render({ initialTab: 'invite' });
    await createInvite();
    await settle();
    await act(async () => { share().click(); });
    await settle();
    slot = { ...pending(), pairCode: 'NEWCODE2' };
    await act(async () => { share().click(); });
    await settle();
    expect(web.pairCancel).not.toHaveBeenCalled();
  });

  it('never replaces a pairing code Share & pair already has open', async () => {
    stub('');
    stubWeb();
    slot = { ...pending(), pendingDeviceName: 'Phone', pendingPairFlow: 'phone' };
    await render({ initialTab: 'invite' });
    await createInvite();
    await settle();
    await act(async () => { share().click(); });
    await settle();
    expect(web.pairStart).not.toHaveBeenCalled();
    expect(q('remote-connect-share-error')?.textContent).toContain('A phone pairing has a code open');
    expect(share().getAttribute('aria-checked')).toBe('false');
    expect(writeEphemeral).not.toHaveBeenCalled();
  });

  it('a link that arrives after Discard is cancelled, not copied', async () => {
    stub('');
    stubWeb();
    let release!: () => void;
    web.pairStart.mockImplementation(() => new Promise((resolve) => {
      release = () => { slot = pending(); resolve({ ...idle(), ...slot }); };
    }));
    await render({ initialTab: 'invite' });
    await createInvite();
    await settle();
    await act(async () => { share().click(); });
    await settle();
    await act(async () => { q<HTMLButtonElement>('remote-connect-discard')!.click(); });
    await settle();
    await act(async () => { release(); });
    await settle();
    expect(writeEphemeral).not.toHaveBeenCalled();
    expect(web.pairCancel).toHaveBeenCalledTimes(1);
    expect(slot).toBeNull();
  });

  it('is offered only while Share & pair answers over HTTPS', async () => {
    stub('');
    stubWeb(false);
    await render({ initialTab: 'invite' });
    await settle();
    expect(share().getAttribute('aria-disabled') === 'true' || share().hasAttribute('disabled')).toBe(true);
    expect(q('remote-connect-invite')?.textContent).toContain('Turn on sharing over Tailscale or HTTPS in Phone access settings first.');
  });

  it('a pasted bundle connects both; what failed stays for another try', async () => {
    stub(`${INVITE}\n${LINK}`, false);
    await render();
    await act(async () => { q<HTMLButtonElement>('remote-connect-paste-button')!.click(); });
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    await settle();
    expect(a2a.join).toHaveBeenCalledWith(INVITE);
    expect(remote.hostsPair).toHaveBeenCalledWith('https://office.ts.net', 'ABCD2345');
    expect(q('remote-connect-message')?.textContent).toBe('Paired with DESK.\nConnected to office. Its workspaces are listed under Other PCs.');
    expect(q('remote-connect-link-pane')).not.toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    stub(`${INVITE}\n${LINK}`, false);
    remote.hostsPair.mockResolvedValue({ ok: false, error: 'nope' });
    await render();
    await act(async () => { q<HTMLButtonElement>('remote-connect-paste-button')!.click(); });
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    await settle();
    expect(q('remote-connect-message')?.getAttribute('role')).toBe('alert');
    expect(q('remote-connect-pasted')?.textContent).not.toContain('wmux-a2a://');
    expect(q('remote-connect-pasted')?.textContent).toContain('office.ts.net');
  });

  it('a bundle pasted into the field itself (newline turned into a space) connects both', async () => {
    stub('', false);
    await render();
    const input = q<HTMLInputElement>('remote-connect-input')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, `${INVITE} ${LINK}`);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    await settle();
    expect(a2a.join).toHaveBeenCalledWith(INVITE);
    expect(remote.hostsPair).toHaveBeenCalledWith('https://office.ts.net', 'ABCD2345');
    expect(q('remote-connect-message')?.getAttribute('role')).toBe('status');
  });
});

describe('a connection over the tailnet fails fast', () => {
  const checklist = (reason: 'not-running' | 'unreadable' | 'not-installed') => ({
    items: reason === 'not-installed'
      ? [
        { id: 'installed', state: 'fail', reason, fix: 'download' },
        { id: 'signed-in', state: 'unchecked' },
        { id: 'self', state: 'unchecked' },
        { id: 'peer', state: 'unchecked' },
      ]
      : [
        { id: 'installed', state: 'pass' },
        { id: 'signed-in', state: 'fail', reason, fix: 'open-app' },
        { id: 'self', state: 'unchecked' },
        { id: 'peer', state: 'unchecked' },
      ],
    ok: false,
  });
  async function connectWith(reason: 'not-running' | 'unreadable' | 'not-installed', link = LINK, pair?: unknown) {
    stub(link, false);
    if (pair) remote.hostsPair.mockResolvedValue(pair);
    const web = {
      tailscaleCheck: vi.fn(async () => checklist(reason)),
      tailscaleOpen: vi.fn(async () => ({ ok: true, opened: 'app' })),
    };
    vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote, web });
    await render();
    await act(async () => { q<HTMLButtonElement>('remote-connect-paste-button')!.click(); });
    await act(async () => { q<HTMLButtonElement>('remote-connect-submit')!.click(); });
    for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
    return web;
  }

  it('Tailscale off: says so at once, tries nothing, and opens Tailscale only from its button', async () => {
    const web = await connectWith('not-running');
    expect(web.tailscaleCheck).toHaveBeenCalledWith('office.ts.net');
    expect(remote.hostsPair).not.toHaveBeenCalled();
    expect(q('remote-connect-message')?.textContent).toMatch(/Tailscale is off/);
    expect(web.tailscaleOpen).not.toHaveBeenCalled();
    const fix = document.querySelector<HTMLButtonElement>('[data-testid="remote-connect-tailscale-fix"] [data-tailscale-fix="open-app"]')!;
    await act(async () => { fix.click(); });
    expect(web.tailscaleOpen).toHaveBeenCalledWith('app');
  });

  it('a status that could not be read holds nothing back: the connection tries as before', async () => {
    const web = await connectWith('unreadable');
    expect(web.tailscaleCheck).toHaveBeenCalled();
    expect(remote.hostsPair).toHaveBeenCalledWith('https://office.ts.net', 'ABCD2345');
    expect(q('remote-connect-tailscale-fix')).toBeNull();
  });

  it('a 100.64/10 address Tailscale may not own (another overlay) is still tried; with no Tailscale here it is never blamed', async () => {
    const link = 'https://100.92.4.7:7681/pair#wmux-desktop-code=ABCD2345';
    const web = await connectWith('not-installed', link, { ok: false, reason: 'unreachable' });
    expect(web.tailscaleCheck).toHaveBeenCalledWith('100.92.4.7');
    expect(remote.hostsPair).toHaveBeenCalledWith('https://100.92.4.7:7681', 'ABCD2345');
    expect(q('remote-connect-message')?.textContent).not.toMatch(/Tailscale/);
    expect(q('remote-connect-tailscale-fix')).toBeNull();
  });

  it('the same address with Tailscale installed but off: tried, and the reason is added only when it is not reached', async () => {
    const link = 'https://100.92.4.7:7681/pair#wmux-desktop-code=ABCD2345';
    let web = await connectWith('not-running', link);
    expect(remote.hostsPair).toHaveBeenCalledWith('https://100.92.4.7:7681', 'ABCD2345');
    expect(q('remote-connect-message')?.textContent).not.toMatch(/Tailscale/);

    act(() => root.unmount());
    root = createRoot(container);
    web = await connectWith('not-running', link, { ok: false, reason: 'unreachable' });
    expect(web.tailscaleCheck).toHaveBeenCalledWith('100.92.4.7');
    expect(q('remote-connect-message')?.textContent).toMatch(/Tailscale is off/);
  });
});

describe('the Tailscale tab', () => {
  const DEVICE = { name: 'MacBook-Pro', dnsName: 'macbook-pro.tail1.ts.net', login: 'open.wong2kim@gmail.com', os: 'macOS', ip: '100.88.12.4' };
  const READY = {
    ok: true, peersOnline: 2,
    items: [{ id: 'installed', state: 'pass' }, { id: 'signed-in', state: 'pass' }, { id: 'self', state: 'pass' }, { id: 'peer', state: 'pass' }],
  };
  const SIGNED_OUT = {
    ok: false,
    items: [{ id: 'installed', state: 'pass' }, { id: 'signed-in', state: 'fail', reason: 'signed-out', fix: 'sign-in' }, { id: 'self', state: 'unchecked' }, { id: 'peer', state: 'unchecked' }],
  };
  const windowStatus = (extra: Record<string, unknown> = {}) => ({
    open: true, expiresAt: Date.now() + 300_000, name: 'DESKTOP-KRO4QJQ', turnedOn: false, incoming: null, lastOutcome: null, ended: null, ...extra,
  });
  const card = (state: 'deciding' | 'allowed') => ({ requestId: 'r1', state, device: DEVICE, code: '482913', expiresAt: Date.now() + 120_000 });
  const DISCOVER = ['discoverOpen', 'discoverClose', 'discoverStatus', 'discoverDecide', 'discoverScan', 'discoverConnect', 'discoverOutgoingStatus', 'discoverOutgoingCancel', 'discoverOutgoingConfirm'];
  let web: Record<string, ReturnType<typeof vi.fn>>;

  function stubTailnet(check: unknown, enabled = true) {
    stub('', enabled);
    Object.assign(a2a, {
      discoverOpen: vi.fn(async () => ({ ok: true, status: windowStatus() })),
      discoverClose: vi.fn(async () => windowStatus({ open: false, expiresAt: null, ended: { reason: 'stopped', at: Date.now() } })),
      discoverStatus: vi.fn(async () => windowStatus()),
      discoverDecide: vi.fn(async () => ({ ok: true, status: windowStatus({ incoming: card('allowed') }) })),
      discoverScan: vi.fn(),
      discoverConnect: vi.fn(),
      discoverOutgoingStatus: vi.fn(),
      discoverOutgoingCancel: vi.fn(async () => ({ state: 'cancelled', sessionId: null, pc: null, code: null, expiresAt: null })),
      discoverOutgoingConfirm: vi.fn(async () => ({ state: 'joining', sessionId: 's1', pc: null, code: '482913', expiresAt: null })),
    });
    web = { status: vi.fn(async () => ({ running: false })), tailscaleCheck: vi.fn(async () => check), tailscaleOpen: vi.fn(async () => ({ ok: true, opened: 'app' })) };
    vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote, web });
  }
  const tabLabels = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="remote-connect-tabs"] button')].map((b) => b.textContent);
  const tab = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="remote-connect-tabs"] button')].find((b) => b.textContent === label)!;
  const discoverCalls = () => DISCOVER.filter((m) => a2a[m].mock.calls.length > 0);
  const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
  const tick = async (ms = 1_000) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };
  async function makeDiscoverable() {
    await act(async () => { q<HTMLButtonElement>('discover-make')!.click(); });
    await flush();
  }

  it('with this PC on the tailnet, opens on Tailscale, first, and showing it or any tab calls no discover RPC', async () => {
    stubTailnet(READY);
    await render();
    expect(tabLabels()).toEqual(['Tailscale', 'Invite this PC', 'Paste an invite', 'LAN']);
    expect(tab('Tailscale').getAttribute('aria-checked')).toBe('true');
    expect(q('remote-connect-tailscale')).not.toBeNull();
    // Only the read-only check, once, for no particular device.
    expect(web.tailscaleCheck).toHaveBeenCalledTimes(1);
    expect(web.tailscaleCheck).toHaveBeenCalledWith(undefined);
    await act(async () => { tab('Invite this PC').click(); });
    await act(async () => { tab('Tailscale').click(); });
    await tick(5_000);
    expect(discoverCalls()).toEqual([]);
    expect(a2a.configure).not.toHaveBeenCalled();
  });

  it('with Tailscale not ready, the tab is last, the dialog opens as before, and the tab says why with its one fix', async () => {
    stubTailnet(SIGNED_OUT, false);
    await render();
    expect(tabLabels()).toEqual(['Invite this PC', 'Paste an invite', 'LAN', 'Tailscale']);
    expect(q('remote-connect-paste')).not.toBeNull();
    await act(async () => { tab('Tailscale').click(); });
    expect(q('remote-connect-tailscale')?.textContent).toMatch(/signed out of Tailscale/);
    expect(document.querySelector('[data-testid="remote-connect-tailscale"] [data-tailscale-fix="sign-in"]')).not.toBeNull();
    expect(discoverCalls()).toEqual([]);
  });

  it('a check that lands after the dialog painted leaves the tab order alone', async () => {
    stubTailnet(READY);
    let answer!: (v: unknown) => void;
    web.tailscaleCheck.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await render();
    await tick(2_000);
    expect(tabLabels()).toEqual(['Invite this PC', 'Paste an invite', 'LAN', 'Tailscale']);
    await act(async () => { answer(READY); });
    await flush();
    expect(tabLabels()).toEqual(['Invite this PC', 'Paste an invite', 'LAN', 'Tailscale']);
    expect(q('remote-connect-invite')).not.toBeNull();
  });

  it('with A2A off, Make discoverable turns it on; the card shows who asks and the code; Allow decides; pairing opens the checklist', async () => {
    stubTailnet(READY, false);
    await render();
    expect(q('discover-make')?.textContent).toBe('Turn on and make discoverable');
    expect(q('discover-turn-on-note')?.textContent).toMatch(/port 45660/);
    await makeDiscoverable();
    expect(a2a.discoverOpen).toHaveBeenCalledWith({ turnOn: true });
    // The page's line follows the listener the window turned on.
    expect(a2a.status).toHaveBeenCalledTimes(2);
    expect(q('discover-countdown')?.textContent).toMatch(/This PC can be found · [45]:\d\d left/);

    a2a.discoverStatus.mockResolvedValue(windowStatus({ incoming: card('deciding') }));
    await tick();
    expect(q('discover-card-identity')?.textContent).toBe('macOS · Tailscale account open.wong2kim@gmail.com · tailnet address 100.88.12.4');
    expect(q('discover-card-code')?.textContent).toBe('482 913');
    expect(q('discover-card')?.textContent).toMatch(/MacBook-Pro wants to connect/);

    await act(async () => { q<HTMLButtonElement>('discover-allow')!.click(); });
    await flush();
    expect(a2a.discoverDecide).toHaveBeenCalledWith({ requestId: 'r1', allow: true });
    expect(q('remote-connect-tailscale')?.textContent).toMatch(/Waiting for MacBook-Pro to finish pairing/);

    a2a.discoverStatus.mockResolvedValue(windowStatus({ open: false, expiresAt: null, ended: { reason: 'paired', at: Date.now(), peer: { hostId: HOST, name: 'MacBook-Pro' } } }));
    await tick();
    expect(q('remote-connect-joined')).not.toBeNull();
    expect(document.querySelector('[data-testid="a2a-exposure-checklist"]')).not.toBeNull();
    // The window ended by pairing: nothing is left to close.
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverClose).not.toHaveBeenCalled();
  });

  it('Deny decides with allow false, and the window stays open with its countdown', async () => {
    stubTailnet(READY);
    await render();
    await makeDiscoverable();
    expect(a2a.discoverOpen).toHaveBeenCalledWith({});
    a2a.discoverStatus.mockResolvedValue(windowStatus({ incoming: card('deciding') }));
    await tick();
    a2a.discoverDecide.mockResolvedValue({ ok: true, status: windowStatus({ lastOutcome: { outcome: 'denied', device: DEVICE, ip: DEVICE.ip, at: Date.now() } }) });
    await act(async () => { q<HTMLButtonElement>('discover-deny')!.click(); });
    await flush();
    expect(a2a.discoverDecide).toHaveBeenCalledWith({ requestId: 'r1', allow: false });
    expect(q('remote-connect-tailscale')?.textContent).toMatch(/You denied MacBook-Pro/);
    expect(q('discover-stop')).not.toBeNull();
  });

  it('closing the dialog closes a window it opened, and only then; switching tabs keeps it open', async () => {
    stubTailnet(READY);
    await render();
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverClose).not.toHaveBeenCalled();

    stubTailnet(READY);
    await render();
    await makeDiscoverable();
    await act(async () => { tab('LAN').click(); });
    await tick();
    expect(a2a.discoverClose).not.toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverClose).toHaveBeenCalledTimes(1);
  });

  it('Stop closes the window and puts the button back; polling stops with it', async () => {
    stubTailnet(READY);
    await render();
    await makeDiscoverable();
    a2a.discoverStatus.mockResolvedValue(windowStatus({ open: false, expiresAt: null, ended: { reason: 'stopped', at: Date.now() } }));
    await act(async () => { q<HTMLButtonElement>('discover-stop')!.click(); });
    await flush();
    expect(a2a.discoverClose).toHaveBeenCalledTimes(1);
    expect(q('discover-make')).not.toBeNull();
    expect(q('discover-receive-line')).toBeNull();
    const reads = a2a.discoverStatus.mock.calls.length;
    await tick(5_000);
    expect(a2a.discoverStatus.mock.calls.length).toBe(reads);
  });

  it('a card waiting while another tab shows marks the Tailscale tab, and never switches to it', async () => {
    stubTailnet(READY);
    await render();
    await makeDiscoverable();
    await act(async () => { tab('Invite this PC').click(); });
    expect(q('discover-tab-mark')).toBeNull();
    a2a.discoverStatus.mockResolvedValue(windowStatus({ incoming: card('deciding') }));
    await tick();
    expect(q('discover-tab-mark')).not.toBeNull();
    expect(q('remote-connect-invite')).not.toBeNull();
    expect(tabLabels()[0]).toBe('Tailscale, Needs you');
    // Shown, the card is the mark; decided, it goes.
    await act(async () => { tab('Tailscale, Needs you').click(); });
    expect(q('discover-tab-mark')).toBeNull();
    await act(async () => { tab('Invite this PC').click(); });
    a2a.discoverStatus.mockResolvedValue(windowStatus());
    await tick();
    expect(q('discover-tab-mark')).toBeNull();
  });

  it('a window that opens after the dialog closed is closed at once', async () => {
    stubTailnet(READY);
    let answer!: (v: unknown) => void;
    a2a.discoverOpen.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await render();
    await act(async () => { q<HTMLButtonElement>('discover-make')!.click(); });
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverClose).not.toHaveBeenCalled();
    await act(async () => { answer({ ok: true, status: windowStatus() }); });
    await flush();
    expect(a2a.discoverClose).toHaveBeenCalledTimes(1);
  });

  it('mounting under StrictMode (effects run twice) closes nothing', async () => {
    stubTailnet(READY);
    await act(async () => root.render(<StrictMode><RemoteConnectDialog onClose={onClose} onLinkPane={onLinkPane} /></StrictMode>));
    await flush();
    expect(q('remote-connect-tailscale')).not.toBeNull();
    expect(discoverCalls()).toEqual([]);
  });

  it('a port in use says so with Use port N, which moves the listener with PC messages still off and opens again', async () => {
    stubTailnet(READY, false);
    const off = (port: number) => ({ enabled: false, port, listening: false, hostId: 'me', name: 'MAC', fingerprint256: null, lastError: null });
    a2a.discoverOpen.mockResolvedValueOnce({
      ok: false, reason: 'listen-failed',
      listen: { port: 45660, lastError: 'listen EADDRINUSE: address already in use 0.0.0.0:45660', lastErrorCode: 'EADDRINUSE', lastErrorPort: 45660 },
    });
    a2a.configure.mockResolvedValue(off(45661));
    await render();
    await makeDiscoverable();
    expect(a2a.discoverOpen).toHaveBeenNthCalledWith(1, { turnOn: true });
    const notice = document.querySelector<HTMLElement>('[data-listen-problem="a2a"]');
    expect(notice?.textContent).toMatch(/Port 45660 is in use by another program\./);
    expect(notice?.textContent).not.toMatch(/EADDRINUSE/);
    const use = document.querySelector<HTMLButtonElement>('[data-listen-use-port="45661"]')!;
    expect(use.textContent).toBe('Use port 45661');
    await act(async () => { use.click(); });
    await flush();
    expect(a2a.configure).toHaveBeenCalledWith({ port: 45661 });
    expect(a2a.discoverOpen).toHaveBeenNthCalledWith(2, { turnOn: true });
    expect(q('discover-countdown')).not.toBeNull();
  });

  it("a refusal that carries the daemon's report names the holder and the port it found free", async () => {
    stubTailnet(READY, false);
    a2a.discoverOpen.mockResolvedValueOnce({
      ok: false, reason: 'listen-failed',
      listen: {
        port: 45660, lastError: 'listen EADDRINUSE', lastErrorCode: 'EADDRINUSE', lastErrorPort: 45660,
        report: { problem: { kind: 'port-in-use', port: 45660 }, holder: { kind: 'wmux', pid: 4242 }, suggestion: 45670 },
      },
    });
    const listenProblem = vi.fn(async () => null);
    vi.stubGlobal('electronAPI', { a2aRemote: a2a, remote, web, netFirewall: { listenProblem, status: vi.fn() } });
    await render();
    await makeDiscoverable();
    expect(document.querySelector('[data-listen-problem="a2a"]')?.textContent).toMatch(/Port 45660 is in use by another copy of wmux\./);
    expect(document.querySelector('[data-listen-use-port="45670"]')).not.toBeNull();
    // The refusal said it all: the daemon is not asked again.
    expect(listenProblem).not.toHaveBeenCalled();
  });

  const PC = (extra: Record<string, unknown> = {}) => ({
    ip: '100.101.12.4', device: 'DESKTOP-KRO4QJQ', dnsName: 'desktop-kro4qjq.tail1.ts.net', os: 'windows', login: 'open.wong2kim@gmail.com',
    name: 'DESKTOP-KRO4QJQ', version: '4.14.0', state: 'ready', alreadyConnected: false, ...extra,
  });
  const SCAN = { ok: true, pcs: [PC()], checked: 5, skipped: { offline: 2, mobile: 1, otherUser: 0, unsupported: 0, overCap: 0 } };
  const waiting = () => ({ state: 'waiting', sessionId: 's1', pc: PC(), code: '482913', expiresAt: Date.now() + 120_000 });
  async function findPcs() {
    await act(async () => { q<HTMLButtonElement>('discover-find')!.click(); });
    await flush();
  }
  async function connectFirst() {
    a2a.discoverConnect.mockResolvedValue({ ok: true, sessionId: 's1', code: '482913', expiresAt: Date.now() + 120_000 });
    a2a.discoverOutgoingStatus.mockResolvedValue(waiting());
    await act(async () => { q<HTMLButtonElement>('discover-connect')!.click(); });
    await flush();
  }

  it('Find PCs scans (nothing scans on show), lists the PCs, re-scans every 5 s for 2 minutes, then offers Search again', async () => {
    stubTailnet(READY);
    a2a.discoverScan.mockResolvedValue(SCAN);
    await render();
    await tick(5_000);
    expect(a2a.discoverScan).not.toHaveBeenCalled();
    expect(q('discover-find')?.className).toContain('ui-btn-primary');
    await findPcs();
    expect(a2a.discoverScan).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-discover-pc="100.101.12.4"]')?.textContent).toMatch(/DESKTOP-KRO4QJQ.*Windows · wmux 4\.14\.0/);
    expect(q('discover-searching')?.textContent).toBe('Searching · 5 online devices');
    expect(q('discover-offline')?.textContent).toBe('2 offline devices were not checked.');
    await tick(5_000);
    expect(a2a.discoverScan).toHaveBeenCalledTimes(2);
    // 115 s after Find PCs: still re-scanning.
    for (let i = 0; i < 22; i++) await tick(5_000);
    expect(q('discover-search-again')).toBeNull();
    // The 2-minute mark itself, not the next 5 s tick.
    await tick(5_000);
    const scans = a2a.discoverScan.mock.calls.length;
    expect(scans).toBeGreaterThanOrEqual(20);
    expect(scans).toBeLessThanOrEqual(25);
    expect(q('discover-search-again')).not.toBeNull();
    await tick(30_000);
    expect(a2a.discoverScan.mock.calls.length).toBe(scans);
    expect(discoverCalls()).toEqual(['discoverScan']);
  });

  it('Connect sends only the scanned address; the dialog shows only that PC and the code until it is withdrawn with Cancel', async () => {
    stubTailnet(READY);
    a2a.discoverScan.mockResolvedValue(SCAN);
    await render();
    await findPcs();
    await connectFirst();
    expect(a2a.discoverConnect).toHaveBeenCalledWith({ ip: '100.101.12.4' });
    expect(document.querySelector('.ui-dialog-title')?.textContent).toBe('Connect to DESKTOP-KRO4QJQ');
    expect(document.querySelector('.ui-dialog-description')?.textContent).toBe('Windows · your tailnet');
    expect(q('remote-connect-tabs')).toBeNull();
    expect(q('discover-code')?.textContent).toBe('482 913');
    expect(q('discover-waiting')?.textContent).toMatch(/Waiting for DESKTOP-KRO4QJQ to allow · [12]:\d\d/);
    // No re-scan while the request is out; its state is read once a second.
    const scans = a2a.discoverScan.mock.calls.length;
    await tick(5_000);
    expect(a2a.discoverScan.mock.calls.length).toBe(scans);
    expect(a2a.discoverOutgoingStatus.mock.calls.length).toBeGreaterThanOrEqual(4);

    a2a.discoverOutgoingStatus.mockResolvedValue({ state: 'cancelled', sessionId: 's1', pc: PC(), code: null, expiresAt: null });
    await act(async () => { q<HTMLButtonElement>('discover-cancel')!.click(); });
    await flush();
    expect(a2a.discoverOutgoingCancel).toHaveBeenCalledTimes(1);
    expect(q('remote-connect-tabs')).not.toBeNull();
    expect(document.querySelector('.ui-dialog-title')?.textContent).toBe('Connect a PC');
    expect(document.querySelector('[data-discover-pc="100.101.12.4"]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverOutgoingCancel).toHaveBeenCalledTimes(1);
  });

  it('closing the dialog while a request waits withdraws it', async () => {
    stubTailnet(READY);
    a2a.discoverScan.mockResolvedValue(SCAN);
    await render();
    await findPcs();
    await connectFirst();
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverOutgoingCancel).toHaveBeenCalledTimes(1);
  });

  it('allowed and joined: says so and offers Link a pane now; a denial keeps the list to ask again', async () => {
    stubTailnet(READY);
    a2a.discoverScan.mockResolvedValue(SCAN);
    await render();
    await findPcs();
    await connectFirst();
    a2a.discoverOutgoingStatus.mockResolvedValue({ ...waiting(), state: 'denied' });
    await tick();
    expect(q('discover-request-line')?.textContent).toBe('DESKTOP-KRO4QJQ denied the request.');
    expect(q('remote-connect-tabs')).not.toBeNull();
    expect(q('discover-connect')).not.toBeNull();

    await connectFirst();
    const host = { v: 1, hostId: HOST, name: 'DESKTOP-KRO4QJQ', addresses: ['100.101.12.4'], port: 45660, fingerprint256: 'AA', peerId: 'p', createdAt: '' };
    a2a.discoverOutgoingStatus.mockResolvedValue({ ...waiting(), state: 'joined', host });
    await tick();
    expect(q('discover-request-line')?.textContent).toBe('Paired with DESKTOP-KRO4QJQ.');
    act(() => q<HTMLButtonElement>('remote-connect-link-pane')!.click());
    expect(onLinkPane).toHaveBeenCalledWith(HOST);
    // Joined is over: closing withdraws nothing.
    act(() => root.unmount());
    root = createRoot(container);
    expect(a2a.discoverOutgoingCancel).not.toHaveBeenCalled();
  });

  it('after the other PC allows, nothing pairs until this PC confirms the codes match', async () => {
    stubTailnet(READY);
    a2a.discoverScan.mockResolvedValue(SCAN);
    await render();
    await findPcs();
    await connectFirst();
    a2a.discoverOutgoingStatus.mockResolvedValue({ ...waiting(), state: 'confirm', expiresAt: Date.now() + 60_000 });
    await tick();
    expect(q('discover-code')?.textContent).toBe('482 913');
    expect(q('discover-waiting')?.textContent).toMatch(/^DESKTOP-KRO4QJQ allowed\. If the codes match, connect · (1:00|0:5\d)$/);
    await tick(5_000);
    expect(a2a.discoverOutgoingConfirm).not.toHaveBeenCalled();
    await act(async () => { q<HTMLButtonElement>('discover-confirm')!.click(); });
    await flush();
    expect(a2a.discoverOutgoingConfirm).toHaveBeenCalledTimes(1);
    expect(a2a.discoverOutgoingConfirm).toHaveBeenCalledWith();
    expect(q('discover-cancel')?.hasAttribute('disabled')).toBe(true);
  });

  it('an allowance left unconfirmed reads as timed out, whether it ends expired or gone', async () => {
    for (const end of ['expired', 'gone']) {
      stubTailnet(READY);
      a2a.discoverScan.mockResolvedValue(SCAN);
      await render();
      await findPcs();
      await connectFirst();
      a2a.discoverOutgoingStatus.mockResolvedValue({ ...waiting(), state: 'confirm' });
      await tick();
      a2a.discoverOutgoingStatus.mockResolvedValue({ ...waiting(), state: end });
      await tick();
      expect(q('discover-request-line')?.textContent).toBe('DESKTOP-KRO4QJQ did not answer in time.');
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('the request poll stops on every state that ends it', async () => {
    const host = { v: 1, hostId: HOST, name: 'DESKTOP-KRO4QJQ', addresses: [], port: 45660, fingerprint256: 'AA', peerId: 'p', createdAt: '' };
    for (const end of [{ state: 'denied' }, { state: 'expired' }, { state: 'gone' }, { state: 'failed', error: 'timeout' }, { state: 'joined', host }, { state: 'cancelled' }]) {
      stubTailnet(READY);
      a2a.discoverScan.mockResolvedValue(SCAN);
      await render();
      await findPcs();
      await connectFirst();
      a2a.discoverOutgoingStatus.mockResolvedValue({ ...waiting(), ...end });
      await tick();
      const reads = a2a.discoverOutgoingStatus.mock.calls.length;
      await tick(5_000);
      expect(a2a.discoverOutgoingStatus.mock.calls.length, end.state).toBe(reads);
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('a connect that answers after Cancel, or after the dialog closed, is withdrawn', async () => {
    for (const how of ['cancel', 'close'] as const) {
      stubTailnet(READY);
      a2a.discoverScan.mockResolvedValue(SCAN);
      let answer!: (v: unknown) => void;
      a2a.discoverConnect.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      await render();
      await findPcs();
      await act(async () => { q<HTMLButtonElement>('discover-connect')!.click(); });
      if (how === 'cancel') {
        await act(async () => { q<HTMLButtonElement>('discover-cancel')!.click(); });
        await flush();
      } else {
        act(() => root.unmount());
        root = createRoot(container);
      }
      const before = a2a.discoverOutgoingCancel.mock.calls.length;
      await act(async () => { answer({ ok: true, sessionId: 's1', code: '482913', expiresAt: Date.now() + 120_000 }); });
      await flush();
      expect(a2a.discoverOutgoingCancel.mock.calls.length, how).toBe(before + 1);
      if (how === 'cancel') {
        expect(q('discover-code')).toBeNull();
        act(() => root.unmount());
        root = createRoot(container);
      }
    }
  });

  it('a timed re-scan that fails keeps the list and stops quietly; only Find PCs says it failed', async () => {
    stubTailnet(READY);
    a2a.discoverScan.mockResolvedValueOnce(SCAN);
    await render();
    await findPcs();
    a2a.discoverScan.mockRejectedValueOnce(new Error('timeout'));
    await tick(5_000);
    expect(q('discover-failed')).toBeNull();
    expect(document.querySelector('[data-discover-pc="100.101.12.4"]')).not.toBeNull();
    expect(q('discover-search-again')).not.toBeNull();
    const scans = a2a.discoverScan.mock.calls.length;
    await tick(15_000);
    expect(a2a.discoverScan.mock.calls.length).toBe(scans);
    a2a.discoverScan.mockRejectedValueOnce(new Error('timeout'));
    await act(async () => { q<HTMLButtonElement>('discover-search-again')!.click(); });
    await flush();
    expect(q('discover-failed')).not.toBeNull();
  });
});
