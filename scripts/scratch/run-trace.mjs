import { spawn, execFileSync } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const exe = process.argv[2]; const dir = path.dirname(exe); const win = process.platform === 'win32'; const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
// instrument once
const db = path.join(dir, 'resources', 'daemon-bundle'); if (!fs.existsSync(path.join(db, 'real-index.js'))) {
  fs.renameSync(path.join(db, 'index.js'), path.join(db, 'real-index.js')); fs.copyFileSync(path.join(here, 'daemon-stub.js'), path.join(db, 'index.js'));
  const { extractAll, createPackageWithOptions } = await import('@electron/asar'); const ax = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-')); const a = path.join(dir, 'resources', 'app.asar');
  extractAll(a, ax); const e = path.join(ax, '.vite', 'build', 'index.js'); fs.writeFileSync(e, fs.readFileSync(path.join(here, 'main-prelude.js'), 'utf8') + fs.readFileSync(e, 'utf8'));
  await createPackageWithOptions(ax, a, { unpackDir: '{node_modules/node-pty,node_modules/koffi,node_modules/@koromix}' });
}
const n = +(process.argv[3] || 3); const sleep = (m) => new Promise((r) => setTimeout(r, m));
for (let i = 0; i < n; i++) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-')); const sfx = `-wt${process.pid}${i}`; const T = path.join(home, 'T');
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), WMUX_DATA_SUFFIX: sfx, WMUX_NO_DIALOG: '1', WB_TRACE: T };
  delete env.HOMEDRIVE; delete env.HOMEPATH; delete env.XDG_CONFIG_HOME; const ud = path.join(win ? env.APPDATA : path.join(home, '.config'), 'wmux' + sfx); fs.mkdirSync(ud, { recursive: true }); fs.mkdirSync(env.LOCALAPPDATA, { recursive: true }); fs.writeFileSync(path.join(ud, '.first-run'), 'x');
  const wd = path.join(home, '.wmux' + sfx); fs.mkdirSync(wd, { recursive: true }); fs.writeFileSync(path.join(wd, 'hooks-prompt.json'), '{"suppressed":true}');
  const t0 = Date.now(); let log = ''; const p = spawn(exe, win ? [] : ['--no-sandbox'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); p.stdout.on('data', (b) => { log += b; }); p.stderr.on('data', (b) => { log += b; });
  await sleep(7000); let dpid; try { dpid = +fs.readFileSync(path.join(wd, 'daemon.pid'), 'utf8'); } catch {}
  let dl = ''; try { for (const f of fs.readdirSync(path.join(wd, 'logs'))) dl += fs.readFileSync(path.join(wd, 'logs', f), 'utf8'); } catch {}
  try { p.kill(); } catch {} try { process.kill(dpid); } catch {} await sleep(500);
  if (i === 0) continue; // warm-up
  console.log(`\n######## RUN ${i}`); const M = [];
  for (const m of log.matchAll(/mark=([\w-]+) epoch=(\d+)/g)) M.push([+m[2] - t0, 'M ' + m[1]]);
  const ds = dl.match(/summary=(\{.*\})/); if (ds) { const d = JSON.parse(ds[1]); M.push([d.jsStartEpochMs - t0, 'D js-start']); for (const [k, v] of Object.entries(d.marks)) M.push([v - t0, 'D ' + k]); }
  for (const m of log.matchAll(/^IPC (\d+) (\d+) (.*)$/gm)) if (m[1] - t0 < 4500) M.push([+m[1] - t0, `I ${m[3]} +${m[2]}`]);
  try { const ev = JSON.parse(fs.readFileSync(T + '.json', 'utf8')); const on = +log.match(/TRACE_ON (\d+)/)[1]; const ts0 = Math.min(...ev.filter((e) => e.ts > 0 && e.ph !== 'M').map((e) => e.ts)); const W = (ts) => Math.round((ts - ts0) / 1000 + on - t0);
    const r = ev.find((e) => e.name === 'thread_name' && e.args.name === 'CrRendererMain'); for (const e of ev) { if (e.pid !== r.pid || (e.tid !== r.tid)) continue;
      if (['navigationStart', 'firstContentfulPaint', 'firstPaint', 'domInteractive', 'domComplete'].includes(e.name)) M.push([W(e.ts), 'R ' + e.name]); if (e.ph === 'X' && e.dur > 12000 && ['v8.evaluateModule', 'RunMicrotasks', 'FunctionCall', 'Layout', 'v8.compileModule', 'EvaluateScript', 'v8.compile'].includes(e.name)) M.push([W(e.ts), `R ${e.name} +${Math.round(e.dur / 1000)}`]); } } catch (e) { console.log('trace', e.message); }
  M.sort((a, b) => a[0] - b[0]); for (const [t, l] of M) console.log(String(t).padStart(6), l);
  if (i === n - 1) { for (const [k, min, max] of [['main', 6, 1200], ['daemon', 4, 1000]]) { console.log(`\n==== PROFILE ${k}`); try { console.log('start', +fs.readFileSync(`${T}.${k}.start`, 'utf8') - t0); console.log(execFileSync(process.execPath, [path.join(here, 'prof.mjs'), `${T}.${k}.cpuprofile`, String(min), '0', String(max)], { encoding: 'utf8', maxBuffer: 1e8 })); } catch (e) { console.log(e.message); } } }
}
process.exit(0);
