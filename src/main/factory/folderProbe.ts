// ─── Looking at a connected folder without waiting for it ──────────────────
//
// A folder the owner connected may be on a drive that is slow, asleep or gone,
// or one macOS asks the owner about first. A synchronous look from main would
// stop the whole app until it answers. So a short-lived process of its own
// looks (this executable as Node), and main waits a limited time for it: past
// that it is killed, and the answer is "not available now", also when it is
// stuck in the disk and does not die.

import { spawn } from 'node:child_process';

export const PROBE_LIMITS = Object.freeze({
  MS: 5_000,
  /** The largest file it reads whole to compare its content. */
  HASH_BYTES: 200 * 1024 * 1024,
  OUT_BYTES: 8 * 1024 * 1024,
});

/** What a file's content is, where its size is one of the asked ones: its
 *  sha256, or why there is none ('absent': not downloaded, never fetched for
 *  this; 'big'; 'gone'). */
export interface FileFacts {
  real: string;
  file: boolean;
  dir: boolean;
  size: number;
  hash?: string;
}

export type ProbeRequest =
  /** `target` and the folder it should be in. */
  | { op: 'look'; root: string; target: string; sizes: number[] }
  /** Each of `paths` that is a file now. */
  | { op: 'files'; root: string; paths: string[]; sizes: number[] }
  /** A folder the owner picked. */
  | { op: 'place'; path: string };

export type ProbeAnswer = {
  look: { ok: true; root: string } & FileFacts;
  files: { ok: true; root: string; files: Array<FileFacts & { asked: string }> };
  place: { ok: true; real: string; dir: boolean; git: boolean; network: boolean | null };
};

// Runs in the child, as it stands: plain Node, nothing imported from wmux.
const SCRIPT = `
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const MAX=${PROBE_LIMITS.HASH_BYTES};
const real=p=>fs.realpathSync.native(p);
function hash(p){const h=crypto.createHash('sha256'),fd=fs.openSync(p,'r'),b=Buffer.alloc(1<<20);try{for(;;){const n=fs.readSync(fd,b,0,b.length,null);if(!n)break;h.update(b.subarray(0,n))}}finally{fs.closeSync(fd)}return h.digest('hex')}
function facts(p,sizes){const st=fs.statSync(p),o={real:p,file:st.isFile(),dir:st.isDirectory(),size:st.size};
 if(o.file&&st.size>0&&sizes.has(st.size))o.hash=st.blocks===0?'absent':st.size>MAX?'big':hash(p);return o}
function mounts(){
 if(process.platform==='darwin')return cp.execFileSync('/sbin/mount',{encoding:'utf8',timeout:3000}).split('\\n').map(l=>/^(.*) on (.+) \\(([^,)]+)/.exec(l)).filter(Boolean).map(m=>({at:m[2],type:m[3],from:m[1]}));
 return fs.readFileSync('/proc/self/mounts','utf8').split('\\n').filter(Boolean).map(l=>{const f=l.split(' '),u=s=>s.replace(/\\\\([0-7]{3})/g,(_,o)=>String.fromCharCode(parseInt(o,8)));return{at:u(f[1]),type:f[2],from:u(f[0]),opts:u(f[3]||'')}})}
function network(p){try{
 if(process.platform==='win32')return /^[\\\\/]{2}(?![?.][\\\\/][A-Za-z]:)/.test(p);
 let best=null;for(const m of mounts())if((p===m.at||p.startsWith(m.at==='/'?'/':m.at+'/'))&&(!best||m.at.length>=best.at.length))best=m;
 if(!best)return null;
 if(best.type==='9p'||best.type==='drvfs')return /UNC/i.test(best.opts||'')||/^[\\\\/]{2}/.test(best.from);
 return /^(smbfs|smb3|cifs|nfs\\d*|afpfs|webdav|webdavfs|ftp|autofs|ceph|glusterfs|davfs.*|macfuse|osxfuse|fuse\\.(sshfs|rclone|s3fs|gvfsd-fuse|davfs.*)|sshfs)$/i.test(best.type)
}catch{return null}}
function run(q){
 q.sizes=new Set(q.sizes||[]);
 if(q.op==='look'){const root=real(q.root);return{ok:true,root,...facts(real(q.target),q.sizes)}}
 if(q.op==='files'){const root=real(q.root),files=[];for(const p of q.paths){let r;try{r=real(p)}catch{continue}try{const f=facts(r,q.sizes);if(f.file)files.push({asked:p,...f})}catch{files.push({asked:p,real:r,file:true,dir:false,size:0,hash:'gone'})}}return{ok:true,root,files}}
 const r=real(q.path);return{ok:true,real:r,dir:fs.statSync(r).isDirectory(),git:fs.existsSync(path.join(r,'.git')),network:network(r)}}
let s='';process.stdin.setEncoding('utf8').on('data',c=>{s+=c}).on('end',()=>{let o;try{o=run(JSON.parse(s))}catch(e){o={ok:false,code:String(e&&e.code||'error')}}process.stdout.write(JSON.stringify(o))});
`;

export type ProbeResult<K extends keyof ProbeAnswer> = ProbeAnswer[K] | { ok: false; code: string };

/** Never rejects. `code`: the disk's, or 'timeout'. */
export function probeFolder<Q extends ProbeRequest>(request: Q, ms: number = PROBE_LIMITS.MS): Promise<ProbeResult<Q['op']>> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const end = (r: ProbeResult<Q['op']>): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child?.kill('SIGKILL');
      child?.unref();
      resolve(r);
    };
    const timer = setTimeout(() => end({ ok: false, code: 'timeout' }), ms);
    let child: ReturnType<typeof spawn> | null = null;
    try {
      const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1' };
      for (const k of ['PATH', 'HOME', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[k] !== undefined) env[k] = process.env[k];
      child = spawn(process.execPath, ['-e', SCRIPT], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      end({ ok: false, code: 'spawn' });
      return;
    }
    child.on('error', () => end({ ok: false, code: 'spawn' }));
    child.stdin?.on('error', () => undefined);
    child.stdout?.setEncoding('utf8').on('data', (c: string) => {
      out += c;
      if (out.length > PROBE_LIMITS.OUT_BYTES) end({ ok: false, code: 'too-much' });
    });
    child.on('close', () => {
      try {
        end(JSON.parse(out) as ProbeResult<Q['op']>);
      } catch {
        end({ ok: false, code: 'error' });
      }
    });
    child.stdin?.end(JSON.stringify(request));
  });
}
