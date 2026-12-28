// ─── Looking at a connected folder without waiting for it ──────────────────
//
// A folder the owner connected may be on a drive that is slow, asleep or gone,
// or one macOS asks the owner about first. A synchronous look from main would
// stop the whole app until it answers. So a short-lived process of its own
// looks (this executable as Node), and main waits a limited time for it: past
// that it is killed, and the answer is "not available now", also when it is
// stuck in the disk and does not die. A folder that did not answer is not asked
// again for a while, and at most a few such processes look at one at a time.

import { spawn } from 'node:child_process';

export const PROBE_LIMITS = Object.freeze({
  MS: 5_000,
  /** The largest file it reads whole to compare its content. */
  HASH_BYTES: 200 * 1024 * 1024,
  OUT_BYTES: 8 * 1024 * 1024,
  /** Processes at one folder at once, stuck ones included. */
  AT_ONCE: 4,
  /** A folder that did not answer is let be this long. */
  REST_MS: 30_000,
  /** Names in a folder that is listed: past that it is not. */
  LIST_NAMES: 20_000,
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
  | { op: 'place'; path: string }
  /** The plain files at its top level, by name; no hidden ones, no links. */
  | { op: 'list'; root: string };

/** [name, inode, size, modified in ns, not downloaded] */
export type ListedFile = [name: string, ino: string, size: number, mtime: string, absent: boolean];

export type ProbeAnswer = {
  look: { ok: true; root: string } & FileFacts;
  files: { ok: true; root: string; files: Array<FileFacts & { asked: string }> };
  place: { ok: true; real: string; dir: boolean; git: boolean; network: boolean | null };
  /** `ino`: the folder's own. `many`: more names than are listed. */
  list: { ok: true; root: string; ino: string; many: boolean; files: ListedFile[] };
};

// Runs in the child, as it stands: plain Node, nothing imported from wmux.
const SCRIPT = `
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const MAX=${PROBE_LIMITS.HASH_BYTES},NAMES=${PROBE_LIMITS.LIST_NAMES};
// Windows keeps a small file in its index and says it has no blocks. One that
// small and only in the cloud looks the same, so reading it here fetches it.
const EMPTY=process.platform==='win32'?4096n:0n;
const real=p=>fs.realpathSync.native(p);
function hash(p){const h=crypto.createHash('sha256'),fd=fs.openSync(p,'r'),b=Buffer.alloc(1<<20);try{for(;;){const n=fs.readSync(fd,b,0,b.length,null);if(!n)break;h.update(b.subarray(0,n))}}finally{fs.closeSync(fd)}return h.digest('hex')}
function facts(p,sizes){const st=fs.statSync(p),o={real:p,file:st.isFile(),dir:st.isDirectory(),size:st.size};
 if(o.file&&st.size>0&&sizes.has(st.size))o.hash=st.size>EMPTY&&st.blocks===0?'absent':st.size>MAX?'big':hash(p);return o}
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
 if(q.op==='list'){const root=real(q.root),o={ok:true,root,ino:String(fs.statSync(root,{bigint:true}).ino),many:false,files:[]},d=fs.opendirSync(root);let n=0;
  try{for(let e;(e=d.readSync());){if(++n>NAMES){o.many=true;o.files=[];break}if(e.name[0]==='.'||e.isDirectory()||e.isSymbolicLink())continue;let t;try{t=fs.lstatSync(path.join(root,e.name),{bigint:true})}catch(x){if(x.code==='ENOENT')continue;throw x}
   if(t.isFile())o.files.push([e.name,String(t.ino),Number(t.size),String(t.mtimeNs),t.size>EMPTY&&t.blocks===0n])}}finally{d.closeSync()}return o}
 const r=real(q.path);return{ok:true,real:r,dir:fs.statSync(r).isDirectory(),git:fs.existsSync(path.join(r,'.git')),network:network(r)}}
let s='';process.stdin.setEncoding('utf8').on('data',c=>{s+=c}).on('end',()=>{let o;try{o=run(JSON.parse(s))}catch(e){o={ok:false,code:String(e&&e.code||'error')}}process.stdout.write(JSON.stringify(o))});
`;

export type ProbeResult<K extends keyof ProbeAnswer> = ProbeAnswer[K] | { ok: false; code: string };

/** Per folder: the processes at it now, those that wait, and until when it is
 *  let be. */
interface Place { listing: boolean; running: number; waiting: Array<() => void>; restUntil: number }
const places = new Map<string, Place>();

/** Never rejects. `code`: the disk's, or 'timeout'. */
export function probeFolder<Q extends ProbeRequest>(request: Q, ms: number = PROBE_LIMITS.MS): Promise<ProbeResult<Q['op']>> {
  // A folder the owner picks is always looked at.
  const key = request.op === 'place' ? null : request.root;
  const place: Place = (key === null ? undefined : places.get(key)) ?? { listing: false, running: 0, waiting: [], restUntil: 0 };
  if (key !== null) places.set(key, place);
  if (place.restUntil > Date.now()) return Promise.resolve({ ok: false, code: 'timeout' });
  // One listing at a time, stuck ones included: the bot's own reads keep the
  // other places.
  if (request.op === 'list') {
    if (place.listing) return Promise.resolve({ ok: false, code: 'timeout' });
    place.listing = true;
  }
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
    const timer = setTimeout(() => {
      // Nor one that only waited its turn, nor a slow check of many files, says
      // that the folder does not answer.
      if (child && request.op === 'look') place.restUntil = Date.now() + PROBE_LIMITS.REST_MS;
      const at = place.waiting.indexOf(start);
      if (at >= 0) {
        place.waiting.splice(at, 1);
        if (request.op === 'list') place.listing = false;
      }
      end({ ok: false, code: 'timeout' });
    }, ms);
    let child: ReturnType<typeof spawn> | null = null;
    let left = false;
    /** The process is gone, not only given up on. */
    const leave = (): void => {
      if (left) return;
      left = true;
      place.running -= 1;
      if (request.op === 'list') place.listing = false;
      place.waiting.shift()?.();
      if (key !== null && place.running === 0 && place.waiting.length === 0 && place.restUntil <= Date.now()) places.delete(key);
    };
    const start = (): void => {
      if (done) {
        place.waiting.shift()?.();
        return;
      }
      place.running += 1;
      run();
    };
    const run = (): void => {
      try {
        const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1' };
        for (const k of ['PATH', 'HOME', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[k] !== undefined) env[k] = process.env[k];
        child = spawn(process.execPath, ['-e', SCRIPT], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      } catch {
        end({ ok: false, code: 'spawn' });
        leave();
        return;
      }
      child.on('error', () => {
        end({ ok: false, code: 'spawn' });
        leave();
      });
      child.stdin?.on('error', () => undefined);
      child.stdout?.setEncoding('utf8').on('data', (c: string) => {
        out += c;
        if (out.length > PROBE_LIMITS.OUT_BYTES) end({ ok: false, code: 'too-much' });
      });
      child.on('close', () => {
        leave();
        try {
          end(JSON.parse(out) as ProbeResult<Q['op']>);
        } catch {
          end({ ok: false, code: 'error' });
        }
      });
      child.stdin?.end(JSON.stringify(request));
    };
    if (place.running < PROBE_LIMITS.AT_ONCE) start();
    else place.waiting.push(start);
  });
}

/** Requests that wait their turn for `root`. */
export function __folderProbesWaitingForTesting(root: string): number {
  return places.get(root)?.waiting.length ?? 0;
}

export function __resetFolderProbeForTesting(): void {
  places.clear();
}
