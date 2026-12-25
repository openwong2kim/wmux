const T = process.env.WB_TRACE; if (T) { const { Session } = require('node:inspector'); const fs = require('node:fs'); const s = new Session(); s.connect(); s.post('Profiler.enable'); s.post('Profiler.setSamplingInterval', { interval: 500 }); s.post('Profiler.start'); const st = Date.now();
  setTimeout(() => s.post('Profiler.stop', (e, r) => { fs.writeFileSync(T + '.daemon.cpuprofile', JSON.stringify(r.profile)); fs.writeFileSync(T + '.daemon.start', String(st)); }), 2500); }
require('./real-index.js');
