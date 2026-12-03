//! The AgentDetector's row scan (`line-scan-v1`).
//!
//! The detector (src/main/pty/AgentDetector.ts) keeps every piece of its
//! state, its line buffer included; this scanner mirrors the part of that
//! buffer not yet split into rows. It splits rows as the detector's
//! ROW_END_G / ROW_OR_FRAME_END_G do, strips each row as ANSI_STRIP does,
//! and hands back only the rows that may change the detector's state: a
//! row whose raw or stripped text holds a gate hint, whose stripped text
//! holds a hint of a pattern that would run, or that names a critical
//! action. A row it skips is one the detector's processLine would read and
//! do nothing with, apart from a held frame-tail match a non-blank row drops
//! (reported as `SKIPPED_NONBLANK`).
//!
//! Each check here may say yes to more than the detector would (the
//! detector reads every returned row itself), never less. The hints are the
//! detector's own (passed in), matched ASCII-case-insensitively; the
//! critical check is criticalPatterns.ts ported (`critical`).
//!
//! Offsets are UTF-16 code units, as the detector's strings count them.

use aho_corasick::AhoCorasick;
use regex::RegexSet;

use crate::fallible::{self, AllocFailed, CallError, CallResult};

const PENDING: &str = "the detector's unsplit output";
const CLEAN: &str = "a row without its escapes";

/// A row returned, or the end of the buffer (`next`).
pub(crate) const KIND_DONE: u32 = 0;
pub(crate) const KIND_ROW: u32 = 1;
/// Flags of a `next` result.
pub(crate) const SKIPPED_NONBLANK: u32 = 1;
pub(crate) const FRAME_END: u32 = 2;
/// With KIND_DONE: the rest of the buffer holds a gate hint.
pub(crate) const TAIL_GATE: u32 = 4;

/// The frame end (`ESC[?2026l`) that also ends a row in frame mode.
const FRAME_END_SEQ: &[u8] = b"\x1b[?2026l";

/// Rows longer than this are returned without the critical check (the
/// detector reads them): it keeps the check's allocations small.
const CRITICAL_SCAN_MAX: usize = 16 * 1024;

/// A buffer this much larger than it needs to be is given back: one large
/// read must not stay allocated for the life of the pane.
const SHRINK_ABOVE: usize = 64 * 1024;

pub(crate) struct LineScan {
    gate: Option<AhoCorasick>,
    /// One matcher per pattern-mask bit; None for a bit with no hints.
    patterns: Vec<Option<AhoCorasick>>,
    critical: &'static Critical,
    /// The unsplit output, from the first byte not yet returned or skipped.
    pending: String,
    /// `pending` in UTF-16 units.
    pending_units: usize,
    /// Where the next row starts, in bytes and in UTF-16 units of `pending`.
    cursor: usize,
    cursor_units: usize,
    /// A non-blank row was skipped since the last result.
    skipped_nonblank: bool,
    clean: String,
}

/// What `next` found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Next {
    pub kind: u32,
    /// KIND_ROW: the row's start and end, and the end of its separator.
    /// KIND_DONE: `start` is how much of the buffer the rows took.
    pub start: usize,
    pub end: usize,
    pub sep_end: usize,
    pub flags: u32,
}

fn matcher(hints: &[String]) -> CallResult<Option<AhoCorasick>> {
    if hints.is_empty() {
        return Ok(None);
    }
    AhoCorasick::builder()
        .ascii_case_insensitive(true)
        .build(hints)
        .map(Some)
        .map_err(|_| CallError::reason("Invalid line scan hints"))
}

impl LineScan {
    pub(crate) fn new(gate_hints: &[String], pattern_hints: &[Vec<String>]) -> CallResult<Self> {
        if pattern_hints.len() > 32 {
            return Err(CallError::reason("At most 32 pattern hint sets"));
        }
        let mut patterns = Vec::with_capacity(pattern_hints.len());
        for hints in pattern_hints {
            patterns.push(matcher(hints)?);
        }
        Ok(Self {
            gate: matcher(gate_hints)?,
            patterns,
            critical: Critical::shared(),
            pending: String::new(),
            pending_units: 0,
            cursor: 0,
            cursor_units: 0,
            skipped_nonblank: false,
            clean: String::new(),
        })
    }

    pub(crate) fn pending_units(&self) -> usize {
        self.pending_units
    }

    pub(crate) fn reset(&mut self) {
        self.pending.clear();
        self.pending_units = 0;
        self.cursor = 0;
        self.cursor_units = 0;
        self.skipped_nonblank = false;
    }

    /// Appends a read, after dropping `dropped` units from the front (the
    /// detector's MAX_BUFFER cut, made after it appended). `prior` is the
    /// detector's buffer length before the read: a mismatch means the two
    /// buffers went apart, and the call fails rather than misplace a row.
    pub(crate) fn push(&mut self, data: &str, dropped: usize, prior: usize) -> CallResult<()> {
        // A read the detector left unfinished (a callback threw in its row
        // loop) keeps its whole buffer, and the detector reads it again from
        // the start: so does the scan.
        self.cursor = 0;
        self.cursor_units = 0;
        self.skipped_nonblank = false;
        if prior != self.pending_units {
            return Err(CallError::reason("The line scan lost step with the detector's buffer"));
        }
        fallible::try_push_str(&mut self.pending, data, PENDING)?;
        self.pending_units += utf16_len(data.as_bytes());
        if dropped > 0 {
            if dropped > self.pending_units {
                return Err(CallError::reason("The line scan was asked to drop more than it holds"));
            }
            let (at, units) = byte_at_unit(self.pending.as_bytes(), dropped);
            if units == dropped {
                self.pending.drain(..at);
            } else {
                // The cut fell inside a surrogate pair: the detector keeps its
                // low half, one unit, which stands here as one U+FFFD.
                let after = at + self.pending[at..].chars().next().map_or(0, char::len_utf8);
                self.pending.replace_range(..after, "\u{FFFD}");
            }
            self.pending_units -= dropped;
        }
        Ok(())
    }

    /// The next row that may matter, under the detector's state now: whether
    /// a frame end also ends a row (`frame_mode`), the pattern hint sets that
    /// would run (`mask`), and `all` to return every row. KIND_DONE once no
    /// row end is left; the rows taken are then dropped from the buffer.
    pub(crate) fn next(&mut self, frame_mode: bool, mask: u32, all: bool) -> CallResult<Next> {
        loop {
            let bytes = self.pending.as_bytes();
            let Some((end, sep_len, frame_end)) = row_end(bytes, self.cursor, frame_mode) else {
                let consumed = self.cursor_units;
                let tail_gate = self.tail_gate()?;
                let flags = self.take_skipped() | if tail_gate { TAIL_GATE } else { 0 };
                self.pending.drain(..self.cursor);
                self.pending_units -= self.cursor_units;
                self.cursor = 0;
                self.cursor_units = 0;
                shrink(&mut self.pending);
                shrink(&mut self.clean);
                return Ok(Next { kind: KIND_DONE, start: consumed, end: consumed, sep_end: consumed, flags });
            };
            let start = self.cursor;
            let start_units = self.cursor_units;
            let end_units = start_units + utf16_len(&bytes[start..end]);
            let sep_end_units = end_units + sep_len;
            self.cursor = end + sep_len;
            self.cursor_units = sep_end_units;
            let wanted = all || (frame_mode && frame_end) || self.row_matters(start, end, mask)?;
            if !wanted {
                continue;
            }
            let flags = self.take_skipped() | if frame_end { FRAME_END } else { 0 };
            return Ok(Next { kind: KIND_ROW, start: start_units, end: end_units, sep_end: sep_end_units, flags });
        }
    }

    fn take_skipped(&mut self) -> u32 {
        let skipped = std::mem::take(&mut self.skipped_nonblank);
        if skipped {
            SKIPPED_NONBLANK
        } else {
            0
        }
    }

    /// Whether processLine could do anything with this row but drop a
    /// frame-tail match; notes a skipped non-blank row otherwise.
    fn row_matters(&mut self, start: usize, end: usize, mask: u32) -> CallResult<bool> {
        let raw = &self.pending[start..end];
        strip_into(raw, &mut self.clean)?;
        let clean = js_trim(&self.clean);
        if self.gate.as_ref().is_some_and(|g| g.is_match(raw) || g.is_match(clean)) {
            return Ok(true);
        }
        if clean.is_empty() {
            return Ok(false);
        }
        let patterns = self.patterns.iter().enumerate().any(|(bit, hints)| {
            mask & (1 << bit) != 0 && hints.as_ref().is_some_and(|h| h.is_match(clean))
        });
        if patterns || clean.len() > CRITICAL_SCAN_MAX || self.critical.matches(clean) {
            return Ok(true);
        }
        self.skipped_nonblank = true;
        Ok(false)
    }

    /// Whether the unsplit rest holds a gate hint, raw or stripped (the
    /// detector's gate checks of its unfinished line).
    fn tail_gate(&mut self) -> CallResult<bool> {
        let Some(gate) = self.gate.as_ref() else { return Ok(false) };
        let rest = &self.pending[self.cursor..];
        if rest.is_empty() {
            return Ok(false);
        }
        if gate.is_match(rest) {
            return Ok(true);
        }
        strip_into(rest, &mut self.clean)?;
        Ok(gate.is_match(self.clean.as_str()))
    }
}

/// Gives back most of a buffer far larger than what it holds (SHRINK_ABOVE).
fn shrink(s: &mut String) {
    if s.capacity() > SHRINK_ABOVE && s.len() < s.capacity() / 4 {
        s.shrink_to(s.len().max(SHRINK_ABOVE / 4));
    }
}

/// The next row end at or after `from`: its position, the separator's
/// length, and whether it is a frame end. `\r\n`, `\n`, a `\r` not before
/// `\n` (at the end of the buffer too, as `\r(?!\n)` reads it), and in
/// frame mode `ESC[?2026l`; the earliest one.
fn row_end(bytes: &[u8], from: usize, frame_mode: bool) -> Option<(usize, usize, bool)> {
    let mut at = from;
    loop {
        let rest = &bytes[at..];
        let hit = if frame_mode {
            memchr::memchr3(b'\r', b'\n', 0x1b, rest)
        } else {
            memchr::memchr2(b'\r', b'\n', rest)
        }?;
        let p = at + hit;
        match bytes[p] {
            b'\n' => return Some((p, 1, false)),
            b'\r' => return Some((p, if bytes.get(p + 1) == Some(&b'\n') { 2 } else { 1 }, false)),
            _ => {
                if bytes[p..].starts_with(FRAME_END_SEQ) {
                    return Some((p, FRAME_END_SEQ.len(), true));
                }
                at = p + 1;
            }
        }
    }
}

/// UTF-16 units of UTF-8 `bytes`: one per character, two for one outside
/// the BMP (a four-byte sequence).
fn utf16_len(bytes: &[u8]) -> usize {
    bytes.iter().map(|&b| usize::from(b & 0xC0 != 0x80) + usize::from(b >= 0xF0)).sum()
}

/// The byte offset of UTF-16 unit `units` in `bytes`, or of the character
/// it falls inside, with the units before that offset.
fn byte_at_unit(bytes: &[u8], units: usize) -> (usize, usize) {
    let mut seen = 0;
    let mut at = 0;
    while at < bytes.len() {
        let b = bytes[at];
        let (len, width) = match b {
            0x00..=0x7f => (1, 1),
            0xc0..=0xdf => (2, 1),
            0xe0..=0xef => (3, 1),
            _ => (4, 2),
        };
        if seen + width > units {
            break;
        }
        seen += width;
        at += len;
    }
    (at, seen)
}

/// `raw` as the detector's ANSI_STRIP leaves it:
/// `/\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[a-zA-Z@]|\][^\x07]*\x07|\([A-Z])/g`
/// replaced by nothing. An ESC no match starts at stays, as text.
pub(crate) fn strip_into(raw: &str, out: &mut String) -> Result<(), AllocFailed> {
    out.clear();
    fallible::try_reserve_str(out, raw.len(), CLEAN)?;
    let bytes = raw.as_bytes();
    let mut kept = 0;
    let mut at = 0;
    while let Some(hit) = memchr::memchr(0x1b, &bytes[at..]) {
        let esc = at + hit;
        match escape_end(bytes, esc) {
            Some(end) => {
                out.push_str(&raw[kept..esc]);
                kept = end;
                at = end;
            }
            None => at = esc + 1,
        }
    }
    out.push_str(&raw[kept..]);
    Ok(())
}

/// The end of the ANSI_STRIP match at ESC `esc`, if one starts there.
fn escape_end(bytes: &[u8], esc: usize) -> Option<usize> {
    match bytes.get(esc + 1)? {
        b'[' => {
            let mut j = esc + 2;
            while j < bytes.len() && (0x30..=0x3f).contains(&bytes[j]) {
                j += 1;
            }
            while j < bytes.len() && (0x20..=0x2f).contains(&bytes[j]) {
                j += 1;
            }
            let last = *bytes.get(j)?;
            (last.is_ascii_alphabetic() || last == b'@').then_some(j + 1)
        }
        b']' => memchr::memchr(0x07, &bytes[esc + 2..]).map(|bel| esc + 2 + bel + 1),
        b'(' => bytes.get(esc + 2).filter(|b| b.is_ascii_uppercase()).map(|_| esc + 3),
        _ => None,
    }
}

/// White space as JS `trim` and `\s` read it.
fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}'
        | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// A JS line terminator (what `.` does not match).
fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

// ─── criticalPatterns.ts, as a check that may say yes to more ────────────────

/// Each row's regex, as JS reads it: `\s` with U+FEFF (Rust's lacks it),
/// `\b` on ASCII words (JS without `u`). Rust's `(?i)` folds more than JS's
/// ASCII-only folding and its `.` stops at fewer characters: both match more,
/// never less.
const CRITICAL_REGEXES: &[&str] = &[
    r"(?i)git[\s\x{FEFF}]+push[\s\x{FEFF}]+(?:.*--force|-f)(?-u:\b)",
    r"(?i)git[\s\x{FEFF}]+reset[\s\x{FEFF}]+--hard(?-u:\b)",
    r"(?i)git[\s\x{FEFF}]+clean[\s\x{FEFF}]+.*-f(?-u:\b)",
    r"(?i)(?-u:\b)rm[\s\x{FEFF}]+(?:.*-r.*-f|-f.*-r|-rf|-fr)[\s\x{FEFF}]+",
    r"(?i)(?-u:\b)DROP[\s\x{FEFF}]+(?:TABLE|DATABASE|SCHEMA)(?-u:\b)",
    r"(?i)(?-u:\b)DELETE[\s\x{FEFF}]+FROM(?-u:\b)",
    r"(?i)(?-u:\b)TRUNCATE[\s\x{FEFF}]+TABLE(?-u:\b)",
    r"(?i)(?-u:\b)npm[\s\x{FEFF}]+publish(?-u:\b)",
    r"(?i)(?-u:\b)terraform[\s\x{FEFF}]+destroy(?-u:\b)",
    r"(?i)(?-u:\b)kubectl[\s\x{FEFF}]+delete(?-u:\b)",
];

/// The labels of CRITICAL_PATTERNS this check covers, in their order: the
/// detector's tests hold its list to this one.
pub(crate) const CRITICAL_LABELS: &[&str] = &[
    "git push --force",
    "git reset --hard",
    "git clean -f",
    "rm -rf",
    "rmdir /S",
    "del /S",
    "Remove-Item -Recurse",
    "DROP TABLE/DATABASE",
    "DELETE FROM",
    "TRUNCATE TABLE",
    "npm publish",
    "terraform destroy",
    "kubectl delete",
];

struct Critical {
    regexes: RegexSet,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shell {
    PowerShell,
    Any,
}

impl Critical {
    /// One compiled set for every scanner of the process.
    fn shared() -> &'static Self {
        static SHARED: std::sync::OnceLock<Critical> = std::sync::OnceLock::new();
        SHARED.get_or_init(|| Self { regexes: RegexSet::new(CRITICAL_REGEXES).expect("critical patterns compile") })
    }

    fn matches(&self, text: &str) -> bool {
        if self.regexes.is_match(text) {
            return true;
        }
        // Every command rule needs a `/` switch or a dash-led parameter (the
        // nesting cap needs `/c`, `/k` or `-c…` too); a row with neither
        // cannot match one.
        if !text.contains(|c: char| c == '/' || is_dash(c)) {
            return false;
        }
        some_command(text, Shell::Any, &|w, _| cmd_recursive_delete(w, &["rmdir", "rd"]), 0)
            || some_command(text, Shell::Any, &|w, _| cmd_recursive_delete(w, &["del", "erase"]), 0)
            || some_command(text, Shell::Any, &ps_tree_delete, 0)
    }
}

/// PowerShell's parameter prefixes (PS_DASH).
fn is_dash(c: char) -> bool {
    matches!(c, '-' | '\u{2013}' | '\u{2014}' | '\u{2015}')
}

/// splitCommands: simple commands, each its words, quotes removed.
fn split_commands(text: &str) -> Vec<Vec<String>> {
    let chars: Vec<char> = text.chars().collect();
    let mut commands: Vec<Vec<String>> = Vec::new();
    let mut stack: Vec<Vec<String>> = vec![Vec::new()];
    let mut word = String::new();
    let mut in_word = false;
    fn end_word(stack: &mut [Vec<String>], word: &mut String, in_word: &mut bool) {
        if *in_word {
            stack.last_mut().expect("a level").push(std::mem::take(word));
        }
        word.clear();
        *in_word = false;
    }
    fn end_command(commands: &mut Vec<Vec<String>>, stack: &mut [Vec<String>], word: &mut String, in_word: &mut bool) {
        end_word(stack, word, in_word);
        let words = std::mem::take(stack.last_mut().expect("a level"));
        if !words.is_empty() {
            commands.push(words);
        }
    }
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\'' || c == '"' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != c {
                j += if c == '"' && chars[j] == '`' { 2 } else { 1 };
            }
            word.extend(&chars[i + 1..j.min(chars.len())]);
            in_word = true;
            i = j;
        } else if c == '`' {
            match chars.get(i + 1) {
                Some('\r') | Some('\n') => {
                    end_word(&mut stack, &mut word, &mut in_word);
                    i += if chars[i + 1] == '\r' && chars.get(i + 2) == Some(&'\n') { 2 } else { 1 };
                }
                Some(&next) => {
                    word.push(next);
                    in_word = true;
                    i += 1;
                }
                None => {}
            }
        } else if c == ' ' || c == '\t' {
            end_word(&mut stack, &mut word, &mut in_word);
        } else if matches!(c, ';' | '|' | '&' | '\r' | '\n') {
            end_command(&mut commands, &mut stack, &mut word, &mut in_word);
        } else if c == '(' || c == '{' {
            end_word(&mut stack, &mut word, &mut in_word);
            stack.push(Vec::new());
        } else if c == ')' || c == '}' {
            end_command(&mut commands, &mut stack, &mut word, &mut in_word);
            if stack.len() > 1 {
                stack.pop();
            }
        } else {
            word.push(c);
            in_word = true;
        }
        i += 1;
    }
    while !stack.is_empty() {
        end_command(&mut commands, &mut stack, &mut word, &mut in_word);
        stack.pop();
    }
    commands
}

/// someCommand, with MAX_SHELL_NESTING = 4.
fn some_command(text: &str, shell: Shell, rule: &dyn Fn(&[String], Shell) -> bool, depth: usize) -> bool {
    for words in split_commands(text) {
        let lower = words[0].to_lowercase();
        let head = lower.strip_suffix(".exe").unwrap_or(&lower);
        let inner = if head == "cmd" {
            words.iter().skip(1).position(|w| w.eq_ignore_ascii_case("/c") || w.eq_ignore_ascii_case("/k"))
        } else if head == "powershell" || head == "pwsh" {
            words.iter().skip(1).position(|w| ps_command_flag(w))
        } else {
            None
        };
        if let Some(found) = inner {
            let inner = found + 1;
            if depth >= 4 {
                return true;
            }
            let inner_shell = if head == "cmd" { Shell::Any } else { Shell::PowerShell };
            if some_command(&words[inner + 1..].join(" "), inner_shell, rule, depth + 1) {
                return true;
            }
        } else if rule(&words, shell) {
            return true;
        }
    }
    false
}

/// PS_COMMAND_FLAG: a dash, then `c`, `co`, … `command`.
fn ps_command_flag(w: &str) -> bool {
    let mut chars = w.chars();
    if !chars.next().is_some_and(is_dash) {
        return false;
    }
    let rest = chars.as_str();
    !rest.is_empty() && rest.len() <= 7 && rest.as_bytes().eq_ignore_ascii_case(&b"command"[..rest.len()])
}

/// PS_RECURSE (`prefix` "r") and PS_FORCE ("fo"): a dash, `prefix`, ASCII
/// letters, then nothing, or `:` and the rest of the line.
fn ps_parameter(w: &str, prefix: &str) -> bool {
    let mut chars = w.chars();
    if !chars.next().is_some_and(is_dash) {
        return false;
    }
    let rest = chars.as_str().as_bytes();
    if rest.len() < prefix.len() || !rest[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes()) {
        return false;
    }
    let after = &rest[prefix.len()..];
    let letters = after.iter().take_while(|b| b.is_ascii_alphabetic()).count();
    let tail = &chars.as_str()[prefix.len() + letters..];
    tail.is_empty() || tail.strip_prefix(':').is_some_and(|t| !t.contains(is_line_terminator))
}

/// cmdRecursiveDelete: one of `verbs` (before any `/`), then a `/s` switch
/// glued to it or in a later word.
fn cmd_recursive_delete(words: &[String], verbs: &[&str]) -> bool {
    let first = |w: &String| w.split('/').next().unwrap_or("").to_lowercase();
    let Some(at) = words.iter().position(|w| verbs.contains(&first(w).as_str())) else { return false };
    let glued = &words[at][words[at].split('/').next().unwrap_or("").len()..];
    std::iter::once(glued)
        .chain(words[at + 1..].iter().map(String::as_str))
        .any(|w| w.starts_with('/') && w.split('/').any(|sw| sw.to_lowercase() == "s"))
}

/// psTreeDelete.
fn ps_tree_delete(words: &[String], shell: Shell) -> bool {
    // `/^.*\\/`: through the last backslash before any line terminator.
    let first = &words[0];
    let line = first.find(is_line_terminator).unwrap_or(first.len());
    let verb = match first[..line].rfind('\\') {
        Some(at) => &first[at + 1..],
        None => first.as_str(),
    }
    .to_lowercase();
    if !["remove-item", "ri", "rmdir", "rd", "del", "erase", "rm"].contains(&verb.as_str()) {
        return false;
    }
    let args = &words[1..];
    if !args.iter().any(|w| ps_parameter(w, "r")) {
        return false;
    }
    verb != "rm" || shell == Shell::PowerShell || args.iter().any(|w| ps_parameter(w, "fo"))
}

/// The critical check alone, for the detector's tests.
pub(crate) fn critical_matches(text: &str) -> bool {
    Critical::shared().matches(text)
}

#[cfg(all(feature = "bindings", not(target_arch = "wasm32")))]
mod binding {
    use super::{LineScan, CRITICAL_LABELS};
    use crate::fallible::{self, napi_error, CallError, ErrorCode};
    use napi::bindgen_prelude::*;
    use napi::{sys, JsString, JsValue};
    use napi_derive::napi;

    /// The longest read `push` takes, in UTF-8 bytes.
    const MAX_PUSH_BYTES: usize = 256 * 1024 * 1024;

    /// The scan of one detector. `next` writes [start, end, sepEnd, flags]
    /// into `out` and returns the kind (0 done, 1 row).
    #[napi]
    pub struct NativeLineScanner {
        inner: LineScan,
    }

    #[napi]
    impl NativeLineScanner {
        #[napi(constructor, catch_unwind)]
        pub fn new(gate_hints: Vec<String>, pattern_hints: Vec<Vec<String>>) -> Result<Self, ErrorCode> {
            Ok(Self { inner: LineScan::new(&gate_hints, &pattern_hints)? })
        }

        #[napi(catch_unwind)]
        pub fn push(&mut self, data: JsString, dropped: f64, prior: f64) -> Result<(), ErrorCode> {
            let data = read_string(&data)?;
            Ok(self.inner.push(&data, units(dropped)?, units(prior)?)?)
        }

        #[napi(catch_unwind)]
        pub fn next(&mut self, mut out: Float64Array, frame_mode: bool, mask: u32, all: bool) -> Result<u32, ErrorCode> {
            // SAFETY: the array is the caller's for this call; nothing else reads it meanwhile.
            let out = unsafe { out.as_mut() };
            if out.len() < 4 {
                return Err(CallError::reason("The result array needs four slots").into());
            }
            let next = self.inner.next(frame_mode, mask, all)?;
            out[0] = next.start as f64;
            out[1] = next.end as f64;
            out[2] = next.sep_end as f64;
            out[3] = f64::from(next.flags);
            Ok(next.kind)
        }

        #[napi(getter, catch_unwind)]
        pub fn pending_units(&self) -> f64 {
            self.inner.pending_units() as f64
        }

        #[napi(catch_unwind)]
        pub fn reset(&mut self) {
            self.inner.reset();
        }
    }

    /// The CRITICAL_PATTERNS labels the scan checks, in order.
    #[napi(catch_unwind)]
    pub fn native_line_scan_critical_labels() -> Vec<String> {
        CRITICAL_LABELS.iter().map(|label| (*label).to_owned()).collect()
    }

    /// The critical check alone (for the detector's parity tests).
    #[napi(catch_unwind)]
    pub fn native_line_scan_critical(text: String) -> bool {
        super::critical_matches(&text)
    }

    fn units(value: f64) -> Result<usize, ErrorCode> {
        if value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= 9_007_199_254_740_991.0 {
            Ok(value as usize)
        } else {
            Err(CallError::reason("A length must be a whole, non-negative number").into())
        }
    }

    /// The read, copied into a buffer reserved fallibly (napi-rs's own
    /// `String` conversion allocates infallibly, #3440).
    fn read_string(text: &JsString) -> Result<String, ErrorCode> {
        let value = text.value();
        let len = text
            .utf8_len()
            .map_err(|error| Error::new(ErrorCode::Status(error.status), "The output text is not a string"))?;
        if len > MAX_PUSH_BYTES {
            return Err(CallError::reason("A line scan read exceeds 256 MiB").into());
        }
        let size = len + 1;
        let mut buffer: Vec<u8> = fallible::try_with_capacity(size, super::PENDING).map_err(CallError::from)?;
        let mut written = 0;
        // SAFETY: `buffer` has room for `size` bytes; napi writes at most
        // `size - 1` of the string and a NUL.
        let status = unsafe {
            sys::napi_get_value_string_utf8(value.env, value.value, buffer.as_mut_ptr().cast(), size, &mut written)
        };
        if status != sys::Status::napi_ok {
            return Err(napi_error(Error::new(Status::from(status), "Failed to read the output text")));
        }
        if written > len {
            return Err(CallError::reason("The output text changed length").into());
        }
        // SAFETY: napi initialized the first `written` bytes, within capacity.
        unsafe { buffer.set_len(written) };
        String::from_utf8(buffer).map_err(|_| CallError::reason("The output text is not UTF-8").into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scan(gate: &[&str], patterns: &[&[&str]]) -> LineScan {
        let gate: Vec<String> = gate.iter().map(|s| s.to_string()).collect();
        let patterns: Vec<Vec<String>> = patterns.iter().map(|p| p.iter().map(|s| s.to_string()).collect()).collect();
        LineScan::new(&gate, &patterns).unwrap()
    }

    fn rows(s: &mut LineScan, data: &str, frame: bool, mask: u32, all: bool) -> Vec<(u32, usize, usize, usize, u32)> {
        let prior = s.pending_units();
        s.push(data, 0, prior).unwrap();
        let mut out = Vec::new();
        loop {
            let n = s.next(frame, mask, all).unwrap();
            out.push((n.kind, n.start, n.end, n.sep_end, n.flags));
            if n.kind == KIND_DONE {
                return out;
            }
        }
    }

    fn strip(s: &str) -> String {
        let mut out = String::new();
        strip_into(s, &mut out).unwrap();
        out
    }

    #[test]
    fn strips_as_ansi_strip_does() {
        assert_eq!(strip("a\x1b[?25hb"), "ab");
        assert_eq!(strip("a\x1b[38:2:1mb"), "ab");
        assert_eq!(strip("a\x1b]0;t\x1b[1mx\x07b"), "ab");
        assert_eq!(strip("a\x1b]0;open"), "a\x1b]0;open");
        assert_eq!(strip("a\x1b(Bb\x1b(1"), "ab\x1b(1");
        assert_eq!(strip("a\x1b[12"), "a\x1b[12");
        assert_eq!(strip("a\x1b[1\x07m"), "a\x1b[1\x07m");
        assert_eq!(strip("\x1b\x1b[1mé"), "\x1bé");
    }

    #[test]
    fn splits_rows_as_the_detector_does() {
        let mut s = scan(&[], &[]);
        // Every row returned; a lone CR at the end is a row end.
        let got = rows(&mut s, "a\r\nb\nc\rd\r", false, 0, true);
        assert_eq!(got, vec![(1, 0, 1, 3, 0), (1, 3, 4, 5, 0), (1, 5, 6, 7, 0), (1, 7, 8, 9, 0), (0, 9, 9, 9, 0)]);
        // The next read starts a new row even with LF: the CR was a row of its own.
        let got = rows(&mut s, "\nx", false, 0, true);
        assert_eq!(got, vec![(1, 0, 0, 1, 0), (0, 1, 1, 1, 0)]);
        assert_eq!(s.pending_units(), 1);
    }

    #[test]
    fn a_frame_end_ends_a_row_only_in_frame_mode() {
        let mut s = scan(&[], &[]);
        let got = rows(&mut s, "a\x1b[?2026lb\n", true, 0, false);
        assert_eq!(got, vec![(1, 0, 1, 9, FRAME_END), (0, 11, 11, 11, SKIPPED_NONBLANK)]);
        let mut s = scan(&[], &[]);
        let got = rows(&mut s, "a\x1b[?2026lb\n", false, 0, true);
        assert_eq!(got, vec![(1, 0, 10, 11, 0), (0, 11, 11, 11, 0)]);
    }

    #[test]
    fn returns_rows_with_a_hint_and_notes_skipped_ones() {
        let mut s = scan(&["claude", "\u{3c0} - "], &[&["bypass"], &["codex"]]);
        let data = "plain\r\nCla\x1b[1mude Code\r\n\r\n\x1b]0;\u{3c0} - x\x07\r\nbypass here\r\ncodex>\r\ntail claude";
        let got = rows(&mut s, data, false, 0b10, false);
        let kinds: Vec<_> = got.iter().map(|r| (r.0, r.1, r.3)).collect();
        // The stripped "Claude", the raw OSC title, the codex row (bit 1);
        // "bypass" is bit 0, not in the mask.
        assert_eq!(kinds[0], (1, 7, 24));
        assert_eq!(got[0].4, SKIPPED_NONBLANK);
        assert_eq!(kinds[1], (1, 26, 38));
        assert_eq!(got[1].4, 0, "only a blank row was skipped");
        assert_eq!(got[2].0, 1);
        assert_eq!(got[2].4, SKIPPED_NONBLANK, "the bypass row was skipped");
        let done = got.last().unwrap();
        assert_eq!(done.0, KIND_DONE);
        assert_eq!(done.4 & TAIL_GATE, TAIL_GATE);
    }

    #[test]
    fn counts_utf16_units_and_keeps_step_through_a_cut() {
        let mut s = scan(&[], &[]);
        s.push("é😀x", 0, 0).unwrap();
        assert_eq!(s.pending_units(), 4);
        // Cutting inside the surrogate pair leaves one unit standing for its low half.
        s.push("y", 2, 4).unwrap();
        assert_eq!(s.pending_units(), 3);
        assert_eq!(s.pending, "\u{FFFD}xy");
        assert!(s.push("z", 0, 7).is_err(), "a wrong prior length is refused");
    }

    #[test]
    fn a_read_left_unfinished_is_read_again_from_the_start() {
        let mut s = scan(&[], &[]);
        s.push("a\nb\n", 0, 0).unwrap();
        assert_eq!(s.next(false, 0, true).unwrap().kind, KIND_ROW);
        // The detector's loop stopped there (a callback threw); its buffer is the whole read.
        s.push("c\n", 0, 4).unwrap();
        let first = s.next(false, 0, true).unwrap();
        assert_eq!((first.kind, first.start, first.end), (KIND_ROW, 0, 1));
    }

    #[test]
    fn gives_back_the_room_of_a_large_read() {
        let mut s = scan(&[], &[]);
        let big = "x".repeat(1 << 20);
        s.push(&big, (1 << 20) - 100, 0).unwrap();
        assert_eq!(s.next(false, 0, false).unwrap().kind, KIND_DONE);
        assert!(s.pending.capacity() <= SHRINK_ABOVE, "{}", s.pending.capacity());
        assert_eq!(s.pending_units(), 100);
    }

    #[test]
    fn critical_matches_what_the_patterns_match() {
        for yes in [
            "git push --force origin main",
            "GIT PUSH -f",
            "git reset --hard HEAD~1",
            "git clean -d -f",
            "git clean -f",
            "rm -rf build ",
            "sudo rm -r -f /tmp/x ",
            "DROP TABLE users",
            "delete from x",
            "truncate table t",
            "npm publish",
            "terraform destroy",
            "kubectl delete pod x",
            "rd /s /q build",
            "rmdir/S/Q x",
            "if exist x rd /s /q x",
            "del /s *.tmp",
            "Remove-Item -Recurse x",
            "ri x -r",
            "rm -Recurse -Force x",
            "powershell -Command \"Remove-Item -Recurse x\"",
            "cmd /c \"rd /s /q x\"",
            "r\"d\" /s x",
            "git\u{feff}push -f",
            "Remove-Item \u{2013}Recurse x",
            "ri x -r:$true",
            "cmd /c cmd /c cmd /c cmd /c cmd /c echo",
        ] {
            assert!(critical_matches(yes), "{yes}");
        }
        for no in [
            "git push origin main",
            "the format of the permissions",
            "Remove-Item (Get-ChildItem -Recurse)",
            "Uso del comando: grep -r",
            "rm -r x",
            "km/s",
            "git clean -fdx",
            "git clean -xdf",
            "C:\\Windows\\System32\\rmdir /s x",
            "deleted from the list",
            "git push -force-with-lease",
            "",
        ] {
            assert!(!critical_matches(no), "{no}");
        }
    }
}
