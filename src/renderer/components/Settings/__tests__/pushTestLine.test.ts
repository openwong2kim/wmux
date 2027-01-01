import { describe, expect, it } from 'vitest';
import { en } from '../../../i18n/locales/en';
import { ko } from '../../../i18n/locales/ko';
import type { PushTestResult } from '../../../../shared/pushRelay';
import { pushTestLine } from '../pushTestLine';

const line = (r: Partial<PushTestResult>): string => pushTestLine({ deviceId: 'd', name: 'n', result: 'failed', ...r }).key.replace('settings.push.test.', '');

describe('what a test result says', () => {
  it('★ names who refused, by who answered', () => {
    const cases: Array<[Partial<PushTestResult>, string]> = [
      [{ result: 'delivered' }, 'sent'],
      [{ status: 401, stage: 'relay', reason: 'unauthorized' }, 'wrongSecret'],
      [{ status: 403, stage: 'apns', reason: 'BadEnvironmentKeyInToken' }, 'mismatch'],
      [{ result: 'refused', status: 400, stage: 'apns', reason: 'BadDeviceToken' }, 'mismatch'],
      [{ result: 'refused', status: 400, stage: 'apns', reason: 'DeviceTokenNotForTopic' }, 'otherApp'],
      [{ status: 400, stage: 'apns', reason: 'TopicDisallowed' }, 'otherApp'],
      [{ status: 403, stage: 'apns', reason: 'InvalidProviderToken' }, 'keyRefused'],
      [{ status: 500, stage: 'relay', reason: 'relay-misconfigured' }, 'misconfigured'],
      [{ status: 502, stage: 'relay', reason: 'apns-timeout' }, 'appleSilent'],
      [{ result: 'forgotten', status: 410, stage: 'apns', reason: 'Unregistered' }, 'registerAgain'],
      [{ result: 'unsealable' }, 'registerAgain'],
      [{ result: 'ended', status: 410, stage: 'relay', reason: 'service-ended' }, 'ended'],
      [{ status: null }, 'noAnswer'],
      // Without the relay's header it may be anything, whatever it says.
      [{ status: 401 }, 'notARelay'],
      [{ status: 200 }, 'notARelay'],
      [{ status: 302 }, 'notARelay'],
      [{ status: 429, stage: 'relay', reason: 'rate-limited' }, 'other'],
      [{ status: 503, stage: 'apns' }, 'other'],
    ];
    for (const [result, key] of cases) {
      expect(line(result), JSON.stringify(result)).toBe(key);
      for (const words of [en, ko] as Array<Record<string, string>>) expect(words[`settings.push.test.${key}`], key).toBeTruthy();
    }
  });

  it('only an accepted one is fine, and the rest carries its reason', () => {
    expect(pushTestLine({ deviceId: 'd', name: 'n', result: 'delivered' }).ok).toBe(true);
    expect(pushTestLine({ deviceId: 'd', name: 'n', result: 'failed', status: 429, stage: 'relay', reason: 'rate-limited' })).toEqual({
      ok: false, key: 'settings.push.test.other', vars: { reason: '429 rate-limited' },
    });
  });
});
