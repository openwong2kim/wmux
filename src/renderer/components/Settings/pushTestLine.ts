import type { PushTestResult } from '../../../shared/pushRelay';

/** Apple's reasons that mean: one of the two, the key or the app, is for test builds. */
const MISMATCH: ReadonlySet<string> = new Set(['BadEnvironmentKeyInToken', 'BadDeviceToken']);
const OTHER_APP: ReadonlySet<string> = new Set(['DeviceTokenNotForTopic', 'TopicDisallowed', 'BadTopic']);
const KEY_REFUSED: ReadonlySet<string> = new Set(['InvalidProviderToken', 'ExpiredProviderToken', 'MissingProviderToken']);

/** What one phone's test result says: an i18n key, and what fills it. Pure. */
export function pushTestLine(r: PushTestResult): { ok: boolean; key: string; vars?: Record<string, string> } {
  const no = (key: string, vars?: Record<string, string>) => ({ ok: false, key: `settings.push.test.${key}`, ...(vars ? { vars } : {}) });
  const reason = r.reason ?? '';
  if (r.result === 'delivered') return { ok: true, key: 'settings.push.test.sent' };
  if (r.result === 'forgotten' || r.result === 'unsealable') return no('registerAgain');
  if (r.result === 'ended') return no('ended');
  if (r.status === null || r.status === undefined) return no('noAnswer');
  if (!r.stage) return no('notARelay');
  if (r.stage === 'relay' && r.status === 401) return no('wrongSecret');
  if (r.stage === 'relay' && reason === 'relay-misconfigured') return no('misconfigured');
  if (r.stage === 'relay' && reason.startsWith('apns-')) return no('appleSilent');
  if (r.stage === 'apns' && MISMATCH.has(reason)) return no('mismatch');
  if (r.stage === 'apns' && OTHER_APP.has(reason)) return no('otherApp', { reason });
  if (r.stage === 'apns' && KEY_REFUSED.has(reason)) return no('keyRefused', { reason });
  return no('other', { reason: [r.status, reason].filter(Boolean).join(' ') });
}
