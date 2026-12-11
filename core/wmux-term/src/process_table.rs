//! Process table and listening sockets for the daemon, in place of the
//! processes it used to spawn for them: tasklist and a PowerShell CIM query
//! on Windows, `ps` and `lsof` (PortWatcher) on macOS and Linux.
//!
//! The same rules hold on every OS:
//! - the liveness table (no details) reads no detail that can fail on its
//!   own, so a failed detail read can never read as a death. On macOS it is
//!   the walk alone; on Windows the walk plus each process's working set from
//!   the kernel's process list, which only ever adds memory to a row (a
//!   failed list leaves every row without it; a refused buffer fails the
//!   read); on Linux it also takes state, groups and start time from the same
//!   stat line, so a line that does not parse that far, or a refused
//!   /proc/stat buffer, fails the read (an error, not a shorter table);
//! - a walk cut short is an error, never a shorter table;
//! - a row is never dropped because its details could not be read. Windows
//!   attaches them only when they provably belong to the walked process;
//!   Linux reads the command line only with details, and leaves out a
//!   process that read finds gone. macOS reads no details.
//! - every buffer the system sizes (the kernel's tables, a /proc file, the
//!   rows, one per process or socket, and the command lines) is reserved
//!   through `fallible`, and a refusal fails the whole read (`CallError::Alloc`)
//!   rather than aborting the daemon (#3440). A row's own short strings (its
//!   image or short name, a socket's address) stay ordinary small
//!   allocations, as do per-entry path names and directory reads.

#[cfg(windows)]
mod windows;
#[cfg(windows)]
#[cfg_attr(not(feature = "native-core"), allow(unused_imports))]
pub use windows::snapshot;

#[cfg(any(target_os = "macos", test))]
mod macos;
#[cfg(target_os = "macos")]
#[cfg_attr(not(feature = "native-core"), allow(unused_imports))]
pub use macos::snapshot;

#[cfg(any(target_os = "linux", test))]
mod linux;
#[cfg(target_os = "linux")]
#[cfg_attr(not(feature = "native-core"), allow(unused_imports))]
pub use linux::snapshot;

#[cfg(any(target_os = "macos", target_os = "linux", test))]
mod listen_sockets;
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[cfg_attr(not(feature = "native-core"), allow(unused_imports))]
pub use listen_sockets::{port_snapshot, PortSnapshot};

/// What the rows of a table are for (`fallible`).
const ROWS: &str = "the process table";

/// The whole of a file, read into a buffer reserved fallibly: a /proc table
/// is sized by the system (every socket, every process). The outer error is
/// a refused buffer; the inner one the read's own.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn read_file(
    path: &std::path::Path,
    what: &'static str,
) -> Result<std::io::Result<Vec<u8>>, crate::fallible::AllocFailed> {
    use std::io::Read;
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) => return Ok(Err(e)),
    };
    let mut data = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match file.read(&mut chunk) {
            Ok(0) => return Ok(Ok(data)),
            Ok(n) => crate::fallible::try_extend(&mut data, &chunk[..n], what)?,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Ok(Err(e)),
        }
    }
}

/// Whether a failed per-process read (errno) only means this process cannot
/// be read now: it exited (ENOENT, ESRCH) or belongs to someone else
/// (EACCES, EPERM). Its row is skipped; any other errno fails the whole read.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(crate) fn unreadable_process(errno: i32) -> bool {
    const EPERM: i32 = 1;
    const ENOENT: i32 = 2;
    const ESRCH: i32 = 3;
    const EACCES: i32 = 13;
    matches!(errno, EPERM | ENOENT | ESRCH | EACCES)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProcessRow {
    pub pid: u32,
    pub ppid: u32,
    /// Windows: the image file name. macOS and Linux: the kernel's short
    /// process name (`p_comm`, `comm`), as `ps -o ucomm` reads it.
    pub name: String,
    /// Creation time, epoch ms (Windows with details; Linux always). None
    /// when it could not be read.
    pub created: Option<f64>,
    /// Command line (Windows and Linux, with details). None when unreadable
    /// (protected, other session without rights, exited mid-walk) or empty.
    /// Linux: the raw `/proc/<pid>/cmdline`, NULs kept, each byte of an
    /// invalid UTF-8 sequence as `?` (what `ps` prints in a UTF-8 locale).
    pub cmdline: Option<String>,
    /// Linux table rows (not PortWatcher's walk); None elsewhere.
    pub linux: Option<LinuxDetails>,
    /// macOS rows, from the same kinfo record; None elsewhere.
    pub darwin: Option<DarwinDetails>,
    /// Windows (64-bit): the working set in bytes, from the kernel's process
    /// list. None elsewhere, or when that list does not show this process.
    pub working_set: Option<u64>,
}

/// What a macOS row adds from its `kinfo_proc`, at no extra read.
#[derive(Debug, Clone, PartialEq)]
pub struct DarwinDetails {
    /// The effective uid (`e_ucred.cr_uid`).
    pub uid: u32,
    /// The controlling terminal's device (`e_tdev`), None without one.
    pub tty: Option<u32>,
    /// Stopped by a signal (`p_stat` SSTOP), as `ps -o stat` prints `T`.
    pub stopped: bool,
}

/// The stat fields a Linux table row adds, as `ps -o stat,pgid,tpgid`
/// reads them.
#[derive(Debug, Clone, PartialEq)]
pub struct LinuxDetails {
    /// The one-letter state (field 3).
    pub state: String,
    /// The process group (field 5).
    pub pgid: i32,
    /// The foreground process group of its terminal, -1 without one (field 8).
    pub tpgid: i32,
    /// The controlling terminal's device, 0 without one (field 7).
    pub tty_nr: i32,
    /// Resident set size in pages (field 24); None on a line cut before it.
    pub rss_pages: Option<u64>,
}
