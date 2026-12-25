// ─── The process that changes a connected folder ───────────────────────────
//
// folderChanges.ts decides and keeps the journal; this process alone touches
// the owner's folder, for the same reason as folderProbe.ts: main never waits
// for a disk that does not answer. It does one command at a time and answers
// each, so main has the journal on disk before anything of a step happens. It
// ends when main does (its input closes, or its parent is gone, asked before
// every change), and a killed one may still finish the call it is stuck in:
// `gone` says when it is really over, and nothing else starts in the folder
// before that.
//
// What it does never overwrites: a new name is a hard link, which fails when
// the name is taken; where the disk has no links, the name is first reserved: a
// file made there by an exclusive create, which holds the step's own word (its
// random `tmp`). Only a file that holds exactly that is replaced or removed, now
// or after a crash. Nor does it remove a name it only looked at before: a
// program may save over it in between. The name is moved aside (`aside`, made
// from `tmp`, so the journal has it), looked at there, and removed only when it
// is the file meant, else put back. After a crash what is aside is settled
// first, the same way. The Trash is not asked for here: main does that, and this
// process says before and after where the file is, and takes it out again for an
// Undo, by a move like any other. A file is known by its content (`id`: sha256, or size
// and time when it is too big to read whole).

import { spawn } from 'node:child_process';
import { APPLIER_BIG_MB } from '../../shared/botFolderChange';

export const APPLIER_LIMITS = Object.freeze({
  OPEN_MS: 10_000,
  /** One step, or one look at a file. */
  STEP_MS: 120_000,
  /** Files up to this size are compared by content. */
  HASH_BYTES: APPLIER_BIG_MB * 1024 * 1024,
  /** Names in a folder that are compared with a new one. */
  NAMES: 5_000,
});

/** A place in a connected folder: `rel` below `root`, by names. */
export interface Place { root: string; rel: string[] }

/** What the process is told of a step. */
export interface ApplierStep {
  /** trash: main asks the system for that; here it is only looked at, and taken
   *  back (`untrash`). `to` is where it is, as `from`. */
  op: 'put' | 'move' | 'trash';
  /** put: the frozen copy, in wmux's own folder. trash: the one kept there
   *  while it is not known to be in the Trash. */
  frozen?: string;
  from?: Place;
  to: Place;
  /** A file this change put there: its name says nothing about a download. */
  own?: true;
  /** put: `frozen` is the owner's own file, which comes back with its dates,
   *  its rights and, on macOS, its tags. */
  keep?: true;
  /** What the file holds. Empty while it is only looked at. */
  id: string;
  /** The temporary file's name, beside `to`; also what a file that reserves
   *  `to` holds. */
  tmp: string;
}

/** Where a step stands on the disk. 'other': neither before nor after it. */
export type StepState = 'before' | 'after' | 'other';

/** Where in the Trash a file went, and `changed`: with other contents. */
export interface InTrash { root: string; name: string; ino: string; changed?: true }

export type ApplierAnswer =
  | { ok: true; names?: string[]; bin?: InTrash; state?: StepState; unseen?: true; changed?: true; id?: string; ino?: string; size?: number; from?: string[]; to?: string[]; dirs?: number; alike?: string; more?: boolean }
  | { ok: false; code: string; what?: string };

export type ApplierCommand =
  /** The folders are there, are what they were, and are on one volume. */
  | { cmd: 'open'; roots: string[] }
  /** Look only: the source as it is, the target free. */
  | { cmd: 'check'; step: ApplierStep }
  | { cmd: 'do'; step: ApplierStep }
  /** Undo a put that is not there whole, or say that it is ('after'). */
  | { cmd: 'back'; step: ApplierStep }
  /** The Trash refused it: copy the unchanged file out, then remove it. */
  | { cmd: 'take'; step: ApplierStep; into: string }
  /** Before main asks for the Trash: copy the file, whole and synced, to
   *  `frozen`. `names`: what is in the Trash already that could be taken for it. */
  | { cmd: 'save'; step: ApplierStep }
  /** After it. 'before': the file is where it was. 'after': it is in the Trash
   *  (`changed`: with other contents, saved in between), or its place is empty
   *  and the Trash may not be looked into (`unseen`). 'other': neither. */
  | { cmd: 'gone'; step: ApplierStep; ino: string; names?: string[] }
  /** A file that went to the Trash comes back to its place, when it is the one
   *  that went (`ino`, or its content). */
  | { cmd: 'untrash'; step: ApplierStep; ino: string; names?: string[]; bin?: InTrash }
  /** Remove folders this change made, while they are empty: the last `dirs`
   *  names of the target's own. */
  | { cmd: 'tidy'; step: ApplierStep; dirs: number };

/** Runs in the process, as it stands: plain Node, nothing imported from wmux.
 *  `at` is where tests end it. */
export const APPLIER_SCRIPT = `
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const at=()=>{};
const BIG=${APPLIER_LIMITS.HASH_BYTES}n,NAMES=${APPLIER_LIMITS.NAMES},parent=process.ppid;
// Windows keeps a small file in its index and says it has no blocks.
const EMPTY=process.platform==='win32'?4096n:0n;
const PACKAGE=/[.](app|bundle|framework|plugin|kext|pkg|mpkg|rtfd|pages|numbers|key|photoslibrary|photolibrary|aplibrary|musiclibrary|tvlibrary|imovielibrary|fcpbundle|band|logicx|lrdata|lrlibrary|sparsebundle|xcodeproj|xcworkspace|playground|scptd|download)$/i;
const PART=/[.](crdownload|part|partial|download|opdownload)$/i;
let roots=new Map(),dev=null;
class No extends Error{constructor(code,what){super(code);this.no=code;this.what=what}}
function alive(){if(process.ppid!==parent)process.exit(3);try{process.kill(parent,0)}catch(e){if(e.code==='ESRCH')process.exit(3)}}
function change(name,f){alive();at(name,0);const r=f();at(name,1);return r}
function stat(p){try{return fs.lstatSync(p,{bigint:true})}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')return null;throw e}}
function hash(p){const h=crypto.createHash('sha256'),fd=fs.openSync(p,'r'),b=Buffer.alloc(1<<20);try{for(;;){const n=fs.readSync(fd,b,0,b.length,null);if(!n)break;h.update(b.subarray(0,n))}}finally{fs.closeSync(fd)}return h.digest('hex')}
const idOf=(p,s)=>s.size<=BIG?hash(p):'stat:'+s.size+':'+s.mtimeMs;
// Names that look the same: other letters of the same shape, case, spaces, signs.
const SHAPES={'\u0430':'a','\u0435':'e','\u043e':'o','\u0440':'p','\u0441':'c','\u0443':'y','\u0445':'x','\u0456':'i','\u0455':'s','\u0458':'j','\u04cf':'l','\u0501':'d','\u03b1':'a','\u03bf':'o','\u03c1':'p','\u03bd':'v','\u0131':'i','0':'o','1':'l'};
const one=n=>[...n.normalize('NFKC').toLowerCase()].map(c=>SHAPES[c]||c).join('').replace(/[\\p{Cf}\\p{Cc}\\p{Z}_.-]/gu,'');
// A capital I looks like a small l too, whatever its own small letter is.
const shapes=n=>[one(n),one(n.replace(/I/g,'l'))];
// self: the file that is moved, which is not another one.
function alike(dir,name,self){const want=shapes(name),d=fs.opendirSync(dir);try{for(let k=0;k<NAMES;k++){const e=d.readSync();if(!e)return{};if(e.name!==name&&path.join(dir,e.name)!==self&&shapes(e.name).some(s=>want.includes(s)))return{alike:e.name}}return d.readSync()?{more:true}:{}}finally{d.closeSync()}}
function rootsStand(){for(const [r,d] of roots){let ok=false;try{ok=fs.realpathSync.native(r)===r&&fs.statSync(r,{bigint:true}).dev===d}catch{}if(!ok)throw new No('gone',r)}}
function parentOf(p){let dir=p.root,missing=0;for(const n of p.rel.slice(0,-1)){dir=path.join(dir,n);if(missing){missing++;continue}const s=stat(dir);if(!s){missing=1;continue}if(s.isSymbolicLink())throw new No('link',n);if(!s.isDirectory())throw new No('not-folder',n);if(s.dev!==dev)throw new No('volume',n);if(PACKAGE.test(n))throw new No('package',n)}return{dir,missing}}
const abs=p=>path.join(p.root,...p.rel);
const real=p=>path.relative(p.root,path.join(fs.realpathSync.native(parentOf(p).dir),path.basename(fs.realpathSync.native(abs(p))))).split(path.sep);
// macOS' lock (Get Info): the owner's, or the system's.
function locked(p){if(process.platform!=='darwin')return false;try{return(Number(require('child_process').execFileSync('/usr/bin/stat',['-f','%f',p],{encoding:'utf8'}))&0x20002)!==0}catch{return true}}
function source(p,own){parentOf(p);const f=abs(p),n=path.basename(f),s=stat(f);if(!s)throw new No('missing',n);if(s.isSymbolicLink())throw new No('link',n);if(!s.isFile())throw new No('not-file',n);if(s.nlink>1n)throw new No('hard-link',n);if(s.dev!==dev)throw new No('volume',n);if(s.size>EMPTY&&s.blocks===0n)throw new No('not-downloaded',n);if(!own&&PART.test(n))throw new No('downloading',n);for(const l of ['~$'+n,'~$'+n.slice(2),'.~lock.'+n+'#'])if(stat(path.join(path.dirname(f),l)))throw new No('open',n);return s}
function sync(p){const fd=fs.openSync(p,'r+');try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
// A copy with the dates and the rights of the file, on macOS its tags too.
function twin(from,to){const s=fs.statSync(from);if(process.platform==='darwin')require('child_process').execFileSync('/bin/cp',['-p',from,to],{stdio:'ignore'});else{fs.copyFileSync(from,to,fs.constants.COPYFILE_EXCL);fs.chmodSync(to,s.mode);fs.utimesSync(to,s.atime,s.mtime)}
 // Windows syncs only what may be written.
 if(process.platform==='win32'){fs.chmodSync(to,438);sync(to);fs.chmodSync(to,s.mode);fs.utimesSync(to,s.atime,s.mtime)}else{const fd=fs.openSync(to,'r');try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}}
const drop=(name,p)=>{if(stat(p))change(name,()=>fs.unlinkSync(p))};
const mine=(q,p,s)=>!!s&&s.isFile()&&s.size===BigInt(q.tmp.length)&&fs.readFileSync(p,'latin1')===q.tmp;
// A step as three names: what is carried (the temporary file, or the source),
// and the target.
function names(q){const to=abs(q.to);return{to,tmp:path.join(path.dirname(to),q.tmp),from:q.op==='put'?null:abs(q.from)}}
const same=(a,b)=>!!a&&!!b&&a.ino===b.ino&&a.dev===b.dev&&a.nlink>1n;
const aside=(q,p)=>path.join(path.dirname(p),q.tmp.slice(0,-4)+'-old.tmp');
// Whether what was at p, and is aside now, is only a second name, or our word.
function spare(q,p,a,s){if(mine(q,a,s)||same(s,stat(p)))return true;if(q.op!=='move')return false;const f=abs(q.from),t=abs(q.to);return same(s,stat(p===f?t:f))}
function restore(q,a,p){const t=stat(p);if(t&&!mine(q,p,t))throw new No('aside',path.basename(a));
 if(!t){let linked=false;try{change('restore',()=>fs.linkSync(a,p));linked=true}catch(e){if(e.code==='EEXIST')throw new No('aside',path.basename(a))}
  if(linked){change('unlink',()=>fs.unlinkSync(a));return}reserve(q,p)}
 change('restore',()=>fs.renameSync(a,p))}
function away(q,p,ok){const a=aside(q,p);change('aside',()=>fs.renameSync(p,a));const s=stat(a);if(s&&(ok?ok(a,s):spare(q,p,a,s))){change('unlink',()=>fs.unlinkSync(a));return}if(s)restore(q,a,p);throw new No('changed',path.basename(p))}
function settle(q){for(const p of q.op==='move'?[abs(q.from),abs(q.to)]:[abs(q.to)]){const a=aside(q,p),s=stat(a);if(!s)continue;if(spare(q,p,a,s))change('unlink',()=>fs.unlinkSync(a));else restore(q,a,p)}}
function reserve(q,to){change('reserve',()=>{let fd;try{fd=fs.openSync(to,'wx')}catch(e){if(e.code==='EEXIST')throw new No('taken',path.basename(to));throw e}
 try{fs.writeFileSync(fd,q.tmp);fs.fsyncSync(fd)}catch(e){try{const a=fs.fstatSync(fd,{bigint:true}),b=stat(to);if(b&&a.ino===b.ino&&a.dev===b.dev&&b.size<=BigInt(q.tmp.length))fs.unlinkSync(to)}catch{}throw e}finally{fs.closeSync(fd)}})}
// Where the systems keep what was put into the Trash from this volume.
function trashes(p){let top=p.root;for(;;){const up=path.dirname(top);let s;try{s=fs.statSync(up,{bigint:true})}catch{break}if(up===top||s.dev!==dev)break;top=up}
 const uid=process.getuid?process.getuid():'';
 // macOS goes by the account's home, whatever HOME says; Linux by HOME.
 let home=process.env.HOME||'';if(process.platform==='darwin')try{home=require('os').userInfo().homedir||home}catch{}
 if(process.platform==='win32'){const bin=path.join(path.parse(p.root).root,'$Recycle.Bin');try{return[bin,...fs.readdirSync(bin).filter(n=>/^S-/.test(n)).map(n=>path.join(bin,n))]}catch{return[]}}
 if(process.platform==='darwin'){return[...(home?[path.join(home,'.Trash')]:[]),path.join(top,'.Trashes',String(uid))]}
 return[path.join(process.env.XDG_DATA_HOME||path.join(home,'.local/share'),'Trash','files'),path.join(top,'.Trash',String(uid),'files'),path.join(top,'.Trash-'+uid,'files')]}
// iCloud Drive's; Documents and Desktop can be in it. Asked only for a file that
// is in no other one.
function cloudTrashes(){if(process.platform!=='darwin')return[];const c=path.join(require('os').userInfo().homedir,'Library','Mobile Documents');return[path.join(c,'.Trash'),path.join(c,'com~apple~CloudDocs','.Trash')]}
const NOT_ALLOWED=e=>e.code==='EPERM'||e.code==='EACCES';
// The file that went, in one of them, by the start of its name; on Windows its
// note says where it was. names: what was there before, which is never it,
// whatever it holds: an older copy would say that a deleted file is safe. Then:
// the same file (device and inode); a new one with its content; a new one by its
// name, saved in between by a program that puts a new file in its place. Where
// it is not known what was there before, only the same file counts.
function inTrash(q,ino,names){const f=abs(q.to),base=path.basename(f),stem=base.slice(0,base.length-path.extname(base).length).normalize('NFC');let closed=false,seen=[];
 const its=e=>{const n=e.rel[0];if(n.normalize('NFC').startsWith(stem)||n===path.basename(aside(q,f)))return true;if(!n.startsWith('$R'))return false;try{return fs.readFileSync(path.join(e.root,'$I'+n.slice(2))).includes(Buffer.from(f,'utf16le'))}catch{return false}};
 const holds=e=>{try{return idOf(path.join(e.root,e.rel[0]),e.s)===q.id}catch(x){if(!NOT_ALLOWED(x))throw x;closed=true;return null}};
 for(const dirs of [trashes(q.to),cloudTrashes()]){const all=[];
  for(const dir of dirs){const at=n=>{try{const s=fs.lstatSync(path.join(dir,n),{bigint:true});if(s.isFile())all.push({root:dir,rel:[n],s})}catch(e){if(NOT_ALLOWED(e))closed=true}};
   let there;try{there=fs.readdirSync(dir)}catch(e){if(NOT_ALLOWED(e))closed=true;at(base);continue}
   there.forEach(at)}
  const mine=all.filter(its);seen.push(...mine.map(e=>path.join(e.root,e.rel[0])));
  if(ino===null)continue;
  const fresh=mine.filter(e=>!names||!names.includes(path.join(e.root,e.rel[0])));
  const hit=fresh.find(e=>e.s.dev===dev&&String(e.s.ino)===ino)||(names&&(fresh.find(e=>holds(e))||fresh[0]));
  const same=hit?holds(hit):null;if(same!==null)return{root:hit.root,rel:hit.rel,ino:String(hit.s.ino),changed:!same}}
 // Not looked into, it may hold an older one. (On Windows that is another
 // account's bin.)
 if(ino===null)return closed&&process.platform!=='win32'?undefined:seen;
 // The programs that sync a folder may have a Trash of their own.
 if(process.platform==='darwin'&&/[/]Library[/](Mobile Documents|CloudStorage)([/]|$)/.test(q.to.root))closed=true;
 throw new No(closed&&process.platform!=='win32'?'trash-closed':'not-in-trash',base)}
// The one that was found when it went, and no other.
function known(q,b){const at={root:b.root,rel:[b.name]},f=abs(at),base=path.basename(abs(q.to));settle({op:'move',from:at,to:q.to,tmp:q.tmp});const s=stat(f);
 if(!s||!s.isFile())throw new No('not-in-trash',base);const same=!b.changed&&idOf(f,s)===q.id;if(!same&&!b.changed&&String(s.ino)!==b.ino)throw new No('not-in-trash',base);return{...at,changed:!same}}
function where(q){const n=names(q);
 if(q.op==='trash'){parentOf(q.from);const s=stat(n.from);return!s||mine(q,n.from,s)?'after':s.isFile()&&idOf(n.from,s)===q.id?'before':'other'}
 parentOf(q.to);if(q.from)parentOf(q.from);settle(q);const t=stat(n.to),c=q.op==='put'?null:stat(n.from);
 if(q.op==='put'){if(!t)return'before';if(mine(q,n.to,t)&&stat(n.tmp))return'reserved';return t.isFile()&&idOf(n.to,t)===q.id?'after':'other'}
 if(!c)return t&&t.isFile()&&idOf(n.to,t)===q.id?'after':'other';
 if(!c.isFile()||idOf(n.from,c)!==q.id)return'other';
 if(!t)return'before';if(mine(q,n.to,t))return'reserved';
 return same(t,c)?'linked':'other'}
function folders(p){let dir=p.root;for(const n of p.rel.slice(0,-1)){dir=path.join(dir,n);if(!stat(dir))change('mkdir',()=>{try{fs.mkdirSync(dir)}catch(e){if(e.code!=='EEXIST')throw e}})}parentOf(p)}
function publish(q,carried,to){let linked=false;try{change('link',()=>fs.linkSync(carried,to));linked=true}catch(e){if(e.code==='EEXIST')throw new No('taken',path.basename(to));if(e.code==='EXDEV')throw new No('volume');if(e.code==='ENOENT'||e.code==='EIO'||e.code==='ENXIO'||e.code==='ENOSPC'||e.code==='EROFS')throw e}
 if(!linked){reserve(q,to);return fill(q)}
 if(q.op==='put'){change('unlink',()=>fs.unlinkSync(carried));return{ok:true,state:'after'}}
 // An error does not say whether it happened: the new name goes only while the
 // old one is there.
 try{away(q,carried)}catch(e){if(!e.no&&same(stat(carried),stat(to)))try{away(q,to)}catch{}throw e}
 return{ok:true,state:'after'}}
function carry(q){const n=names(q);
 if(q.op==='move'){source(q.from);folders(q.to);return n.from}
 folders(q.to);drop('clean',n.tmp);
 if(q.keep)change('copy',()=>twin(q.frozen,n.tmp));else change('copy',()=>{const out=fs.openSync(n.tmp,'wx'),src=fs.openSync(q.frozen,'r'),b=Buffer.alloc(1<<20);try{for(;;){const k=fs.readSync(src,b,0,b.length,null);if(!k)break;for(let o=0;o<k;)o+=fs.writeSync(out,b,o,k-o)}fs.fsyncSync(out)}finally{fs.closeSync(src);fs.closeSync(out)}});
 if(hash(n.tmp)!==q.id){drop('clean',n.tmp);throw new No('changed',path.basename(n.to))}
 return n.tmp}
function fill(q){const n=names(q),carried=n.from||n.tmp,s=stat(carried);if(!s||idOf(carried,s)!==q.id||!mine(q,n.to,stat(n.to)))throw new No('changed',path.basename(n.to));change('rename',()=>fs.renameSync(carried,n.to));return{ok:true,state:'after'}}
const COMMANDS={
 open(m){roots=new Map();dev=null;for(const r of m.roots){let s;try{if(fs.realpathSync.native(r)!==r)throw new No('gone',r);s=fs.statSync(r,{bigint:true})}catch(e){if(e.no||e.code==='ENOENT')throw new No('gone',r);throw e}if(!s.isDirectory())throw new No('gone',r);if(dev!==null&&s.dev!==dev)throw new No('volume');dev=s.dev;roots.set(r,s.dev)}return{ok:true}},
 check(m){const q=m.step,out={ok:true};if(q.op==='trash'){const s=source(q.from,q.own);if(locked(abs(q.from)))throw new No('locked',path.basename(abs(q.from)));out.id=idOf(abs(q.from),s);out.ino=String(s.ino);out.size=Number(s.size);if(s.size>BIG)throw new No('big-for-trash',path.basename(abs(q.from)));out.from=real(q.from);out.to=out.from;out.dirs=0;return out}
  if(q.from){const s=source(q.from);out.id=idOf(abs(q.from),s);out.size=Number(s.size);out.from=real(q.from)}
  const p=parentOf(q.to);out.dirs=p.missing;if(stat(abs(q.to)))throw new No('taken',path.basename(abs(q.to)));
  const have=q.to.rel.slice(0,-1-p.missing),rest=q.to.rel.slice(have.length),up=fs.realpathSync.native(path.join(q.to.root,...have));out.to=[...path.relative(q.to.root,up).split(path.sep).filter(Boolean),...rest];return Object.assign(out,alike(up,rest[0],out.from&&path.join(q.from.root,...out.from)))},
 do(m){const q=m.step,n=names(q),w=where(q);
  if(w==='after'){if(q.op==='put')drop('clean',n.tmp);return{ok:true,state:'after'}}
  if(w==='linked'){away(q,n.from);return{ok:true,state:'after'}}
  if(w==='reserved')return fill(q);
  if(w==='other')throw new No(stat(n.to)&&(q.op==='put'||stat(n.from))?'taken':'changed',path.basename(n.from||n.to));
  return publish(q,carry(q),n.to)},
 back(m){const q=m.step,n=names(q),w=where(q);if(q.op==='trash')return{ok:true,state:w};if(q.op==='move'){if(w==='linked'||w==='reserved'){away(q,n.to);return{ok:true,state:'before'}}return{ok:true,state:w}}
  if(w==='reserved')away(q,n.to);drop('clean',n.tmp);return{ok:true,state:w==='reserved'?'before':w}},
 take(m){const q=m.step,n=names(q);if(where(q)!=='after')throw new No('changed',path.basename(n.to));
  const e=path.extname(m.into),b=m.into.slice(0,m.into.length-e.length);let into=m.into;
  // One of a try that was cut short may be there.
  for(let k=2;;k++)try{change('copy-out',()=>fs.copyFileSync(n.to,into,fs.constants.COPYFILE_EXCL));break}catch(x){if(x.code!=='EEXIST'||k>20)throw x;into=b+'-'+k+e}
  sync(into);if(hash(into)!==q.id)throw new No('changed',path.basename(n.to));
  away(q,n.to,(a,s)=>s.isFile()&&hash(a)===q.id);return{ok:true,state:'before'}},
 save(m){const q=m.step,p=abs(q.to),z=source(q.to,q.op==='put').size;try{const v=fs.statfsSync(path.dirname(q.frozen),{bigint:true});if(v.bavail*v.bsize<z+(64n<<20n))throw new No('no-room',path.basename(p));drop('clean',q.frozen);change('save',()=>{twin(p,q.frozen);if(process.platform!=='win32'){const d=fs.openSync(path.dirname(q.frozen),'r');try{fs.fsyncSync(d)}finally{fs.closeSync(d)}}})}catch(e){throw e.code==='ENOSPC'||e.code==='EDQUOT'?new No('no-room',path.basename(p)):e}
  if(hash(q.frozen)!==q.id){drop('clean',q.frozen);throw new No('changed',path.basename(p))}const names=inTrash(q,null);return{ok:true,...(names?{names}:{})}},
 gone(m){const q=m.step,p=abs(q.to),s=stat(p);
  // By what it holds: a new file by its name may have been given its number.
  if(s&&s.isFile()&&idOf(p,s)===q.id)return{ok:true,state:'before'};
  try{const e=inTrash(q,m.ino,m.names);return{ok:true,state:'after',bin:{root:e.root,name:e.rel[0],ino:e.ino,...(e.changed?{changed:true}:{})},...(e.changed?{changed:true}:{})}}catch(e){if(!e.no)throw e;return e.no==='trash-closed'&&!s?{ok:true,state:'after',unseen:true}:{ok:true,state:'other'}}},
 untrash(m){const q=m.step,to=abs(q.to),e=m.bin?known(q,m.bin):inTrash(q,m.ino,m.names),f=abs(e),t=stat(to);
  if(e.changed)throw new No('trash-newer',path.basename(to));
  // Cut short before: it has its place again, and this is only a second name.
  if(t&&same(t,stat(f)))change('unlink',()=>fs.unlinkSync(f));
  else{if(t&&!mine(q,to,t))throw new No('taken',path.basename(to));const step={op:'move',from:{root:e.root,rel:e.rel},to:q.to,id:q.id,tmp:q.tmp};
   try{COMMANDS.do({step})}catch(x){try{COMMANDS.back({step})}catch{}throw x}}
  // What the system wrote down beside it.
  const n=e.rel[0];try{if(process.platform==='win32'&&n.startsWith('$R'))fs.unlinkSync(path.join(e.root,'$I'+n.slice(2)));if(process.platform==='linux')fs.unlinkSync(path.join(path.dirname(e.root),'info',n+'.trashinfo'))}catch{}
  return{ok:true,state:'before'}},
 tidy(m){const own=m.step.to.rel.slice(0,-1);for(let k=0;k<m.dirs;k++){const dir=path.join(m.step.to.root,...own.slice(0,own.length-k));try{change('rmdir',()=>fs.rmdirSync(dir))}catch{break}}return{ok:true}},
};
function answer(m){try{if(m.cmd!=='open')rootsStand();return COMMANDS[m.cmd](m)}catch(e){
 // A drive that is gone says "no such file" too.
 if(m.cmd!=='open')try{rootsStand()}catch(g){return{ok:false,code:'gone',what:g.what}}
 return e.no?{ok:false,code:e.no,what:e.what}:{ok:false,code:String(e&&e.code||'error')}}}
let rest='';process.stdin.setEncoding('utf8').on('data',c=>{rest+=c;for(let i;(i=rest.indexOf('\\n'))>=0;){const l=rest.slice(0,i);rest=rest.slice(i+1);process.stdout.write(JSON.stringify(answer(JSON.parse(l)))+'\\n')}}).on('end',()=>process.exit(0));
`;

export interface Applier {
  pid: number | undefined;
  /** Never rejects. `code` 'timeout': it was killed, and may still finish what
   *  it is stuck in; every later command is refused. */
  ask(command: ApplierCommand, ms?: number): Promise<ApplierAnswer>;
  /** Let it end. */
  close(): void;
  /** It is over, not only given up on. */
  gone: Promise<void>;
}

/** The word its command line carries, with the change's id after it. */
export const APPLIER_MARK = 'wmux-folder-change';

export function openApplier(changeId: string, script: string = APPLIER_SCRIPT): Applier {
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: '1' };
  for (const k of ['PATH', 'HOME', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'XDG_DATA_HOME']) if (process.env[k] !== undefined) env[k] = process.env[k];
  const child = spawn(process.execPath, ['-e', script, APPLIER_MARK, changeId], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let over: string | null = null;
  let waiting: ((r: ApplierAnswer) => void) | null = null;
  let out = '';
  const settle = (r: ApplierAnswer): void => {
    const w = waiting;
    waiting = null;
    w?.(r);
  };
  const end = (code: string): void => {
    over ??= code;
    settle({ ok: false, code: over });
  };
  const gone = new Promise<void>((resolve) => {
    child.on('close', () => { end('ended'); resolve(); });
    child.on('error', () => { end('spawn'); if (child.pid === undefined) resolve(); });
  });
  child.stdin.on('error', () => undefined);
  child.stdout.setEncoding('utf8').on('data', (c: string) => {
    out += c;
    const i = out.indexOf('\n');
    if (i < 0) return;
    const line = out.slice(0, i);
    out = out.slice(i + 1);
    try {
      settle(JSON.parse(line) as ApplierAnswer);
    } catch {
      end('error');
      child.kill('SIGKILL');
    }
  });
  return {
    pid: child.pid,
    gone,
    ask(command, ms = command.cmd === 'open' ? APPLIER_LIMITS.OPEN_MS : APPLIER_LIMITS.STEP_MS) {
      if (over || waiting) return Promise.resolve({ ok: false, code: over ?? 'busy' });
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          end('timeout');
          child.kill('SIGKILL');
          child.unref();
        }, ms);
        waiting = (r) => { clearTimeout(timer); resolve(r); };
        child.stdin.write(`${JSON.stringify(command)}\n`);
      });
    },
    close() {
      over ??= 'ended';
      child.stdin.end();
    },
  };
}
