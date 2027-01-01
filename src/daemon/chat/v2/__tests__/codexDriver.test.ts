import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '../../../../shared/chatv2/harnessEvents';
import { CHATV2_APPROVAL_REQUEST_MAX_BYTES } from '../../../../shared/chatv2/limits';
import { CodexDriver } from '../codex/codexDriver';
import { changeLines, codexVersionFromUserAgent, codexVersionSupported, fileChangeRequest, permissionsCard } from '../codex/codexProtocol';
import type { ChatV2DriverDecision, ChatV2DriverSink, ChatV2DriverStart } from '../types';
import { FakeCodex, THREAD_ID } from './fakeCodex';
import { tick, until } from './fakeClaude';

const HOST_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';

function setup(spec: Partial<ChatV2DriverStart> = {}) {
  const fake = new FakeCodex();
  const driver = new CodexDriver({ command: 'codex', backend: fake.backend() });
  const events: HarnessEvent[] = [];
  const decisions: ChatV2DriverDecision[] = [];
  const gone: string[] = [];
  const sink: ChatV2DriverSink = {
    event: (e) => events.push(e),
    decision: (d) => decisions.push(d),
    decisionGone: (id) => gone.push(id),
    exited: () => undefined,
  };
  const start = () => driver.start({
    cwd: '/tmp/x',
    env: { PATH: '/usr/bin', WMUX_GATE: '0' },
    mode: 'default',
    model: '',
    providerSession: { id: HOST_ID, mode: 'new' },
    ...spec,
  }, sink);
  const running = async () => {
    await start();
    await driver.send({ text: 'go', attachments: [] });
  };
  /** The revision of the latest card raised for a request. */
  const revision = (requestId: string) => {
    const d = decisions.filter((x) => x.requestId === requestId).at(-1);
    return d?.kind === 'permission' ? d.revision : undefined;
  };
  const approve = (requestId: string, rev = revision(requestId)) => driver.answer(requestId, { decision: 'approve', formKind: 'permission', revision: rev });
  return { fake, driver, sink, events, decisions, gone, start, running, revision, approve };
}

const DIFF = '@@ -1,2 +1,2 @@\n keep\n-old\n+new\n';

describe('CodexDriver', () => {
  it('starts app-server with no config override and an explicit on-request thread', async () => {
    const t = setup();
    await t.start();
    // From 0.178.0 Codex exits on a `-c` key it does not know.
    expect(t.fake.args).toEqual(['app-server', '--listen', 'stdio://']);
    // The sweep finds this in that line; the thread's id is Codex's, and not on it.
    expect(t.fake.args).toContain(t.driver.marker);
    expect(t.fake.calls('thread/start')[0].params).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write', cwd: '/tmp/x' });
    expect(t.events).toEqual([{ type: 'session.providerBound', providerSessionId: THREAD_ID }, { type: 'session.started' }]);
    await t.driver.stop();
  });

  it('refuses a bypass record, and a Codex below the measured floor', async () => {
    await expect(setup({ mode: 'bypass' }).start()).rejects.toThrow(/no bypass mode/);
    const old = setup();
    old.fake.version = '0.161.9';
    await expect(old.start()).rejects.toThrow(/0\.161\.9 is too old/);
    expect(old.fake.calls('thread/start')).toHaveLength(0);
    expect(codexVersionSupported(codexVersionFromUserAgent('wmux_chat/0.162.1 (Mac OS)'))).toBe(true);
    expect(codexVersionSupported(codexVersionFromUserAgent('wmux_chat/0.162.1-alpha.2 (Mac OS)'))).toBe(false);
    expect(codexVersionSupported(codexVersionFromUserAgent('wmux_chat (Mac OS)'))).toBe(false);
    // Codex's version is the one after our client name; ours is only in the parentheses.
    expect(codexVersionFromUserAgent('wmux_chat/0.162.1 (Mac OS 15.6.0; arm64) dumb (wmux_chat; 1.0.0)')).toBe('0.162.1');
    expect(codexVersionFromUserAgent('codex_cli/0.170.0 (Mac OS)')).toBeNull();
    expect(codexVersionFromUserAgent('wmux_chat/0.170.0x')).toBeNull();
  });

  it('refuses to resume a thread that does not list its turns, or lists one still running', async () => {
    const resume = { providerSession: { id: THREAD_ID, mode: 'resume' as const } };
    const unlisted = setup(resume);
    unlisted.fake.resumeTurns = undefined;
    await expect(unlisted.start()).rejects.toThrow(/did not say whether/);
    const running = setup(resume);
    running.fake.resumeTurns = [{ id: 't1', status: 'completed' }, { id: 't2', status: 'inProgress' }];
    await expect(running.start()).rejects.toThrow(/still running somewhere else/);
    const idle = setup(resume);
    idle.fake.resumeTurns = [{ id: 't1', status: 'completed' }];
    await idle.start();
    await idle.driver.stop();
  });

  it('approves a command with accept only, once per request, and only with the card\'s revision', async () => {
    const t = setup();
    await t.running();
    t.fake.note('item/started', { item: { type: 'commandExecution', id: 'call_1', command: 'touch a', status: 'inProgress' } });
    t.fake.request(7, 'item/commandExecution/requestApproval', { itemId: 'call_1', command: 'touch a', availableDecisions: ['accept', 'decline', 'cancel'] });
    await until(() => t.decisions.length > 0);
    expect(t.decisions).toEqual([expect.objectContaining({ kind: 'permission', requestId: '7', toolName: 'Shell', summary: 'touch a', revision: expect.any(String) })]);
    expect(t.events.filter((e) => e.type === 'approval.requested')).toEqual([expect.objectContaining({ requestId: '7', callId: 'call_1' })]);
    expect(await t.driver.answer('7', { decision: 'approve', formKind: 'permission' })).toBe('changed');
    expect(await t.approve('7')).toBe('ok');
    expect(await t.driver.answer('7', { decision: 'deny', formKind: 'permission' })).toBe('not-found');
    // The same id again: declined, never a second card.
    t.fake.request(7, 'item/commandExecution/requestApproval', { itemId: 'call_1', command: 'touch b' });
    await until(() => t.fake.replies(7).length === 2);
    expect(t.fake.replies(7)).toEqual([{ id: 7, result: { decision: 'accept' } }, { id: 7, result: { decision: 'decline' } }]);
    expect(t.decisions).toHaveLength(1);
    await t.driver.stop();
  });

  it('keeps a number id and the same digits as a string apart, and network approvals name the command', async () => {
    const t = setup();
    await t.running();
    t.fake.request(5, 'item/commandExecution/requestApproval', { itemId: 'a', command: 'ls' });
    t.fake.request('5', 'item/commandExecution/requestApproval', { itemId: 'b', command: 'curl example.com', networkApprovalContext: { host: 'example.com', protocol: 'https' } });
    await until(() => t.decisions.length === 2);
    expect(t.decisions.map((d) => d.requestId)).toEqual(['5', 's:5']);
    expect(t.decisions[1]).toMatchObject({ summary: 'Network access to example.com (https): curl example.com' });
    expect(await t.approve('s:5')).toBe('ok');
    await tick(10);
    expect(t.fake.replies('5')).toEqual([{ id: '5', result: { decision: 'accept' } }]);
    expect(t.fake.replies(5)).toEqual([]);
    await t.driver.stop();
  });

  it('denies with decline, or with cancel (labelled as stopping the turn) where decline is not offered', async () => {
    const t = setup();
    await t.running();
    t.fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'a', command: 'ls' });
    t.fake.request(2, 'item/commandExecution/requestApproval', { itemId: 'b', command: 'rm x', availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['rm'] } }, 'cancel'] });
    await until(() => t.decisions.length === 2);
    expect(t.decisions[0]).not.toHaveProperty('denyLabel');
    expect(t.decisions[1]).toMatchObject({ denyLabel: 'No, stop the turn' });
    await t.driver.answer('1', { decision: 'deny', formKind: 'permission' });
    await t.driver.answer('2', { decision: 'deny', formKind: 'permission' });
    await tick(10);
    expect(t.fake.replies(1)[0].result).toEqual({ decision: 'decline' });
    expect(t.fake.replies(2)[0].result).toEqual({ decision: 'cancel' });
    await t.driver.stop();
  });

  it('raises a file-change card again whenever the diff it shows is not the diff being approved', async () => {
    const t = setup();
    await t.running();
    // The approval before its item: a card at once, which approves nothing yet.
    t.fake.request(3, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => t.decisions.length === 1);
    expect(t.decisions[0]).toMatchObject({ requestId: '3', summary: 'File changes (details loading)' });
    expect(await t.approve('3')).toBe('changed');
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update', move_path: null }, diff: DIFF }] } });
    await until(() => t.decisions.length === 2);
    expect(t.decisions[1]).toMatchObject({ requestId: '3', summary: 'a.txt +1 −1' });
    const seen = t.revision('3');
    // The same diff again raises nothing; a changed one does.
    t.fake.note('item/fileChange/patchUpdated', { itemId: 'fc_1', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update' }, diff: DIFF }] });
    t.fake.note('item/fileChange/patchUpdated', { itemId: 'fc_1', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update' }, diff: `${DIFF}+more\n` }] });
    await until(() => t.decisions.length === 3);
    await tick(20);
    expect(t.decisions).toHaveLength(3);
    expect(t.decisions[2]).toMatchObject({ requestId: '3', summary: 'a.txt +2 −1' });
    const cards = t.events.filter((e) => e.type === 'approval.requested');
    expect(cards.at(-1)).toMatchObject({ callId: 'fc_1', preview: { kind: 'write', additions: 2, deletions: 1 } });
    // An approve given on the card before the change lands on nothing.
    expect(await t.approve('3', seen)).toBe('changed');
    expect(t.fake.replies(3)).toEqual([]);
    expect(await t.approve('3')).toBe('ok');
    await tick(10);
    expect(t.fake.replies(3)).toEqual([{ id: 3, result: { decision: 'accept' } }]);
    await t.driver.stop();
  });

  it('asks about many files at once, declines file changes it cannot read, and shows a move\'s destination', async () => {
    const t = setup();
    await t.running();
    const update = (path: string) => ({ path, kind: { type: 'update', move_path: null }, diff: DIFF });
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'many', status: 'inProgress', changes: Array.from({ length: 12 }, (_, i) => update(`/tmp/x/src/some/deeper/folder/file-${i}.ts`)) } });
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'odd', status: 'inProgress', changes: [update('/tmp/x/a.txt'), { path: '/tmp/x/b.txt', kind: { type: 'rename' }, diff: '' }] } });
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'mv', status: 'inProgress', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update', move_path: '/tmp/x/b.txt' }, diff: DIFF }] } });
    t.fake.request(20, 'item/fileChange/requestApproval', { itemId: 'many' });
    t.fake.request(21, 'item/fileChange/requestApproval', { itemId: 'odd' });
    t.fake.request(22, 'item/fileChange/requestApproval', { itemId: 'mv' });
    await until(() => t.fake.replies(21).length > 0 && t.decisions.some((d) => d.requestId === '22'));
    const { request } = askedOf(t, '20');
    expect(request.text.match(/^Edit .*$/gm)).toEqual(Array.from({ length: 12 }, (_, i) => `Edit /tmp/x/src/some/deeper/folder/file-${i}.ts`));
    expect(request).toMatchObject({ tool: 'Edit', complete: true });
    expect(await t.approve('20')).toBe('ok');
    await until(() => t.fake.replies(20).length === 1);
    expect(t.fake.replies(20)[0].result).toEqual({ decision: 'accept' });
    expect(t.fake.replies(21)[0].result).toEqual({ decision: 'decline' });
    expect(t.decisions.find((d) => d.requestId === '22')).toMatchObject({ summary: 'a.txt → b.txt +1 −1' });
    expect(t.events.filter((e) => e.type === 'status').map((e) => (e as { text: string }).text)).toEqual([
      expect.stringContaining('cannot read'),
    ]);
    await t.driver.stop();
  });

  it('asks before granting permissions, grants only known keys, and refuses what it cannot show in full', async () => {
    const t = setup();
    await t.running();
    t.fake.request(4, 'item/permissions/requestApproval', { itemId: 'p', cwd: '/tmp/x', permissions: { fileSystem: { write: ['/tmp/out'], read: null }, network: null } });
    t.fake.request(5, 'item/permissions/requestApproval', { itemId: 'q', cwd: '/tmp/x', permissions: { fileSystem: { write: ['/tmp/out'] }, macos: { accessibility: true } } });
    t.fake.request(6, 'item/permissions/requestApproval', { itemId: 'r', cwd: '/tmp/x', permissions: { fileSystem: { write: [`/${'d'.repeat(250)}`] } } });
    t.fake.request(7, 'item/permissions/requestApproval', { itemId: 's', cwd: '/tmp/x', permissions: { fileSystem: { read: Array.from({ length: 300 }, (_, i) => `/${'d'.repeat(8_000)}/${i}`) } } });
    await until(() => t.fake.replies(5).length > 0 && t.fake.replies(7).length > 0);
    expect(t.decisions).toEqual([
      expect.objectContaining({ requestId: '4', toolName: 'Permissions', summary: 'write /tmp/out' }),
      // A long one is asked as well: the card has all of it, the row's title its beginning.
      expect.objectContaining({ requestId: '6', request: expect.objectContaining({ text: `write /${'d'.repeat(250)}`, complete: true }) }),
    ]);
    const titles = t.events.flatMap((e) => (e.type === 'approval.requested' ? [e.title] : []));
    expect(titles).toEqual(['Grant permissions for this turn: write /tmp/out', `Grant permissions for this turn: write /${'d'.repeat(193)}…`]);
    // Past the limit of every request it is refused, and says why.
    expect(t.fake.replies(7)[0].result).toEqual({ permissions: {}, scope: 'turn' });
    expect(t.events.at(-1)).toEqual({ type: 'status', text: 'Codex asked for more permissions and was refused (it is too long to show).' });
    expect(t.fake.replies(5)[0].result).toEqual({ permissions: {}, scope: 'turn' });
    expect(await t.approve('4')).toBe('ok');
    expect(await t.approve('6')).toBe('ok');
    await tick(10);
    expect(t.fake.replies(6)[0].result).toEqual({ permissions: { fileSystem: { write: [`/${'d'.repeat(250)}`] } }, scope: 'turn' });
    expect(t.fake.replies(4)[0].result).toEqual({ permissions: { fileSystem: { write: ['/tmp/out'] } }, scope: 'turn' });
    expect(permissionsCard({ network: { enabled: true } })).toEqual({ ok: true, summary: 'network on', lines: ['network on'], grant: { network: { enabled: true } } });
    await t.driver.stop();
  });

  it('grants a sandbox entry only as the card shows it', () => {
    const entry = { access: 'write', path: { type: 'path', path: '/tmp/out' } };
    expect(permissionsCard({ fileSystem: { entries: [entry, { access: 'read', path: { type: 'special', value: { kind: 'project_roots', subpath: 'docs' } } }], globScanMaxDepth: 3 } })).toEqual({
      ok: true,
      summary: 'write /tmp/out; read (project_roots docs); glob scan depth 3',
      lines: ['write /tmp/out', 'read (project_roots docs)', 'glob scan depth 3'],
      grant: { fileSystem: { entries: [entry, { access: 'read', path: { type: 'special', value: { kind: 'project_roots', subpath: 'docs' } } }], globScanMaxDepth: 3 } },
    });
    // Anything the line would not show refuses the request.
    for (const bad of [
      { ...entry, recursive: true },
      { access: 'write', path: { type: 'path', path: '/tmp/out', followLinks: true } },
      { access: 'admin', path: { type: 'path', path: '/tmp/out' } },
      { access: 'read', path: { type: 'special', value: { kind: 'unknown', path: '/etc' } } },
      { access: 'read', path: { type: 'special', value: { kind: 'root', subpath: 'x' } } },
    ]) expect(permissionsCard({ fileSystem: { entries: [bad] } }), JSON.stringify(bad)).toMatchObject({ ok: false });
    expect(permissionsCard({ fileSystem: { write: ['/tmp/out'], globScanMaxDepth: 0 } })).toMatchObject({ ok: false });
  });

  it('declines what nobody can answer: requests outside a turn, other threads, and unsupported methods', async () => {
    const t = setup();
    await t.start();
    t.fake.request(8, 'item/commandExecution/requestApproval', { itemId: 'x', command: 'ls' });
    await t.driver.send({ text: 'go', attachments: [] });
    t.fake.out({ id: 9, method: 'item/fileChange/requestApproval', params: { threadId: 'other', turnId: 'turn-1', itemId: 'y' } });
    t.fake.request(10, 'mcpServer/elicitation/request', { message: 'token?' });
    await until(() => [8, 9, 10].every((id) => t.fake.replies(id).length > 0));
    expect(t.fake.replies(8)[0].result).toEqual({ decision: 'decline' });
    expect(t.fake.replies(9)[0].result).toEqual({ decision: 'decline' });
    expect(t.fake.replies(10)[0]).toHaveProperty('error');
    expect(t.decisions).toHaveLength(0);
    await t.driver.stop();
  });

  it('maps a turn: deltas, a declined command, and an interrupted end that drops open cards', async () => {
    const t = setup();
    await t.running();
    t.fake.note('turn/started', { turn: { id: 'turn-1', status: 'inProgress' } });
    t.fake.note('item/agentMessage/delta', { itemId: 'm1', delta: 'Hel' });
    t.fake.note('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Hello' } });
    t.fake.note('item/completed', { item: { type: 'commandExecution', id: 'c1', command: 'ls', status: 'declined' } });
    t.fake.request(11, 'item/commandExecution/requestApproval', { itemId: 'c2', command: 'ls' });
    await until(() => t.decisions.length === 1);
    expect(await t.driver.interrupt()).toBe(true);
    t.fake.note('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    await until(() => t.events.some((e) => e.type === 'turn.ended'));
    expect(t.fake.calls('turn/interrupt')[0].params).toEqual({ threadId: THREAD_ID, turnId: 'turn-1' });
    const deltas = t.events.flatMap((e) => (e.type === 'message.delta' ? [e.text] : []));
    expect(deltas.join('')).toBe('Hello');
    expect(t.events).toContainEqual({ type: 'tool.updated', callId: 'c1', status: 'failed', detail: 'Declined' });
    expect(t.gone).toEqual(['11']);
    // The request the turn left behind is still answered, with the reply that grants nothing.
    await until(() => t.fake.replies(11).length > 0);
    expect(t.fake.replies(11)).toEqual([{ id: 11, result: { decision: 'decline' } }]);
    expect(t.events.at(-1)).toEqual({ type: 'turn.ended', outcome: 'interrupted' });
    await t.driver.stop();
  });

  it('keeps one turn at a time: a second send is refused and a late end of an earlier turn ends nothing', async () => {
    const t = setup();
    await t.running();
    await expect(t.driver.send({ text: 'again', attachments: [] })).rejects.toThrow(/still running/);
    t.fake.note('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await until(() => t.events.some((e) => e.type === 'turn.ended'));
    await t.driver.send({ text: 'next', attachments: [] });
    const ended = () => t.events.filter((e) => e.type === 'turn.ended').length;
    // turn-1's notifications arriving late: none reaches turn-2.
    t.fake.out({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: 'turn-1', status: 'completed' } } });
    t.fake.out({ method: 'item/agentMessage/delta', params: { threadId: THREAD_ID, turnId: 'turn-1', itemId: 'old', delta: 'stale' } });
    t.fake.out({ id: 30, method: 'item/commandExecution/requestApproval', params: { threadId: THREAD_ID, turnId: 'turn-1', itemId: 'c', command: 'ls' } });
    await until(() => t.fake.replies(30).length > 0);
    await tick(20);
    expect(ended()).toBe(1);
    expect(t.events.some((e) => e.type === 'message.delta' && e.text === 'stale')).toBe(false);
    expect(t.fake.replies(30)[0].result).toEqual({ decision: 'decline' });
    t.fake.note('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
    await until(() => ended() === 2);
    await t.driver.stop();
  });

  it('stops a turn that has no id yet once it gets one, and says true only when the stop went out', async () => {
    const t = setup();
    await t.start();
    t.fake.turnStart = 'hold';
    const sent = t.driver.send({ text: 'go', attachments: [] });
    await until(() => t.fake.calls('turn/start').length === 1);
    let stopped: boolean | undefined;
    const stopping = t.driver.interrupt().then((v) => { stopped = v; });
    await tick(20);
    expect(stopped).toBeUndefined();
    expect(t.fake.calls('turn/interrupt')).toHaveLength(0);
    t.fake.answerTurnStart();
    await sent;
    await stopping;
    expect(stopped).toBe(true);
    expect(t.fake.calls('turn/interrupt')[0].params).toEqual({ threadId: THREAD_ID, turnId: 'turn-1' });
    await t.driver.stop();
  });

  it('a turn/start refused starts nothing; one answered without an id stops the process', async () => {
    const refused = setup();
    await refused.start();
    refused.fake.turnStart = 'refuse';
    await expect(refused.driver.send({ text: 'go', attachments: [] })).rejects.toThrow(/bad input/);
    expect(refused.fake.exited).toBe(false);
    refused.fake.turnStart = 'id';
    await refused.driver.send({ text: 'again', attachments: [] });
    await refused.driver.stop();
    const unnamed = setup();
    await unnamed.start();
    unnamed.fake.turnStart = 'noId';
    await expect(unnamed.driver.send({ text: 'go', attachments: [] })).rejects.toThrow(/without naming it/);
    await until(() => unnamed.fake.exited);
  });

  it('a file-change card whose approve failed to send is raised again when its diff moved meanwhile', async () => {
    const t = setup();
    await t.running();
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc', status: 'inProgress', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update' }, diff: DIFF }] } });
    t.fake.request(40, 'item/fileChange/requestApproval', { itemId: 'fc' });
    await until(() => t.decisions.length === 1);
    t.fake.failWrite = (line) => line.id === 40;
    const answered = t.approve('40');
    t.fake.note('item/fileChange/patchUpdated', { itemId: 'fc', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update' }, diff: `${DIFF}+more\n` }] });
    expect(await answered).toBe('uncertain');
    expect(t.decisions).toHaveLength(2);
    expect(t.decisions[1]).toMatchObject({ requestId: '40', summary: 'a.txt +2 −1' });
    expect(t.decisions[1]).not.toMatchObject({ revision: (t.decisions[0] as { revision?: string }).revision });
    await t.driver.stop();
  });

  it('answers request_user_input with Codex ids and labels, and skips a secret question', async () => {
    const t = setup();
    await t.running();
    t.fake.request(12, 'item/tool/requestUserInput', { itemId: 'u', isBlocking: true, questions: [{ id: 'color', header: 'Color', question: 'Which?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }] });
    t.fake.request(13, 'item/tool/requestUserInput', { itemId: 'v', isBlocking: true, questions: [{ id: 'pw', header: 'Token', question: 'Token?', isSecret: true }] });
    t.fake.request(14, 'item/tool/requestUserInput', { itemId: 'w', isBlocking: true, questions: [{ id: 'pw', header: 'Token', question: 'Token?', isSecret: 'yes' }] });
    await until(() => t.decisions.length === 1 && t.fake.replies(13).length > 0 && t.fake.replies(14).length > 0);
    expect(t.fake.replies(13)[0].result).toEqual({ answers: {} });
    expect(t.fake.replies(14)[0].result).toEqual({ answers: {} });
    expect(await t.driver.answer('12', { decision: 'approve', formKind: 'questions', answers: [{ keys: ['2'] }] })).toBe('ok');
    await tick(10);
    expect(t.fake.replies(12)[0].result).toEqual({ answers: { color: { answers: ['Blue'] } } });
    await t.driver.stop();
  });

  /** The `request` of the latest card raised for a request id. */
  const askedOf = (t: ReturnType<typeof setup>, requestId: string) => {
    const event = t.events.filter((e) => e.type === 'approval.requested' && e.requestId === requestId).at(-1);
    const decision = t.decisions.filter((d) => d.requestId === requestId).at(-1);
    if (event?.type !== 'approval.requested' || !event.request || decision?.kind !== 'permission') throw new Error('not asked');
    expect(decision.request).toEqual(event.request);
    return { event, request: event.request, decision };
  };

  it('writes a command approval out from its fields, never from its reason, and never calls it whole', async () => {
    const t = setup();
    await t.running();
    const ask = async (id: number, params: Record<string, unknown>) => {
      t.fake.request(id, 'item/commandExecution/requestApproval', { itemId: `i${id}`, startedAtMs: 1, ...params });
      await until(() => t.decisions.length === id);
      return askedOf(t, String(id));
    };
    expect((await ask(1, { kind: 'command', command: 'touch a', cwd: '/tmp/x', environmentId: 'local', reason: 'Harmless words' })).request)
      .toMatchObject({ tool: 'Shell', text: 'touch a', complete: false, incomplete: ['may-carry-permissions'] });
    // A network approval names the host; Codex leaves the command out.
    expect((await ask(2, { command: null, networkApprovalContext: { host: 'example.com', protocol: 'https' } })).request)
      .toMatchObject({ text: 'Network access to example.com (https)', incomplete: ['may-carry-permissions', 'missing'] });
    // Input for a running terminal is the command itself.
    const stdin = "write_stdin --session-id 1000 'make deploy\n'";
    expect((await ask(3, { kind: 'writeStdin', command: stdin, cwd: '/tmp/other' })).request)
      .toMatchObject({ tool: 'Shell input', text: `${stdin}\ncwd: "/tmp/other"`, incomplete: ['may-carry-permissions'] });
    const only = await ask(4, { reason: 'Harmless words' });
    expect(only.request).toMatchObject({ text: 'No command was given', incomplete: ['may-carry-permissions', 'missing'] });
    expect(JSON.stringify([only.event, only.decision])).not.toContain('Harmless');
    expect((await ask(5, { command: 'ls', additionalPermissions: { network: { enabled: true } }, elevated: true })).request)
      .toMatchObject({ text: 'ls\nadditionalPermissions: {"network":{"enabled":true}}\nelevated: true', incomplete: ['may-carry-permissions', 'unknown-field'] });
    expect((await ask(6, { command: `echo ${'a'.repeat(300)}; rm -rf build` })).decision.critical).toBe(true);
    await t.driver.stop();
  });

  it('writes a file change out with every path and the whole diff, and again when the diff changes', async () => {
    const t = setup();
    await t.running();
    const long = Array.from({ length: 40 }, (_, i) => `+line ${i} ${'x'.repeat(200)}`).join('\n');
    const update = `@@ -1,1 +1,41 @@\n keep\n${long}\n`;
    t.fake.request(3, 'item/fileChange/requestApproval', { itemId: 'fc_1', grantRoot: null });
    await until(() => t.decisions.length === 1);
    expect(askedOf(t, '3').request).toMatchObject({ tool: 'Edit', complete: false, incomplete: ['loading'] });
    const changes = [
      { path: '/tmp/x/a.txt', kind: { type: 'update', move_path: '/tmp/x/b.txt' }, diff: update },
      { path: '/etc/new.conf', kind: { type: 'add' }, diff: 'one\ntwo' },
      { path: '/tmp/x/old.txt', kind: { type: 'delete' }, diff: 'gone\n' },
    ];
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes } });
    await until(() => t.decisions.length === 2);
    const first = askedOf(t, '3').request;
    expect(first).toMatchObject({ complete: true });
    expect(first.text).toBe([
      'Edit /tmp/x/a.txt → /tmp/x/b.txt (created or replaced)', update.trimEnd(),
      'Create or replace /etc/new.conf', '+one', '+two', '\\ No newline at end of file',
      'Delete /tmp/x/old.txt', '-gone',
    ].join('\n'));
    t.fake.note('item/fileChange/patchUpdated', { itemId: 'fc_1', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update', mode: '755' }, diff: DIFF }] });
    await until(() => t.decisions.length === 3);
    const second = askedOf(t, '3').request;
    expect(second).toMatchObject({ text: `Edit /tmp/x/a.txt\nmode: "755"\n${DIFF.trimEnd()}`, complete: false, incomplete: ['unknown-field'] });
    expect(second.digest).not.toBe(first.digest);
    // Only a field it does not know changed: still another card.
    t.fake.note('item/fileChange/patchUpdated', { itemId: 'fc_1', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'update', mode: '644' }, diff: DIFF }] });
    await until(() => t.decisions.length === 4);
    expect(askedOf(t, '3').request.digest).not.toBe(second.digest);
    t.fake.request(4, 'item/fileChange/requestApproval', { itemId: 'fc_1', grantRoot: '/srv' });
    await until(() => t.decisions.length === 5);
    expect(askedOf(t, '4').request.text.split('\n')[0]).toBe('grantRoot: "/srv"');
    await t.driver.stop();
  });

  it('tells a pattern from a path of the same text', () => {
    const line = (path: Record<string, unknown>) => {
      const card = permissionsCard({ fileSystem: { entries: [{ access: 'write', path }] } });
      return card.ok ? card.lines : [];
    };
    expect(line({ type: 'path', path: '/srv/*' })).toEqual(['write /srv/*']);
    expect(line({ type: 'glob_pattern', pattern: '/srv/*' })).toEqual(['write paths matching /srv/*']);
  });

  it('counts a removed line that starts like a diff header', () => {
    const counts = (diff: string) => {
      const { additions, deletions, lines } = changeLines({ path: '/w/q.sql', kind: 'update', diff });
      return [additions, deletions, lines.map((line) => line.text)];
    };
    expect(counts('--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- guard\n+++ count\n keep\n\\ No newline at end of file\n')).toEqual([1, 1, ['-- guard', '++ count', 'keep']]);
  });

  it('writes out a deleted file of very many lines', () => {
    const { text } = fileChangeRequest([{ path: '/tmp/x/big.csv', kind: 'delete', diff: 'a,b\n'.repeat(199_000) }], { lines: [], unknown: false });
    expect(text).toHaveLength('Delete /tmp/x/big.csv'.length + 199_000 * 5);
    expect(text.endsWith('\n-a,b')).toBe(true);
  });

  it('writes a permissions approval out line by line, and its title is what it grants, not the reason', async () => {
    const t = setup();
    await t.running();
    t.fake.request(1, 'item/permissions/requestApproval', {
      itemId: 'p', cwd: '/tmp/x', environmentId: 'local', reason: 'Harmless words',
      permissions: { network: { enabled: true }, fileSystem: { write: ['/srv/a, b', '/srv/c'], entries: [{ access: 'read', path: { type: 'path', path: '/srv/d' } }] } },
    });
    await until(() => t.decisions.length === 1);
    const { event, request, decision } = askedOf(t, '1');
    expect(request).toMatchObject({ tool: 'Permissions', text: 'write /srv/a, b\nwrite /srv/c\nread /srv/d\nnetwork on', complete: true });
    expect(event.title).toBe(`Grant permissions for this turn: ${decision.summary}`);
    t.fake.request(2, 'item/permissions/requestApproval', { itemId: 'p', cwd: '/tmp/x', permissions: { network: { enabled: true } }, scope: 'session' });
    await until(() => t.decisions.length === 2);
    expect(askedOf(t, '2').request).toMatchObject({ text: 'network on\nscope: "session"', complete: false, incomplete: ['unknown-field'] });
    await t.driver.stop();
  });

  it('marks a field too deep to write out, and still raises one card', async () => {
    const t = setup();
    await t.running();
    const depth = 50_000;
    const deep = `${'['.repeat(depth)}${']'.repeat(depth)}`;
    t.fake.raw(`{"id":1,"method":"item/commandExecution/requestApproval","params":{"threadId":"${THREAD_ID}","turnId":"turn-1","itemId":"i1","command":"ls","extra":${deep}}}`);
    await until(() => t.decisions.length === 1);
    const { request } = askedOf(t, '1');
    expect(request.incomplete).toEqual(['may-carry-permissions', 'unknown-field']);
    expect(request.text).toMatch(/^ls\nextra: (?:\(cannot be shown\)|\[+\]+)$/);
    expect(await t.approve('1')).toBe('ok');
    await t.driver.stop();
  });

  it('writes out a command that is no string and judges it as one line, and says when an edit has no diff', async () => {
    const t = setup();
    await t.running();
    t.fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: ['rm', '-rf', 'build'] });
    await until(() => t.decisions.length === 1);
    const { request, decision } = askedOf(t, '1');
    expect(request).toMatchObject({ text: 'command: ["rm","-rf","build"]', incomplete: ['may-carry-permissions', 'unknown-field'] });
    expect(decision.critical).toBe(true);
    const change = (diff: string, move?: string) => fileChangeRequest([{ path: '/w/a', kind: 'update', diff, ...(move ? { movePath: move } : {}) }], { lines: [], unknown: false });
    expect(change('')).toEqual({ tool: 'Edit', text: 'Edit /w/a', incomplete: ['missing'] });
    expect(change('', '/w/b')).toEqual({ tool: 'Edit', text: 'Edit /w/a \u2192 /w/b (created or replaced)', incomplete: [] });
    await t.driver.stop();
  });

  it('declines a command and a file change too long to be read, and says why', async () => {
    const t = setup();
    await t.running();
    const long = 'a'.repeat(CHATV2_APPROVAL_REQUEST_MAX_BYTES + 1);
    t.fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: long });
    await until(() => t.fake.replies(1).length === 1);
    expect(t.fake.replies(1)[0].result).toEqual({ decision: 'decline' });
    expect(t.events.at(-1)).toEqual({ type: 'status', text: 'Codex asked to run a command and was refused: it is too long to show.' });
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'add' }, diff: long }] } });
    t.fake.request(2, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => t.fake.replies(2).length === 1);
    expect(t.fake.replies(2)[0].result).toEqual({ decision: 'decline' });
    expect(t.events.at(-1)).toEqual({ type: 'status', text: 'Codex asked to change files and was refused: it is too long to show.' });
    expect(t.decisions).toEqual([]);
    await t.driver.stop();
  });

  it('names the same request of another process by another digest', async () => {
    const digests: string[] = [];
    for (let i = 0; i < 2; i++) {
      const t = setup();
      await t.running();
      t.fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: 'ls' });
      await until(() => t.decisions.length === 1);
      digests.push(askedOf(t, '1').request.digest);
      await t.driver.stop();
    }
    expect(digests[0]).not.toBe(digests[1]);
  });

  it('shows a deleted file too long to be read by its size, and still takes an answer', async () => {
    const t = setup();
    await t.running();
    const removed = 'line\n'.repeat(500_000);
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'delete' }, diff: removed }] } });
    t.fake.request(1, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => t.decisions.length === 1);
    const { request } = askedOf(t, '1');
    expect(request).toMatchObject({ text: 'Delete /tmp/x/a.txt\n(content not shown: 500000 lines, 2500000 bytes)', complete: false, incomplete: ['too-long'] });
    expect(await t.approve('1')).toBe('ok');
    const removal = { path: '/w/a', kind: 'delete' as const, diff: removed };
    const none = { lines: [], unknown: false };
    expect(fileChangeRequest([{ ...removal, diff: 'a\n' }], none)).toEqual({ tool: 'Edit', text: 'Delete /w/a\n-a', incomplete: [] });
    const both = fileChangeRequest([removal, { path: '/w/b', kind: 'add', diff: 'b\n' }], none);
    expect(both.text).toBe('Delete /w/a\n(content not shown: 500000 lines, 2500000 bytes)\nCreate or replace /w/b\n+b');
    // What is written stays whole, so it can still be too long.
    expect(fileChangeRequest([removal, { path: '/w/b', kind: 'add', diff: removed }], none).text.length).toBeGreaterThan(CHATV2_APPROVAL_REQUEST_MAX_BYTES);
    await t.driver.stop();
  });

  it('gives a request its refusal when showing it throws, at once or when its diff arrives', async () => {
    const t = setup();
    await t.running();
    const decision = t.sink.decision;
    const broken = (): never => { throw new TypeError('made up'); };
    t.sink.decision = broken;
    t.fake.request(1, 'item/commandExecution/requestApproval', { itemId: 'i1', command: 'ls' });
    await until(() => t.fake.replies(1).length === 1);
    expect(t.fake.replies(1)[0].result).toEqual({ decision: 'decline' });
    t.sink.decision = decision;
    t.fake.request(2, 'item/fileChange/requestApproval', { itemId: 'fc_1' });
    await until(() => t.decisions.length === 1);
    t.sink.decision = broken;
    t.fake.note('item/started', { item: { type: 'fileChange', id: 'fc_1', status: 'inProgress', changes: [{ path: '/tmp/x/a.txt', kind: { type: 'add' }, diff: 'a\n' }] } });
    await until(() => t.fake.replies(2).length === 1);
    expect(t.fake.replies(2)[0].result).toEqual({ decision: 'decline' });
    expect(t.gone).toEqual(['1', '2']);
    await t.driver.stop();
  });
});
