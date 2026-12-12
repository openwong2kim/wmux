// A stand-in for the wmux daemon on Windows, for tests that end it abruptly
// (#3776). Like the daemon (src/daemon/paneJob.ts), it joins a job with
// KILL_ON_JOB_CLOSE | BREAKAWAY_OK before it spawns anything, then opens one
// pane through the built terminal core (WMUX_TERMINAL_CORE_MODULE): a real
// ConPTY, whose console host is this process's child.
//
// Usage: node fakePaneDaemon.cjs <selfExitMs> <command> [args...]
// Prints one JSON line: { daemon, shell, job } where job is "joined" or the
// error code that refused it. Exits by itself after selfExitMs, which closes
// the job and ends everything still in it.
'use strict';

const [selfExitMs, command, ...args] = process.argv.slice(2);

const KILL_ON_JOB_CLOSE = 0x2000;
const BREAKAWAY_OK = 0x800;
/** JobObjectExtendedLimitInformation; the struct size and LimitFlags offset on 64-bit Windows. */
const EXTENDED_LIMIT_INFORMATION = 9;
const EXTENDED_LIMIT_INFORMATION_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;

function joinJob() {
  const koffi = require('koffi');
  const k = koffi.load('kernel32.dll');
  const CreateJobObjectW = k.func('CreateJobObjectW', 'int64', ['void *', 'void *']);
  const SetInformationJobObject = k.func('SetInformationJobObject', 'int', ['int64', 'int', 'void *', 'uint32']);
  const AssignProcessToJobObject = k.func('AssignProcessToJobObject', 'int', ['int64', 'int64']);
  const GetCurrentProcess = k.func('GetCurrentProcess', 'int64', []);
  const GetLastError = k.func('GetLastError', 'uint32', []);
  // Held until this process ends: the only handle, so the job closes with it.
  const job = BigInt(CreateJobObjectW(null, null));
  if (job === 0n) return GetLastError() || -1;
  const info = Buffer.alloc(EXTENDED_LIMIT_INFORMATION_SIZE);
  info.writeUInt32LE(KILL_ON_JOB_CLOSE | BREAKAWAY_OK, LIMIT_FLAGS_OFFSET);
  if (!SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION, info, info.length)) return GetLastError() || -1;
  if (!AssignProcessToJobObject(job, BigInt(GetCurrentProcess()))) return GetLastError() || -1;
  return 'joined';
}

const job = joinJob();
const core = require(process.env.WMUX_TERMINAL_CORE_MODULE);
const env = { ...process.env, TERM: 'xterm-256color' };
let transport = null;
// Output is read and dropped, so the pane never blocks on a full pipe.
const wake = () => setImmediate(() => {
  try { while (transport?.read().more) { /* drain */ } } catch { /* ended */ }
});
transport = new core.NativeTransport(command, args, process.cwd(), env, 120, 30, wake);
process.stdout.write(`${JSON.stringify({ daemon: process.pid, shell: transport.pid, job })}\n`);
setTimeout(() => process.exit(0), Number(selfExitMs));
