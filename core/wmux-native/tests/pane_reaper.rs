//! `wmux-native pane-reaper` on a real kill-on-close job (#3776): this test
//! plays the daemon, handing the reaper a job that holds a running program.
#![cfg(windows)]

use std::ffi::c_void;
use std::io::Write;
use std::os::windows::io::AsRawHandle;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

type Handle = *mut c_void;

const KILL_ON_JOB_CLOSE: u32 = 0x2000;
const JOB_EXTENDED_LIMIT_INFORMATION: u32 = 9;
const EXTENDED_LIMIT_INFORMATION_SIZE: usize = 144;
const LIMIT_FLAGS_OFFSET: usize = 16;
/// What the daemon duplicates a pane's job and shell with (pane_reaper_win.rs in wmux-term).
const JOB_ACCESS: u32 = 0x0004 | 0x0010;
const SHELL_ACCESS: u32 = 0x0010_0000 | 0x0001 | 0x1000;

#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: u32, info: *const c_void, length: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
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

/// A kill-on-close job holding one program that runs until ended.
struct Held {
    job: Handle,
    program: Child,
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
        let program = Command::new("ping")
            .args(["-n", "120", "127.0.0.1"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        assert_ne!(unsafe { AssignProcessToJobObject(job, program.as_raw_handle()) }, 0);
        Held { job, program }
    }

    /// Close this side's job handle: the job's limit applies once no other handle holds it.
    fn close_job(&mut self) {
        if !self.job.is_null() {
            unsafe { CloseHandle(self.job) };
            self.job = std::ptr::null_mut();
        }
    }

    fn alive(&mut self) -> bool {
        self.program.try_wait().unwrap().is_none()
    }

    fn ends_within(&mut self, ms: u64) -> bool {
        let deadline = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < deadline {
            if !self.alive() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let _ = self.program.kill();
        self.close_job();
    }
}

struct Reaper {
    child: Child,
    input: Option<ChildStdin>,
}

impl Reaper {
    fn start() -> Reaper {
        let mut child = Command::new(env!("CARGO_BIN_EXE_wmux-native"))
            .args(["pane-reaper", "1"])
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
        let shell = self.give(held.program.as_raw_handle(), SHELL_ACCESS);
        self.send(&format!("pane {id} {job} {shell}"));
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
        let deadline = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < deadline {
            if self.child.try_wait().unwrap().is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

impl Drop for Reaper {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[test]
fn a_held_job_outlives_the_daemon_handle_until_released() {
    let reaper = Reaper::start();
    let mut held = Held::new();
    reaper.hand(1, &held);
    held.close_job();
    assert!(!held.ends_within(500), "the reaper's copy keeps the job open");
    reaper.send("release 1");
    assert!(held.ends_within(5_000), "the release closes the last handle");
}

#[test]
fn end_of_input_closes_every_held_job() {
    let mut reaper = Reaper::start();
    let mut held = Held::new();
    reaper.hand(1, &held);
    held.close_job();
    assert!(!held.ends_within(500));
    reaper.input = None;
    assert!(reaper.exits_within(5_000));
    assert!(held.ends_within(5_000), "as before the reaper: the job's limit ends it");
}

#[test]
fn disarm_clears_each_held_limit_and_exits() {
    let mut reaper = Reaper::start();
    let mut held = Held::new();
    reaper.hand(1, &held);
    reaper.send("disarm");
    assert!(reaper.exits_within(5_000));
    held.close_job();
    assert!(!held.ends_within(1_000), "no limit left to end it");
}

#[test]
fn a_value_that_is_not_a_job_is_left_alone() {
    let mut reaper = Reaper::start();
    reaper.send("pane 1 4 8");
    reaper.send("no such message");
    assert!(!reaper.exits_within(300));
    let mut held = Held::new();
    reaper.hand(2, &held);
    held.close_job();
    assert!(!held.ends_within(500), "the reaper still serves");
}

#[test]
fn opened_and_released_panes_leave_the_handle_count_flat() {
    let reaper = Reaper::start();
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
    assert!(held.alive());
}
