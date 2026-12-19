import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '../../../../../shared/chatv2/harnessEvents';
import { CHATV2_BARE_MODE_NOTICE, isBareClaudeInit } from '../../../../../shared/chatv2/bareMode';
import { ClaudeDriver } from '../claudeDriver';
import { FakeClaude, tick, until } from '../../__tests__/fakeClaude';
// Lines a real claude 2.1.353 printed for `-p --output-format stream-json
// --verbose`, with and without `--bare`, under a throwaway home with no
// sign-in (paths shortened).
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-2.1.353-init.json'), 'utf8')) as Record<'nonBareInit' | 'bareInit' | 'bareAuthFailed' | 'bareResult', Record<string, unknown>>;

const SESSION_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';

async function started() {
  const fake = new FakeClaude();
  const driver = new ClaudeDriver({ settingSources: 'project', command: 'claude', backend: fake.backend() });
  const events: HarnessEvent[] = [];
  await driver.start({ cwd: '/tmp/x', env: { PATH: '/usr/bin' }, mode: 'default', model: '', providerSession: { id: SESSION_ID, mode: 'new' } }, {
    event: (e) => events.push(e),
    decision: () => undefined,
    decisionGone: () => undefined,
    exited: () => undefined,
  });
  return { fake, driver, events };
}

const errors = (events: HarnessEvent[]) => events.flatMap((e) => (e.type === 'session.error' ? [e.message] : []));
const texts = (events: HarnessEvent[]) => events.flatMap((e) => (e.type === 'message.delta' ? [e.text] : []));

describe('a bare claude -p child', () => {
  it('is told apart by its init line: the simple-mode tools and no memory_paths', () => {
    expect(isBareClaudeInit(fixture.bareInit)).toBe(true);
    expect(isBareClaudeInit(fixture.nonBareInit)).toBe(false);
    // MCP tools a bare child was handed explicitly do not hide it.
    expect(isBareClaudeInit({ ...fixture.bareInit, tools: ['Bash', 'Edit', 'Read', 'mcp__wmux__pane_list'] })).toBe(true);
    // Either sign alone is not enough.
    expect(isBareClaudeInit({ ...fixture.bareInit, memory_paths: { auto: '/m' } })).toBe(false);
    const { memory_paths: _gone, ...noMemory } = fixture.nonBareInit;
    expect(isBareClaudeInit(noMemory)).toBe(false);
    // Not an init line, or one with no tools list.
    expect(isBareClaudeInit({ ...fixture.bareInit, subtype: 'status' })).toBe(false);
    expect(isBareClaudeInit({ ...fixture.bareInit, tools: [] })).toBe(false);
    const { tools: _none, ...noTools } = fixture.bareInit;
    expect(isBareClaudeInit(noTools)).toBe(false);
  });

  it('shows the bare-mode line once for a bare init, and in place of "Not logged in"', async () => {
    const t = await started();
    await t.driver.send({ text: 'hi', attachments: [] });
    t.fake.out(fixture.bareInit);
    t.fake.out(fixture.bareAuthFailed);
    t.fake.out(fixture.bareResult);
    await until(() => t.events.some((e) => e.type === 'turn.ended'));
    expect(errors(t.events)).toEqual([CHATV2_BARE_MODE_NOTICE]);
    expect(texts(t.events).join('')).not.toContain('Not logged in');

    // The next turn on the same child: no second init line, the sign-in
    // still missing, the line again in place of the raw text.
    t.events.length = 0;
    await t.driver.send({ text: 'again', attachments: [] });
    t.fake.out(fixture.bareAuthFailed);
    t.fake.out(fixture.bareResult);
    await until(() => t.events.some((e) => e.type === 'turn.ended'));
    expect(errors(t.events)).toEqual([CHATV2_BARE_MODE_NOTICE]);
    expect(texts(t.events).join('')).not.toContain('Not logged in');
    await t.driver.stop();
  });

  it('shows it once even when the turn signs in (an API key)', async () => {
    const t = await started();
    await t.driver.send({ text: 'hi', attachments: [] });
    t.fake.out({ ...fixture.bareInit, apiKeySource: 'ANTHROPIC_API_KEY' });
    t.fake.out({ type: 'assistant', session_id: fixture.bareInit.session_id, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
    t.fake.result();
    await until(() => t.events.some((e) => e.type === 'turn.ended'));
    // At the turn's end, not at init: an error there would fold the
    // session out of busy while the child is still working.
    const types = t.events.map((e) => e.type);
    expect(types.indexOf('session.error')).toBeGreaterThan(types.indexOf('message.delta'));
    // A later init line from the same child adds nothing.
    t.fake.out(fixture.bareInit);
    await tick(20);
    expect(errors(t.events)).toEqual([CHATV2_BARE_MODE_NOTICE]);
    expect(texts(t.events).join('')).toBe('done');
    await t.driver.stop();
  });

  it('leaves a non-bare child, and its own "Not logged in", as they were', async () => {
    const t = await started();
    await t.driver.send({ text: 'hi', attachments: [] });
    t.fake.out(fixture.nonBareInit);
    t.fake.out(fixture.bareAuthFailed);
    t.fake.out(fixture.bareResult);
    await until(() => t.events.some((e) => e.type === 'turn.ended'));
    expect(errors(t.events)).toEqual([]);
    expect(texts(t.events).join('')).toContain('Not logged in');
    await t.driver.stop();
  });
});
