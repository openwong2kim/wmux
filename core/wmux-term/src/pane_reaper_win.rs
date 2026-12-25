//! The daemon's side of `wmux-native pane-reaper` (#3776): starts the reaper
//! outside the daemon's jobs and hands it a copy of each pane's job and shell
//! handles, with the pane's console host and the keep setting, released when
//! the pane's stop begins. If the daemon crashes or is ended, the reaper stops
//! each held pane as a close does.
//!
//! The reaper is spawned with CREATE_BREAKAWAY_FROM_JOB, so the daemon's own
//! jobs closing does not end it, and inherits exactly one handle (the read
//! end of an anonymous pipe, by PROC_THREAD_ATTRIBUTE_HANDLE_LIST): no other
//! process can send it a message or a handle. Handles reach it by
//! DuplicateHandle with the least access it needs; the pipe carries their
//! values. If it dies while the daemon lives, it is started again with
//! backoff and handed every live pane, up to a cap.

use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::File;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use crate::pane_reaper_protocol::PROTOCOL;
use crate::pane_stop_win::RawJob;

type Handle = *mut c_void;

const INFINITE: u32 = 0xFFFF_FFFF;
const HANDLE_FLAG_INHERIT: u32 = 1;
const STARTF_USESTDHANDLES: u32 = 0x100;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
const ERROR_ACCESS_DENIED: u32 = 5;
/// What the reaper reads a pane job with and clears its limit with.
const JOB_ACCESS: u32 = 0x0004 | 0x0002; // JOB_OBJECT_QUERY | JOB_OBJECT_SET_ATTRIBUTES
/// What it waits on, ends and identifies a pane's shell with.
const SHELL_ACCESS: u32 = 0x0010_0000 | 0x0001 | 0x1000; // SYNCHRONIZE | TERMINATE | QUERY_LIMITED_INFORMATION
/// What the reaper waits on the "taken" event with, and the next daemon signals it with.
const EVENT_ACCESS: u32 = 0x0010_0000 | 0x0002; // SYNCHRONIZE | EVENT_MODIFY_STATE
const DUPLICATE_CLOSE_SOURCE: u32 = 1;
const DUPLICATE_SAME_ACCESS: u32 = 2;
/// Starts in a row that each ended within STABLE: past this, no more.
const RESTART_CAP: u32 = 5;
/// Room for far more messages than a burst of panes sends. The write end
/// never waits (PIPE_NOWAIT): a message that does not fit means the reaper is
/// not reading, and it is ended and started again (send()).
const PIPE_BUFFER: u32 = 64 * 1024;
/// SetNamedPipeHandleState mode: a write returns at once with what fit.
const PIPE_NOWAIT: u32 = 1;
/// A reaper that ran this long resets the restart count.
const STABLE: Duration = Duration::from_secs(60);

#[repr(C)]
struct StartupInfoW {
    cb: u32,
    reserved: *mut u16,
    desktop: *mut u16,
    title: *mut u16,
    x: u32,
    y: u32,
    x_size: u32,
    y_size: u32,
    x_count_chars: u32,
    y_count_chars: u32,
    fill_attribute: u32,
    flags: u32,
    show_window: u16,
    reserved2_len: u16,
    reserved2: *mut u8,
    std_input: Handle,
    std_output: Handle,
    std_error: Handle,
}

#[repr(C)]
struct StartupInfoExW {
    startup_info: StartupInfoW,
    attribute_list: *mut c_void,
}

#[repr(C)]
struct ProcessInformation {
    process: Handle,
    thread: Handle,
    pid: u32,
    tid: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreatePipe(read: *mut Handle, write: *mut Handle, attributes: *mut c_void, size: u32)
        -> i32;
    fn CreateEventW(
        attributes: *mut c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const u16,
    ) -> Handle;
    fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
    fn InitializeProcThreadAttributeList(
        list: *mut c_void,
        count: u32,
        flags: u32,
        size: *mut usize,
    ) -> i32;
    fn UpdateProcThreadAttribute(
        list: *mut c_void,
        flags: u32,
        attribute: usize,
        value: *const c_void,
        size: usize,
        previous: *mut c_void,
        return_size: *mut usize,
    ) -> i32;
    fn DeleteProcThreadAttributeList(list: *mut c_void);
    fn CreateProcessW(
        application: *const u16,
        command_line: *mut u16,
        process_attributes: *mut c_void,
        thread_attributes: *mut c_void,
        inherit_handles: i32,
        flags: u32,
        environment: *mut c_void,
        current_directory: *const u16,
        startup_info: *mut StartupInfoW,
        process_information: *mut ProcessInformation,
    ) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn TerminateProcess(process: Handle, code: u32) -> i32;
    fn SetNamedPipeHandleState(
        pipe: Handle,
        mode: *const u32,
        max_collection: *const u32,
        timeout: *const u32,
    ) -> i32;
    fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
    fn GetCurrentProcess() -> Handle;
    fn GetLastError() -> u32;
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

/// Where the panes wait for the next daemon.
pub(crate) struct Holding {
    pub(crate) pid: u32,
    /// The reaper's creation time, so its pid can be told from a later one's.
    pub(crate) created: u64,
    /// The event's value in the reaper: signalled once the panes were taken.
    pub(crate) event: usize,
}

/// A started reaper: its process and the write end of its input.
struct Running {
    process: OwnedHandle,
    pid: u32,
    input: File,
    started: Instant,
    broke_away: bool,
    /// A send did not fit and this reaper was ended: later sends skip it
    /// until its watcher starts another.
    stuck: bool,
}

/// A pane handed over: its job (not kept open by this entry) and a copy of
/// its shell's handle, so the shell's pid cannot change hands meanwhile.
struct Held {
    job: Weak<RawJob>,
    shell: OwnedHandle,
    /// The pane's console host pid read at its spawn; 0 when unknown.
    host: u32,
    /// Copies of its pseudoconsole's control pipe and host process and of its
    /// output and input pipes, for `stand_by`. None on the in-box ConPTY.
    console: Option<[OwnedHandle; 4]>,
}

/// `stand_by`'s arguments, sent to every reaper.
struct StandBy {
    ms: u32,
    file: String,
    /// The daemon's own job, when the daemon is in it.
    job: Option<RawJob>,
}

#[derive(Default)]
struct Reaper {
    exe: Option<PathBuf>,
    running: Option<Running>,
    /// Bumped on every start, so a watcher of a replaced reaper does nothing.
    generation: u64,
    panes: HashMap<u64, Held>,
    /// The "keep background processes" setting, sent to every reaper.
    keep: bool,
    stand_by: Option<StandBy>,
    disarmed: bool,
    failures: u32,
}

fn reaper() -> &'static Mutex<Reaper> {
    static REAPER: std::sync::OnceLock<Mutex<Reaper>> = std::sync::OnceLock::new();
    REAPER.get_or_init(|| Mutex::new(Reaper::default()))
}

pub(crate) struct Started {
    pub(crate) pid: u32,
    /// False when the daemon sits in a job that refuses breakaway: the
    /// reaper then ends with it, as the panes do today.
    pub(crate) broke_away: bool,
}

/// Start the reaper at `exe`, once per daemon. A second call returns the
/// running one.
pub(crate) fn start(exe: &Path) -> Result<Started, String> {
    let mut state = reaper().lock().map_err(|_| "pane reaper state poisoned")?;
    if state.disarmed {
        return Err("the daemon is exiting".into());
    }
    if let Some(running) = &state.running {
        return Ok(Started {
            pid: running.pid,
            broke_away: running.broke_away,
        });
    }
    state.exe = Some(exe.to_path_buf());
    launch(&mut state)?;
    let running = state.running.as_ref().ok_or("no pane reaper")?;
    Ok(Started {
        pid: running.pid,
        broke_away: running.broke_away,
    })
}

/// The running reaper's pid, without starting one: None when none runs or
/// the running one was found stuck.
pub(crate) fn running_pid() -> Option<u32> {
    let state = reaper().lock().ok()?;
    state.running.as_ref().filter(|r| !r.stuck).map(|r| r.pid)
}

/// After a pane spawns: hand its job and shell to the reaper, and keep them
/// to hand again to a restarted one. `console` is its pseudoconsole's control
/// pipe, host process, output and input, where another process can go on with it.
pub(crate) fn hand_over(id: u64, job: &Arc<RawJob>, shell: Handle, console: Option<[Handle; 4]>) {
    // Read now: after a crash the host is gone, and so is what it named.
    let host = crate::pane_stop_win::console_host_of(shell).unwrap_or(0);
    let Some(shell) = duplicate(
        shell,
        unsafe { GetCurrentProcess() },
        0,
        DUPLICATE_SAME_ACCESS,
    ) else {
        return;
    };
    let shell = unsafe { OwnedHandle::from_raw_handle(shell) };
    let console = console.and_then(|handles| {
        let me = unsafe { GetCurrentProcess() };
        let copies = handles.map(|h| duplicate(h, me, 0, DUPLICATE_SAME_ACCESS));
        let copies = copies.map(|h| h.map(|h| unsafe { OwnedHandle::from_raw_handle(h) }));
        let [Some(control), Some(host), Some(output), Some(input)] = copies else {
            return None;
        };
        Some([control, host, output, input])
    });
    let Ok(mut state) = reaper().lock() else {
        return;
    };
    let state = &mut *state;
    let held = Held {
        job: Arc::downgrade(job),
        shell,
        host,
        console,
    };
    if let Some(running) = &mut state.running {
        send_pane(running, id, job, &held);
        if let Some(by) = &state.stand_by {
            send_whole(running, by, id, job, &held);
        }
    }
    state.panes.insert(id, held);
}

/// At a pane's stop: the reaper lets go of the pane, so a later crash never
/// stops what this stop kept.
pub(crate) fn release(id: u64) {
    let Ok(mut state) = reaper().lock() else {
        return;
    };
    if state.panes.remove(&id).is_some() {
        if let Some(running) = &mut state.running {
            send(running, &format!("release {id}"));
        }
    }
}

/// The "keep background processes" setting: a crash stop with it on ends each
/// pane's shell and what is attached to its console, as a close does.
pub(crate) fn set_keep(keep: bool) {
    let Ok(mut state) = reaper().lock() else {
        return;
    };
    state.keep = keep;
    if let Some(running) = &mut state.running {
        send(running, &format!("keep {}", u8::from(keep)));
    }
}

/// From now on a crash of this daemon leaves its panes to the next one: the
/// reaper holds all of each pane, writes `file` once this process ended
/// without a word, and keeps the panes for `ms`. `job` is the daemon's own
/// job, whose other members end as they do without this.
pub(crate) fn stand_by(ms: u32, file: String, job: Option<usize>) -> Result<(), String> {
    if file.contains(['\r', '\n']) {
        return Err("a path on more than one line".into());
    }
    let job = match job {
        Some(value) => Some(RawJob::duplicate(value as Handle).ok_or("not a job")?),
        None => None,
    };
    let mut state = reaper().lock().map_err(|_| "pane reaper state poisoned")?;
    if state.stand_by.is_some() {
        return Ok(());
    }
    state.stand_by = Some(StandBy { ms, file, job });
    send_stand_by(&mut state);
    Ok(())
}

/// Tell the running reaper to stand by, and hand it all of every live pane.
fn send_stand_by(state: &mut Reaper) {
    let (Some(running), Some(by)) = (&mut state.running, &state.stand_by) else {
        return;
    };
    if !running.broke_away {
        return;
    }
    let target = running.process.as_raw_handle();
    let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
    if event.is_null() {
        return;
    }
    let event = unsafe { OwnedHandle::from_raw_handle(event) };
    let Some(event) = duplicate(event.as_raw_handle(), target, EVENT_ACCESS, 0) else {
        return;
    };
    let job = by
        .job
        .as_ref()
        .and_then(|job| duplicate(job.handle(), target, 0, DUPLICATE_SAME_ACCESS));
    if by.job.is_some() && job.is_none() {
        // It could not spare the consoles in that job.
        crate::pane_handover_win::close_in(target, &[event as usize]);
        return;
    }
    let job = job.map_or(0, |job| job as usize);
    send(
        running,
        &format!("standby {} {job} {} {}", event as usize, by.ms, by.file),
    );
    for (id, held) in &state.panes {
        if let Some(job) = held.job.upgrade() {
            send_whole(running, by, *id, &job, held);
        }
    }
}

/// All of a pane, for `stand_by`. A pane it cannot be given ends with a crash
/// as before, and the next daemon restores it. So does one whose shell Windows
/// did not let out of the daemon's job, since that job's members end first.
fn send_whole(running: &mut Running, by: &StandBy, id: u64, job: &RawJob, held: &Held) {
    let Some([control, host, output, input]) = &held.console else {
        return;
    };
    if !running.broke_away || running.stuck {
        return;
    }
    let shell = held.shell.as_raw_handle();
    if by.job.as_ref().is_some_and(|own| own.holds(shell)) {
        return;
    }
    let ours = [
        control.as_raw_handle(),
        host.as_raw_handle(),
        output.as_raw_handle(),
        input.as_raw_handle(),
        shell,
        job.handle(),
    ];
    let target = running.process.as_raw_handle();
    if let Ok(values) = crate::pane_handover_win::copy_all(ours, target) {
        let values = values.map(|v| v.to_string()).join(" ");
        send(running, &format!("whole {id} {values}"));
    }
}

/// This daemon is about to end and its panes, copied into the reaper already
/// (`NativeTransport::hand_over`), go to the next one: the reaper keeps them
/// for `ms` after this process ended, then stops them.
pub(crate) fn hold(ms: u32) -> Result<Holding, String> {
    let mut state = reaper().lock().map_err(|_| "pane reaper state poisoned")?;
    let running = state.running.as_mut().filter(|r| !r.stuck && r.broke_away);
    let running = running.ok_or("no pane reaper that outlives this process")?;
    let target = running.process.as_raw_handle();
    let created = crate::pane_handover_win::created(target).ok_or("the pane reaper has ended")?;
    let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
    if event.is_null() {
        return Err(format!("CreateEventW error {}", unsafe { GetLastError() }));
    }
    let event = unsafe { OwnedHandle::from_raw_handle(event) };
    let event = duplicate(event.as_raw_handle(), target, EVENT_ACCESS, 0)
        .ok_or("the pane reaper takes no handle")? as usize;
    if !send(running, &format!("hold {event} {ms}")) {
        return Err("the pane reaper is not reading".into());
    }
    let pid = running.pid;
    Ok(Holding {
        pid,
        created,
        event,
    })
}

/// `hold`, called off: this daemon goes on.
pub(crate) fn unhold() {
    if let Ok(mut state) = reaper().lock() {
        if let Some(running) = &mut state.running {
            send(running, "unhold");
        }
    }
}

/// A clean daemon exit, after every pane job's limit was cleared: the reaper
/// clears what it holds once more and exits, and is not started again.
pub(crate) fn disarm() {
    let Ok(mut state) = reaper().lock() else {
        return;
    };
    state.disarmed = true;
    if let Some(mut running) = state.running.take() {
        send(&mut running, "disarm");
    }
}

/// Start a reaper, watched, and hand it every live pane.
fn launch(state: &mut Reaper) -> Result<(), String> {
    let exe = state.exe.clone().ok_or("no pane reaper")?;
    // Until it is stored, an error drops `running`: its input closes and it exits.
    let running = spawn(&exe)?;
    let generation = state.generation + 1;
    let watched = running.process.try_clone().map_err(|e| e.to_string())?;
    std::thread::Builder::new()
        .name("pane-reaper-watch".into())
        .spawn(move || watch(watched, generation))
        .map_err(|e| e.to_string())?;
    state.generation = generation;
    state.running = Some(running);
    state.panes.retain(|_, held| held.job.strong_count() > 0);
    let keep = state.keep;
    if let Some(running) = &mut state.running {
        send(running, &format!("keep {}", u8::from(keep)));
        for (id, held) in &state.panes {
            if let Some(job) = held.job.upgrade() {
                send_pane(running, *id, &job, held);
            }
        }
    }
    send_stand_by(state);
    Ok(())
}

/// Wait for a reaper to end; start another while the daemon lives, with
/// backoff, until RESTART_CAP starts in a row have failed or ended early.
fn watch(process: OwnedHandle, generation: u64) {
    unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) };
    {
        let Ok(mut state) = reaper().lock() else {
            return;
        };
        if state.generation != generation || state.disarmed {
            return;
        }
        let ended = state.running.take();
        let lived = ended
            .as_ref()
            .map_or(Duration::ZERO, |r| r.started.elapsed());
        eprintln!("{}", ended_line(ended.as_ref().map_or(0, |r| r.pid), lived));
        if lived >= STABLE {
            state.failures = 0;
        }
    }
    loop {
        let delay = {
            let Ok(mut state) = reaper().lock() else {
                return;
            };
            if state.generation != generation || state.disarmed || state.running.is_some() {
                return;
            }
            state.failures += 1;
            if state.failures > RESTART_CAP {
                eprintln!(
                    "[terminal-core] the pane reaper keeps ending; panes end with a crashed daemon"
                );
                return;
            }
            Duration::from_secs(1 << (state.failures - 1))
        };
        std::thread::sleep(delay);
        let Ok(mut state) = reaper().lock() else {
            return;
        };
        if state.generation != generation || state.disarmed || state.running.is_some() {
            return;
        }
        match launch(&mut state) {
            Ok(()) => {
                let pid = state.running.as_ref().map_or(0, |r| r.pid);
                eprintln!("{}", restarted_line(pid, state.failures));
                return;
            }
            Err(e) => eprintln!("[terminal-core] the pane reaper could not start again: {e}"),
        }
    }
}

/// The daemon's stderr line when a reaper ends while the daemon lives.
fn ended_line(pid: u32, lived: Duration) -> String {
    format!(
        "[terminal-core] the pane reaper {pid} ended after {} s",
        lived.as_secs()
    )
}

/// The daemon's stderr line for a reaper started again (`start` of RESTART_CAP
/// in a row), so a restart can be found in the log as the first start can.
fn restarted_line(pid: u32, start: u32) -> String {
    format!("[terminal-core] pane reaper {pid} started again (restart {start}/{RESTART_CAP})")
}

fn send_pane(running: &mut Running, id: u64, job: &RawJob, held: &Held) {
    let target = running.process.as_raw_handle();
    let Some(job) = duplicate(job.handle(), target, JOB_ACCESS, 0) else {
        return;
    };
    let Some(shell) = duplicate(held.shell.as_raw_handle(), target, SHELL_ACCESS, 0) else {
        // Never named to the reaper: close its copy of the job from here.
        unsafe {
            DuplicateHandle(
                target,
                job,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
                0,
                DUPLICATE_CLOSE_SOURCE,
            )
        };
        return;
    };
    // A failed write ends the reaper; its watcher starts another, which is
    // handed this pane again.
    send(
        running,
        &format!(
            "pane {id} {} {} {}",
            job as usize, shell as usize, held.host
        ),
    );
}

/// Write one message line, never waiting: the pipe is PIPE_NOWAIT and a
/// write takes only what fits. A line that does not fit whole means the
/// reaper is not reading (suspended, or hung), and a reaper that does not
/// read holds no pane: it is ended, and its watcher starts another and hands
/// it every live pane. Whether the line was written.
fn send(running: &mut Running, line: &str) -> bool {
    if running.stuck {
        return false;
    }
    let line = format!("{line}\n");
    if matches!(running.input.write(line.as_bytes()), Ok(n) if n == line.len()) {
        return true;
    }
    eprintln!(
        "[terminal-core] the pane reaper {} is not reading its input; it is ended and started again",
        running.pid
    );
    unsafe { TerminateProcess(running.process.as_raw_handle(), 1) };
    running.stuck = true;
    false
}

/// `handle` of this process duplicated into `target`; its value there.
fn duplicate(handle: Handle, target: Handle, access: u32, options: u32) -> Option<Handle> {
    let mut copy: Handle = std::ptr::null_mut();
    let ok = unsafe {
        DuplicateHandle(
            GetCurrentProcess(),
            handle,
            target,
            &mut copy,
            access,
            0,
            options,
        )
    };
    (ok != 0).then_some(copy)
}

/// CreateProcessW for `"<exe>" pane-reaper <protocol> <daemon pid>`, inheriting only the
/// read end of a new pipe, outside the daemon's jobs where they allow it.
fn spawn(exe: &Path) -> Result<Running, String> {
    let mut read: Handle = std::ptr::null_mut();
    let mut write: Handle = std::ptr::null_mut();
    if unsafe { CreatePipe(&mut read, &mut write, std::ptr::null_mut(), PIPE_BUFFER) } == 0 {
        return Err(format!("CreatePipe error {}", unsafe { GetLastError() }));
    }
    let write = unsafe { File::from_raw_handle(write) };
    let read = unsafe { OwnedHandle::from_raw_handle(read) };
    if unsafe {
        SetNamedPipeHandleState(
            write.as_raw_handle(),
            &PIPE_NOWAIT,
            std::ptr::null(),
            std::ptr::null(),
        )
    } == 0
    {
        return Err(format!("SetNamedPipeHandleState error {}", unsafe {
            GetLastError()
        }));
    }
    let mut size = 0usize;
    unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size) };
    let mut list = vec![0u8; size];
    let list_ptr = list.as_mut_ptr().cast::<c_void>();
    if unsafe { InitializeProcThreadAttributeList(list_ptr, 1, 0, &mut size) } == 0 {
        return Err(format!(
            "InitializeProcThreadAttributeList error {}",
            unsafe { GetLastError() }
        ));
    }
    let inherited = [read.as_raw_handle()];
    let result = (|| {
        let ok = unsafe {
            UpdateProcThreadAttribute(
                list_ptr,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherited.as_ptr().cast(),
                std::mem::size_of_val(&inherited),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(format!("UpdateProcThreadAttribute error {}", unsafe {
                GetLastError()
            }));
        }
        // Inheritable only around the create; the handle list keeps the
        // reaper from inheriting anything else. A spawn on another thread in
        // that window may inherit it too: harmless, since this side drops its
        // write end as soon as the reaper ends.
        unsafe {
            SetHandleInformation(
                read.as_raw_handle(),
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            )
        };
        let created = create(exe, read.as_raw_handle(), list_ptr, true).or_else(|error| {
            if error == ERROR_ACCESS_DENIED {
                eprintln!("[terminal-core] the daemon's job refuses breakaway; the pane reaper ends with the daemon");
                create(exe, read.as_raw_handle(), list_ptr, false).map(|p| (p.0, false))
            } else {
                Err(error)
            }
        });
        unsafe { SetHandleInformation(read.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) };
        created.map_err(|e| format!("CreateProcessW error {e}"))
    })();
    unsafe { DeleteProcThreadAttributeList(list_ptr) };
    let (info, broke_away) = result?;
    unsafe { CloseHandle(info.thread) };
    Ok(Running {
        process: unsafe { OwnedHandle::from_raw_handle(info.process) },
        pid: info.pid,
        input: write,
        started: Instant::now(),
        broke_away,
        stuck: false,
    })
}

fn create(
    exe: &Path,
    input: Handle,
    list: *mut c_void,
    breakaway: bool,
) -> Result<(ProcessInformation, bool), u32> {
    let application: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
    let mut command_line: Vec<u16> = format!(
        "\"{}\" pane-reaper {PROTOCOL} {}",
        exe.display(),
        std::process::id()
    )
    .encode_utf16()
    .chain([0])
    .collect();
    let mut startup: StartupInfoExW = unsafe { std::mem::zeroed() };
    startup.startup_info.cb = std::mem::size_of::<StartupInfoExW>() as u32;
    startup.startup_info.flags = STARTF_USESTDHANDLES;
    startup.startup_info.std_input = input;
    startup.attribute_list = list;
    let mut info: ProcessInformation = unsafe { std::mem::zeroed() };
    let flags = EXTENDED_STARTUPINFO_PRESENT
        | CREATE_NO_WINDOW
        | if breakaway {
            CREATE_BREAKAWAY_FROM_JOB
        } else {
            0
        };
    let ok = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            1,
            flags,
            std::ptr::null_mut(),
            std::ptr::null(),
            &mut startup.startup_info,
            &mut info,
        )
    };
    if ok == 0 {
        Err(unsafe { GetLastError() })
    } else {
        Ok((info, breakaway))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restart_and_the_end_before_it_are_logged() {
        assert_eq!(
            ended_line(4120, Duration::from_millis(41_900)),
            "[terminal-core] the pane reaper 4120 ended after 41 s"
        );
        assert_eq!(
            restarted_line(5004, 2),
            "[terminal-core] pane reaper 5004 started again (restart 2/5)"
        );
    }
}
