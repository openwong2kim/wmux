// Only the lease NAME truncates: the state word and `+N` sit outside it, in
// whatever order the locale puts them.
import { afterEach, describe, expect, it } from 'vitest';
import { leaseLabel, leaseParts } from '../LeaseMarker';
import { loadLocale, setLocale } from '../../i18n';

afterEach(() => setLocale('en'));

describe('leaseParts', () => {
  it('splits the English word around the name', () => {
    expect(leaseParts({ holds: ['sim:ios'], waitingFor: [] })).toEqual({ before: 'holds ', name: 'sim:ios', after: '' });
    expect(leaseParts({ holds: ['gpu', 'sim:ios'], waitingFor: [] })).toEqual({ before: 'holds ', name: 'gpu', after: ' +1' });
    expect(leaseParts({ holds: [], waitingFor: ['sim:ios'] })).toEqual({ before: 'waits for ', name: 'sim:ios', after: '' });
    expect(leaseParts({ holds: [], waitingFor: [] })).toBeUndefined();
    expect(leaseLabel({ holds: [], waitingFor: ['sim:ios'] })).toBe('waits for sim:ios');
  });

  it('keeps a state word that follows the name (Korean) outside it', async () => {
    await loadLocale('ko');
    setLocale('ko');
    expect(leaseParts({ holds: [], waitingFor: ['sim:ios'] })).toEqual({ before: '', name: 'sim:ios', after: ' 대기' });
    expect(leaseParts({ holds: ['gpu', 'sim'], waitingFor: [] })).toEqual({ before: '', name: 'gpu', after: ' 외 1개 점유' });
  });
});
