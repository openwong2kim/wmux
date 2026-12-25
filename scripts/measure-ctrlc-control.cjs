// Measurement branch only: the same flood on a bare PTY, no wmux in the path.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const nodePty = require('node-pty');
const PRODUCER = `
const fs=require('fs');const [,,mode,mib,out]=process.argv;
const id=out.replace(/[^a-z0-9]/gi,'').slice(-6);
const stamp=(k)=>fs.appendFileSync(out,JSON.stringify({k,t:Date.now(),n,bytes})+'\\n');
let n=0,bytes=0;
const colors=[31,32,33,34,36];
function block(){let s='';while(s.length<65536){n++;s+='\\x1b['+colors[n%5]+'m[build]\\x1b[0m line '+String(n).padStart(9,'0')+' src/module/'+(n%97)+'/file.ts compiled \\x1b[1mok\\x1b[0m in '+(n%211)+' ms\\r\\n';}return Buffer.from(s);}
stamp('start');
process.on('SIGINT',()=>{stamp('sigint');process.exit(0);});
const limit=Number(mib)*1048576;
function w(b,cb){process.stdout.write(b,cb);}
(function next(){ if(mode==='fixed'&&bytes>=limit){w('\\r\\nFLOODEND'+n+'\\r\\n',()=>{stamp('done');process.exit(0);});return;}
 const b=block();bytes+=b.length;w(b,()=>setImmediate(next));})();
`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-'));
const js = path.join(dir, 'flood.cjs'); fs.writeFileSync(js, PRODUCER);
const slow = path.join(dir, 'slow.cjs'); fs.writeFileSync(slow, PRODUCER.replace('setImmediate(next)', 'setTimeout(next,32)'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function one(useConptyDll, shellFirst, script, name) {
  const f = path.join(dir, name + '.log'); let bytes = 0;
  const ps = path.join(process.env.SystemRoot || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const pty = shellFirst ? nodePty.spawn(ps, ['-NoLogo', '-NoProfile'], { cols: 120, rows: 40, useConptyDll }) : nodePty.spawn(process.execPath, [script, 'endless', '0', f], { cols: 120, rows: 40, useConptyDll });
  pty.onData((d) => { bytes += d.length; }); let exited = null; pty.onExit(() => { exited = Date.now(); });
  if (shellFirst) { await sleep(5000); pty.write("& '" + process.execPath + "' '" + script + "' endless 0 '" + f + "'\r"); }
  for (let i = 0; i < 300 && bytes < 200000; i++) await sleep(100);
  await sleep(3000); const b1 = bytes, t = Date.now(); pty.write('\x03'); let stop = null;
  while (Date.now() - t < 10000 && stop === null) { await sleep(20); try { const l = fs.readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse).find((x) => x.k === 'sigint'); if (l) stop = l.t - t; } catch { } }
  console.log('[control]', JSON.stringify({ name, useConptyDll, shellFirst, MiBps: Math.round(b1 / 1048576 / 3 * 10) / 10, stopMs: stop, afterKeyMiB: Math.round((bytes - b1) / 104857.6) / 10 }));
  try { pty.kill(); } catch { }
}
// Same bare PTY, but from a parent started the way wmux starts its daemon (detached).
if (process.argv[2] !== 'child') {
  const { spawnSync, spawn } = require('node:child_process');
  (async () => { for (const detached of [false, true]) {
    const log = path.join(dir, `out-${detached}.txt`); const fd = fs.openSync(log, 'a');
    const c = spawn(process.execPath, [__filename, 'child'], { detached, stdio: ['ignore', fd, fd], windowsHide: true });
    await new Promise((r) => c.on('exit', r)); console.log(`detached=${detached}\n` + fs.readFileSync(log, 'utf8'));
  } process.exit(0); })();
} else (async () => { for (const sh of [false, true]) { try { await one(true, sh, slow, `slow-${sh}`); } catch (e) { console.log('[control] error', e.message); } } process.exit(0); })();
