//! `wmux-native pane-reaper` on a real kill-on-close job (#3776): this test
//! plays the daemon, handing the reaper a job that holds running programs,
//! and a stand-in process plays the daemon the reaper watches.
#![cfg(windows)]

use std::ffi::c_void;
use std::io::Write;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

#[path = "../../wmux-term/src/pane_reaper_protocol.rs"]
mod pane_reaper_protocol;

type Handle = *mut c_void;

const KILL_ON_JOB_CLOSE: u32 = 0x2000;
const JOB_EXTENDED_LIMIT_INFORMATION: u32 = 9;
const EXTENDED_LIMIT_INFORMATION_SIZE: usize = 144;
const LIMIT_FLAGS_OFFSET: usize = 16;
/// What the daemon duplicates a pane's job and shell with (pane_reaper_win.rs in wmux-term).
const JOB_ACCESS: u32 = 0x0004 | 0x0002;
const SHELL_ACCESS: u32 = 0x0010_0000 | 0x0001 | 0x1000;
const ALL_ACCESS: u32 = 0x001F_FFFF;
/// SYNCHRONIZE | EVENT_MODIFY_STATE.
const EVENT_ACCESS: u32 = 0x0010_0000 | 0x0002;

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: u32, info: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
    fn CreateEventW(attributes: *mut c_void, manual: i32, initial: i32, name: *const u16) -> Handle;
    fn SetEvent(event: Handle) -> i32;
    fn GetCurrentProcess() -> Handle;
    fn GetProcessHandleCount(process: Handle, count: *mut u32) -> i32;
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

/// DETACHED_PROCESS: a program with no console, which a stop ends.
const DETACHED_PROCESS: u32 = 0x8;

fn alive(child: &mut Child) -> bool {
    child.try_wait().unwrap().is_none()
}

fn ends_within(child: &mut Child, ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(ms);
    while Instant::now() < deadline {
        if !alive(child) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// Past the start of what a test just spawned: a stop that reads a process
/// still starting cannot tell what it is, and keeps it.
fn settle() {
    std::thread::sleep(Duration::from_millis(1_000));
}

fn ping() -> Command {
    let mut command = Command::new("ping");
    command.args(["-n", "120", "127.0.0.1"]).stdout(Stdio::null());
    command
}

/// The process the reaper watches as its daemon; ending it is the crash.
struct Daemon(Child);

impl Daemon {
    fn start() -> Daemon {
        Daemon(ping().spawn().unwrap())
    }

    fn crash(&mut self) {
        self.0.kill().unwrap();
        self.0.wait().unwrap();
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

/// A kill-on-close job holding a pane's shell, and what else a test puts in it.
struct Held {
    job: Handle,
    shell: Child,
    others: Vec<Child>,
}

impl Held {
    fn new() -> Held {
        let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        assert!(!job.is_null());
        // u64 words: the struct's own 8-byte alignment. LimitFlags is the low half of word 2.
        let mut info = [0u64; EXTENDED_LIMIT_INFORMATION_SIZE / 8];
        info[LIMIT_FLAGS_OFFSET / 8] = KILL_ON_JOB_CLOSE as u64;
        assert_ne!(
            unsafe {
                SetInformationJobObject(
                    job,
                    JOB_EXTENDED_LIMIT_INFORMATION,
                    info.as_ptr().cast(),
                    std::mem::size_of_val(&info) as u32,
                )
            },
            0
        );
        let shell = ping().spawn().unwrap();
        assert_ne!(unsafe { AssignProcessToJobObject(job, shell.as_raw_handle()) }, 0);
        Held {
            job,
            shell,
            others: Vec::new(),
        }
    }

    /// Start `command` in the job; its index in `others`.
    fn add(&mut self, mut command: Command) -> usize {
        let child = command.spawn().unwrap();
        assert_ne!(unsafe { AssignProcessToJobObject(self.job, child.as_raw_handle()) }, 0);
        self.others.push(child);
        self.others.len() - 1
    }

    /// Close this side's job handle: the job's limit applies once no other handle holds it.
    fn close_job(&mut self) {
        if !self.job.is_null() {
            unsafe { CloseHandle(self.job) };
            self.job = std::ptr::null_mut();
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let _ = self.shell.kill();
        for child in &mut self.others {
            let _ = child.kill();
        }
        self.close_job();
    }
}

struct Reaper {
    child: Child,
    input: Option<ChildStdin>,
}

impl Reaper {
    fn start(daemon: &Daemon) -> Reaper {
        let mut child = Command::new(env!("CARGO_BIN_EXE_wmux-native"))
            .args([
                "pane-reaper",
                pane_reaper_protocol::PROTOCOL,
                &daemon.0.id().to_string(),
            ])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        Reaper { child, input }
    }

    /// A handle of this process duplicated into the reaper with `access`; its value there.
    fn give(&self, handle: Handle, access: u32) -> usize {
        let mut copy: Handle = std::ptr::null_mut();
        let ok = unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                handle,
                self.child.as_raw_handle(),
                &mut copy,
                access,
                0,
                0,
            )
        };
        assert_ne!(ok, 0);
        copy as usize
    }

    fn hand(&self, id: u64, held: &Held) {
        let job = self.give(held.job, JOB_ACCESS);
        let shell = self.give(held.shell.as_raw_handle(), SHELL_ACCESS);
        self.send(&format!("pane {id} {job} {shell} 0"));
    }

    fn send(&self, line: &str) {
        writeln!(self.input.as_ref().unwrap(), "{line}").unwrap();
    }

    fn handles(&self) -> u32 {
        let mut count = 0;
        assert_ne!(
            unsafe { GetProcessHandleCount(self.child.as_raw_handle(), &mut count) },
            0
        );
        count
    }

    fn exits_within(&mut self, ms: u64) -> bool {
        ends_within(&mut self.child, ms)
    }

    /// Ended, and with exit code 0.
    fn exited_cleanly(&mut self) -> bool {
        self.child.try_wait().unwrap().is_some_and(|status| status.success())
    }
}

impl Drop for Reaper {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[test]
fn a_held_job_outlives_the_daemon_handle_until_released() {
    let daemon = Daemon::start();
    let reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    reaper.hand(1, &held);
    held.close_job();
    assert!(
        !ends_within(&mut held.shell, 500),
        "the reaper's copy keeps the job open"
    );
    reaper.send("release 1");
    assert!(
        ends_within(&mut held.shell, 5_000),
        "the release closes the last handle"
    );
}

#[test]
fn end_of_input_while_the_daemon_runs_stops_nothing() {
    let daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    reaper.hand(1, &held);
    reaper.input = None;
    assert!(reaper.exits_within(10_000));
    assert!(alive(&mut held.shell));
    held.close_job();
    assert!(
        ends_within(&mut held.shell, 5_000),
        "the job's limit was left as it was"
    );
}

#[test]
fn disarm_clears_each_held_limit_and_exits() {
    let daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    reaper.hand(1, &held);
    reaper.send("disarm");
    assert!(reaper.exits_within(5_000));
    held.close_job();
    assert!(!ends_within(&mut held.shell, 1_000), "no limit left to end it");
}

#[test]
fn a_crash_keeps_a_windowed_program_and_stops_the_rest() {
    let mut daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    let gui = held.add(Command::new("notepad.exe"));
    let mut detached = ping();
    detached.creation_flags(DETACHED_PROCESS);
    let windowless = held.add(detached);
    reaper.hand(1, &held);
    settle();
    daemon.crash();
    reaper.input = None;
    assert!(reaper.exits_within(10_000));
    assert!(reaper.exited_cleanly(), "the reaper ran its stop to the end");
    assert!(ends_within(&mut held.shell, 5_000), "the shell is ended");
    assert!(
        ends_within(&mut held.others[windowless], 5_000),
        "the windowless program is stopped"
    );
    held.close_job();
    assert!(
        !ends_within(&mut held.others[gui], 1_000),
        "the windowed program is kept, its job's limit cleared"
    );
}

#[test]
fn a_crash_with_keep_on_ends_only_the_shell() {
    let mut daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    let mut detached = ping();
    detached.creation_flags(DETACHED_PROCESS);
    let windowless = held.add(detached);
    reaper.send("keep 1");
    reaper.hand(1, &held);
    settle();
    daemon.crash();
    reaper.input = None;
    assert!(reaper.exits_within(10_000));
    assert!(ends_within(&mut held.shell, 5_000));
    held.close_job();
    assert!(
        !ends_within(&mut held.others[windowless], 1_000),
        "kept with the setting on"
    );
}

/// The event a daemon that takes the panes signals.
fn taken_event() -> Handle {
    let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
    assert!(!event.is_null());
    event
}

#[test]
fn held_panes_go_on_once_the_next_daemon_took_them() {
    let mut daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    reaper.hand(1, &held);
    let taken = taken_event();
    reaper.send(&format!("hold {} 60000", reaper.give(taken, EVENT_ACCESS)));
    daemon.crash();
    reaper.input = None;
    assert!(!reaper.exits_within(1_000), "it waits for the next daemon");
    assert!(alive(&mut held.shell));
    assert_ne!(unsafe { SetEvent(taken) }, 0);
    assert!(reaper.exits_within(5_000));
    assert!(reaper.exited_cleanly());
    assert!(!ends_within(&mut held.shell, 500), "it stopped nothing");
}

#[test]
fn held_panes_nobody_takes_are_stopped() {
    let mut daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    reaper.hand(1, &held);
    settle();
    reaper.send(&format!("hold {} 1000", reaper.give(taken_event(), EVENT_ACCESS)));
    daemon.crash();
    reaper.input = None;
    assert!(ends_within(&mut held.shell, 10_000));
    assert!(reaper.exits_within(10_000));
}

/// A crashed daemon that had told its reaper to stand by, with one whole pane.
/// The pane's console host sits in the daemon's own job, beside a helper.
fn crashed_standing_by(file: &std::path::Path, taken: Handle, ms: u32) -> (Reaper, Held, Held) {
    let mut daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let pane = Held::new();
    // Its `shell` plays the console host.
    let mut of_daemon = Held::new();
    of_daemon.add(ping());
    reaper.hand(1, &pane);
    let same = |handle| reaper.give(handle, ALL_ACCESS);
    let event = reaper.give(taken, EVENT_ACCESS);
    let job = same(of_daemon.job);
    reaper.send(&format!("standby {event} {job} {ms} {}", file.display()));
    let handles = [
        taken,
        of_daemon.shell.as_raw_handle(),
        taken,
        taken,
        pane.shell.as_raw_handle(),
        pane.job,
    ];
    let handles = handles.map(|h| same(h).to_string()).join(" ");
    reaper.send(&format!("whole 1 {handles}"));
    settle();
    daemon.crash();
    of_daemon.close_job();
    reaper.input = None;
    (reaper, pane, of_daemon)
}

#[test]
fn a_crash_leaves_whole_panes_to_the_next_daemon() {
    let file = std::env::temp_dir().join(format!("wmux reaper {}.json", std::process::id()));
    let taken = taken_event();
    let (mut reaper, mut pane, mut of_daemon) = crashed_standing_by(&file, taken, 60_000);
    assert!(
        ends_within(&mut of_daemon.others[0], 5_000),
        "the daemon's other processes end with it"
    );
    assert!(!reaper.exits_within(1_000), "it waits for the next daemon");
    assert!(alive(&mut pane.shell));
    assert!(alive(&mut of_daemon.shell), "the pane's console host stays");
    let left = std::fs::read_to_string(&file).unwrap();
    std::fs::remove_file(&file).unwrap();
    assert!(
        left.contains(&format!("\"pid\":{},\"handles\"", pane.shell.id())),
        "{left}"
    );
    assert_ne!(unsafe { SetEvent(taken) }, 0);
    assert!(reaper.exits_within(5_000));
    assert!(reaper.exited_cleanly());
    assert!(alive(&mut pane.shell), "it stopped nothing");
    assert!(
        !ends_within(&mut of_daemon.shell, 500),
        "the console host outlives the crashed daemon's job"
    );
}

#[test]
fn whole_panes_of_a_daemon_ended_to_stop_them_are_stopped_at_once() {
    let file = std::env::temp_dir().join(format!("wmux reaper end {}.json", std::process::id()));
    let end = format!("{}.end", file.display());
    std::fs::write(&end, "").unwrap();
    let (mut reaper, mut pane, mut of_daemon) = crashed_standing_by(&file, taken_event(), 60_000);
    assert!(ends_within(&mut pane.shell, 10_000));
    assert!(reaper.exits_within(10_000));
    assert!(ends_within(&mut of_daemon.shell, 5_000));
    assert!(!file.exists() && !std::path::Path::new(&end).exists());
}

#[test]
fn waiting_panes_stop_once_the_app_says_so() {
    let file = std::env::temp_dir().join(format!("wmux reaper stop {}.json", std::process::id()));
    let (mut reaper, mut pane, _of_daemon) = crashed_standing_by(&file, taken_event(), 60_000);
    assert!(!reaper.exits_within(1_000));
    std::fs::write(format!("{}.end", file.display()), "").unwrap();
    assert!(ends_within(&mut pane.shell, 10_000));
    assert!(reaper.exits_within(10_000));
    assert!(!file.exists());
}

#[test]
fn a_crash_stops_whole_panes_nobody_takes() {
    let file = std::env::temp_dir().join(format!("wmux reaper late {}.json", std::process::id()));
    let (mut reaper, mut pane, mut of_daemon) = crashed_standing_by(&file, taken_event(), 1_000);
    assert!(ends_within(&mut pane.shell, 10_000));
    assert!(reaper.exits_within(10_000));
    assert!(ends_within(&mut of_daemon.shell, 5_000), "the host ends with its job");
    assert!(!file.exists());
}

#[test]
fn a_daemon_that_took_the_file_in_time_may_finish_after_the_limit() {
    let file = std::env::temp_dir().join(format!("wmux reaper slow {}.json", std::process::id()));
    let taken = taken_event();
    let (mut reaper, mut pane, _of_daemon) = crashed_standing_by(&file, taken, 5_000);
    let by = Instant::now() + Duration::from_secs(4);
    while !file.exists() && Instant::now() < by {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::fs::remove_file(&file).unwrap();
    assert!(!reaper.exits_within(6_500), "it is being taken");
    assert!(alive(&mut pane.shell));
    assert_ne!(unsafe { SetEvent(taken) }, 0);
    assert!(reaper.exits_within(5_000));
    assert!(alive(&mut pane.shell), "it stopped nothing");
}

#[test]
fn a_daemon_that_took_the_file_and_never_finished_does_not_keep_the_panes() {
    let file = std::env::temp_dir().join(format!("wmux reaper stuck {}.json", std::process::id()));
    let (mut reaper, mut pane, _of_daemon) = crashed_standing_by(&file, taken_event(), 1_000);
    let _ = std::fs::remove_file(&file);
    assert!(ends_within(&mut pane.shell, 15_000));
    assert!(reaper.exits_within(10_000));
}

#[test]
fn a_crash_after_a_release_stops_nothing_of_that_pane() {
    let mut daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    reaper.hand(1, &held);
    reaper.send("release 1");
    daemon.crash();
    reaper.input = None;
    assert!(reaper.exits_within(10_000));
    assert!(alive(&mut held.shell), "the pane's own stop decides what ends");
}

#[test]
fn a_value_that_is_not_a_job_is_left_alone() {
    let daemon = Daemon::start();
    let mut reaper = Reaper::start(&daemon);
    reaper.send("pane 1 4 8 0");
    reaper.send("no such message");
    assert!(!reaper.exits_within(300));
    let mut held = Held::new();
    reaper.hand(2, &held);
    held.close_job();
    assert!(!ends_within(&mut held.shell, 500), "the reaper still serves");
}

#[test]
fn opened_and_released_panes_leave_the_handle_count_flat() {
    let daemon = Daemon::start();
    let reaper = Reaper::start(&daemon);
    let mut held = Held::new();
    std::thread::sleep(Duration::from_millis(300));
    let before = reaper.handles();
    for id in 0..100 {
        reaper.hand(id, &held);
        reaper.send(&format!("release {id}"));
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while reaper.handles() > before + 2 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        reaper.handles() <= before + 2,
        "{} handles after, {before} before",
        reaper.handles()
    );
    assert!(alive(&mut held.shell));
}
