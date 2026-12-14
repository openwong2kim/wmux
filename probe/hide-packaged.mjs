// #3757 probe on the packaged app: launch through control-wmux, hide, read the on-screen window list.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const APP = process.argv[2];
const STATE = '.claude/skills/verify-wmux/.run/state.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctl = (...args) => {
  const r = spawnSync('node', ['scripts/control-wmux.mjs', ...args], { encoding: 'utf8', timeout: 180_000 });
  console.log(`control-wmux ${args[0]}:`, (r.stdout || '').slice(0, 800), (r.stderr || '').slice(-800));
  return r;
};
const cg = (pid) => {
  try { return execFileSync('probe/windows', [String(pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch (e) { return String(e); }
};
const big = (list) => Array.isArray(list) && list.some((w) => w.layer === 0 && w.w > 200);

async function scenario(name, act) {
  ctl('launch', '--app', APP, '--suffix', `-probe${name}`, '--timeout', '150000');
  const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${state.cdpPort}`);
  try {
    const page = browser.contexts().flatMap((c) => c.pages()).find((p) => /index\.html$/.test(new URL(p.url()).pathname));
    await sleep(4000);
    console.log(name, 'before', JSON.stringify({ cg: cg(state.pid), vis: await page.evaluate(() => document.visibilityState) }));
    await page.evaluate(() => { globalThis.__vis = []; document.addEventListener('visibilitychange', () => globalThis.__vis.push(document.visibilityState)); });
    await act(page);
    for (const t of [1000, 3000]) {
      await sleep(t === 1000 ? 1000 : 2000);
      const list = cg(state.pid);
      console.log(name, `after ${t}ms`, JSON.stringify({ onScreen: big(list), cg: list, vis: await page.evaluate(() => document.visibilityState), changes: await page.evaluate(() => globalThis.__vis) }));
    }
  } catch (e) {
    console.log(name, 'ERROR', e?.stack ?? e);
  } finally {
    await browser.close().catch(() => {});
    ctl('stop', '--purge');
  }
}

await scenario('api', (page) => page.evaluate(() => window.electronAPI.window.hide()));
await scenario('keys', async (page) => {
  const term = page.locator('.xterm').first();
  await term.click({ timeout: 20_000 }).catch((e) => console.log('click failed', String(e)));
  await sleep(500);
  console.log('focused', await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 160)));
  await page.keyboard.press('Control+b');
  await sleep(200);
  await page.keyboard.press('d');
});
