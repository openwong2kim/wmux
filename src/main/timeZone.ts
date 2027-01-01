// A running main process keeps the time zone it started with: Chromium tells
// its pages of a new one, and nobody tells main, where a Date goes on with the
// old offset (measured with Electron 45 on Linux and Windows).

const CHECK_MS = 60_000;

/** Have the computer's time zone read again. Deleting TZ does that also when it
 *  is not set. When it is, the computer's zone does not count, and TZ stays. On
 *  Windows Chromium brings the zone itself, from the first window on. */
export function readTimeZone(env: NodeJS.ProcessEnv = process.env): void {
  if (env.TZ === undefined) delete env.TZ;
}

/** Once a minute, for every local time main works out. What fires by the local
 *  time reads it itself first: after a sleep all timers are due at once. */
export function followTimeZone(): void {
  setInterval(() => readTimeZone(), CHECK_MS).unref?.();
}
