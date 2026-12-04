// Fleet rows say what the agent is doing in words; raw output lives in the
// detail area, never in a row.
import { beforeAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import FleetCard, { agentDisplayName, fleetAgentName, FleetCardMissionLine, FleetCardEvidenceBadge } from '../FleetCard';
import { fleetRow, type FleetPane } from '../../../stores/selectors/fleet';
import { fleetTitle } from '../fleetPresentation';
import type { WorkTask } from '../../../../shared/workTask';
import type { EvidenceItem, Task } from '../../../../shared/types';
import { getLocale, loadLocale, setLocale } from '../../../i18n';

// Tables other than English load on demand; the tests below read Korean synchronously.
beforeAll(() => loadLocale('ko'));

const noop = () => undefined;

function card(overrides: Partial<FleetPane> = {}): FleetPane {
  return {
    workspaceId: 'ws-1',
    workspaceName: 'alpha',
    paneId: 'p1',
    surfaceId: 's1',
    ptyId: 'pty-1',
    agentStatus: 'running',
    title: 'claude',
    surfaceType: 'terminal',
    isActivePane: true,
    unverifiable: false,
    ...overrides,
  };
}

function render(props: { card: FleetPane; ticketTitle?: string }): string {
  return renderToStaticMarkup(
    createElement(FleetCard, { card: props.card, focused: false, onJump: noop, ticketTitle: props.ticketTitle }),
  );
}

describe('FleetCard — task-first rows', () => {
  it('shows a reported tool activity', () => {
    const html = render({ card: card({ activity: '✎ fleet.ts' }) });
    expect(html).toContain('data-fleet-activity');
    expect(html).toContain('data-fleet-now="now"');
    expect(html).toContain('Editing fleet.ts');
    expect(html).not.toContain('✎');
  });

  it('names the row after the ticket the pane is working on', () => {
    const html = render({ card: card(), ticketTitle: 'Fix the login redirect' });
    expect(html).toContain('Fix the login redirect');
  });

  it('draws a usage-limit hold as a muted Waiting clock, not an error', () => {
    const c = card({ agentStatus: 'error', usageLimitWaiting: true });
    const html = renderToStaticMarkup(createElement(FleetCard, { card: c, row: fleetRow(c), focused: false, onJump: noop }));
    expect(html).toContain('Waiting');
    expect(html).toContain('data-shape="clock"');
    expect(html).toContain('var(--text-muted)');
    expect(html).not.toContain('var(--accent-red)');
  });

  it('treats whitespace-only activity as missing information', () => {
    const html = render({ card: card({ agentStatus: 'idle', activity: '   ' }) });
    expect(html).not.toContain('data-fleet-activity');
    expect(html).toContain('No recent activity reported');
  });

  it('puts an input request ahead of a previous tool activity', () => {
    const html = render({ card: card({ agentStatus: 'awaiting_input', activity: '✎ fleet.ts' }) });
    expect(html).toContain('<span>Needs you</span>');
    expect(html).not.toContain('Needs your input');
    expect(html).not.toContain('data-fleet-activity');
    expect(html).toContain('Respond');
  });

  it('labels a question-less waiting pane as idle with a neutral dot, not an amber needs-you signal', () => {
    const html = render({ card: card({ agentStatus: 'waiting' }) });
    expect(html).toContain('Idle');
    expect(html).not.toContain('Waiting');
    expect(html).not.toContain('var(--attention)');
    expect(html).toContain('var(--text-sub)');
  });

  it('shows a pane waiting out a usage limit as a muted Waiting clock, not a red error', () => {
    const html = render({ card: card({ agentStatus: 'idle', usageLimitWaiting: true }) });
    expect(html).toContain('Waiting');
    expect(html).toContain('data-shape="clock"');
    expect(html).toContain('var(--text-muted)');
    expect(html).not.toContain('var(--accent-red)');
    expect(html).not.toContain('Error');
  });

  it('labels response completion without claiming task success', () => {
    const html = render({ card: card({ agentStatus: 'complete' }) });
    expect(html).toContain('>Finished<');
    expect(html).toContain('Turn finished');
    expect(html).toContain('See result');
  });

  it('shows stale running evidence as unconfirmed', () => {
    const html = render({ card: card({ unverifiable: true, activity: '$ old command' }) });
    expect(html).toContain('Unconfirmed');
    expect(html).toContain('No activity reported for 30m+');
    expect(html).not.toContain('data-fleet-activity');
  });

  it('uses the project to distinguish generic agent titles', () => {
    expect(fleetTitle(card({ title: 'Claude Code', agentName: 'Claude Code' }))).toBe('alpha');
    expect(fleetTitle(card({ title: 'Codex CLI' }))).toBe('alpha');
  });

  it('reads a working Claude Code title (its ◐ / ◑ spinner) as the generic name it is', () => {
    expect(fleetTitle(card({ title: '◐ Claude Code', agentName: 'Claude Code' }))).toBe('alpha');
    expect(fleetTitle(card({ title: '◑ Claude Code', agentName: 'Claude Code' }))).toBe('alpha');
    expect(fleetTitle(card({ title: '◑ 트리플 대체 앱 PRD', agentName: 'Claude Code' }))).toBe('트리플 대체 앱 PRD');
  });

  it('preserves real terminal task titles instead of replacing them with the agent name', () => {
    expect(fleetTitle(card({ title: '✳ 침대 범퍼 영상 검수', agentName: 'Claude Code' }))).toBe('침대 범퍼 영상 검수');
    expect(fleetTitle(card({ paneLabel: '내 작업', title: 'Claude Code' }))).toBe('내 작업');
  });

  it('does not present a terminal tool activity on a browser surface', () => {
    const html = render({ card: card({ surfaceType: 'browser', activity: '$ npm test' }) });
    expect(html).not.toContain('data-fleet-activity');
    expect(html).toContain('browser');
  });
});

describe('FleetCard — one name, a short label', () => {
  it('names a known agent by its display name, whatever the title says', () => {
    expect(agentDisplayName('claude')).toBe('Claude Code');
    expect(agentDisplayName('✳ Claude Code')).toBe('Claude Code');
    expect(agentDisplayName('◐ Claude Code')).toBe('Claude Code');
    expect(agentDisplayName('codex')).toBe('Codex CLI');
    expect(agentDisplayName('my build')).toBe('my build');
  });

  it('names the agent, never the shell: a Zsh tab with no detected agent names nothing', () => {
    expect(fleetAgentName({ agentName: 'Claude Code', surfaceType: 'terminal', title: 'Zsh' })).toBe('Claude Code');
    expect(fleetAgentName({ agentName: undefined, surfaceType: 'terminal', title: 'Zsh' })).toBe('');
    expect(fleetAgentName({ agentName: undefined, surfaceType: 'terminal', title: '✳ Claude Code' })).toBe('Claude Code');
    expect(fleetAgentName({ agentName: undefined, surfaceType: 'terminal', title: 'my build' })).toBe('my build');
  });

  it('no shell wmux opens (ShellDetector names) or multiplexer is shown as the agent', () => {
    for (const title of ['Fish', 'Bash', 'Git Bash', 'PowerShell 7', 'Windows PowerShell', 'pwsh.exe', 'Command Prompt', 'cmd.exe', 'WSL', 'nu', 'Nushell', 'tmux', 'sh', 'dash']) {
      expect(fleetAgentName({ agentName: undefined, surfaceType: 'terminal', title }), title).toBe('');
    }
  });

  it('keeps the accessible name short: name, status, place, the question clipped', () => {
    const question = 'q'.repeat(200);
    const html = renderToStaticMarkup(createElement(FleetCard, {
      card: card({ agentStatus: 'awaiting_input' }), focused: false, onJump: noop,
      row: { pane: card({ agentStatus: 'awaiting_input' }), section: 'needsYou', detail: question, detailSource: 'question', detailKey: 'fleet.needsYourInput' },
    }));
    const label = /aria-label="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(label.startsWith('alpha, Needs you, alpha, ')).toBe(true);
    expect(label.length).toBeLessThan(140);
    expect(label).not.toContain('Respond');
  });

  it('shows an error row\'s last error line in the now-doing slot, in mono', () => {
    const html = renderToStaticMarkup(createElement(FleetCard, {
      card: card({ agentStatus: 'error' }), focused: false, onJump: noop, errorLine: 'Error: build failed',
    }));
    expect(html).toContain('data-fleet-now="error"');
    expect(html).toContain('is-activity');
    expect(html).toContain('Error: build failed');
    expect(html).toContain('Check');
  });
});

describe('FleetCard — #1343 remote rows', () => {
  it('marks a remote agent with the origin glyph and names the host in the label', () => {
    const html = render({ card: card({ ptyId: 'remote:h1:s1', surfaceType: 'remote-terminal', remote: { hostId: 'h1', hostLabel: 'build-box' } }) });
    expect(html).toContain('data-fleet-remote');
    expect(html).toContain('title="@build-box"');
    expect(html).toMatch(/aria-label="[^"]*, alpha, build-box"/);
  });

  it('renders no origin glyph for a local agent', () => {
    expect(render({ card: card() })).not.toContain('data-fleet-remote');
  });
});

describe('FleetCard — X8 supervision chip', () => {
  it('renders an armed chip with the restart count', () => {
    const html = render({ card: card({ supervision: { status: 'armed', restartCount: 3 } }) });
    expect(html).toContain('data-fleet-supervision');
    expect(html).toContain('data-supervision-status="armed"');
    expect(html).toContain('⟳ 3');
  });

  it('omits the count on an armed pane with zero restarts', () => {
    const html = render({ card: card({ supervision: { status: 'armed', restartCount: 0 } }) });
    expect(html).toContain('data-fleet-supervision');
    expect(html).not.toContain('⟳ 0');
  });

  it('renders a stopped (guard-tripped) chip in red', () => {
    const html = render({ card: card({ supervision: { status: 'stopped', restartCount: 5 } }) });
    expect(html).toContain('data-supervision-status="stopped"');
    expect(html).toContain('⟳!');
    expect(html).toContain('var(--accent-red)');
  });

  it('renders no supervision chip when the pane is unsupervised', () => {
    expect(render({ card: card() })).not.toContain('data-fleet-supervision');
  });
});

describe('FleetCard — 사이클 C mission line', () => {
  function mission(over: Partial<WorkTask> & Pick<WorkTask, 'id' | 'title' | 'status'>): WorkTask {
    const ref = { principalId: 'p', verifiedWorkspaceId: 'parent-a' };
    return {
      missionChannelId: `chan-${over.id}`,
      createdAt: 0,
      createdBy: ref,
      owner: ref,
      ...over,
    } as WorkTask;
  }
  const renderLine = (m: WorkTask | undefined): string =>
    renderToStaticMarkup(createElement(FleetCardMissionLine, { mission: m }));

  it('renders nothing when the card has no matching mission', () => {
    expect(renderLine(undefined)).toBe('');
    // 미션 캐시가 비어 있으면(생성 시점) 카드 본체에도 미션 라인이 없다.
    expect(render({ card: card() })).not.toContain('data-fleet-mission');
  });

  it('shows an open mission title + status', () => {
    const html = renderLine(mission({ id: 'w1', title: 'Refactor auth', status: 'open' }));
    expect(html).toContain('data-fleet-mission');
    expect(html).toContain('data-mission-status="open"');
    expect(html).toContain('Refactor auth');
    expect(html).not.toContain('line-through');
  });

  it('strikes through a closed mission', () => {
    const html = renderLine(mission({ id: 'w2', title: 'Add tests', status: 'closed' }));
    expect(html).toContain('data-mission-status="closed"');
    expect(html).toContain('line-through');
  });
});

describe('FleetCard — NB3 completion-evidence badge', () => {
  // Pure sub-component (like FleetCardMissionLine): takes the already-resolved
  // Task and renders the badge or null. Addressing / "which task" is the
  // selector's job (see selectLatestCompletionEvidenceTask in fleet.test.ts) —
  // a store-seeded full-card render can't exercise it here because
  // renderToStaticMarkup reads zustand's INITIAL snapshot, not live state.
  function taskWithEvidence(
    items: EvidenceItem[],
    over: { title?: string; summary?: string } = {},
  ): Task {
    return {
      kind: 'task',
      id: 't-evidence',
      status: {
        state: 'completed',
        timestamp: '2026-07-10T00:00:00.000Z',
        evidence: { summary: over.summary ?? 'shipped the fix', items },
      },
      history: [],
      artifacts: [],
      metadata: {
        title: over.title ?? 'Refactor auth',
        from: { workspaceId: 'ws-2', name: 'sender' },
        to: { workspaceId: 'ws-1', name: 'receiver' },
        createdAt: '2026-07-10T00:00:00.000Z',
        updatedAt: '2026-07-10T00:00:00.000Z',
      },
    };
  }
  const passed: EvidenceItem = { kind: 'command', status: 'passed', summary: 'tsc', command: 'tsc --noEmit' };
  const failed: EvidenceItem = { kind: 'command', status: 'failed', summary: 'lint', command: 'eslint .' };
  const verified: EvidenceItem = { kind: 'inspection', status: 'verified', summary: 'read the diff' };
  const unverified: EvidenceItem = { kind: 'artifact', status: 'unverified', summary: 'built a page' };

  const renderBadge = (task: Task | undefined): string =>
    renderToStaticMarkup(createElement(FleetCardEvidenceBadge, { task }));

  it('renders nothing when there is no evidence task', () => {
    expect(renderBadge(undefined)).toBe('');
  });

  it('makes missing verification explicit without a success mark', () => {
    const task = taskWithEvidence([]);
    for (const candidate of [task, { ...task, status: { ...task.status, evidence: undefined } }]) {
      const html = renderBadge(candidate);
      expect(html).toContain('No verification reported');
      expect(html).toContain('data-evidence-state="missing"');
      expect(html).not.toContain('var(--accent-green)');
    }
  });

  it('shows failed checks even when other checks passed', () => {
    const html = renderBadge(taskWithEvidence([passed, failed, verified]));
    expect(html).toContain('data-fleet-evidence');
    expect(html).toContain('data-evidence-verified="2"');
    expect(html).toContain('data-evidence-total="3"');
    expect(html).toContain('Failed checks: 1');
    expect(html).toContain('data-evidence-state="failed"');
    expect(html).toContain('var(--accent-red)');
    expect(html).not.toContain('var(--accent-green)');
    expect(html).toContain('Failed: eslint .');
    // Detail (title + summary) lives in the tooltip, not on-card micro-text.
    expect(html).toContain('Refactor auth');
    expect(html).toContain('shipped the fix');
  });

  it('keeps partially verified work neutral and explicitly incomplete', () => {
    const html = renderBadge(taskWithEvidence([passed, unverified]));
    expect(html).toContain('1/2 verified · incomplete');
    expect(html).toContain('data-evidence-state="partial"');
    expect(html).not.toContain('var(--accent-green)');
  });

  it('does not present unverified artifacts as successful checks', () => {
    const html = renderBadge(taskWithEvidence([unverified]));
    expect(html).toContain('data-evidence-verified="0"');
    expect(html).toContain('Not verified');
    expect(html).toContain('data-evidence-state="unverified"');
    expect(html).not.toContain('var(--accent-green)');
  });

  it('reserves a green check for a fully verified set and names its source', () => {
    const html = renderBadge(taskWithEvidence([passed, verified]));
    expect(html).toContain('2/2 verified');
    expect(html).toContain('data-evidence-state="verified"');
    expect(html).toContain('var(--accent-green)');
    expect(html).toContain('Agent-reported checks');
  });

  it('never shows a completion badge on an unfinished or failed task', () => {
    const task = taskWithEvidence([passed]);
    for (const state of ['working', 'failed', 'canceled'] as const) {
      expect(renderBadge({ ...task, status: { ...task.status, state } })).toBe('');
    }
  });

  it('localizes the verification result and failed command detail in Korean', () => {
    const locale = getLocale();
    try {
      setLocale('ko');
      const html = renderBadge(taskWithEvidence([passed, failed]));
      expect(html).toContain('검증 1개 실패');
      expect(html).toContain('실패: eslint .');
      expect(html).toContain('에이전트가 보고한 검증');
    } finally { setLocale(locale); }
  });

  it('the full card has no evidence badge when the store holds no matching task', () => {
    // The default (initial) store has empty a2aTasks — the card's own store read
    // resolves to undefined, so no badge row is added.
    expect(render({ card: card() })).not.toContain('data-fleet-evidence');
  });
});

describe('FleetCard — who stopped an interrupted turn', () => {
  const renderStopped = (by: 'user' | 'session' | 'system' | undefined, overrides: Partial<FleetPane> = {}) => {
    const c = card({ agentStatus: 'idle', ...overrides });
    return renderToStaticMarkup(createElement(FleetCard, { card: c, row: fleetRow(c), focused: false, onJump: noop, stoppedBy: by }));
  };

  it.each([
    ['user', 'Stopped by you'],
    ['session', 'Stopped by another session'],
    ['system', 'Stopped by system'],
  ] as const)('an idle row stopped by %s reads Stopped on the idle colour and says who in its line', (by, word) => {
    const html = renderStopped(by);
    expect(html).toContain('<span>Stopped</span>');
    expect(html).toMatch(new RegExp(`data-fleet-now="status"[^>]*>${word}<`));
    expect(html).toContain(`aria-label="alpha, ${word}, alpha"`);
    expect(html).toContain(`data-stopped-by="${by}"`);
    expect(html).toContain('color:var(--text-sub)');
    expect(html).not.toContain('Finished');
  });

  it('says it in the locale', () => {
    const previous = getLocale();
    setLocale('ko');
    try {
      const html = renderStopped('session');
      expect(html).toContain('<span>중지됨</span>');
      expect(html).toContain('>다른 세션이 중지함<');
    } finally {
      setLocale(previous);
    }
  });

  it('gives way to anything newer the pane reports', () => {
    expect(renderStopped('user', { agentStatus: 'running' })).not.toContain('Stopped by');
    expect(renderStopped('user', { agentStatus: 'complete' })).toContain('Finished');
    expect(renderStopped('user', { agentStatus: 'awaiting_input' })).not.toContain('Stopped by');
    expect(renderStopped(undefined)).toContain('<span>Idle</span>');
  });
});
