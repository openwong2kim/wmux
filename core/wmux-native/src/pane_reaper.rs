//! `wmux-native pane-reaper <protocol> <daemon pid>`: holds a copy of each
//! Windows pane's job handle for the daemon that started it, and stops the
//! panes the way a pane close does if that daemon crashes or is ended
//! (#3776).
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
//! pane <id> <job> <shell> <host>   handle values already duplicated into this
//!                                  process; host is the pane's console host
//!                                  pid read at its spawn (0: unknown)
//! release <id>                     the pane's stop began: close its handles
//! keep <0|1>                       the "keep background processes" setting
//! disarm                           a clean daemon exit: clear every held job's
//!                                  limit, then exit
//! hold <event> <ms>                the daemon ends on purpose and its panes go to
//!                                  the next one (docs/internal/pane-handover.md);
//!                                  event is a handle in this process
//! unhold                           it stays after all
//! standby <event> <job> <ms> <file>
//!                                  if the daemon crashes, its panes go to the next
//!                                  one too; job is the daemon's own (0: none)
//! whole <id> <control> <host> <output> <input> <shell> <job>
//!                                  every handle that takes, already duplicated into
//!                                  this process
//! ```
//!
//! End of input without `disarm`: if the daemon has ended, each held pane is
//! stopped as a close stops it (`pane_stop_plan::run_stop`, in crash mode:
//! the console host recorded at spawn counts as the pane's, there is no
//! grace, and with `keep` on the programs on that console are ended here, as
//! its close event would have), then this process exits. If the daemon still
//! runs (it dropped this copy), it exits and stops nothing.
//!
//! After `hold`, the daemon has copied every handle its panes need into this
//! process, which keeps them open by running. The next daemon copies them out
//! and signals the event, and this process exits and stops nothing. When no
//! daemon does within `ms`, the panes are stopped as after a crash.
//!
//! After `standby`, a crash does the same for each `whole` pane. What else is
//! in the daemon's job (git helpers, chat agents) ends at once, as it did when
//! that job closed with the daemon; the panes' console hosts are in it too and
//! stay. This process then writes `file`, which tells the next daemon where
//! the panes are, naming each by its shell's pid. Where `<file>.end` exists,
//! the app ended that daemon to stop every pane, and they are stopped at once.

use std::ffi::OsString;

use crate::pane_reaper_protocol::PROTOCOL;

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub enum Message {
    Pane {
        id: u64,
        job: usize,
        shell: usize,
        host: u32,
    },
    Release {
        id: u64,
    },
    Keep(bool),
    Disarm,
    Hold {
        event: usize,
        ms: u32,
    },
    Unhold,
    StandBy {
        event: usize,
        job: usize,
        ms: u32,
        file: String,
    },
    Whole {
        id: u64,
        handles: [usize; 6],
    },
}

/// One protocol line, or None for anything else.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse(line: &str) -> Option<Message> {
    // A path can hold spaces, so it is the rest of its line.
    if let Some(rest) = line.strip_prefix("standby ") {
        let mut parts = rest.splitn(4, ' ');
        return Some(Message::StandBy {
            event: parts.next()?.parse().ok()?,
            job: parts.next()?.parse().ok()?,
            ms: parts.next()?.parse().ok()?,
            file: parts.next().filter(|f| !f.is_empty())?.into(),
        });
    }
    let mut words = line.split_ascii_whitespace();
    let message = match words.next()? {
        "pane" => Message::Pane {
            id: words.next()?.parse().ok()?,
            job: words.next()?.parse().ok()?,
            shell: words.next()?.parse().ok()?,
            host: words.next()?.parse().ok()?,
        },
        "release" => Message::Release {
            id: words.next()?.parse().ok()?,
        },
        "keep" => match words.next()? {
            "0" => Message::Keep(false),
            "1" => Message::Keep(true),
            _ => return None,
        },
        "disarm" => Message::Disarm,
        "hold" => Message::Hold {
            event: words.next()?.parse().ok()?,
            ms: words.next()?.parse().ok()?,
        },
        "unhold" => Message::Unhold,
        "whole" => {
            let id = words.next()?.parse().ok()?;
            let mut handles = [0; 6];
            for handle in &mut handles {
                *handle = words.next()?.parse().ok().filter(|h| *h != 0)?;
            }
            Message::Whole { id, handles }
        }
        _ => return None,
    };
    words.next().is_none().then_some(message)
}

/// The file the next daemon reads after a crash: what `holdPanes` has a daemon
/// that leaves on purpose write (src/daemon/paneHandover.ts), with the panes
/// named by their shells' pids alone.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn left_behind(pid: u32, created: u64, event: usize, panes: &[(u32, [usize; 6])]) -> String {
    let panes: Vec<String> = panes
        .iter()
        .map(|(shell, handles)| {
            let handles = handles.map(|h| format!("\"{h}\"")).join(",");
            format!("{{\"pid\":{shell},\"handles\":[{handles}]}}")
        })
        .collect();
    format!(
        "{{\"version\":1,\"crashed\":true,\"holder\":{{\"pid\":{pid},\"created\":\"{created}\",\"event\":\"{event}\"}},\"panes\":[{}]}}",
        panes.join(",")
    )
}

/// The subcommand's exit code.
pub fn run(args: &[OsString]) -> i32 {
    let arg = |i: usize| args.get(i).and_then(|a| a.to_str());
    if arg(0) != Some(PROTOCOL) {
        eprintln!("wmux-native pane-reaper: protocol {PROTOCOL} expected");
        return 1;
    }
    let Some(daemon) = arg(1).and_then(|a| a.parse::<u32>().ok()) else {
        eprintln!("wmux-native pane-reaper: the daemon's pid expected");
        return 1;
    };
    #[cfg(windows)]
    {
        windows::serve(std::io::stdin().lock(), daemon)
    }
    #[cfg(not(windows))]
    {
        let _ = daemon;
        eprintln!("wmux-native pane-reaper: Windows only");
        1
    }
}

#[cfg(windows)]
mod windows {
    use super::{left_behind, parse, Message};
    use crate::pane_stop_plan::run_stop;
    use crate::pane_stop_win::{end_members, JobLimit, RawJob, WinStop};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::io::BufRead;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    type Handle = *mut c_void;

    /// JobObjectBasicAccountingInformation, readable with JOB_OBJECT_QUERY.
    const JOB_BASIC_ACCOUNTING_INFORMATION: u32 = 1;
    /// sizeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION), in u64 words: the job
    /// calls want the struct's own 8-byte alignment.
    const BASIC_ACCOUNTING_INFORMATION_WORDS: usize = 48 / 8;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_OBJECT_0: u32 = 0;
    /// How long a daemon whose pipe closed is given to finish ending: its
    /// handles close while it is torn down, before it reads as exited.
    const DAEMON_END_WAIT_MS: u32 = 5_000;
    /// The most the crash stop of every pane may take. Past it this process
    /// exits, and the jobs it had not reached end as before the reaper.
    const STOP_DEADLINE: Duration = Duration::from_secs(30);

    #[link(name = "kernel32")]
    extern "system" {
        fn CloseHandle(handle: Handle) -> i32;
        fn GetLastError() -> u32;
        fn GetProcessId(process: Handle) -> u32;
        fn GetCurrentProcess() -> Handle;
        fn GetProcessTimes(
            process: Handle,
            creation: *mut u32,
            exit: *mut u32,
            kernel: *mut u32,
            user: *mut u32,
        ) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
        fn QueryInformationJobObject(
            job: Handle,
            class: u32,
            info: *mut c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
    }

    /// A handle this process was given or opened, closed on drop.
    struct Owned(Handle);

    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Built only after its object type is checked, so a stray value never
    /// closes a handle of ours.
    fn job(value: usize) -> Option<Arc<RawJob>> {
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
        // SAFETY: a job handle the daemon duplicated into this process for it alone.
        (ok != 0).then(|| Arc::new(unsafe { RawJob::adopt(handle) }))
    }

    fn process(value: usize) -> Option<(Owned, u32)> {
        let handle = value as Handle;
        let pid = unsafe { GetProcessId(handle) };
        (pid != 0).then_some((Owned(handle), pid))
    }

    struct Pane {
        job: Arc<RawJob>,
        /// Held so the shell's pid cannot change hands while the pane is held.
        shell: Owned,
        shell_pid: u32,
        host: Option<u32>,
        /// Held from the handoff, so the recorded host's pid cannot name
        /// another process by the time a crash stop compares it.
        _host: Option<Owned>,
        /// Everything the next daemon needs to go on with it (`whole`).
        whole: Option<[Owned; 6]>,
    }

    struct StandBy {
        taken: Owned,
        job: Option<Arc<RawJob>>,
        ms: u32,
        file: String,
    }

    /// Keep the whole panes of a daemon that crashed for the next one. Whether
    /// one took them.
    fn left_to_the_next(by: &StandBy, panes: &HashMap<u64, Pane>) -> bool {
        let whole: Vec<_> = panes
            .values()
            .filter_map(|pane| Some((pane, pane.whole.as_ref()?)))
            .collect();
        if told_to_end(&by.file) || whole.is_empty() {
            return false;
        }
        let Some(created) = created_now() else {
            return false;
        };
        let left: Vec<_> = whole
            .iter()
            .map(|(pane, handles)| (pane.shell_pid, std::array::from_fn(|i| handles[i].0 as usize)))
            .collect();
        let text = left_behind(std::process::id(), created, by.taken.0 as usize, &left);
        // Written whole beside it first: a cut file must not read as fewer panes.
        let beside = format!("{}.tmp", by.file);
        let written = std::fs::write(&beside, text).and_then(|()| std::fs::rename(&beside, &by.file));
        if let Err(e) = written {
            eprintln!("wmux-native pane-reaper: {}: {e}", by.file);
            return false;
        }
        eprintln!(
            "wmux-native pane-reaper: the daemon crashed; {} pane(s) wait for the next one",
            left.len()
        );
        if let Some(job) = &by.job {
            let hosts: Vec<u32> = whole
                .iter()
                .map(|(_, handles)| unsafe { GetProcessId(handles[1].0) })
                .collect();
            end_members(job, &hosts);
        }
        if taken_in_time(&by.taken, by.ms, Some(&by.file)) {
            // Their console hosts are still in the crashed daemon's job.
            if let Some(job) = &by.job {
                job.clear();
            }
            return true;
        }
        eprintln!("wmux-native pane-reaper: no daemon took the panes over");
        false
    }

    /// `<file>.end`: the app stops every pane, whether a daemon runs or not.
    fn told_to_end(file: &str) -> bool {
        std::fs::remove_file(format!("{file}.end")).is_ok()
    }

    /// Whether the next daemon signals within `ms` that it took the panes. Who
    /// removes the file has them (takePanes): a daemon that did so in time gets
    /// as long again to finish, and one that comes later finds nothing.
    fn taken_in_time(taken: &Owned, ms: u32, file: Option<&str>) -> bool {
        let limit = Duration::from_millis(ms.into());
        let mut until = Instant::now() + limit;
        // Neither removed nor gone: another program has it open. For as long again too.
        let give_up = until + limit;
        let mut being_taken = false;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let slice = left.min(Duration::from_millis(250)).as_millis() as u32;
            if unsafe { WaitForSingleObject(taken.0, slice) } == WAIT_OBJECT_0 {
                return true;
            }
            if file.is_some_and(told_to_end) {
                let _ = file.map(std::fs::remove_file);
                return false;
            }
            if !left.is_zero() {
                continue;
            }
            let Some(file) = file.filter(|_| !being_taken) else {
                return false;
            };
            match std::fs::remove_file(file) {
                Ok(()) => return false,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    being_taken = true;
                    until = Instant::now() + limit;
                }
                Err(_) if Instant::now() < give_up => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => return false,
            }
        }
    }

    /// This process's creation time (a FILETIME).
    fn created_now() -> Option<u64> {
        let mut times = [[0u32; 2]; 4];
        let [creation, exit, kernel, user] = &mut times;
        let ok = unsafe {
            GetProcessTimes(
                GetCurrentProcess(),
                creation.as_mut_ptr(),
                exit.as_mut_ptr(),
                kernel.as_mut_ptr(),
                user.as_mut_ptr(),
            )
        };
        (ok != 0).then_some(u64::from(times[0][1]) << 32 | u64::from(times[0][0]))
    }

    pub(super) fn serve(input: impl BufRead, daemon_pid: u32) -> i32 {
        // Opened by pid while the daemon that started this process still
        // runs, so the pid names it. If it cannot be opened, this exits and
        // the panes keep the behaviour they had before the reaper.
        let daemon = unsafe { OpenProcess(SYNCHRONIZE, 0, daemon_pid) };
        if daemon.is_null() {
            eprintln!("wmux-native pane-reaper: daemon {daemon_pid}: open error {}", unsafe {
                GetLastError()
            });
            return 1;
        }
        let daemon = Owned(daemon);
        let mut panes: HashMap<u64, Pane> = HashMap::new();
        let mut keep = false;
        let mut held: Option<(Owned, u32)> = None;
        let mut stand_by: Option<StandBy> = None;
        for line in input.lines() {
            let Ok(line) = line else { break };
            match parse(&line) {
                Some(Message::Pane {
                    id,
                    job: j,
                    shell,
                    host,
                }) => {
                    // A value that is not the type it claims to be is left
                    // alone: closing it could close a handle of ours.
                    let (Some(job), Some((shell, shell_pid))) = (job(j), process(shell)) else {
                        eprintln!("wmux-native pane-reaper: pane {id}: not a job and a process");
                        continue;
                    };
                    let host = (host != 0).then_some(host);
                    // The daemon's own pid is held by `daemon` already.
                    let held_host = host
                        .filter(|&h| h != daemon_pid)
                        .map(|h| unsafe { OpenProcess(SYNCHRONIZE, 0, h) })
                        .filter(|h| !h.is_null())
                        .map(Owned);
                    panes.insert(
                        id,
                        Pane {
                            job,
                            shell,
                            shell_pid,
                            host,
                            _host: held_host,
                            whole: None,
                        },
                    );
                }
                Some(Message::Release { id }) => {
                    panes.remove(&id);
                }
                Some(Message::Keep(on)) => keep = on,
                Some(Message::Hold { event, ms }) => held = Some((Owned(event as Handle), ms)),
                Some(Message::Unhold) => held = None,
                Some(Message::StandBy {
                    event,
                    job: j,
                    ms,
                    file,
                }) => {
                    stand_by = Some(StandBy {
                        taken: Owned(event as Handle),
                        job: job(j),
                        ms,
                        file,
                    });
                }
                Some(Message::Whole { id, handles }) => {
                    let handles = handles.map(|h| Owned(h as Handle));
                    if let Some(pane) = panes.get_mut(&id) {
                        pane.whole = Some(handles);
                    }
                }
                Some(Message::Disarm) => {
                    // The daemon cleared them already; a clear it was refused
                    // gets one more try here.
                    for (id, pane) in &panes {
                        if !pane.job.clear() {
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
        if unsafe { WaitForSingleObject(daemon.0, DAEMON_END_WAIT_MS) } != WAIT_OBJECT_0 {
            // The daemon dropped this copy and holds its panes itself.
            return 0;
        }
        if let Some((taken, ms)) = held {
            let file = stand_by.as_ref().map(|by| by.file.as_str());
            if taken_in_time(&taken, ms, file) {
                return 0;
            }
            eprintln!("wmux-native pane-reaper: no daemon took the panes over");
        } else if let Some(by) = &stand_by {
            if left_to_the_next(by, &panes) {
                return 0;
            }
        }
        std::thread::spawn(|| {
            std::thread::sleep(STOP_DEADLINE);
            eprintln!("wmux-native pane-reaper: the crash stop ran past its deadline");
            std::process::exit(1);
        });
        for (id, pane) in &panes {
            let mut ops = WinStop::crashed(pane.job.clone(), pane.shell.0, daemon_pid, pane.host);
            let report = run_stop(&mut ops, pane.shell_pid, keep);
            eprintln!(
                "wmux-native pane-reaper: pane {id}: stopped {:?}, spared {:?}, listed {}, limit cleared {}",
                report.stopped, report.spared, report.listed, report.limit_cleared
            );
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
            parse("pane 7 412 416 5120"),
            Some(Message::Pane {
                id: 7,
                job: 412,
                shell: 416,
                host: 5120
            })
        );
        assert_eq!(parse("release 7"), Some(Message::Release { id: 7 }));
        assert_eq!(parse("keep 1"), Some(Message::Keep(true)));
        assert_eq!(parse("keep 0"), Some(Message::Keep(false)));
        assert_eq!(parse("disarm"), Some(Message::Disarm));
        assert_eq!(parse("hold 88 60000"), Some(Message::Hold { event: 88, ms: 60_000 }));
        assert_eq!(parse("unhold"), Some(Message::Unhold));
        assert_eq!(
            parse(r"standby 88 0 60000 C:\Users\김 우영\.wmux\pane-handover.json"),
            Some(Message::StandBy {
                event: 88,
                job: 0,
                ms: 60_000,
                file: r"C:\Users\김 우영\.wmux\pane-handover.json".into(),
            })
        );
        assert_eq!(
            parse("whole 7 1 2 3 4 5 6"),
            Some(Message::Whole {
                id: 7,
                handles: [1, 2, 3, 4, 5, 6]
            })
        );
    }

    #[test]
    fn names_the_panes_a_crash_left() {
        assert_eq!(
            left_behind(9, 77, 88, &[(5, [1, 2, 3, 4, 5, 6]), (6, [7; 6])]),
            r#"{"version":1,"crashed":true,"holder":{"pid":9,"created":"77","event":"88"},"panes":[{"pid":5,"handles":["1","2","3","4","5","6"]},{"pid":6,"handles":["7","7","7","7","7","7"]}]}"#
        );
    }

    #[test]
    fn refuses_anything_else() {
        for line in [
            "",
            "pane",
            "pane 7 412 416",
            "pane 7 412 416 0 9",
            "pane -1 412 416 0",
            "pane 7 0x19c 416 0",
            "release",
            "release x",
            "keep",
            "keep yes",
            "keep 1 1",
            "disarm now",
            "stop 7",
            "hold",
            "hold 88",
            "hold 88 -1",
            "hold 88 5 5",
            "unhold 1",
            "standby 88 0 60000",
            "standby 88 0 60000 ",
            "standby 88 x 60000 C:\\a",
            "whole 7 1 2 3 4 5",
            "whole 7 1 2 3 4 5 0",
            "whole 7 1 2 3 4 5 6 7",
        ] {
            assert_eq!(parse(line), None, "{line:?}");
        }
    }

    #[test]
    fn another_protocol_or_no_daemon_exits_at_once() {
        assert_eq!(run(&[OsString::from("2"), OsString::from("40")]), 1);
        assert_eq!(run(&[OsString::from(PROTOCOL)]), 1);
        assert_eq!(run(&[OsString::from(PROTOCOL), OsString::from("x")]), 1);
        assert_eq!(run(&[]), 1);
    }
}
