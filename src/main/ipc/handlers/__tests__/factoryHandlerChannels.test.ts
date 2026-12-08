// Every channel registerFactoryHandlers registers is in its cleanup list:
// the daemon reconnect registers the handlers again after the cleanup, and a
// channel left out fails that second registration ("a second handler").
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('registerFactoryHandlers', () => {
  it('removes every channel it registers', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'factory.handler.ts'), 'utf8');
    const body = src.slice(src.indexOf('export function registerFactoryHandlers('));
    const list = body.slice(body.indexOf('const channels = ['), body.indexOf('];'));
    const listed = new Set([...list.matchAll(/IPC\.(\w+)/g)].map((m) => m[1]));
    const handled = [...body.matchAll(/ipcMain\.handle\(\s*IPC\.(\w+)/g)].map((m) => m[1]);
    expect(handled.length).toBeGreaterThan(20);
    expect(handled.filter((c) => !listed.has(c))).toEqual([]);
  });
});
