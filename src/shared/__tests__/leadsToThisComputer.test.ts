import { expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup, default: { lookup } }));
import { leadsToThisComputer } from '../navigationPolicy';

it('knows this computer\'s own addresses however they are written, by name too', async () => {
  lookup.mockImplementation(async (host: string) => {
    if (host === 'gone.example') throw new Error('ENOTFOUND');
    return [{ address: host === 'sneaky.example' ? '127.0.0.1' : '93.184.216.34', family: 4 }];
  });
  for (const url of ['http://localhost:3000/', 'http://LOCALHOST./', 'http://app.localhost/', 'http://127.0.0.1/', 'http://127.8.8.8/', 'http://2130706433/', 'http://[::1]:80/', 'http://[::ffff:127.0.0.1]/', 'https://sneaky.example/']) {
    expect(await leadsToThisComputer(url), url).toBe(true);
  }
  for (const url of ['https://shop.example/', 'http://10.0.0.7/', 'https://localhost.example/', 'https://gone.example/', 'about:blank', 'nonsense']) {
    expect(await leadsToThisComputer(url), url).toBe(false);
  }
});
