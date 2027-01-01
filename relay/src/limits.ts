/**
 * The public relay's limits. A private relay has none of these: its callers
 * hold its secret.
 *
 * The counting is Cloudflare's rate limiting binding: per location, per minute
 * and approximate, with nothing for the relay to store. Keys are hashes of
 * device tokens, and sender addresses; neither is logged.
 *
 * The numbers live in `wrangler.toml` beside the bindings.
 */

/** Cloudflare's rate limiting binding, as much of it as is used here. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RelayLimiters {
  /** One device token. */
  TOKEN_LIMIT?: RateLimiter;
  /** One sender address, without a receipt. */
  ADDRESS_LIMIT?: RateLimiter;
  /** One IPv6 /48, without a receipt. */
  NETWORK_LIMIT?: RateLimiter;
  /** Everyone without a receipt together. */
  TOTAL_LIMIT?: RateLimiter;
}

export const LIMITER_NAMES = ['TOKEN_LIMIT', 'ADDRESS_LIMIT', 'NETWORK_LIMIT', 'TOTAL_LIMIT'] as const;

/** What `retry-after` says for a limit: its period. */
export const LIMIT_RETRY_SECONDS = 60;

/** Apple refused this many tokens of one sender within the window: pause it. */
export const BAD_TOKENS_PER_ADDRESS = 5;
export const BAD_TOKENS_PER_NETWORK = 15;
export const BAD_TOKEN_WINDOW_MS = 10 * 60 * 1000;
export const PAUSE_MS = 10 * 60 * 1000;
const TRACKED_MAX = 2000;

/** A sender, as the limits count it. */
export interface Sender {
  /** An IPv4 address, or the /64 of an IPv6 one: what one customer holds. */
  address: string;
  /** The /48 of an IPv6 address, which may hold 65,536 of those. */
  network?: string;
}

/** The eight groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parse = (half: string): string[] => (half === '' ? [] : half.split(':'));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => parseInt(g, 16)) : null;
}

export function senderOf(ip: string | null): Sender {
  const value = (ip ?? '').trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) return { address: mapped[1] };
  const groups = value.includes(':') ? ipv6Groups(value) : null;
  // No address, or one of no known shape: those share one allowance.
  if (!groups) return { address: /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value) ? value : 'unknown' };
  const prefix = (n: number): string => groups.slice(0, n).map((g) => g.toString(16)).join(':');
  return { address: `${prefix(4)}::/64`, network: `${prefix(3)}::/48` };
}

/** Ask one limiter. One that fails answers `otherwise`. */
export async function allowed(limiter: RateLimiter | undefined, key: string, otherwise: boolean): Promise<boolean> {
  if (!limiter) return otherwise;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return otherwise;
  }
}

/**
 * Senders whose tokens Apple keeps refusing, held back for a while.
 *
 * Apple closes connections that bring many bad tokens, and every user's push
 * shares them. In this isolate's memory only, so best effort: the limits above
 * are what holds across isolates.
 */
export class BadTokenPause {
  private readonly seen = new Map<string, { since: number; count: number; until: number }>();

  /** Seconds this sender must still wait, or 0. */
  secondsLeft(sender: Sender, now: number): number {
    const until = Math.max(...this.keys(sender).map(([key]) => this.seen.get(key)?.until ?? 0));
    return until > now ? Math.ceil((until - now) / 1000) : 0;
  }

  note(sender: Sender, now: number): void {
    for (const [key, max] of this.keys(sender)) {
      const kept = this.seen.get(key);
      // A new window keeps a pause that is still running: the refusal noted now
      // may belong to a request that was let in before it began.
      const entry = kept && now - kept.since < BAD_TOKEN_WINDOW_MS ? kept : { since: now, count: 0, until: kept?.until ?? 0 };
      entry.count += 1;
      if (entry.count >= max) {
        entry.until = now + PAUSE_MS;
        entry.count = 0;
      }
      // Set again, so the map's order is oldest first.
      this.seen.delete(key);
      this.seen.set(key, entry);
    }
    // The oldest go first, those that are paused last.
    for (const pausedToo of [false, true]) {
      for (const [key, entry] of this.seen) {
        if (this.seen.size <= TRACKED_MAX) return;
        if (pausedToo || entry.until <= now) this.seen.delete(key);
      }
    }
  }

  private keys(sender: Sender): Array<[string, number]> {
    return [
      [sender.address, BAD_TOKENS_PER_ADDRESS],
      ...(sender.network ? [[sender.network, BAD_TOKENS_PER_NETWORK] as [string, number]] : []),
    ];
  }
}
