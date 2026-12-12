//! `wmux-native pane-reaper <protocol>`: holds a copy of each Windows pane's
//! job handle for the daemon that started it (#3776).
//!
//! A pane's job ends every process in it once its last handle closes. The
//! daemon starts this process outside its own jobs and duplicates each pane's
//! job and shell handles into it, so a pane job no longer closes the moment
//! the daemon's handles do.
//!
//! The daemon writes one line per message to this process's stdin, an
//! anonymous pipe no other process holds:
//!
//! ```text
//! pane <id> <job> <shell>   handle values already duplicated into this process
//! release <id>              the pane's stop began: close its handles
//! disarm                    a clean daemon exit: clear every held job's limit, then exit
//! ```
//!
//! End of input without `disarm` (the daemon ended, or dropped this copy)
//! exits and closes every handle, so each job's own limit applies as before.

use std::ffi::OsString;

/// The protocol the daemon speaks, passed as the first argument. A copy that
/// speaks another one exits at once, and the daemon runs without a reaper.
pub const PROTOCOL: &str = "1";

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub enum Message {
    Pane { id: u64, job: usize, shell: usize },
    Release { id: u64 },
    Disarm,
}

/// One protocol line, or None for anything else.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse(line: &str) -> Option<Message> {
    let mut words = line.split_ascii_whitespace();
    let message = match words.next()? {
        "pane" => Message::Pane {
            id: words.next()?.parse().ok()?,
            job: words.next()?.parse().ok()?,
            shell: words.next()?.parse().ok()?,
        },
        "release" => Message::Release {
            id: words.next()?.parse().ok()?,
        },
        "disarm" => Message::Disarm,
        _ => return None,
    };
    words.next().is_none().then_some(message)
}

/// The subcommand's exit code.
pub fn run(args: &[OsString]) -> i32 {
    if args.first().and_then(|a| a.to_str()) != Some(PROTOCOL) {
        eprintln!("wmux-native pane-reaper: protocol {PROTOCOL} expected");
        return 1;
    }
    #[cfg(windows)]
    {
        windows::serve(std::io::stdin().lock())
    }
    #[cfg(not(windows))]
    {
        eprintln!("wmux-native pane-reaper: Windows only");
        1
    }
}

#[cfg(windows)]
mod windows {
    use super::{parse, Message};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::io::BufRead;

    type Handle = *mut c_void;

    /// JobObjectBasicAccountingInformation, readable with JOB_OBJECT_QUERY.
    const JOB_BASIC_ACCOUNTING_INFORMATION: u32 = 1;
    /// JobObjectExtendedLimitInformation.
    const JOB_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    /// sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) on 64-bit Windows, in
    /// u64 words: the job calls want the struct's own 8-byte alignment.
    const EXTENDED_LIMIT_INFORMATION_WORDS: usize = 144 / 8;
    /// sizeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION), in u64 words.
    const BASIC_ACCOUNTING_INFORMATION_WORDS: usize = 48 / 8;

    #[link(name = "kernel32")]
    extern "system" {
        fn CloseHandle(handle: Handle) -> i32;
        fn GetLastError() -> u32;
        fn GetProcessId(process: Handle) -> u32;
        fn QueryInformationJobObject(
            job: Handle,
            class: u32,
            info: *mut c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, length: u32) -> i32;
    }

    /// A handle this process was given, closed on drop. Built only after its
    /// object type is checked, so a stray value never closes a handle of ours.
    struct Owned(Handle);

    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    fn job(value: usize) -> Option<Owned> {
        let handle = value as Handle;
        let mut info = [0u64; BASIC_ACCOUNTING_INFORMATION_WORDS];
        let ok = unsafe {
            QueryInformationJobObject(
                handle,
                JOB_BASIC_ACCOUNTING_INFORMATION,
                info.as_mut_ptr().cast(),
                std::mem::size_of_val(&info) as u32,
                std::ptr::null_mut(),
            )
        };
        (ok != 0).then_some(Owned(handle))
    }

    fn process(value: usize) -> Option<Owned> {
        let handle = value as Handle;
        (unsafe { GetProcessId(handle) } != 0).then_some(Owned(handle))
    }

    /// Clear every limit flag on a job, KILL_ON_JOB_CLOSE included.
    fn clear_limit(job: &Owned) -> bool {
        let info = [0u64; EXTENDED_LIMIT_INFORMATION_WORDS];
        unsafe {
            SetInformationJobObject(
                job.0,
                JOB_EXTENDED_LIMIT_INFORMATION,
                info.as_ptr().cast(),
                std::mem::size_of_val(&info) as u32,
            ) != 0
        }
    }

    struct Pane {
        job: Owned,
        /// Held so the shell's pid cannot change hands while the pane is held.
        _shell: Owned,
    }

    pub(super) fn serve(input: impl BufRead) -> i32 {
        let mut panes: HashMap<u64, Pane> = HashMap::new();
        for line in input.lines() {
            let Ok(line) = line else { break };
            match parse(&line) {
                Some(Message::Pane { id, job: j, shell }) => {
                    // A value that is not the type it claims to be is left
                    // alone: closing it could close a handle of ours.
                    let (Some(job), Some(shell)) = (job(j), process(shell)) else {
                        eprintln!("wmux-native pane-reaper: pane {id}: not a job and a process");
                        continue;
                    };
                    panes.insert(id, Pane { job, _shell: shell });
                }
                Some(Message::Release { id }) => {
                    panes.remove(&id);
                }
                Some(Message::Disarm) => {
                    // The daemon cleared them already; a clear it was refused
                    // gets one more try here.
                    for (id, pane) in &panes {
                        if !clear_limit(&pane.job) {
                            eprintln!("wmux-native pane-reaper: pane {id}: limit clear error {}", unsafe {
                                GetLastError()
                            });
                        }
                    }
                    return 0;
                }
                None => eprintln!("wmux-native pane-reaper: unknown line"),
            }
        }
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_each_message() {
        assert_eq!(
            parse("pane 7 412 416"),
            Some(Message::Pane {
                id: 7,
                job: 412,
                shell: 416
            })
        );
        assert_eq!(parse("release 7"), Some(Message::Release { id: 7 }));
        assert_eq!(parse("disarm"), Some(Message::Disarm));
    }

    #[test]
    fn refuses_anything_else() {
        for line in [
            "",
            "pane",
            "pane 7 412",
            "pane 7 412 416 9",
            "pane -1 412 416",
            "pane 7 0x19c 416",
            "release",
            "release x",
            "disarm now",
            "stop 7",
        ] {
            assert_eq!(parse(line), None, "{line:?}");
        }
    }

    #[test]
    fn another_protocol_exits_at_once() {
        assert_eq!(run(&[OsString::from("0")]), 1);
        assert_eq!(run(&[]), 1);
    }
}
