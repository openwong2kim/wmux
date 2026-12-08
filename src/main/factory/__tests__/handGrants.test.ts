// Hand grants: what a grant takes, when it ends, how a pane is found, and
// which drive sends a conversation's reads allow. Fake clock throughout.
import { describe, expect, it } from 'vitest';
import { HAND_LIMITS, type HandGrant } from '../../../shared/botHand';
import { HandGrants, HandReads } from '../handGrants';

const A = 'bot-0000000a';
const B = 'bot-0000000b';
const MIN = 60_000;

function rig() {
  let clock = 1_000_000;
  let n = 0;
  const changes: Array<{ botId: string; grant: HandGrant | null; kind: string; ended?: { reason: string; ptyIds: string[] } }> = [];
  const g = new HandGrants({ now: () => clock, newId: () => `g-${++n}`, onChange: (botId, grant, c) => changes.push({ botId, grant, kind: c.kind, ...(c.kind === 'ended' ? { ended: { reason: c.reason, ptyIds: c.ptyIds } } : {}) }) });
  const agents = new Map<string, { live: boolean; incarnationId?: string; tag?: string }>([
    ['pty-api', { live: true, incarnationId: 'inc-1', tag: 'api' }],
    ['pty-logs', { live: true, tag: 'logs' }],
    ['pty-web', { live: true, incarnationId: 'inc-9' }],
  ]);
  const agentOf = (id: string) => agents.get(id) ?? { live: false };
  const tick = (ms: number) => { clock += ms; };
  const req = (over: Record<string, unknown> = {}) => ({ botId: A, workspaceId: 'ws-1', panes: [{ ptyId: 'pty-api', level: 'drive' }, { ptyId: 'pty-logs', level: 'watch' }], until: clock + 30 * MIN, ...over });
  return { g, changes, agentOf, tick, req, now: () => clock };
}

describe('HandGrants.grant', () => {
  it('records each pane with its level, tag and the agent session at grant time', () => {
    const r = rig();
    const res = r.g.grant(r.req(), r.agentOf);
    expect(res).toMatchObject({ ok: true, grant: { grantId: 'g-1', botId: A, workspaceId: 'ws-1' } });
    if (!res.ok) throw new Error();
    expect(res.grant.panes).toEqual([
      { ptyId: 'pty-api', level: 'drive', tag: 'api', incarnationId: 'inc-1' },
      { ptyId: 'pty-logs', level: 'watch', tag: 'logs' },
    ]);
    expect(r.changes).toHaveLength(1);
  });

  it('refuses a bad bot, no panes, too many, a pane twice, a bad level, a dead pane, or a bad end', () => {
    const r = rig();
    const many = Array.from({ length: HAND_LIMITS.PANES_MAX + 1 }, (_, i) => ({ ptyId: `pty-${i}`, level: 'watch' }));
    for (const over of [
      { botId: 'nope' },
      { panes: [] },
      { panes: many },
      { panes: [{ ptyId: 'pty-api', level: 'watch' }, { ptyId: 'pty-api', level: 'drive' }] },
      { panes: [{ ptyId: 'pty-api', level: 'type' }] },
      { panes: [{ ptyId: 'pty-gone', level: 'watch' }] },
      { until: r.now() + 10_000 },
      { until: r.now() + 25 * 3_600_000 },
    ]) {
      expect(r.g.grant(r.req(over), r.agentOf).ok, JSON.stringify(over).slice(0, 60)).toBe(false);
    }
    expect(r.g.list()).toEqual([]);
  });

  it('hands a pane to one bot at a time', () => {
    const r = rig();
    expect(r.g.grant(r.req(), r.agentOf).ok).toBe(true);
    expect(r.g.grant(r.req({ botId: B, panes: [{ ptyId: 'pty-api', level: 'watch' }] }), r.agentOf)).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(r.g.grant(r.req({ botId: B, panes: [{ ptyId: 'pty-web', level: 'watch' }] }), r.agentOf).ok).toBe(true);
  });
});

describe('HandGrants ends', () => {
  it('ends at its end time; extend moves it, within the same limits', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    r.tick(20 * MIN);
    expect(r.g.extend('g-1', r.now() + 60 * MIN)).toMatchObject({ ok: true });
    expect(r.g.extend('g-1', r.now() + 25 * 3_600_000)).toMatchObject({ ok: false, code: 'invalid_argument' });
    r.tick(59 * MIN);
    expect(r.g.lookup(A, 'pty-api')).not.toBeNull();
    r.tick(2 * MIN);
    expect(r.g.lookup(A, 'pty-api')).toBeNull();
    expect(r.changes.at(-1)).toMatchObject({ botId: A, grant: null, ended: { reason: 'expired', ptyIds: ['pty-api', 'pty-logs'] } });
    expect(r.g.extend('g-1', r.now() + 30 * MIN)).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('a closed pane or a changed agent leaves its grant; the last pane gone ends it', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    expect(r.g.endPane('pty-api', 'agent_changed')).toBe(1);
    expect(r.g.lookup(A, 'pty-api')).toBeNull();
    expect(r.g.lookup(A, 'pty-logs')).not.toBeNull();
    expect(r.changes.at(-1)).toMatchObject({ grant: { panes: [{ ptyId: 'pty-logs' }] }, ended: { reason: 'agent_changed', ptyIds: ['pty-api'] } });
    expect(r.g.endPane('pty-logs', 'pane_closed')).toBe(1);
    expect(r.g.list()).toEqual([]);
    expect(r.changes.at(-1)).toMatchObject({ grant: null, ended: { reason: 'pane_closed' } });
    expect(r.g.endPane('pty-logs', 'pane_closed')).toBe(0);
  });

  it('an agent exiting ends a pane handed with an agent, not a shell pane', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    expect(r.g.endPaneAgent('pty-logs')).toBe(0);
    expect(r.g.endPaneAgent('pty-api')).toBe(1);
    expect(r.g.lookup(A, 'pty-logs')).not.toBeNull();
  });

  it('take back by grant, by bot or by pane; a bot going off and the bots switch end theirs', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    r.g.grant(r.req({ botId: B, panes: [{ ptyId: 'pty-web', level: 'watch' }] }), r.agentOf);
    expect(r.g.takeBack({ ptyId: 'pty-logs' })).toEqual({ ok: true, ended: 1 });
    expect(r.g.takeBack({ grantId: 'nope' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(r.g.takeBack({})).toMatchObject({ ok: false, code: 'invalid_argument' });
    expect(r.g.endBot(A, 'bot_off')).toBe(1);
    expect(r.g.list(A)).toEqual([]);
    expect(r.g.list(B)).toHaveLength(1);
    expect(r.g.endAll('bots_off')).toBe(1);
    expect(r.g.list()).toEqual([]);
  });
});

describe('HandGrants lookup and resolve', () => {
  it('finds a pane only in that bot\'s own grants, by id, #tag or tag', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    expect(r.g.resolve(A, '#api')?.pane.ptyId).toBe('pty-api');
    expect(r.g.resolve(A, 'logs')?.pane.level).toBe('watch');
    expect(r.g.resolve(A, 'pty-api')?.grant.grantId).toBe('g-1');
    expect(r.g.resolve(B, '#api')).toBeNull();
    expect(r.g.lookup(B, 'pty-api')).toBeNull();
    expect(r.g.resolve(A, '#web')).toBeNull();
  });

  it('an exact id wins over a tag, and one bot never holds two panes with one tag', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    const dup = r.g.grant(r.req({ panes: [{ ptyId: 'pty-web', level: 'watch' }] }), (id) => ({ ...r.agentOf(id), tag: 'api' }));
    expect(dup).toMatchObject({ ok: false, code: 'invalid_argument' });
  });

  it('an end checked against one grant does not end a later grant of the pane', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    r.g.takeBack({ grantId: 'g-1' });
    r.g.grant(r.req({ botId: B }), r.agentOf);
    expect(r.g.endPane('pty-api', 'agent_changed', 'g-1')).toBe(0);
    expect(r.g.lookup(B, 'pty-api')).not.toBeNull();
  });

  it('a grant asked for before a Stop or a bot going off is refused', () => {
    const r = rig();
    const epoch = r.g.epoch();
    r.g.endBot(A, 'bot_off');
    expect(r.g.grant(r.req(), r.agentOf, { epoch })).toMatchObject({ ok: false, code: 'not_authorized' });
    expect(r.g.grant(r.req(), r.agentOf, { epoch: r.g.epoch() }).ok).toBe(true);
  });

  it('keeps the newest sends in the log, capped', () => {
    const r = rig();
    r.g.grant(r.req(), r.agentOf);
    for (let i = 0; i < HAND_LIMITS.LOG_MAX + 5; i++) r.g.note('g-1', { at: i, ptyId: 'pty-api', text: `m${i}`, ok: true });
    const log = r.g.list(A)[0].log;
    expect(log).toHaveLength(HAND_LIMITS.LOG_MAX);
    expect(log[0].text).toBe('m5');
  });
});

describe('HandReads', () => {
  it('a conversation that read only pane P may drive P; reading another pane stops it', () => {
    const r = new HandReads();
    // Not seen starting fresh: drives nothing.
    expect(r.mayDrive(A, 'pty-api', false)).toEqual({ ok: false, code: 'read_other_pane' });
    r.startFresh(A);
    expect(r.mayDrive(A, 'pty-api', false)).toEqual({ ok: true });
    r.note(A, 'pty-api', { handed: true, taintedNow: false });
    // Its handed read tainted it: still fine for the same pane.
    expect(r.mayDrive(A, 'pty-api', true)).toEqual({ ok: true });
    r.note(A, 'pty-own', { handed: false, taintedNow: true });
    expect(r.mayDrive(A, 'pty-api', true)).toEqual({ ok: false, code: 'read_other_pane' });
    expect(r.mayDrive(A, 'pty-own', true)).toEqual({ ok: false, code: 'read_other_pane' });
    r.startFresh(A);
    expect(r.mayDrive(A, 'pty-api', false)).toEqual({ ok: true });
  });

  it('a read with no record (not seen starting fresh) leaves it unable to drive, even its own pane', () => {
    const r = new HandReads();
    r.note(A, 'pty-api', { handed: true, taintedNow: false });
    expect(r.mayDrive(A, 'pty-api', true)).toEqual({ ok: false, code: 'read_other_pane' });
    r.startFresh(A);
    r.note(A, 'pty-api', { handed: true, taintedNow: false });
    expect(r.mayDrive(A, 'pty-api', true)).toEqual({ ok: true });
  });

  it('a conversation tainted before its first handed read, or by anything since, drives nothing', () => {
    const before = new HandReads();
    before.startFresh(A);
    expect(before.mayDrive(A, 'pty-api', true)).toEqual({ ok: false, code: 'tainted' });
    before.note(A, 'pty-api', { handed: true, taintedNow: true });
    expect(before.mayDrive(A, 'pty-api', true)).toEqual({ ok: false, code: 'tainted' });

    const after = new HandReads();
    after.startFresh(A);
    after.startFresh(B);
    after.note(A, 'pty-api', { handed: true, taintedNow: false });
    after.noteOtherTaint(A);
    expect(after.mayDrive(A, 'pty-api', true)).toEqual({ ok: false, code: 'tainted' });
    // Another bot's record is its own.
    expect(after.mayDrive(B, 'pty-api', false)).toEqual({ ok: true });
  });
});
