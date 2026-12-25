//! A running pane in another process (docs/internal/pane-handover.md).
//!
//! A pane is a set of kernel handles: the pseudoconsole's control pipe and
//! host process, the two ends of its text, its shell and its job. None of them
//! belongs to the process that opened the pane, so copies in a second process
//! keep the pane running when the first one ends, and a third can go on with
//! it. Text the shell writes meanwhile waits in the pipe.
//!
//! Handles are named by their value in the process that holds them, so a set
//! can be written down and read back by the process that takes it.

use std::ffi::c_void;
use std::path::Path;

use napi_derive::napi;
use portable_pty::win::conpty::{ConPtyHandles, ConPtyMasterPty};
use portable_pty::win::{OwnedHandle, WinChild, WinChildKiller};
use portable_pty::PtySize;
use std::os::windows::io::{AsRawHandle, FromRawHandle};

type Handle = *mut c_void;

const PROCESS_DUP_HANDLE: u32 = 0x0040;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const EVENT_MODIFY_STATE: u32 = 0x0002;
const DUPLICATE_CLOSE_SOURCE: u32 = 1;
const DUPLICATE_SAME_ACCESS: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy)]
struct FileTime {
    low: u32,
    high: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn GetProcessTimes(
        process: Handle,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn SetEvent(event: Handle) -> i32;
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

/// One pane's handles, as values in the process that holds them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct HeldPane {
    pub(crate) control: usize,
    pub(crate) host: usize,
    pub(crate) output: usize,
    pub(crate) input: usize,
    pub(crate) shell: usize,
    pub(crate) job: usize,
}

impl HeldPane {
    fn from_values(v: [usize; 6]) -> Self {
        let [control, host, output, input, shell, job] = v;
        Self {
            control,
            host,
            output,
            input,
            shell,
            job,
        }
    }

    /// `values` written as text.
    pub(crate) fn parse(values: &[String]) -> Option<Self> {
        let mut parsed = [0usize; 6];
        if values.len() != parsed.len() {
            return None;
        }
        for (into, value) in parsed.iter_mut().zip(values) {
            *into = value.parse().ok().filter(|v| *v != 0)?;
        }
        Some(Self::from_values(parsed))
    }

    pub(crate) fn values(self) -> [usize; 6] {
        [
            self.control,
            self.host,
            self.output,
            self.input,
            self.shell,
            self.job,
        ]
    }
}

/// The process that holds panes, opened to copy handles in and out of it.
pub(crate) fn open_holder(pid: u32) -> std::io::Result<OwnedHandle> {
    let handle = unsafe {
        OpenProcess(
            PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        )
    };
    if handle.is_null() {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(handle as _) })
    }
}

/// A process's creation time (a FILETIME).
pub(crate) fn created(process: Handle) -> Option<u64> {
    let mut times = [FileTime { low: 0, high: 0 }; 4];
    let [creation, exit, kernel, user] = &mut times;
    let ok = unsafe { GetProcessTimes(process, creation, exit, kernel, user) };
    (ok != 0).then_some(u64::from(times[0].high) << 32 | u64::from(times[0].low))
}

/// The process an earlier daemon left its panes with (`holdPanes`).
#[napi]
pub struct PaneHolder {
    pub(crate) process: OwnedHandle,
}

#[napi]
impl PaneHolder {
    /// Opens the process `pid`, if it is the one created at `created`. Without
    /// `created`, whichever has the pid.
    #[napi(constructor, catch_unwind)]
    pub fn new(pid: u32, created_at: Option<String>) -> napi::Result<Self> {
        let process = open_holder(pid).map_err(|e| napi::Error::from_reason(e.to_string()))?;
        let created = created(process.as_raw_handle() as Handle).map(|at| at.to_string());
        if created_at.is_some() && created != created_at {
            return Err(napi::Error::from_reason(
                "PANE_HOLDER_GONE: its pid names another process",
            ));
        }
        Ok(Self { process })
    }

    /// Tell the holder that its panes were taken: it ends, and stops none.
    /// `event` is `holdPanes`' own. False when it could not be told.
    #[napi(catch_unwind)]
    pub fn taken(&self, event: String) -> bool {
        let Ok(value) = event.parse::<usize>() else {
            return false;
        };
        let mut mine: Handle = std::ptr::null_mut();
        let ok = unsafe {
            DuplicateHandle(
                self.process.as_raw_handle() as Handle,
                value as Handle,
                GetCurrentProcess(),
                &mut mine,
                EVENT_MODIFY_STATE,
                0,
                0,
            )
        };
        if ok == 0 {
            return false;
        }
        let mine = unsafe { OwnedHandle::from_raw_handle(mine as _) };
        unsafe { SetEvent(mine.as_raw_handle() as Handle) != 0 }
    }
}

pub(crate) fn copy(from: Handle, value: usize, to: Handle) -> std::io::Result<Handle> {
    let mut copied: Handle = std::ptr::null_mut();
    let ok = unsafe {
        DuplicateHandle(
            from,
            value as Handle,
            to,
            &mut copied,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(copied)
    }
}

/// Close handles in the process that holds them.
pub(crate) fn close_in(holder: Handle, values: &[usize]) {
    for value in values {
        unsafe {
            DuplicateHandle(
                holder,
                *value as Handle,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
                0,
                DUPLICATE_CLOSE_SOURCE,
            )
        };
    }
}

/// Undo `give`: a copy left there would keep the pane's console running after
/// the pane closed.
pub(crate) fn take_back(pane: HeldPane, holder: &OwnedHandle) {
    close_in(holder.as_raw_handle() as Handle, &pane.values());
}

/// Copy a live pane's handles into `holder`, all or none. None when the pane
/// is on the in-box ConPTY, which another process cannot go on with.
pub(crate) fn give(
    master: &ConPtyMasterPty,
    shell: &WinChildKiller,
    holder: &OwnedHandle,
) -> std::io::Result<Option<HeldPane>> {
    let copied = master.with_handles(|con| {
        copy_all(
            [
                con.control,
                con.host,
                con.output,
                con.input,
                shell.process_handle(),
                shell.job_handle(),
            ]
            .map(|h| h as Handle),
            holder.as_raw_handle() as Handle,
        )
    });
    Ok(copied.transpose()?.map(HeldPane::from_values))
}

/// A pane's six handles copied into `holder`, all or none: their values there.
pub(crate) fn copy_all(ours: [Handle; 6], holder: Handle) -> std::io::Result<[usize; 6]> {
    let me = unsafe { GetCurrentProcess() };
    let mut given = [0usize; 6];
    for (at, handle) in ours.into_iter().enumerate() {
        match copy(me, handle as usize, holder) {
            Ok(value) => given[at] = value as usize,
            Err(e) => {
                close_in(holder, &given[..at]);
                return Err(e);
            }
        }
    }
    Ok(given)
}

/// Go on with a pane `holder` holds. The holder keeps its own copies.
pub(crate) fn take(
    pane: HeldPane,
    holder: &OwnedHandle,
    size: PtySize,
    dll: &Path,
) -> Result<(ConPtyMasterPty, WinChild), String> {
    let me = unsafe { GetCurrentProcess() };
    let mut mine = Vec::with_capacity(6);
    for value in pane.values() {
        let handle =
            copy(holder.as_raw_handle() as Handle, value, me).map_err(|e| e.to_string())?;
        mine.push(unsafe { OwnedHandle::from_raw_handle(handle as _) });
    }
    let mut mine = mine.into_iter();
    let mut next = || mine.next().expect("six handles");
    let con = ConPtyHandles {
        control: next(),
        host: next(),
        output: next(),
        input: next(),
    };
    let (shell, job) = (next(), next());
    crate::pane_stop_win::arm_limit(job.as_raw_handle() as Handle);
    let child = WinChild::adopt(shell, job);
    let master = ConPtyMasterPty::adopt(con, size, dll).map_err(|e| e.to_string())?;
    Ok((master, child))
}

#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::win::conpty::ConPtySystem;
    use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySystem};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const HOLDER: &str = "WMUX_TEST_PANE_HOLDER";
    const SIZE: PtySize = PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    };

    /// The conpty.dll wmux ships (`npm ci` puts it there).
    fn dll() -> PathBuf {
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        let dll = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
            "../../node_modules/node-pty/prebuilds/win32-{arch}/conpty/conpty.dll"
        ));
        dll.canonicalize()
            .map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\")))
            .unwrap_or_else(|e| panic!("{}: {e}; run npm ci first", dll.display()))
    }

    /// Everything a pane has printed so far, read off its own thread.
    struct Screen(Arc<Mutex<Vec<u8>>>);

    impl Screen {
        fn of(master: &dyn MasterPty) -> Self {
            let mut reader = master.try_clone_reader().expect("reader");
            let seen = Arc::new(Mutex::new(Vec::new()));
            let into = seen.clone();
            std::thread::spawn(move || {
                let mut buffer = [0u8; 4096];
                while let Ok(n @ 1..) = reader.read(&mut buffer) {
                    into.lock().unwrap().extend_from_slice(&buffer[..n]);
                }
            });
            Self(seen)
        }

        fn wait_for(&self, text: &str) {
            self.wait_until(text, |seen| seen.contains(text));
        }

        fn wait_until(&self, what: &str, met: impl Fn(&str) -> bool) {
            let until = Instant::now() + Duration::from_secs(20);
            loop {
                let seen = String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned();
                if met(&seen) {
                    return;
                }
                assert!(Instant::now() < until, "no {what:?} in {seen:?}");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    #[test]
    fn a_writer_dropped_while_its_pane_is_copied_waits() {
        let pair = ConPtySystem {
            dll_path: Some(dll()),
        }
        .openpty(SIZE)
        .expect("openpty");
        let writer = pair.master.take_writer().expect("writer");
        let master: &dyn MasterPty = &*pair.master;
        let master = master.downcast_ref::<ConPtyMasterPty>().unwrap();
        let (gone, dropped) = std::sync::mpsc::channel();
        master
            .with_handles(|_| {
                std::thread::spawn(move || {
                    drop(writer);
                    gone.send(()).unwrap();
                });
                let early = dropped.recv_timeout(Duration::from_millis(300));
                assert!(early.is_err(), "the input closed while it was in use");
            })
            .expect("bundled ConPTY");
        dropped.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(master.with_handles(|_| ()).is_none());
    }

    /// Not a test by itself: the process that opens the pane, started by the
    /// one below. It gives the pane away, says so, and waits to be ended.
    #[test]
    fn opens_a_pane_for_another_process() {
        let Ok(holder) = std::env::var(HOLDER) else {
            return;
        };
        let holder = open_holder(holder.parse().unwrap()).expect("holder");
        let pair = ConPtySystem {
            dll_path: Some(dll()),
        }
        .openpty(SIZE)
        .expect("openpty");
        let mut shell = CommandBuilder::new("cmd.exe");
        shell.args(["/d", "/q"]);
        let child = pair.slave.spawn_command(shell).expect("spawn");
        let mut writer = pair.master.take_writer().expect("writer");
        let screen = Screen::of(&*pair.master);
        // The sum is not in what is typed, so only the shell can print it.
        writer.write_all(b"set /a 41000+1\r").unwrap();
        screen.wait_for("41001");
        let master: &dyn MasterPty = &*pair.master;
        let master = master.downcast_ref::<ConPtyMasterPty>().unwrap();
        let killer = child.clone_killer();
        let killer: &dyn ChildKiller = &*killer;
        let killer = killer.downcast_ref::<WinChildKiller>().unwrap();
        let held = give(master, killer, &holder)
            .expect("give")
            .expect("bundled ConPTY");
        println!(
            "\nheld {} {}",
            held.values().map(|v| v.to_string()).join(" "),
            child.process_id().unwrap()
        );
        std::thread::sleep(Duration::from_secs(60));
    }

    #[test]
    fn a_pane_goes_on_after_the_process_that_opened_it_was_killed() {
        let mut opener = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "pane_handover_win::tests::opens_a_pane_for_another_process",
                "--nocapture",
            ])
            .env(HOLDER, std::process::id().to_string())
            .stdout(Stdio::piped())
            .spawn()
            .expect("opener");
        let line = BufReader::new(opener.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .find_map(|l| l.strip_prefix("held ").map(str::to_owned))
            .expect("the opener gave no pane");
        let mut values = line.split(' ').map(|v| v.parse::<usize>().unwrap());
        let held = HeldPane::from_values(std::array::from_fn(|_| values.next().unwrap()));
        let shell_pid = values.next().unwrap() as u32;
        // TerminateProcess: the opener runs no cleanup, as in a crash.
        opener.kill().unwrap();
        opener.wait().unwrap();

        // This process holds the only copies now. Taking them from itself is
        // what a new daemon does with a holder process's.
        let me = open_holder(std::process::id()).unwrap();
        let (master, mut child) = take(held, &me, SIZE, &dll()).expect("take");
        assert_eq!(child.process_id(), Some(shell_pid));
        assert!(child.try_wait().unwrap().is_none(), "the shell ended");
        let screen = Screen::of(&master);
        let mut writer = master.take_writer().unwrap();
        writer.write_all(b"set /a 52000+2\r").unwrap();
        screen.wait_for("52002");
        // The control pipe works too: the shell sees the new width.
        master.resize(PtySize { cols: 97, ..SIZE }).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        writer.write_all(b"mode con\r").unwrap();
        // `mode con` prints "<Columns, in the system's language>:   97". The gap
        // may be a cursor move, and a prompt's path may hold a 97 of its own.
        screen.wait_until("a width of 97", |seen| {
            let mut ends = seen.lines().filter_map(|line| line.rsplit_once(':'));
            ends.any(|(_, end)| end.contains("97") && !end.contains('\\'))
        });
        writer.write_all(b"exit 7\r").unwrap();
        assert_eq!(child.wait().unwrap().exit_code(), 7);
        for value in held.values() {
            drop(unsafe { OwnedHandle::from_raw_handle(value as _) });
        }
    }
}
