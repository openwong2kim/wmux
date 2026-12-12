//! Which processes a pane's close stops on Windows, and which it leaves
//! running (#3768).
//!
//! Each pane's shell runs in its own job object, so the job's process list is
//! exactly what the pane started. This module decides, from facts the caller
//! has already read about each member, which members to stop. It makes no
//! system calls, so the rules are tested on every OS.
//!
//! A member is left running when it:
//! - has a GUI-subsystem image (PE `Subsystem == 2`);
//! - has its own console: a console-host member (conhost.exe or
//!   OpenConsole.exe) whose parent is that member;
//! - owns a visible top-level window;
//! - descends from a member left running for any of these reasons.
//!
//! Any fact the caller could not read counts toward keeping: an unread image,
//! subsystem or window state leaves the member running. The shell itself is
//! always stopped; the caller ends it first so attached console programs get
//! the console's close event.

// Not wired into the transport yet: only the tests use it.
#![cfg_attr(not(test), allow(dead_code))]

use std::collections::HashMap;

/// `IMAGE_SUBSYSTEM_WINDOWS_GUI`.
pub(crate) const SUBSYSTEM_GUI: u16 = 2;

/// What the caller read about one member of the pane's job.
#[derive(Debug, Clone, Default)]
pub(crate) struct Member {
    pub pid: u32,
    pub parent_pid: u32,
    /// Creation time (FILETIME ticks). A parent link counts only when the
    /// parent was created no later than the child, so a reused parent pid
    /// never links two unrelated processes.
    pub created: u64,
    /// Full image path; `None` when it could not be read.
    pub image: Option<String>,
    /// PE subsystem of the image; `None` when it could not be read.
    pub subsystem: Option<u16>,
    /// Owns a visible top-level window; `None` when windows could not be
    /// enumerated.
    pub visible_window: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SpareReason {
    Gui,
    OwnConsole,
    VisibleWindow,
    /// A fact needed to decide could not be read.
    Unreadable,
    /// Descends from this spared member.
    UnderSpared(u32),
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct StopPlan {
    /// Members to stop, the shell included, in member order.
    pub stop: Vec<u32>,
    /// Members left running, in member order.
    pub spare: Vec<(u32, SpareReason)>,
}

fn is_console_host(image: &str) -> bool {
    let name = image.rsplit(['\\', '/']).next().unwrap_or(image);
    name.eq_ignore_ascii_case("conhost.exe") || name.eq_ignore_ascii_case("openconsole.exe")
}

/// Decide the stop for the members of one pane's job. `shell` is the pane's
/// shell pid; it is always stopped.
pub(crate) fn plan_stop(members: &[Member], shell: u32) -> StopPlan {
    let by_pid: HashMap<u32, &Member> = members.iter().map(|m| (m.pid, m)).collect();
    // The member's parent within the job, when the link is genuine.
    let parent_of = |m: &Member| -> Option<&Member> {
        by_pid
            .get(&m.parent_pid)
            .copied()
            .filter(|p| p.pid != m.pid && p.created <= m.created)
    };

    // Reasons a member is spared on its own facts.
    let mut direct: HashMap<u32, SpareReason> = HashMap::new();
    for m in members.iter().filter(|m| m.pid != shell) {
        let reason = match (&m.image, m.subsystem, m.visible_window) {
            (None, _, _) | (_, None, _) | (_, _, None) => Some(SpareReason::Unreadable),
            (_, Some(SUBSYSTEM_GUI), _) => Some(SpareReason::Gui),
            (_, _, Some(true)) => Some(SpareReason::VisibleWindow),
            _ => None,
        };
        if let Some(reason) = reason {
            direct.insert(m.pid, reason);
        }
    }
    // A console host started for a member gives that member its own console.
    for m in members {
        if m.image.as_deref().is_some_and(is_console_host) {
            if let Some(p) = parent_of(m).filter(|p| p.pid != shell) {
                direct.insert(p.pid, SpareReason::OwnConsole);
            }
        }
    }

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

#[cfg(test)]
mod tests {
    use super::*;

    const SHELL: u32 = 100;

    fn member(pid: u32, parent: u32, created: u64, image: &str, subsystem: u16) -> Member {
        Member {
            pid,
            parent_pid: parent,
            created,
            image: Some(format!("C:\\bin\\{image}")),
            subsystem: Some(subsystem),
            visible_window: Some(false),
        }
    }

    fn shell() -> Member {
        member(SHELL, 1, 10, "pwsh.exe", 3)
    }

    #[test]
    fn a_windowless_console_leftover_is_stopped() {
        let members = [shell(), member(200, SHELL, 20, "node.exe", 3)];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 200]);
        assert!(plan.spare.is_empty());
    }

    #[test]
    fn a_gui_program_and_its_children_are_spared() {
        let members = [
            shell(),
            member(200, SHELL, 20, "notepad.exe", SUBSYSTEM_GUI),
            member(300, 200, 30, "helper.exe", 3),
            member(400, 300, 40, "worker.exe", 3),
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
    fn a_process_with_its_own_console_is_spared() {
        // `start cmd` from the pane: cmd.exe gets a console host of its own.
        let members = [
            shell(),
            member(200, SHELL, 20, "cmd.exe", 3),
            member(210, 200, 21, "conhost.exe", 3),
            member(220, 200, 22, "ping.exe", 3),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL]);
        assert_eq!(
            plan.spare,
            vec![
                (200, SpareReason::OwnConsole),
                (210, SpareReason::UnderSpared(200)),
                (220, SpareReason::UnderSpared(200)),
            ]
        );
    }

    #[test]
    fn openconsole_counts_as_a_console_host_in_any_case() {
        let mut host = member(210, 200, 21, "x", 3);
        host.image = Some("C:\\Program Files\\WT\\OPENCONSOLE.EXE".into());
        let members = [shell(), member(200, SHELL, 20, "cmd.exe", 3), host];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.spare[0], (200, SpareReason::OwnConsole));
    }

    #[test]
    fn a_visible_window_spares_a_console_program() {
        let mut python = member(200, SHELL, 20, "python.exe", 3);
        python.visible_window = Some(true);
        let plan = plan_stop(&[shell(), python], SHELL);
        assert_eq!(plan.stop, vec![SHELL]);
        assert_eq!(plan.spare, vec![(200, SpareReason::VisibleWindow)]);
    }

    #[test]
    fn any_unread_fact_spares_the_member_and_its_subtree() {
        for unread in 0..3 {
            let mut m = member(200, SHELL, 20, "tool.exe", 3);
            match unread {
                0 => m.image = None,
                1 => m.subsystem = None,
                _ => m.visible_window = None,
            }
            let child = member(300, 200, 30, "child.exe", 3);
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
        // A GUI shell, or one with a console host child, is still stopped,
        // and its windowless children are not spared through it.
        let mut gui_shell = shell();
        gui_shell.subsystem = Some(SUBSYSTEM_GUI);
        gui_shell.visible_window = Some(true);
        let members = [
            gui_shell,
            member(150, SHELL, 15, "conhost.exe", 3),
            member(200, SHELL, 20, "node.exe", 3),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 150, 200]);
        assert!(plan.spare.is_empty());
    }

    #[test]
    fn a_reused_parent_pid_does_not_link_to_a_spared_member() {
        // 300's real parent exited; pid 200 was reused later by a GUI program.
        let members = [
            shell(),
            member(200, SHELL, 50, "notepad.exe", SUBSYSTEM_GUI),
            member(300, 200, 30, "server.exe", 3),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 300]);
        assert_eq!(plan.spare, vec![(200, SpareReason::Gui)]);
    }

    #[test]
    fn a_conhost_under_a_reused_pid_gives_no_console() {
        let members = [
            shell(),
            member(200, SHELL, 50, "node.exe", 3),
            member(210, 200, 30, "conhost.exe", 3),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 200, 210]);
    }

    #[test]
    fn a_parent_loop_with_equal_times_terminates() {
        let members = [
            shell(),
            member(200, 300, 20, "a.exe", 3),
            member(300, 200, 20, "b.exe", 3),
        ];
        let plan = plan_stop(&members, SHELL);
        assert_eq!(plan.stop, vec![SHELL, 200, 300]);
    }

    #[test]
    fn a_member_whose_parent_left_the_job_stands_on_its_own_facts() {
        let members = [shell(), member(300, 999, 30, "server.exe", 3)];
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
        // e_lfanew pointing past the buffer, or near usize::MAX.
        let mut far = pe_image(0x20b, 2);
        far[0x3c..0x40].copy_from_slice(&0xffff_fff0u32.to_le_bytes());
        assert_eq!(pe_subsystem(&far), None);
    }
}
