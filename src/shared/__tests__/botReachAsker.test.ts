// The confirm before someone may ask a bot: its rows, tier and advice.
import { describe, expect, it } from 'vitest';
import { askerGrantAdvice, askerGrantConfirm, askerGrantRowCopy, type AskerGrantFacts } from '../botReach';

const base: AskerGrantFacts = { identity: 'github.com/alice', repoKey: 'github.com/acme/widgets', storedKeys: 0, keyConnections: 0, otherBots: 0, onlyMe: false };

describe('askerGrantConfirm', () => {
  it('medium with no key to give: scope, commands, workers, public actions, in order', () => {
    const { tier, rows } = askerGrantConfirm(base);
    expect(tier).toBe('medium');
    expect(rows.map((r) => r.kind)).toEqual(['scope', 'commands', 'workers', 'public']);
    expect(askerGrantRowCopy(rows[2]).id).toBe('rowWorkersNoKeys');
    expect(askerGrantAdvice(base)).toEqual([]);
  });

  it('high once a stored key or a key-based connection can reach its workers, with the fixes that apply', () => {
    for (const f of [{ storedKeys: 2 }, { keyConnections: 1 }]) expect(askerGrantConfirm({ ...base, ...f }).tier).toBe('high');
    expect(askerGrantAdvice({ ...base, storedKeys: 2 })).toEqual(['remove-keys']);
    expect(askerGrantAdvice({ ...base, storedKeys: 2, keyConnections: 1 })).toEqual(['remove-keys', 'untick-connections']);
    expect(askerGrantRowCopy({ kind: 'workers', keys: 2, connections: 1 })).toEqual({ id: 'rowWorkers', values: { keys: 2, connections: 1 } });
  });

  it('names handoffs only when there are other bots, and the switch only from Only me', () => {
    const { rows } = askerGrantConfirm({ ...base, otherBots: 1, onlyMe: true });
    expect(rows.map((r) => r.kind)).toEqual(['scope', 'commands', 'workers', 'public', 'handoff', 'switch']);
    expect(askerGrantRowCopy(rows[4])).toEqual({ id: 'rowHandoff', values: { count: 1 } });
    expect(askerGrantRowCopy(rows[0])).toEqual({ id: 'rowScope', values: { identity: 'github.com/alice', repo: 'github.com/acme/widgets' } });
  });
});
