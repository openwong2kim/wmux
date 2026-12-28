//! A running pane across an exec of its daemon (docs/internal/pane-handover.md).
//!
//! The next daemon is the same process with a new image, so a pane's shell
//! stays its child, and the pane is the PTY's descriptor (open across the exec)
//! and the shell's pid.

use napi_derive::napi;
use portable_pty::{Child, ChildKiller, ExitStatus, MasterPty};
use std::os::unix::process::ExitStatusExt;

/// The process that holds an earlier daemon's panes: this one.
#[napi]
pub struct PaneHolder {}

#[napi]
impl PaneHolder {
    #[napi(constructor, catch_unwind)]
    pub fn new(pid: u32, _created_at: Option<String>) -> napi::Result<Self> {
        if pid != std::process::id() {
            return Err(napi::Error::from_reason(
                "PANE_HOLDER_GONE: the panes were left to another process",
            ));
        }
        Ok(Self {})
    }

    /// Close a kept pane that `adopt` was not asked for, as closing a pane
    /// does. `adopt` takes the pane from here whether or not it succeeds.
    #[napi(catch_unwind)]
    pub fn give_up(&self, pane: crate::native_transport::HandedPane) {
        if let Ok((master, mut child)) = take(&pane.handles) {
            let _ = child.kill();
            drop(master);
            std::thread::spawn(move || child.wait());
        }
    }

    /// Nothing waits for it here.
    #[napi(catch_unwind)]
    pub fn taken(&self, _event: String) -> bool {
        true
    }
}

/// Whether `pid` is a child of this process, still running or not collected yet.
fn is_child(pid: i32) -> bool {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let asked = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
    unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, asked) == 0 }
}

/// This process's children. Read right before an exec: the next image knows
/// none of them, so nobody would collect those that end.
#[napi(catch_unwind)]
pub fn own_children() -> Vec<u32> {
    crate::native_transport::process_ids()
        .into_iter()
        .filter(|pid| *pid > 1 && is_child(*pid))
        .map(|pid| pid as u32)
        .collect()
}

/// Collects children of an earlier image as they end. Not for a pane's shell,
/// whose exit its transport reports, nor for a child this image started.
#[napi(catch_unwind)]
pub fn collect_children(pids: Vec<u32>) {
    let mut left: Vec<i32> = pids.into_iter().map(|pid| pid as i32).filter(|pid| *pid > 1).collect();
    std::thread::spawn(move || loop {
        // An error is a child that somebody else collected.
        left.retain(|pid| unsafe { libc::waitpid(*pid, std::ptr::null_mut(), libc::WNOHANG) } == 0);
        if left.is_empty() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    });
}

/// `hand_over`'s handles: the descriptor and the shell's pid.
pub(crate) fn parse(handles: &[String]) -> Option<(i32, i32)> {
    let [fd, pid] = handles else { return None };
    let fd: i32 = fd.parse().ok().filter(|fd| *fd > 2)?;
    let pid: i32 = pid.parse().ok().filter(|pid| *pid > 1)?;
    Some((fd, pid))
}

pub(crate) fn take(handles: &[String]) -> Result<(Box<dyn MasterPty + Send>, KeptChild), String> {
    let (fd, pid) = parse(handles).ok_or("Not a kept pane")?;
    // Both are only numbers read from a file: the descriptor must be a PTY
    // master, and the shell a child of this process that is not reaped yet.
    if unsafe { libc::ptsname(fd) }.is_null() {
        return Err(format!("descriptor {fd} is no PTY"));
    }
    // Owned from here, so a pane that cannot go on closes.
    let master = portable_pty::unix::adopt_master(fd).map_err(|e| e.to_string())?;
    if !is_child(pid) {
        return Err(format!("pid {pid} is no child of this process"));
    }
    Ok((master, KeptChild { pid }))
}

/// A shell that an earlier image of this process started.
#[derive(Clone, Debug)]
pub(crate) struct KeptChild {
    pid: i32,
}

impl KeptChild {
    fn reap(&self, flags: i32) -> std::io::Result<Option<ExitStatus>> {
        let mut status = 0;
        loop {
            let got = unsafe { libc::waitpid(self.pid, &mut status, flags) };
            if got == self.pid {
                return Ok(Some(std::process::ExitStatus::from_raw(status).into()));
            }
            if got == 0 {
                return Ok(None);
            }
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}

impl ChildKiller for KeptChild {
    fn kill(&mut self) -> std::io::Result<()> {
        if unsafe { libc::kill(self.pid, libc::SIGHUP) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(self.clone())
    }
}

impl Child for KeptChild {
    fn try_wait(&mut self) -> std::io::Result<Option<ExitStatus>> {
        self.reap(libc::WNOHANG)
    }
    fn wait(&mut self) -> std::io::Result<ExitStatus> {
        loop {
            if let Some(status) = self.reap(0)? {
                return Ok(status);
            }
        }
    }
    fn process_id(&self) -> Option<u32> {
        Some(self.pid as u32)
    }
}
