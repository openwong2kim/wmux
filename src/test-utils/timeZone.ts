// The time zone a test file began with, for tests that name others in TZ.
const named = process.env.TZ;
const first = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Back to it. On Windows a deleted TZ leaves the zone that was named last, so
 *  the first one is named before TZ goes. */
export function restoreTimeZone(): void {
  process.env.TZ = named ?? first;
  if (named === undefined) delete process.env.TZ;
}
