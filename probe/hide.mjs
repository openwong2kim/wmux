// #3757 probe: does hiding the main window take it off screen on macOS?
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACTS, killRun, launchApp, makeSandbox, sleep, waitFor } from '../e2e/lib.mjs';

const sb = makeSandbox('hide');
const out = [];
const log = (label, data) => { const line = `${label}: ${JSON.stringify(data)}`; out.push(line); console.log(line); };
let launched;
try {
  launched = await launchApp(sb);
  const { app, win } = launched;
  const pid = app.process().pid;
  const cg = () => {
    try { return execFileSync(path.join(process.cwd(), 'probe', 'windows'), [String(pid)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch (e) { return String(e); }
  };
  const mainInfo = () => app.evaluate(({ BrowserWindow, app: a }) => ({
    appHidden: a.isHidden?.(),
    windows: BrowserWindow.getAllWindows().map((w) => ({
      id: w.id, title: w.getTitle(), visible: w.isVisible(), minimized: w.isMinimized(), fullscreen: w.isFullScreen(),
      simpleFullscreen: w.isSimpleFullScreen?.(), allSpaces: w.isVisibleOnAllWorkspaces?.(), focused: w.isFocused(),
      parent: w.getParentWindow()?.id ?? null, children: w.getChildWindows().map((c) => c.id), bounds: w.getBounds(),
      url: w.webContents.getURL().slice(0, 80),
    })),
    events: (globalThis.__probe ?? []).splice(0),
  }));
  const record = async (label) => {
    const vis = await win.evaluate(() => document.visibilityState).catch((e) => String(e));
    log(label, { main: await mainInfo(), renderer: vis, cg: cg() });
  };
  await waitFor(async () => (await mainInfo()).windows.some((w) => w.visible), { timeout: 60_000, what: 'a visible window' });
  await sleep(3000);
  await app.evaluate(({ BrowserWindow }) => {
    globalThis.__probe = [];
    for (const w of BrowserWindow.getAllWindows()) {
      for (const ev of ['hide', 'show', 'blur', 'focus', 'minimize', 'restore']) w.on(ev, () => globalThis.__probe.push(`${w.id}:${ev}@${Date.now() % 100000}`));
    }
  });
  const mainId = (await mainInfo()).windows.find((w) => w.visible).id;
  const onMain = (fn, arg) => app.evaluate(({ BrowserWindow }, [id, src, a]) => {
    const w = BrowserWindow.fromId(id);
    // eslint-disable-next-line no-new-func
    return new Function('w', 'a', src)(w, a);
  }, [mainId, fn, arg]);
  const show = async () => { await onMain('w.show(); w.focus();'); await sleep(2000); };

  await win.evaluate(() => { globalThis.__vis = []; document.addEventListener('visibilitychange', () => globalThis.__vis.push(document.visibilityState)); });
  await record('0 before');

  await win.evaluate(() => window.electronAPI.window.hide());
  await sleep(2500);
  await record('A after renderer electronAPI.window.hide()');
  log('A visibilitychange', await win.evaluate(() => globalThis.__vis.splice(0)));
  await show();
  await record('A2 after show');

  await onMain('w.hide();');
  await sleep(2500);
  await record('B after main w.hide()');
  await show();

  await onMain("w.setVibrancy(null); return 'ok';");
  await sleep(500);
  await onMain('w.hide();');
  await sleep(2500);
  await record('C after setVibrancy(null) + hide');
  await show();
  await onMain("w.setVibrancy('sidebar');");

  await win.evaluate(() => document.activeElement?.blur());
  await onMain('w.blur();');
  await sleep(500);
  await onMain('w.hide();');
  await sleep(2500);
  await record('D after blur + hide');
  await show();

  await app.evaluate(({ app: a }) => a.hide());
  await sleep(2500);
  await record('E after app.hide()');
  await app.evaluate(({ app: a }) => a.show());
  await sleep(2000);

  await onMain("w.setOpacity(0); w.hide(); return 'ok';");
  await sleep(2500);
  await record('F after setOpacity(0)+hide');
  await onMain('w.setOpacity(1);');
  await show();
} catch (e) {
  log('ERROR', String(e?.stack ?? e));
  if (launched) log('app log tail', launched.logs.slice(-80).join(''));
} finally {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  fs.writeFileSync(path.join(ARTIFACTS, 'probe.txt'), out.join('\n'));
  await launched?.app.close().catch(() => {});
  killRun(sb);
}
