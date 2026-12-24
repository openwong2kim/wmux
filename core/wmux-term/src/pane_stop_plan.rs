//! Which processes a pane's close stops on Windows, and which it leaves
//! running (#3768).
//!
//! Each pane's shell runs in its own job object, so the job's process list is
//! exactly what the pane started. This module decides, from facts the caller
//! has already read about each member, which members to stop, and runs the
//! stop through a small set of system operations (`StopOps`), so the rules
//! and the order are tested on every OS.
//!
//! A member is left running when it:
//! - has a GUI-subsystem image (PE `Subsystem == 2`);
//! - owns a visible top-level window;
//! - has a console of its own (not the pane's), unless its console window is
//!   seen, and seen hidden: a program started hidden is a background one;
//! - descends from a member left running for any of these reasons.
//!
//! Any fact the caller could not read counts toward keeping. The shell itself
//! is always stopped; the caller ends it and closes the pseudoconsole first,
//! so programs attached to the pane's console get its close event, as in a
//! terminal's tab close.
//!
//! With the "keep background processes" setting on, the close event is all
//! they get, and every other member is left running. After a daemon crash the
//! console is gone and sends none, so the stop ends those programs itself.

use std::collections::HashMap;
use std::time::Duration;

/// `IMAGE_SUBSYSTEM_WINDOWS_GUI`.
pub(crate) const SUBSYSTEM_GUI: u16 = 2;

/// How long attached programs get to end on the console's close event before
/// the rest is terminated. The same grace as a POSIX pane close.
pub(crate) const GRACE: Duration = Duration::from_secs(2);

/// Which console a member is attached to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Console {
    /// The pane's own pseudoconsole.
    Pane,
    /// No console at all (a detached process, or a GUI program).
    Detached,
    /// A console of its own. Not `shown` only when its console window was
    /// seen hidden, with no visible window beside it.
    Own { shown: bool },
}

/// What the caller read about one member of the pane's job.
#[derive(Debug, Clone, Default)]
pub(crate) struct Member {
    pub pid: u32,
    pub parent_pid: u32,
    /// Creation time (FILETIME ticks). A parent link counts only when the
    /// parent was created no later than the child, so a reused parent pid
    /// never links two unrelated processes.
    pub created: u64,
    /// PE subsystem of the image; `None` when it could not be read.
    pub subsystem: Option<u16>,
    /// Owns a visible top-level window; `None` when windows could not be
    /// enumerated.
    pub visible_window: Option<bool>,
    /// `None` when it could not be read.
    pub console: Option<Console>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SpareReason {
    Gui,
    VisibleWindow,
    OwnConsole,
    /// A fact needed to decide could not be read.
    Unreadable,
    /// Descends from this spared member.
    UnderSpared(u32),
    /// The "keep background processes" setting, or a clean daemon exit.
    Kept,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct StopPlan {
    /// Members to stop, the shell included, in member order.
    pub stop: Vec<u32>,
    /// Members left running, in member order.
    pub spare: Vec<(u32, SpareReason)>,
}

/// A member's own reason to be spared, from its facts alone.
fn own_reason(m: &Member) -> Option<SpareReason> {
    let (Some(subsystem), Some(visible), Some(console)) =
        (m.subsystem, m.visible_window, m.console)
    else {
        return Some(SpareReason::Unreadable);
    };
    if subsystem == SUBSYSTEM_GUI {
        Some(SpareReason::Gui)
    } else if visible {
        Some(SpareReason::VisibleWindow)
    } else if console == (Console::Own { shown: true }) {
        Some(SpareReason::OwnConsole)
    } else {
        None
    }
}

/// Decide the stop for the members of one pane's job. `shell` is the pane's
/// shell pid; it is always stopped and never spreads a spare.
pub(crate) fn plan_stop(members: &[Member], shell: u32) -> StopPlan {
    plan_stop_keeping(members, shell, &[])
}

/// `plan_stop`, with members already spared by an earlier read: each one in
/// `kept` (pid, creation time, reason) that is still the same process keeps
/// its reason, and so does its subtree, whatever its facts read now.
fn plan_stop_keeping(members: &[Member], shell: u32, kept: &[(u32, u64, SpareReason)]) -> StopPlan {
    let by_pid: HashMap<u32, &Member> = members.iter().map(|m| (m.pid, m)).collect();
    // The member's parent within the job, when the link is genuine.
    let parent_of = |m: &Member| -> Option<&Member> {
        by_pid
            .get(&m.parent_pid)
            .copied()
            .filter(|p| p.pid != m.pid && p.created <= m.created)
    };
    let direct: HashMap<u32, SpareReason> = members
        .iter()
        .filter(|m| m.pid != shell)
        .filter_map(|m| {
            let earlier = kept
                .iter()
                .find(|&&(pid, created, _)| pid == m.pid && created == m.created)
                .map(|&(_, _, reason)| reason);
            earlier.or_else(|| own_reason(m)).map(|r| (m.pid, r))
        })
        .collect();

    let mut plan = StopPlan::default();
    for m in members {
        if m.pid == shell {
            plan.stop.push(m.pid);
            continue;
        }
        if let Some(&reason) = direct.get(&m.pid) {
            plan.spare.push((m.pid, reason));
            continue;
        }
        // Walk up the genuine parent links; the bound guards against a loop
        // of equal creation times.
        let mut under = None;
        let mut cur = m;
        for _ in 0..members.len() {
            let Some(p) = parent_of(cur) else { break };
            if p.pid != shell && direct.contains_key(&p.pid) {
                under = Some(p.pid);
                break;
            }
            cur = p;
        }
        match under {
            Some(pid) => plan.spare.push((m.pid, SpareReason::UnderSpared(pid))),
            None => plan.stop.push(m.pid),
        }
    }
    plan
}

/// Whether a console host is the pane's own pseudoconsole. Seen both ways
/// (#3776): the host is the daemon process itself, or a conhost/OpenConsole
/// the daemon started. `recorded` is the host read at the pane's spawn, which
/// still names it once a crash has ended it. `host_parent` is None when the
/// host cannot be read.
pub(crate) fn is_pane_host(
    host: u32,
    host_parent: Option<u32>,
    daemon: u32,
    recorded: Option<u32>,
) -> bool {
    host == daemon || recorded == Some(host) || host_parent == Some(daemon)
}

/// The PE subsystem from the start of an image file. `None` for anything that
/// is not a well-formed PE32 or PE32+ header within `head`.
pub(crate) fn pe_subsystem(head: &[u8]) -> Option<u16> {
    let u16_at = |at: usize| -> Option<u16> {
        Some(u16::from_le_bytes(
            head.get(at..at.checked_add(2)?)?.try_into().ok()?,
        ))
    };
    if head.get(0..2)? != b"MZ" {
        return None;
    }
    let pe = u32::from_le_bytes(head.get(0x3c..0x40)?.try_into().ok()?) as usize;
    if head.get(pe..pe.checked_add(4)?)? != b"PE\0\0" {
        return None;
    }
    // COFF header is 20 bytes; the optional header follows it.
    let opt = pe.checked_add(24)?;
    match u16_at(opt)? {
        0x10b | 0x20b => {}
        _ => return None,
    }
    // Subsystem sits at offset 68 of the optional header in both formats.
    u16_at(opt.checked_add(68)?)
}

/// The system operations a stop needs, on one pane's job.
pub(crate) trait StopOps {
    /// Clear KILL_ON_JOB_CLOSE, so closing the job's last handle ends nothing.
    /// False when it was refused.
    fn clear_kill_on_close(&mut self) -> bool;
    /// Keep the job open for the daemon's life: its limit is still set, and
    /// its last handle closing would end every member.
    fn pin_job(&mut self);
    /// The job's members and their facts; `None` when the list is unreadable.
    fn read_members(&mut self) -> Option<Vec<Member>>;
    /// End the shell (if it still runs) and close the pseudoconsole.
    fn end_shell(&mut self);
    /// Wait until each of these members has exited, or `grace` has passed.
    fn wait_exit(&mut self, members: &[(u32, u64)], grace: Duration);
    /// Terminate a member, only while `pid` still names the process created
    /// at `created`. Whether it was terminated.
    fn terminate(&mut self, pid: u32, created: u64) -> bool;
    /// Whether the pane's console ended with a crashed daemon: `end_shell`
    /// then has none to close, and no member gets its close event.
    fn console_gone(&self) -> bool;
}

// Read by the tests; the transport has no log line for it yet.
#[allow(dead_code)]
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct StopReport {
    /// Members that ended: on the console's close event or terminated.
    pub stopped: Vec<u32>,
    pub spared: Vec<(u32, SpareReason)>,
    /// False when the limit could not be cleared (the job is pinned open).
    pub limit_cleared: bool,
    /// False when the member list could not be read: nothing past the shell
    /// was stopped.
    pub listed: bool,
}

/// Stop one pane's job. `keep`: end only the shell and, by the console's close
/// event, what is attached to it (the "keep background processes" setting, or
/// a clean daemon exit).
pub(crate) fn run_stop(ops: &mut dyn StopOps, shell: u32, keep: bool) -> StopReport {
    let mut report = StopReport {
        limit_cleared: ops.clear_kill_on_close(),
        ..StopReport::default()
    };
    if !report.limit_cleared {
        ops.pin_job();
    }
    if keep {
        let members = ops.read_members();
        ops.end_shell();
        report.listed = members.is_some();
        let members = members.unwrap_or_default();
        // After a crash the close event never comes: end what it would have
        // ended, but nothing a stop with the setting off leaves running.
        let stoppable = if ops.console_gone() {
            plan_stop(&members, shell).stop
        } else {
            Vec::new()
        };
        for m in members.iter().filter(|m| m.pid != shell) {
            if m.console != Some(Console::Pane) || !stoppable.contains(&m.pid) {
                report.spared.push((m.pid, SpareReason::Kept));
            } else if ops.terminate(m.pid, m.created) {
                report.stopped.push(m.pid);
            } else {
                report.spared.push((m.pid, SpareReason::Unreadable));
            }
        }
        return report;
    }
    // Classified before the shell ends: a member's parent link to the shell
    // is still readable then.
    let first = ops.read_members();
    ops.end_shell();
    let Some(first) = first else {
        return report;
    };
    let first_plan = plan_stop(&first, shell);
    let candidates: Vec<(u32, u64)> = first
        .iter()
        .filter(|m| m.pid != shell && first_plan.stop.contains(&m.pid))
        .map(|m| (m.pid, m.created))
        .collect();
    if !candidates.is_empty() {
        ops.wait_exit(&candidates, GRACE);
    }
    // Read again: a window may have appeared during the grace.
    let Some(second) = ops.read_members() else {
        report.spared = candidates
            .iter()
            .map(|&(pid, _)| (pid, SpareReason::Unreadable))
            .collect();
        return report;
    };
    report.listed = true;
    // A member that exited during the grace still links its children to a
    // member left running: it stays in the second plan by its first facts
    // (it had no reason of its own to be spared, or its subtree would not
    // be among the candidates). Not where its pid already names another
    // process.
    let mut linked = second.clone();
    for m in &first {
        if !second.iter().any(|n| n.pid == m.pid) {
            linked.push(m.clone());
        }
    }
    // A member spared by the first read stays spared, with its subtree: a
    // window it closed during the grace does not expose a child it started.
    let kept: Vec<(u32, u64, SpareReason)> = first_plan
        .spare
        .iter()
        .filter_map(|&(pid, reason)| {
            let m = first.iter().find(|m| m.pid == pid)?;
            Some((pid, m.created, reason))
        })
        .collect();
    let second_plan = plan_stop_keeping(&linked, shell, &kept);
    let first_ids: Vec<(u32, u64)> = first.iter().map(|m| (m.pid, m.created)).collect();
    // Also a member that joined during the grace (a worker restarting
    // itself), classified like the rest.
    let joined: Vec<(u32, u64)> = second
        .iter()
        .filter(|m| m.pid != shell && !first_ids.contains(&(m.pid, m.created)))
        .map(|m| (m.pid, m.created))
        .collect();
    for &(pid, created) in candidates.iter().chain(&joined) {
        let now = second.iter().find(|m| m.pid == pid && m.created == created);
        match now {
            None => report.stopped.push(pid),
            Some(_) if second_plan.stop.contains(&pid) => {
                if ops.terminate(pid, created) {
                    report.stopped.push(pid);
                } else {
                    report.spared.push((pid, SpareReason::Unreadable));
                }
            }
            Some(_) => {}
        }
    }
    for &(pid, reason) in &second_plan.spare {
        let present = second.iter().any(|m| m.pid == pid);
        if present && !report.spared.iter().any(|&(p, _)| p == pid) {
            report.spared.push((pid, reason));
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL: u32 = 100;

    #[test]
    fn a_host_that_is_the_daemon_is_the_pane_console() {
        assert!(is_pane_host(40, None, 40, None));
        assert!(is_pane_host(40, Some(4), 40, Some(40)));
    }

    #[test]
    fn a_host_the_daemon_started_is_the_pane_console() {
        assert!(is_pane_host(52, Some(40), 40, None));
    }

    #[test]
    fn the_host_recorded_at_spawn_is_the_pane_console_after_a_crash() {
        // The host ended with the daemon, so its parent cannot be read.
        assert!(is_pane_host(52, None, 40, Some(52)));
    }

    #[test]
    fn any_other_host_is_not() {
        assert!(!is_pane_host(52, Some(7), 40, Some(60)));
        assert!(!is_pane_host(52, None, 40, None));
    }

    fn member(pid: u32, parent: u32, created: u64, subsystem: u16, console: Console) -> Member {
        Member {
            pid,
            parent_pid: parent,
            created,
            subsystem: Some(subsystem),
            visible_window: Some(false),
            console: Some(console),
        }
    }

    fn console_app(pid: u32, parent: u32, created: u64) -> Member {
        member(pid, parent, created, 3, Console::Pane)
    }

    fn shell() -> Member {
        console_app(SHELL, 1, 10)
    }

    #[test]
    fn programs_on_the_pane_console_or_detached_are_stopped() {
        let members = [
            shell(),
            console_app(200, SHELL, 20),
            member(300, SHELL, 30, 3, Console::Detached),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 200, 300]);
        assert!(plan.spare.is_empty());
    }

    #[test]
    fn a_gui_program_and_its_children_are_spared() {
        let members = [
            shell(),
            member(200, SHELL, 20, SUBSYSTEM_GUI, Console::Detached),
            console_app(300, 200, 30),
            member(400, 300, 40, 3, Console::Detached),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL]);
        assert_eq!(
            plan.spare,
            vec![
                (200, SpareReason::Gui),
                (300, SpareReason::UnderSpared(200)),
                (400, SpareReason::UnderSpared(200)),
            ]
        );
    }

    #[test]
    fn a_program_with_its_own_shown_console_is_spared_and_a_hidden_one_stopped() {
        // `start cmd`: a console of its own, shown or handed to a terminal.
        let members = [
            shell(),
            member(200, SHELL, 20, 3, Console::Own { shown: true }),
            console_app(220, 200, 22),
            // Started hidden (Start-Process -WindowStyle Hidden).
            member(300, SHELL, 30, 3, Console::Own { shown: false }),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 300]);
        assert_eq!(
            plan.spare,
            vec![
                (200, SpareReason::OwnConsole),
                (220, SpareReason::UnderSpared(200)),
            ]
        );
    }

    #[test]
    fn a_visible_window_spares_a_console_program() {
        let mut python = console_app(200, SHELL, 20);
        python.visible_window = Some(true);
        let plan = plan_stop(&[shell(), python], SHELL);
        assert_eq!(plan.stop, vec![SHELL]);
        assert_eq!(plan.spare, vec![(200, SpareReason::VisibleWindow)]);
    }

    #[test]
    fn any_unread_fact_spares_the_member_and_its_subtree() {
        for unread in 0..3 {
            let mut m = console_app(200, SHELL, 20);
            match unread {
                0 => m.subsystem = None,
                1 => m.visible_window = None,
                _ => m.console = None,
            }
            let child = console_app(300, 200, 30);
            let plan = plan_stop(&[shell(), m, child], SHELL);
            assert_eq!(plan.stop, vec![SHELL], "unread fact {unread}");
            assert_eq!(
                plan.spare,
                vec![
                    (200, SpareReason::Unreadable),
                    (300, SpareReason::UnderSpared(200))
                ],
                "unread fact {unread}"
            );
        }
    }

    #[test]
    fn the_shell_is_always_stopped_and_does_not_spread_a_spare() {
        let mut gui_shell = shell();
        gui_shell.subsystem = Some(SUBSYSTEM_GUI);
        gui_shell.visible_window = Some(true);
        let members = [gui_shell, console_app(200, SHELL, 20)];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 200]);
        assert!(plan.spare.is_empty());
    }

    #[test]
    fn a_reused_parent_pid_does_not_link_to_a_spared_member() {
        // 300's real parent exited; pid 200 was reused later by a GUI program.
        let members = [
            shell(),
            member(200, SHELL, 50, SUBSYSTEM_GUI, Console::Detached),
            console_app(300, 200, 30),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 300]);
        assert_eq!(plan.spare, vec![(200, SpareReason::Gui)]);
    }

    #[test]
    fn a_parent_loop_with_equal_times_terminates() {
        let members = [
            shell(),
            console_app(200, 300, 20),
            console_app(300, 200, 20),
        ];
        assert_eq!(plan_stop(&members, SHELL).stop, vec![SHELL, 200, 300]);
    }

    #[test]
    fn a_member_whose_parent_left_the_job_stands_on_its_own_facts() {
        let members = [shell(), console_app(300, 999, 30)];
        assert_eq!(plan_stop(&members, SHELL).stop, vec![SHELL, 300]);
    }

    fn pe_image(magic: u16, subsystem: u16) -> Vec<u8> {
        let pe = 0x80usize;
        let mut b = vec![0u8; pe + 24 + 96];
        b[0..2].copy_from_slice(b"MZ");
        b[0x3c..0x40].copy_from_slice(&(pe as u32).to_le_bytes());
        b[pe..pe + 4].copy_from_slice(b"PE\0\0");
        b[pe + 24..pe + 26].copy_from_slice(&magic.to_le_bytes());
        b[pe + 24 + 68..pe + 24 + 70].copy_from_slice(&subsystem.to_le_bytes());
        b
    }

    #[test]
    fn pe_subsystem_reads_pe32_and_pe32_plus() {
        assert_eq!(pe_subsystem(&pe_image(0x10b, 2)), Some(2));
        assert_eq!(pe_subsystem(&pe_image(0x20b, 3)), Some(3));
    }

    #[test]
    fn pe_subsystem_refuses_a_malformed_or_short_header() {
        assert_eq!(pe_subsystem(&[]), None);
        assert_eq!(pe_subsystem(b"MZ"), None);
        let mut bad_mz = pe_image(0x20b, 2);
        bad_mz[0] = b'X';
        assert_eq!(pe_subsystem(&bad_mz), None);
        let mut bad_sig = pe_image(0x20b, 2);
        bad_sig[0x80] = b'X';
        assert_eq!(pe_subsystem(&bad_sig), None);
        assert_eq!(pe_subsystem(&pe_image(0x107, 2)), None);
        // Cut before the subsystem field.
        let full = pe_image(0x20b, 2);
        assert_eq!(pe_subsystem(&full[..0x80 + 24 + 69]), None);
        // e_lfanew pointing past the buffer, or near u32::MAX.
        let mut far = pe_image(0x20b, 2);
        far[0x3c..0x40].copy_from_slice(&0xffff_fff0u32.to_le_bytes());
        assert_eq!(pe_subsystem(&far), None);
    }

    /// A scripted job: each read returns the next snapshot; every call is
    /// logged in order.
    #[derive(Default)]
    struct FakeOps {
        clear_ok: bool,
        console_gone: bool,
        reads: Vec<Option<Vec<Member>>>,
        refuse_terminate: Vec<u32>,
        log: Vec<String>,
    }

    impl StopOps for FakeOps {
        fn clear_kill_on_close(&mut self) -> bool {
            self.log.push("clear".into());
            self.clear_ok
        }
        fn pin_job(&mut self) {
            self.log.push("pin".into());
        }
        fn read_members(&mut self) -> Option<Vec<Member>> {
            self.log.push("read".into());
            if self.reads.is_empty() {
                None
            } else {
                self.reads.remove(0)
            }
        }
        fn end_shell(&mut self) {
            self.log.push("end_shell".into());
        }
        fn wait_exit(&mut self, members: &[(u32, u64)], grace: Duration) {
            assert_eq!(grace, GRACE);
            let pids: Vec<String> = members.iter().map(|m| m.0.to_string()).collect();
            self.log.push(format!("wait {}", pids.join(",")));
        }
        fn terminate(&mut self, pid: u32, _created: u64) -> bool {
            self.log.push(format!("terminate {pid}"));
            !self.refuse_terminate.contains(&pid)
        }
        fn console_gone(&self) -> bool {
            self.console_gone
        }
    }

    fn gui(pid: u32, parent: u32, created: u64) -> Member {
        member(pid, parent, created, SUBSYSTEM_GUI, Console::Detached)
    }

    #[test]
    fn a_close_clears_the_limit_ends_the_shell_waits_then_terminates_the_rest() {
        let first = vec![
            shell(),
            gui(200, SHELL, 20),
            console_app(300, SHELL, 30),
            console_app(400, SHELL, 40),
        ];
        // 300 ended on the console's close event; 400 is still there.
        let second = vec![gui(200, SHELL, 20), console_app(400, SHELL, 40)];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert_eq!(
            ops.log,
            vec![
                "clear",
                "read",
                "end_shell",
                "wait 300,400",
                "read",
                "terminate 400"
            ]
        );
        assert_eq!(report.stopped, vec![300, 400]);
        assert_eq!(report.spared, vec![(200, SpareReason::Gui)]);
        assert!(report.limit_cleared && report.listed);
    }

    #[test]
    fn a_window_that_appears_during_the_grace_spares_the_member() {
        let first = vec![shell(), console_app(300, SHELL, 30)];
        let mut late = console_app(300, SHELL, 30);
        late.visible_window = Some(true);
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(vec![late])],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert!(!ops.log.iter().any(|l| l.starts_with("terminate")));
        assert!(report.stopped.is_empty());
        assert_eq!(report.spared, vec![(300, SpareReason::VisibleWindow)]);
    }

    #[test]
    fn a_reused_pid_after_the_grace_is_not_terminated() {
        let first = vec![shell(), console_app(300, SHELL, 30)];
        // 300 ended; a new process took its pid (and joined the job): it is
        // judged by its own facts, a GUI program here.
        let second = vec![gui(300, 1, 99)];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert!(!ops.log.iter().any(|l| l.starts_with("terminate")));
        assert_eq!(report.stopped, vec![300]);
    }

    #[test]
    fn keep_ends_only_the_shell() {
        let members = vec![shell(), console_app(300, SHELL, 30), gui(200, SHELL, 20)];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(members)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, true);
        assert_eq!(ops.log, vec!["clear", "read", "end_shell"]);
        assert!(report.stopped.is_empty());
        assert_eq!(
            report.spared,
            vec![(300, SpareReason::Kept), (200, SpareReason::Kept)]
        );
    }

    #[test]
    fn keep_after_a_crash_ends_what_is_on_the_pane_console_and_nothing_else() {
        let mut windowed = console_app(700, SHELL, 70);
        windowed.visible_window = Some(true);
        let mut unread = console_app(800, SHELL, 80);
        unread.console = None;
        let members = vec![
            shell(),
            // An agent at its prompt and a server it started; 320 refuses.
            console_app(300, SHELL, 30),
            console_app(310, 300, 31),
            console_app(320, 300, 32),
            // In the background: detached, hidden, or with a window.
            member(400, SHELL, 40, 3, Console::Detached),
            member(500, SHELL, 50, 3, Console::Own { shown: false }),
            gui(600, SHELL, 60),
            console_app(610, 600, 61),
            windowed,
            unread,
        ];
        let mut ops = FakeOps {
            clear_ok: true,
            console_gone: true,
            reads: vec![Some(members)],
            refuse_terminate: vec![320],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, true);
        assert_eq!(
            ops.log,
            vec![
                "clear",
                "read",
                "end_shell",
                "terminate 300",
                "terminate 310",
                "terminate 320"
            ]
        );
        assert_eq!(report.stopped, vec![300, 310]);
        assert_eq!(
            report.spared,
            vec![
                (320, SpareReason::Unreadable),
                (400, SpareReason::Kept),
                (500, SpareReason::Kept),
                (600, SpareReason::Kept),
                (610, SpareReason::Kept),
                (700, SpareReason::Kept),
                (800, SpareReason::Kept),
            ]
        );
        assert!(report.listed);
    }

    #[test]
    fn a_refused_clear_pins_the_job_open() {
        let mut ops = FakeOps {
            clear_ok: false,
            reads: vec![Some(vec![shell()]), Some(vec![])],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert_eq!(&ops.log[..2], &["clear", "pin"]);
        assert!(!report.limit_cleared);
    }

    #[test]
    fn an_unreadable_list_stops_nothing_past_the_shell() {
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![None],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert_eq!(ops.log, vec!["clear", "read", "end_shell"]);
        assert!(!report.listed);
        // Unreadable after the grace: every candidate is spared.
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(vec![shell(), console_app(300, SHELL, 30)]), None],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert!(!ops.log.iter().any(|l| l.starts_with("terminate")));
        assert_eq!(report.spared, vec![(300, SpareReason::Unreadable)]);
    }

    #[test]
    fn a_refused_terminate_reports_the_member_as_spared() {
        let first = vec![shell(), console_app(300, SHELL, 30)];
        let second = vec![console_app(300, SHELL, 30)];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            refuse_terminate: vec![300],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert!(report.stopped.is_empty());
        assert_eq!(report.spared, vec![(300, SpareReason::Unreadable)]);
    }

    #[test]
    fn a_child_stays_spared_when_its_parent_exits_during_the_grace() {
        // 200 opens a window during the grace; 300 between them exits.
        let first = vec![
            shell(),
            console_app(200, SHELL, 20),
            console_app(300, 200, 30),
            console_app(400, 300, 40),
        ];
        let mut windowed = console_app(200, SHELL, 20);
        windowed.visible_window = Some(true);
        let second = vec![windowed, console_app(400, 300, 40)];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert!(
            !ops.log.iter().any(|l| l.starts_with("terminate")),
            "{:?}",
            ops.log
        );
        assert_eq!(report.stopped, vec![300]);
        assert_eq!(
            report.spared,
            vec![
                (200, SpareReason::VisibleWindow),
                (400, SpareReason::UnderSpared(200))
            ]
        );
    }

    #[test]
    fn a_background_member_that_joined_during_the_grace_is_stopped() {
        let first = vec![shell(), gui(200, SHELL, 20), console_app(300, SHELL, 30)];
        // 300 restarted itself as 500; 200's new child 600 is spared with it.
        let second = vec![
            gui(200, SHELL, 20),
            console_app(500, 300, 50),
            console_app(600, 200, 60),
        ];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert_eq!(ops.log.last().map(String::as_str), Some("terminate 500"));
        assert_eq!(report.stopped, vec![300, 500]);
        assert_eq!(
            report.spared,
            vec![
                (200, SpareReason::Gui),
                (600, SpareReason::UnderSpared(200))
            ]
        );
    }

    #[test]
    fn a_member_spared_first_keeps_its_new_child_after_losing_its_window() {
        let mut windowed = console_app(200, SHELL, 20);
        windowed.visible_window = Some(true);
        let first = vec![shell(), windowed];
        // 200 closed its window during the grace and started 700.
        let second = vec![console_app(200, SHELL, 20), console_app(700, 200, 70)];
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert!(
            !ops.log.iter().any(|l| l.starts_with("terminate")),
            "{:?}",
            ops.log
        );
        assert_eq!(
            report.spared,
            vec![
                (200, SpareReason::VisibleWindow),
                (700, SpareReason::UnderSpared(200))
            ]
        );
    }

    #[test]
    fn after_the_shell_exited_on_its_own_its_children_stand_on_their_own_facts() {
        // `exit`: the shell is no longer a member.
        let first = vec![gui(200, SHELL, 20), console_app(300, SHELL, 30)];
        let second = first.clone();
        let mut ops = FakeOps {
            clear_ok: true,
            reads: vec![Some(first), Some(second)],
            ..FakeOps::default()
        };
        let report = run_stop(&mut ops, SHELL, false);
        assert_eq!(report.stopped, vec![300]);
        assert_eq!(report.spared, vec![(200, SpareReason::Gui)]);
    }
}
