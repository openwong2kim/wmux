"use strict";
if (process.env.WB_TRACE) {
  const { app } = require('electron'); const fs = require('node:fs'); const { Session } = require('node:inspector'); const T = process.env.WB_TRACE;
  const s = new Session(); s.connect(); s.post('Profiler.enable'); s.post('Profiler.setSamplingInterval', { interval: 500 }); s.post('Profiler.start'); const st = Date.now();
  const ev = []; let d;
  app.on('web-contents-created', (_e, wc) => { if (d) return; d = wc.debugger; try { d.attach('1.3'); } catch (e) { console.log('ATT', e.message); }
    d.on('message', (_x, m, p) => { if (m === 'Tracing.dataCollected') ev.push(...p.value); if (m === 'Tracing.tracingComplete') { fs.writeFileSync(T + '.json', JSON.stringify(ev)); console.log('TRACE_DONE', ev.length); } });
    d.sendCommand('Tracing.start', { transferMode: 'ReportEvents', categories: 'devtools.timeline,v8,blink.user_timing,disabled-by-default-v8.cpu_profiler,v8.execute,loading' }).then(() => console.log('TRACE_ON', Date.now()), (e) => console.log('TRACE_ERR', e.message)); });
  setTimeout(() => { s.post('Profiler.stop', (e, r) => { fs.writeFileSync(T + '.main.cpuprofile', JSON.stringify(r.profile)); fs.writeFileSync(T + '.main.start', String(st)); });
    d.sendCommand('Tracing.end').catch((e) => console.log(e.message)); }, 4000);
}
if (process.env.WB_TRACE) { const { ipcMain, webContents } = require('electron'); const h = ipcMain.handle.bind(ipcMain); const L = (globalThis.__ipc = []);
  ipcMain.handle = (ch, fn) => h(ch, async (...a) => { const t = Date.now(); try { return await fn(...a); } finally { L.push([t, Date.now(), ch]); } });
  setTimeout(() => { for (const x of L.slice(0, 200)) console.log('IPC', x[0], x[1] - x[0], x[2]); }, 3900);
  require('electron').app.on('web-contents-created', (_e, wc) => { const s = wc.send.bind(wc); wc.send = (ch, ...a) => { if (/pty|daemon|session/i.test(ch)) L.push([Date.now(), Date.now(), 'SEND ' + ch]); return s(ch, ...a); }; }); }
