//! The Win32 side of a pane's stop (#3768): the system operations
//! `pane_stop_plan::run_stop` drives, on one pane's job object.
//!
//! Raw kernel32/user32/ntdll declarations, as in `process_table::windows`.
//! Every read that fails leaves its fact unknown, which the plan reads as
//! "keep".

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::io::Read;
use std::os::windows::ffi::OsStringExt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use crate::pane_stop_plan::{is_pane_host, pe_subsystem, Console, Member, StopOps};

type Handle = *mut c_void;
type Hwnd = *mut c_void;

const PROCESS_TERMINATE: u32 = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_OBJECT_0: u32 = 0;
const ERROR_MORE_DATA: u32 = 234;
/// JobObjectBasicProcessIdList.
const JOB_BASIC_PROCESS_ID_LIST: u32 = 3;
/// JobObjectExtendedLimitInformation.
const JOB_EXTENDED_LIMIT_INFORMATION: u32 = 9;
const KILL_ON_JOB_CLOSE: u32 = 0x2000;
/// ProcessBasicInformation.
const PROCESS_BASIC_INFORMATION: u32 = 0;
/// ProcessConsoleHostProcess: the pid of the process hosting a process's
/// console (conhost.exe or OpenConsole.exe), with flags in its low two bits;
/// 0 for a process with no console.
const PROCESS_CONSOLE_HOST_PROCESS: u32 = 49;
/// The most members one read lists: far more than a pane starts.
const MAX_MEMBERS: usize = 4096;
/// The start of an image file a PE header is read from.
const IMAGE_HEAD: usize = 4096;
/// How often the grace checks whether the members have exited.
const WAIT_STEP: Duration = Duration::from_millis(50);

#[repr(C)]
#[derive(Default)]
struct FileTime {
    low: u32,
    high: u32,
}

#[repr(C)]
struct ProcessBasicInformation {
    exit_status: i32,
    peb_base_address: *mut c_void,
    affinity_mask: usize,
    base_priority: i32,
    unique_process_id: usize,
    inherited_from_unique_process_id: usize,
}

/// JOBOBJECT_EXTENDED_LIMIT_INFORMATION, zeroed: no limit flags at all.
#[repr(C)]
struct ExtendedLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
    io_info: [u64; 6],
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn TerminateProcess(process: Handle, code: u32) -> i32;
    fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
    fn GetProcessTimes(
        process: Handle,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn QueryInformationJobObject(
        job: Handle,
        class: u32,
        info: *mut c_void,
        length: u32,
        returned: *mut u32,
    ) -> i32;
    fn SetInformationJobObject(job: Handle, class: u32, info: *const c_void, length: u32) -> i32;
    fn GetLastError() -> u32;
    fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentProcess() -> Handle;
    fn DuplicateHandle(
        source_process: Handle,
        source: Handle,
        target_process: Handle,
        target: *mut Handle,
        access: u32,
        inherit: i32,
        options: u32,
    ) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn EnumWindows(callback: extern "system" fn(Hwnd, isize) -> i32, param: isize) -> i32;
    fn IsWindowVisible(hwnd: Hwnd) -> i32;
    fn GetWindowThreadProcessId(hwnd: Hwnd, pid: *mut u32) -> u32;
    fn GetClassNameW(hwnd: Hwnd, name: *mut u16, max: i32) -> i32;
}

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(
        process: Handle,
        class: u32,
        info: *mut c_void,
        length: u32,
        returned: *mut u32,
    ) -> i32;
}

/// The class of a classic console window (conhost's own window).
const CONSOLE_WINDOW_CLASS: &[u16] = &[
    b'C' as u16,
    b'o' as u16,
    b'n' as u16,
    b's' as u16,
    b'o' as u16,
    b'l' as u16,
    b'e' as u16,
    b'W' as u16,
    b'i' as u16,
    b'n' as u16,
    b'd' as u16,
    b'o' as u16,
    b'w' as u16,
    b'C' as u16,
    b'l' as u16,
    b'a' as u16,
    b's' as u16,
    b's' as u16,
];

/// DUPLICATE_SAME_ACCESS.
const DUPLICATE_SAME_ACCESS: u32 = 0x2;

/// An opened process, closed on drop.
struct Process(Handle);

// SAFETY: a process handle may be used and closed from any thread.
unsafe impl Send for Process {}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

impl Process {
    fn open(pid: u32, access: u32) -> Option<Process> {
        let handle = unsafe { OpenProcess(access, 0, pid) };
        // Built only on success: a Process closes its handle on drop.
        if handle.is_null() {
            None
        } else {
            Some(Process(handle))
        }
    }

    fn created(&self) -> Option<u64> {
        let (mut c, mut e, mut k, mut u) = (
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
        );
        let ok = unsafe { GetProcessTimes(self.0, &mut c, &mut e, &mut k, &mut u) };
        (ok != 0).then_some((u64::from(c.high) << 32) | u64::from(c.low))
    }

    fn parent(&self) -> Option<u32> {
        let mut info: ProcessBasicInformation = unsafe { std::mem::zeroed() };
        let status = unsafe {
            NtQueryInformationProcess(
                self.0,
                PROCESS_BASIC_INFORMATION,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<ProcessBasicInformation>() as u32,
                std::ptr::null_mut(),
            )
        };
        (status >= 0).then_some(info.inherited_from_unique_process_id as u32)
    }

    /// The pid hosting this process's console; 0 when it has none.
    fn console_host(&self) -> Option<u32> {
        console_host_of(self.0)
    }

    fn subsystem(&self) -> Option<u16> {
        let mut name = vec![0u16; 32 * 1024];
        let mut size = name.len() as u32;
        if unsafe { QueryFullProcessImageNameW(self.0, 0, name.as_mut_ptr(), &mut size) } == 0 {
            return None;
        }
        let path = std::ffi::OsString::from_wide(&name[..size as usize]);
        let mut head = Vec::with_capacity(IMAGE_HEAD);
        std::fs::File::open(path)
            .ok()?
            .take(IMAGE_HEAD as u64)
            .read_to_end(&mut head)
            .ok()?;
        pe_subsystem(&head)
    }

    fn exited(&self) -> bool {
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_OBJECT_0 }
    }

    /// Whether this process is in `job`; None when that cannot be read.
    fn in_job(&self, job: Handle) -> Option<bool> {
        let mut result = 0;
        let ok = unsafe { IsProcessInJob(self.0, job, &mut result) };
        (ok != 0).then_some(result != 0)
    }
}

/// The pid hosting `process`'s console (read through a handle with
/// PROCESS_QUERY_LIMITED_INFORMATION); 0 when it has none.
pub(crate) fn console_host_of(process: Handle) -> Option<u32> {
    let mut host: usize = 0;
    let status = unsafe {
        NtQueryInformationProcess(
            process,
            PROCESS_CONSOLE_HOST_PROCESS,
            &mut host as *mut usize as *mut c_void,
            std::mem::size_of::<usize>() as u32,
            std::ptr::null_mut(),
        )
    };
    (status >= 0).then_some((host & !3) as u32)
}

/// One top-level window: its process, whether it is visible, and whether it
/// is a classic console window.
struct WindowFact {
    pid: u32,
    visible: bool,
    console: bool,
}

extern "system" fn collect_window(hwnd: Hwnd, param: isize) -> i32 {
    // SAFETY: `param` is the `&mut Vec<WindowFact>` passed to EnumWindows,
    // alive for the whole enumeration.
    let out = unsafe { &mut *(param as *mut Vec<WindowFact>) };
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    let mut class = [0u16; 32];
    let len = unsafe { GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) };
    let console = len > 0 && class[..len as usize] == *CONSOLE_WINDOW_CLASS;
    out.push(WindowFact {
        pid,
        visible: unsafe { IsWindowVisible(hwnd) } != 0,
        console,
    });
    1
}

fn windows() -> Option<Vec<WindowFact>> {
    let mut out: Vec<WindowFact> = Vec::new();
    let ok = unsafe { EnumWindows(collect_window, &mut out as *mut Vec<WindowFact> as isize) };
    (ok != 0).then_some(out)
}

/// The pids of a job's processes; `None` when the list cannot be read.
fn job_pids(job: Handle) -> Option<Vec<u32>> {
    let mut slots = 64usize;
    loop {
        // NumberOfAssignedProcesses, NumberOfProcessIdsInList, then the ids.
        let mut buf = vec![0usize; 1 + slots];
        let ok = unsafe {
            QueryInformationJobObject(
                job,
                JOB_BASIC_PROCESS_ID_LIST,
                buf.as_mut_ptr() as *mut c_void,
                (buf.len() * std::mem::size_of::<usize>()) as u32,
                std::ptr::null_mut(),
            )
        };
        let header = buf[0] as u64;
        let (assigned, listed) = ((header & 0xffff_ffff) as usize, (header >> 32) as usize);
        if ok != 0 && listed >= assigned {
            return Some(
                buf[1..1 + listed.min(slots)]
                    .iter()
                    .map(|&p| p as u32)
                    .collect(),
            );
        }
        if (ok == 0 && unsafe { GetLastError() } != ERROR_MORE_DATA) || slots >= MAX_MEMBERS {
            return None;
        }
        slots = (assigned.max(slots * 2) + 8).min(MAX_MEMBERS);
    }
}

/// The stop of one pane: its job, its shell, and what closes its console.
pub(crate) struct WinStop<F: FnOnce()> {
    job: std::sync::Arc<RawJob>,
    shell: Handle,
    close_console: Option<F>,
    daemon: u32,
    /// The pane's console host as read before this stop, where this process did not
    /// start it: after a crash, and for a pane taken over from another daemon.
    host: Option<u32>,
    /// The daemon is gone (the pane reaper's stop): its console host ended
    /// with it, so no member gets the close event the grace waits for.
    crashed: bool,
    /// The members opened by the last read, by pid, with their creation time.
    opened: HashMap<u32, (Process, u64)>,
}

impl<F: FnOnce()> WinStop<F> {
    /// `shell` is borrowed: the caller keeps it open for the whole stop.
    pub(crate) fn new(
        job: std::sync::Arc<RawJob>,
        shell: Handle,
        host: Option<u32>,
        close_console: F,
    ) -> Self {
        WinStop {
            job,
            shell,
            close_console: Some(close_console),
            daemon: unsafe { GetCurrentProcessId() },
            host,
            crashed: false,
            opened: HashMap::new(),
        }
    }
}

impl WinStop<fn()> {
    /// The stop of a pane whose daemon (`daemon`, now gone) crashed or was
    /// ended, run by the pane reaper: no console left to close, and `host`
    /// is the pane's console host as read at its spawn.
    #[allow(dead_code)] // used by wmux-native's pane reaper, which shares this file
    pub(crate) fn crashed(
        job: std::sync::Arc<RawJob>,
        shell: Handle,
        daemon: u32,
        host: Option<u32>,
    ) -> Self {
        WinStop {
            job,
            shell,
            close_console: Some(|| {}),
            daemon,
            host,
            crashed: true,
            opened: HashMap::new(),
        }
    }
}

impl<F: FnOnce()> WinStop<F> {
    fn console_of(
        &self,
        process: &Process,
        pid: u32,
        members: &HashSet<u32>,
        windows: &Option<Vec<WindowFact>>,
    ) -> Option<Console> {
        let host = process.console_host()?;
        if host == 0 {
            return Some(Console::Detached);
        }
        // The pane's pseudoconsole (is_pane_host). A process attached to
        // another pane's console is not in this pane's job.
        if is_pane_host(host, None, self.daemon, self.host) {
            return Some(Console::Pane);
        }
        let host_process = Process::open(host, PROCESS_QUERY_LIMITED_INFORMATION)?;
        if is_pane_host(host, Some(host_process.parent()?), self.daemon, self.host) {
            return Some(Console::Pane);
        }
        // A host outside the pane's job: the console was handed to a terminal.
        if !members.contains(&host) {
            return Some(Console::Own { shown: true });
        }
        // Not shown only when its classic console window is seen, and seen
        // hidden, with no visible window beside it (a program started
        // hidden). Anything else, a console with no window of its own
        // included, counts as shown: it may be one a terminal took over.
        // A console window may report its host or its client as its owner.
        let windows = windows.as_ref()?;
        let ours = |w: &&WindowFact| w.pid == host || w.pid == pid;
        let visible = windows.iter().filter(ours).any(|w| w.visible);
        let hidden_console = windows.iter().filter(ours).any(|w| w.console && !w.visible);
        Some(Console::Own {
            shown: visible || !hidden_console,
        })
    }
}

impl<F: FnOnce()> WinStop<F> {
    /// The members among `pids` (read from the pane's job), each opened and
    /// kept open in `opened` so its pid cannot change hands until the stop
    /// ends it.
    fn members_of(&mut self, pids: Vec<u32>) -> Vec<Member> {
        let set: HashSet<u32> = pids.iter().copied().collect();

        let windows = windows();
        if windows.is_none() {
            // Every member's window fact is then unknown, so every one is kept.
            static REPORTED: AtomicBool = AtomicBool::new(false);
            if !REPORTED.swap(true, Ordering::Relaxed) {
                eprintln!(
                    "[pane-stop] the window list could not be read (error {}); a stop keeps every member",
                    unsafe { GetLastError() }
                );
            }
        }
        let visible: Option<HashSet<u32>> = windows
            .as_ref()
            .map(|w| w.iter().filter(|w| w.visible).map(|w| w.pid).collect());
        self.opened.clear();
        let mut members = Vec::with_capacity(pids.len());
        for pid in pids {
            let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE;
            let Some(process) = Process::open(pid, access) else {
                // Cannot be read or terminated: every fact unknown, so kept.
                members.push(Member {
                    pid,
                    ..Member::default()
                });
                continue;
            };
            // The pid was read from the job before it was opened: it may
            // have changed hands since. A process outside the job is not a
            // member; one whose membership cannot be read is kept as unknown.
            match process.in_job(self.job.handle()) {
                Some(true) => {}
                Some(false) => continue,
                None => {
                    members.push(Member {
                        pid,
                        ..Member::default()
                    });
                    continue;
                }
            }
            let Some(created) = process.created() else {
                members.push(Member {
                    pid,
                    ..Member::default()
                });
                continue;
            };
            let member = Member {
                pid,
                parent_pid: process.parent().unwrap_or(0),
                created,
                subsystem: process.subsystem(),
                visible_window: visible.as_ref().map(|v| v.contains(&pid)),
                console: self.console_of(&process, pid, &set, &windows),
            };
            self.opened.insert(pid, (process, created));
            members.push(member);
        }
        members
    }
}

impl<F: FnOnce()> StopOps for WinStop<F> {
    fn clear_kill_on_close(&mut self) -> bool {
        clear_limit(self.job.handle())
    }

    fn pin_job(&mut self) {
        // Never dropped: this handle keeps the job open for the daemon's
        // life, so its limit never applies. No call that can fail.
        std::mem::forget(self.job.clone());
    }

    fn read_members(&mut self) -> Option<Vec<Member>> {
        let pids = job_pids(self.job.handle())?;
        Some(self.members_of(pids))
    }

    fn end_shell(&mut self) {
        unsafe { TerminateProcess(self.shell, 1) };
        if let Some(close) = self.close_console.take() {
            close();
        }
    }

    fn wait_exit(&mut self, members: &[(u32, u64)], grace: Duration) {
        if self.crashed {
            return;
        }
        let deadline = Instant::now() + grace;
        loop {
            let waiting = members.iter().any(|(pid, created)| {
                self.opened
                    .get(pid)
                    .is_some_and(|(p, c)| c == created && !p.exited())
            });
            if !waiting || Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(WAIT_STEP);
        }
    }

    fn terminate(&mut self, pid: u32, created: u64) -> bool {
        // Through the handle the last read opened: it pins the process, so
        // the pid cannot have changed hands since its creation time was read.
        match self.opened.get(&pid) {
            Some((process, c)) if *c == created => unsafe { TerminateProcess(process.0, 1) != 0 },
            _ => false,
        }
    }

    fn console_gone(&self) -> bool {
        self.crashed
    }
}

/// End every process in `job` but `spared`, as its last handle closing would.
/// One of them may start another meanwhile, so it looks again until none is left.
#[allow(dead_code)] // used by wmux-native's pane reaper, which shares this file
pub(crate) fn end_members(job: &RawJob, spared: &[u32]) {
    for _ in 0..100 {
        let Some(mut pids) = job_pids(job.0) else {
            return;
        };
        pids.retain(|pid| !spared.contains(pid));
        if pids.is_empty() {
            return;
        }
        for pid in pids {
            let access = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
            // The pid may name another process by now: ended only if it is in the job.
            if let Some(process) = Process::open(pid, access) {
                if process.in_job(job.0) == Some(true) {
                    unsafe { TerminateProcess(process.0, 1) };
                }
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Clear every limit flag on a job, KILL_ON_JOB_CLOSE included.
fn clear_limit(job: Handle) -> bool {
    set_limit(job, 0)
}

/// Whether the job's processes end with its last handle again, as at a pane's
/// spawn: a pane that changed daemons may come with its limit cleared.
#[allow(dead_code)] // the daemon's side only; wmux-native shares this file
pub(crate) fn arm_limit(job: Handle) -> bool {
    set_limit(job, KILL_ON_JOB_CLOSE)
}

fn set_limit(job: Handle, flags: u32) -> bool {
    let mut info: ExtendedLimitInformation = unsafe { std::mem::zeroed() };
    info.limit_flags = flags;
    unsafe {
        SetInformationJobObject(
            job,
            JOB_EXTENDED_LIMIT_INFORMATION,
            &info as *const _ as *const c_void,
            std::mem::size_of::<ExtendedLimitInformation>() as u32,
        ) != 0
    }
}

/// The "keep background processes when a pane closes" setting, pushed by the
/// daemon at start and on every change.
static KEEP: AtomicBool = AtomicBool::new(false);
/// Set once a clean daemon exit begins: from then on a stop ends only the
/// shell (#2398 keeps what panes started across a clean exit).
static EXITING: AtomicBool = AtomicBool::new(false);

pub(crate) fn set_keep(keep: bool) {
    KEEP.store(keep, Ordering::Release);
}

/// Whether a stop that starts now ends only the shell.
pub(crate) fn keep_now() -> bool {
    KEEP.load(Ordering::Acquire) || EXITING.load(Ordering::Acquire)
}

/// A live pane's job, as the registry sees it: something that can clear its
/// limit.
pub(crate) trait JobLimit: Send + Sync {
    fn clear(&self) -> bool;
}

fn registry() -> &'static Mutex<Vec<Weak<dyn JobLimit>>> {
    static JOBS: OnceLock<Mutex<Vec<Weak<dyn JobLimit>>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(Vec::new()))
}

pub(crate) fn register(job: Weak<dyn JobLimit>) {
    let mut jobs = registry().lock().unwrap_or_else(|p| p.into_inner());
    jobs.retain(|j| j.strong_count() > 0);
    jobs.push(job);
}

/// A clean daemon exit: clear every live pane job's limit now, before the
/// exit can cut anything short, and make every later stop end only the
/// shell. Returns (cleared, refused).
pub(crate) fn disarm_all() -> (u32, u32) {
    EXITING.store(true, Ordering::Release);
    clear_all()
}

/// Clear every live pane job's limit. Returns (cleared, refused).
fn clear_all() -> (u32, u32) {
    let jobs = registry().lock().unwrap_or_else(|p| p.into_inner());
    let (mut cleared, mut refused) = (0, 0);
    for job in jobs.iter().filter_map(Weak::upgrade) {
        if job.clear() {
            cleared += 1;
        } else {
            refused += 1;
        }
    }
    (cleared, refused)
}

/// A pane's job handle, duplicated from the child's and closed on drop.
pub(crate) struct RawJob(Handle);

// SAFETY: a job handle may be used and closed from any thread.
unsafe impl Send for RawJob {}
unsafe impl Sync for RawJob {}

impl RawJob {
    pub(crate) fn duplicate(job: Handle) -> Option<RawJob> {
        let mut copy: Handle = std::ptr::null_mut();
        let ok = unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                job,
                GetCurrentProcess(),
                &mut copy,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        };
        // Built only on success: a RawJob closes its handle on drop.
        if ok == 0 {
            None
        } else {
            Some(RawJob(copy))
        }
    }

    pub(crate) fn handle(&self) -> Handle {
        self.0
    }

    /// Whether `process` is a member, and so ends with this job; false when
    /// that cannot be read.
    #[allow(dead_code)] // the daemon's side only
    pub(crate) fn holds(&self, process: Handle) -> bool {
        let mut member = 0;
        unsafe { IsProcessInJob(process, self.0, &mut member) != 0 && member != 0 }
    }

    /// Own `job`, a job handle this process was given (the pane reaper's
    /// copy), closing it on drop.
    ///
    /// # Safety
    /// `job` must be an open job handle that nothing else closes.
    #[allow(dead_code)] // used by wmux-native's pane reaper, which shares this file
    pub(crate) unsafe fn adopt(job: Handle) -> RawJob {
        RawJob(job)
    }
}

impl Drop for RawJob {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

impl JobLimit for RawJob {
    fn clear(&self) -> bool {
        clear_limit(self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pane_stop_plan::{run_stop, SpareReason};
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command};

    const DETACHED_PROCESS: u32 = 0x0000_0008;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    }

    /// A job like a pane's: KILL_ON_JOB_CLOSE, and nothing else.
    fn pane_job() -> RawJob {
        let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        assert!(!job.is_null());
        let mut info: ExtendedLimitInformation = unsafe { std::mem::zeroed() };
        info.limit_flags = KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                job,
                JOB_EXTENDED_LIMIT_INFORMATION,
                &info as *const _ as *const c_void,
                std::mem::size_of::<ExtendedLimitInformation>() as u32,
            )
        };
        assert_ne!(ok, 0);
        RawJob(job)
    }

    fn spawn_in(job: &RawJob, command: &mut Command) -> Child {
        let child = command.spawn().expect("spawn");
        let ok = unsafe { AssignProcessToJobObject(job.handle(), child.as_raw_handle() as _) };
        assert_ne!(ok, 0, "assign");
        child
    }

    fn windowless(job: &RawJob) -> Child {
        spawn_in(
            job,
            Command::new("ping")
                .args(["-n", "60", "127.0.0.1"])
                .creation_flags(DETACHED_PROCESS),
        )
    }

    fn alive(child: &mut Child) -> bool {
        child.try_wait().expect("try_wait").is_none()
    }

    /// TerminateProcess returns before the process is gone: wait a little.
    fn ends_within(child: &mut Child, ms: u64) -> bool {
        let deadline = Instant::now() + Duration::from_millis(ms);
        while alive(child) {
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        true
    }

    #[test]
    fn a_close_stops_windowless_members_and_leaves_a_gui_program_running() {
        let job = std::sync::Arc::new(pane_job());
        let mut shell = windowless(&job);
        let mut server = windowless(&job);
        let mut gui = spawn_in(&job, &mut Command::new("notepad.exe"));
        let mut closed = false;
        let report = {
            let mut ops = WinStop::new(job.clone(), shell.as_raw_handle() as _, None, || {
                closed = true
            });
            run_stop(&mut ops, shell.id(), false)
        };
        assert!(closed, "the console is closed with the shell");
        assert!(report.limit_cleared && report.listed, "{report:?}");
        assert!(ends_within(&mut shell, 2_000));
        assert!(ends_within(&mut server, 2_000));
        assert!(report.stopped.contains(&server.id()), "{report:?}");
        assert!(
            report.spared.contains(&(gui.id(), SpareReason::Gui)),
            "{report:?}"
        );
        // The limit is cleared: the job's last handle closing ends nothing.
        drop(job);
        std::thread::sleep(Duration::from_millis(300));
        assert!(alive(&mut gui), "the GUI program outlives the job");
        let _ = gui.kill();
    }

    #[test]
    fn a_job_holds_its_members_only() {
        let (job, other) = (pane_job(), pane_job());
        let member = windowless(&job);
        assert!(job.holds(member.as_raw_handle() as _));
        assert!(!other.holds(member.as_raw_handle() as _));
        assert!(!job.holds(std::ptr::null_mut()));
    }

    /// A pid read from the job can change hands before it is opened: a
    /// process outside the job is never taken for a member, so never ended.
    #[test]
    fn a_pid_that_is_no_longer_in_the_job_is_left_out() {
        let job = std::sync::Arc::new(pane_job());
        let mut shell = windowless(&job);
        let mut member = windowless(&job);
        let mut outside = Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .creation_flags(DETACHED_PROCESS)
            .spawn()
            .expect("spawn");
        let pids = {
            let mut ops = WinStop::new(job.clone(), shell.as_raw_handle() as _, None, || {});
            let members = ops.members_of(vec![member.id(), outside.id()]);
            assert!(!ops.opened.contains_key(&outside.id()));
            assert!(ops.opened.contains_key(&member.id()));
            members.iter().map(|m| m.pid).collect::<Vec<_>>()
        };
        assert_eq!(pids, vec![member.id()]);
        for child in [&mut shell, &mut member, &mut outside] {
            let _ = child.kill();
        }
    }

    #[test]
    fn keep_ends_only_the_shell() {
        let job = std::sync::Arc::new(pane_job());
        let mut shell = windowless(&job);
        let mut server = windowless(&job);
        let report = {
            let mut ops = WinStop::new(job.clone(), shell.as_raw_handle() as _, None, || {});
            run_stop(&mut ops, shell.id(), true)
        };
        assert!(report.limit_cleared);
        let _ = shell.wait();
        drop(job);
        std::thread::sleep(Duration::from_millis(300));
        assert!(alive(&mut server), "kept: {report:?}");
        let _ = server.kill();
    }

    #[test]
    fn a_disarm_clears_every_live_job() {
        let job = std::sync::Arc::new(pane_job());
        let limit: std::sync::Arc<dyn JobLimit> = job.clone();
        register(std::sync::Arc::downgrade(&limit));
        let mut server = windowless(&job);
        // clear_all, not disarm_all: the exit flag is process-wide, and the
        // other tests run alongside.
        let (cleared, refused) = clear_all();
        // Other tests' jobs may be registered too; ours is among the cleared.
        assert!(cleared >= 1 && refused == 0);
        drop(limit);
        drop(job);
        std::thread::sleep(Duration::from_millis(300));
        assert!(alive(&mut server));
        let _ = server.kill();
    }
}
