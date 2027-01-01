//! The AgentDetector's row scan and approval hint tail (`line-scan-v2`).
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
const HINT_TEXT: &str = "the approval hint text";

/// A row returned, or the end of the buffer (`next`).
pub(crate) const KIND_DONE: u32 = 0;
pub(crate) const KIND_ROW: u32 = 1;
/// Flags of a `next` result.
pub(crate) const SKIPPED_NONBLANK: u32 = 1;
pub(crate) const FRAME_END: u32 = 2;
/// With KIND_DONE: the rest of the buffer holds a gate hint.
pub(crate) const TAIL_GATE: u32 = 4;

/// `push` modes: add the read to the hint tail, to the rows.
pub(crate) const PUSH_HINTS: u32 = 1;
pub(crate) const PUSH_ROWS: u32 = 2;
/// `push` results: the read's new text may end an approval hint (read it
/// with `hint_probe`); the rows were not taken, being out of step with the
/// detector's buffer.
pub(crate) const HINT: u32 = 1;
pub(crate) const ROWS_OUT_OF_STEP: u32 = 2;

/// The stripped text the hint tail keeps (the detector's APPROVAL_HINT_TAIL).
const HINT_TAIL: usize = 4096;
const HINT_COMPACT: &str = "a read's hint text without its white space";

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
    /// The detector's approval hint tail (AgentDetector.ts, advanceHintTail):
    /// stripped text kept, the raw escape left open, and its length as text
    /// (UTF-16 units, its unfinished end left out).
    hint_finals: Option<AhoCorasick>,
    /// The longest final, in characters: how much text before a read a final
    /// that ends in it can begin with.
    hint_reach: usize,
    compact: String,
    /// One CUP-split piece of a row, stripped (`gate_in_pieces`).
    piece: String,
    hint_tail: String,
    hint_tail_units: usize,
    hint_open: String,
    hint_open_len: usize,
    /// The last read's hint text and where its new part starts.
    probe: String,
    probe_previous: usize,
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

/// The hint matchers of one hint set. A clone shares the built automata.
#[derive(Clone)]
struct Matchers {
    gate: Option<AhoCorasick>,
    patterns: Vec<Option<AhoCorasick>>,
    hint_finals: Option<AhoCorasick>,
}

type HintSet = (Vec<String>, Vec<Vec<String>>, Vec<String>);

impl Matchers {
    /// The matchers of the last hint set built: every detector passes the
    /// same hints, so each scanner after the first shares them.
    fn shared(gate_hints: &[String], pattern_hints: &[Vec<String>], hint_finals: &[String]) -> CallResult<Self> {
        static LAST: std::sync::Mutex<Option<(HintSet, Matchers)>> = std::sync::Mutex::new(None);
        if let Some((hints, matchers)) = &*LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) {
            if hints.0 == gate_hints && hints.1 == pattern_hints && hints.2 == hint_finals {
                return Ok(matchers.clone());
            }
        }
        let mut patterns = Vec::with_capacity(pattern_hints.len());
        for hints in pattern_hints {
            patterns.push(matcher(hints)?);
        }
        let matchers = Self { gate: matcher(gate_hints)?, patterns, hint_finals: matcher(hint_finals)? };
        let hints = (gate_hints.to_vec(), pattern_hints.to_vec(), hint_finals.to_vec());
        *LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((hints, matchers.clone()));
        Ok(matchers)
    }
}

impl LineScan {
    pub(crate) fn new(gate_hints: &[String], pattern_hints: &[Vec<String>], hint_finals: &[String]) -> CallResult<Self> {
        if pattern_hints.len() > 32 {
            return Err(CallError::reason("At most 32 pattern hint sets"));
        }
        let Matchers { gate, patterns, hint_finals: finals } = Matchers::shared(gate_hints, pattern_hints, hint_finals)?;
        Ok(Self {
            gate,
            patterns,
            critical: Critical::shared(),
            pending: String::new(),
            pending_units: 0,
            cursor: 0,
            cursor_units: 0,
            skipped_nonblank: false,
            clean: String::new(),
            hint_finals: finals,
            hint_reach: hint_finals.iter().map(|f| f.chars().count()).max().unwrap_or(0),
            compact: String::new(),
            piece: String::new(),
            hint_tail: String::new(),
            hint_tail_units: 0,
            hint_open: String::new(),
            hint_open_len: 0,
            probe: String::new(),
            probe_previous: 0,
        })
    }

    /// Forgets the hint tail (the detector's invalidateApprovalScreen).
    pub(crate) fn reset_hints(&mut self) {
        self.hint_tail.clear();
        self.hint_tail_units = 0;
        self.hint_open.clear();
        self.hint_open_len = 0;
    }

    /// The last pushed read's hint text and where its new part starts.
    pub(crate) fn hint_probe(&self) -> (&str, usize) {
        (&self.probe, self.probe_previous)
    }

    /// advanceHintTail: adds a read to the hint tail, keeps the text the hints
    /// read in `probe`, and says whether its new part may end one
    /// (`hint_ends_in`).
    fn advance_hints(&mut self, data: &str) -> CallResult<bool> {
        let previous = self.hint_tail_units + self.hint_open_len;
        let tail_bytes = self.hint_tail.len();
        let old_open_len = self.hint_open_len;
        let mut raw = std::mem::take(&mut self.hint_open);
        fallible::try_push_str(&mut raw, data, HINT_TEXT)?;
        let bytes = raw.as_bytes();
        let raw_units = utf16_len(bytes);
        let mut open_at = open_escape_start(bytes);
        // A cut inside a surrogate pair leaves one half on each side, one
        // unit each: here one U+FFFD each.
        let mut halves = None;
        if utf16_len(&bytes[open_at..]) > HINT_TAIL {
            let want = raw_units - HINT_TAIL;
            let (mut at, seen) = byte_at_unit(bytes, want);
            // Not through an escape that runs past the cut (the detector's
            // rule; such an escape is ASCII, so bytes count as units).
            if let Some(esc) = memchr::memrchr(0x1b, &bytes[..at]) {
                if at - esc <= HINT_TAIL && escape_end(bytes, esc).is_some_and(|end| end > at) {
                    at = esc;
                }
            }
            open_at = at;
            // (A cut inside a surrogate pair is in no escape: it stays.)
            if seen < want {
                halves = Some(at + raw[at..].chars().next().map_or(0, char::len_utf8));
            }
        }
        self.probe.clear();
        shrink(&mut self.probe);
        fallible::try_reserve_str(&mut self.probe, self.hint_tail.len() + raw.len() + 3, HINT_TEXT)?;
        self.probe.push_str(&self.hint_tail);
        strip_into(&raw[..open_at], &mut self.clean)?;
        self.probe.push_str(&self.clean);
        let mut settled_units = self.hint_tail_units + utf16_len(self.clean.as_bytes());
        let open = match halves {
            Some(after) => {
                self.probe.push('\u{FFFD}');
                settled_units += 1;
                let mut open = String::new();
                fallible::try_reserve_str(&mut open, raw.len() - after + 3, HINT_TEXT)?;
                open.push('\u{FFFD}');
                open.push_str(&raw[after..]);
                open
            }
            None => {
                raw.drain(..open_at);
                raw
            }
        };
        let settled = self.probe.len();
        strip_into(&open, &mut self.clean)?;
        let open_text_units = utf16_len(self.clean.as_bytes());
        self.probe.push_str(&self.clean);
        // Where the new text starts: past the kept tail and the old open
        // escape's text (counted from the end of the tail, not walked from the
        // start of the probe).
        let (into, _) = byte_at_unit(&self.probe.as_bytes()[tail_bytes..], old_open_len);
        let hint = self.hint_ends_in(tail_bytes + into)?;
        // The tail: the settled text's last HINT_TAIL units.
        self.hint_tail.clear();
        fallible::try_reserve_str(&mut self.hint_tail, settled.min(4 * HINT_TAIL), HINT_TEXT)?;
        if settled_units > HINT_TAIL {
            let want = settled_units - HINT_TAIL;
            let (at, seen) = byte_at_unit(&self.probe.as_bytes()[..settled], want);
            if seen < want {
                self.hint_tail.push('\u{FFFD}');
                let after = at + self.probe[at..].chars().next().map_or(0, char::len_utf8);
                self.hint_tail.push_str(&self.probe[after..settled]);
            } else {
                self.hint_tail.push_str(&self.probe[at..settled]);
            }
            self.hint_tail_units = HINT_TAIL;
        } else {
            self.hint_tail.push_str(&self.probe[..settled]);
            self.hint_tail_units = settled_units;
        }
        self.hint_open_len = open_text_units - utf16_len(&open.as_bytes()[open.len() - unfinished_escape_len(open.as_bytes())..]);
        self.hint_open = open;
        self.probe_previous = previous;
        shrink(&mut self.hint_open);
        Ok(hint)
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

    /// Whether a final (`hint_finals`) ends in the probe past byte `new`, the
    /// probe read without white space or `│`. Each hint, question and end is
    /// words with only such gaps between them, so without them each match is
    /// a fixed string, and a final is a suffix of it: a match that ends in
    /// the new text has its final ending there. Only the new text and the
    /// `hint_reach - 1` characters before it (not counting gaps) are read.
    fn hint_ends_in(&mut self, new: usize) -> CallResult<bool> {
        let Some(finals) = self.hint_finals.as_ref() else { return Ok(false) };
        let mut start = new;
        let mut kept = 0;
        for (at, c) in self.probe[..new].char_indices().rev() {
            if !is_gap(c) {
                if kept + 1 >= self.hint_reach {
                    break;
                }
                kept += 1;
            }
            start = at;
        }
        self.compact.clear();
        fallible::try_reserve_str(&mut self.compact, self.probe.len() - start, HINT_COMPACT)?;
        self.compact.extend(self.probe[start..new].chars().filter(|&c| !is_gap(c)));
        let before = self.compact.len();
        self.compact.extend(self.probe[new..].chars().filter(|&c| !is_gap(c)));
        let hint = finals.find_overlapping_iter(self.compact.as_str()).any(|m| m.end() > before);
        shrink(&mut self.compact);
        Ok(hint)
    }

    /// Takes a read: into the hint tail (PUSH_HINTS), and onto the rows
    /// (PUSH_ROWS). `prior` is the detector's buffer length before the read;
    /// a mismatch means the two buffers went apart, and the rows are left
    /// for the detector to give again (ROWS_OUT_OF_STEP), never misplaced.
    pub(crate) fn push(&mut self, data: &str, prior: usize, mode: u32) -> CallResult<u32> {
        let mut flags = 0;
        if mode & PUSH_HINTS != 0 && self.advance_hints(data)? {
            flags |= HINT;
        }
        if mode & PUSH_ROWS != 0 {
            // A read the detector left unfinished (a callback threw in its row
            // loop) keeps its whole buffer, and the detector reads it again
            // from the start: so does the scan.
            self.cursor = 0;
            self.cursor_units = 0;
            self.skipped_nonblank = false;
            if prior != self.pending_units {
                flags |= ROWS_OUT_OF_STEP;
            } else {
                fallible::try_push_str(&mut self.pending, data, PENDING)?;
                self.pending_units += utf16_len(data.as_bytes());
            }
        }
        Ok(flags)
    }

    /// Drops `dropped` units from the front of the rows (the detector's
    /// MAX_BUFFER cut).
    pub(crate) fn drop_front(&mut self, dropped: usize) -> CallResult<()> {
        if dropped > 0 {
            if self.cursor != 0 {
                return Err(CallError::reason("The line scan was asked to drop while a read is half scanned"));
            }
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
            shrink(&mut self.pending);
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
        if self.gate_in_pieces(start, end)? {
            return Ok(true);
        }
        let clean = js_trim(&self.clean);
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
        if gate.is_match(self.clean.as_str()) {
            return Ok(true);
        }
        self.gate_in_pieces(self.cursor, self.pending.len())
    }

    /// Whether a gate hint is in one of the pieces a CUP splits
    /// `pending[start..end]` into, each stripped on its own: the candidates
    /// the detector's gates read. They differ from the whole row stripped
    /// only where an OSC runs over a CUP to a later BEL (no other escape
    /// holds an ESC), so a row without `ESC ]` is not split.
    fn gate_in_pieces(&mut self, start: usize, end: usize) -> CallResult<bool> {
        let Some(gate) = self.gate.as_ref() else { return Ok(false) };
        let bytes = &self.pending.as_bytes()[start..end];
        if memchr::memmem::find(bytes, b"\x1b]").is_none() {
            return Ok(false);
        }
        let mut piece = 0;
        let mut at = 0;
        let mut found = false;
        while let Some(hit) = memchr::memchr(0x1b, &bytes[at..]) {
            let esc = at + hit;
            match cup_end(bytes, esc) {
                Some(after) => {
                    strip_into(&self.pending[start + piece..start + esc], &mut self.piece)?;
                    if gate.is_match(self.piece.as_str()) {
                        found = true;
                        break;
                    }
                    piece = after;
                    at = after;
                }
                None => at = esc + 1,
            }
        }
        if !found && piece > 0 {
            strip_into(&self.pending[start + piece..end], &mut self.piece)?;
            found = gate.is_match(self.piece.as_str());
        }
        shrink(&mut self.piece);
        Ok(found)
    }
}

/// The detector's unfinishedEscapeLength, in bytes: the escape at the very
/// end of `bytes` a later read may still finish (`UNFINISHED_ESCAPE`). No ESC
/// can follow the one that starts it, so it starts at the last ESC.
fn unfinished_escape_len(bytes: &[u8]) -> usize {
    let Some(at) = memchr::memrchr(0x1b, bytes) else { return 0 };
    let rest = &bytes[at + 1..];
    let open = match rest.first() {
        None => true,
        Some(b'[') => {
            let params = rest[1..].iter().take_while(|b| (0x30..=0x3f).contains(*b)).count();
            rest[1 + params..].iter().all(|b| (0x20..=0x2f).contains(b))
        }
        Some(b']') => rest[1..].iter().all(|&b| b != 0x07 && b != 0x1b),
        Some(b'(') => rest.len() == 1,
        Some(_) => false,
    };
    if open {
        bytes.len() - at
    } else {
        0
    }
}

/// The detector's openEscapeStart, in bytes: the unfinished escape at the
/// end, or an OSC no BEL has closed yet, whichever starts first.
fn open_escape_start(bytes: &[u8]) -> usize {
    let unfinished = bytes.len() - unfinished_escape_len(bytes);
    let after_bel = memchr::memrchr(0x07, bytes).map_or(0, |bel| bel + 1);
    match memchr::memmem::find(&bytes[after_bel..], b"\x1b]") {
        Some(osc) if after_bel + osc < unfinished => after_bel + osc,
        _ => unfinished,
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

/// The end of the cursor move ROW_BREAK_RE splits rows at
/// (`ESC [ n{0,4} (; n{0,4})? H|f`) at ESC `esc`, if one starts there.
fn cup_end(bytes: &[u8], esc: usize) -> Option<usize> {
    if bytes.get(esc + 1) != Some(&b'[') {
        return None;
    }
    let digits = |from: usize| from + bytes[from..].iter().take(5).take_while(|b| b.is_ascii_digit()).count();
    let mut j = digits(esc + 2);
    if j - (esc + 2) > 4 {
        return None;
    }
    if bytes.get(j) == Some(&b';') {
        let k = digits(j + 1);
        if k - (j + 1) > 4 {
            return None;
        }
        j = k;
    }
    matches!(bytes.get(j), Some(b'H' | b'f')).then_some(j + 1)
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

/// What a hint's word gaps may hold (`\\s` and `[\\s│]`).
fn is_gap(c: char) -> bool {
    is_js_space(c) || c == '│'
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
/// never less. The rows that stop where their command does (`argumentOf`)
/// read on to the line's end here, for the same reason.
const CRITICAL_REGEXES: &[&str] = &[
    r"(?i)git[\s\x{FEFF}]+push[\s\x{FEFF}]+(?:.*--force|-f)(?-u:\b)",
    r"(?i)git[\s\x{FEFF}]+push[\s\x{FEFF}](?:.*[\s\x{FEFF}])?-[dnquv46]*f[dnquv46]*(?-u:\b)",
    r"(?-u:\b)git[\s\x{FEFF}]+branch[\s\x{FEFF}]+-D(?-u:\b)",
    r"(?i)git[\s\x{FEFF}]+reset[\s\x{FEFF}]+--hard(?-u:\b)",
    r"(?i)git[\s\x{FEFF}]+clean[\s\x{FEFF}](?:.*[\s\x{FEFF}])?(?:-[a-z]*f|--force)",
    r"(?i)(?-u:\b)rm[\s\x{FEFF}]+(?:.*-r.*-f|-f.*-r|-rf|-fr)[\s\x{FEFF}]+",
    r"(?i)(?-u:\b)mkfs(?:\.[\w-]+)?[\s\x{FEFF}]+[\x22']?[-/$]",
    r"(?i)(?-u:\b)dd[\s\x{FEFF}](?:.*[\s\x{FEFF}])?of=[\x22']?/dev/",
    r"(?i)>\|?[\s\x{FEFF}]*[\x22']?/dev/(?:sd|hd|vd|xvd|nvme|mmcblk|r?disk)",
    r"(?i)(?-u:\b)aws[\s\x{FEFF}](?:.*[\s\x{FEFF}])?s3[\s\x{FEFF}]+sync[\s\x{FEFF}](?:.*[\s\x{FEFF}])?--delete",
    r"(?i)(?-u:\b)aws[\s\x{FEFF}](?:.*[\s\x{FEFF}])?s3[\s\x{FEFF}]+rm[\s\x{FEFF}](?:.*[\s\x{FEFF}])?--recursive",
    r"(?i)(?-u:\b)gsutil[\s\x{FEFF}](?:.*[\s\x{FEFF}])?rm[\s\x{FEFF}](?:.*[\s\x{FEFF}])?-[afi]*r",
    r"(?i)(?-u:\b)rclone[\s\x{FEFF}](?:.*[\s\x{FEFF}])?(?:sync|delete|purge)[\s\x{FEFF}]",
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
    "git push -f",
    "git branch -D",
    "git reset --hard",
    "git clean -f",
    "rm -rf",
    "rmdir /S",
    "del /S",
    "Remove-Item -Recurse",
    "mkfs",
    "dd to a device",
    "write to a raw disk",
    "aws s3 sync --delete",
    "aws s3 rm --recursive",
    "gsutil rm -r",
    "rclone sync/delete/purge",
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
        if !may_hold_command(text) {
            return false;
        }
        // The three command rules walk the same commands (which commands a
        // nested shell holds does not depend on the rule), so one split asks
        // all three: the same answer as three someCommand calls, a third of
        // the work.
        some_command(text, Shell::Any, &|w, shell| {
            cmd_recursive_delete(w, &["rmdir", "rd"]) || cmd_recursive_delete(w, &["del", "erase"]) || ps_tree_delete(w, shell)
        }, 0)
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

/// False when no command rule can match `text`, and no shell can nest in
/// it: without a quote or a backtick, split_commands' words are the runs
/// between its separators, and every rule needs a word naming a verb or a
/// shell. Allocates nothing; true leaves the answer to the rules.
fn may_hold_command(text: &str) -> bool {
    let bytes = text.as_bytes();
    if memchr::memchr3(b'\'', b'"', b'`', bytes).is_some() {
        return true;
    }
    let is = |word: &[u8], names: &[&str]| names.iter().any(|name| lower_is_bytes(word, name));
    bytes
        .split(|b| matches!(b, b' ' | b'\t' | b';' | b'|' | b'&' | b'\r' | b'\n' | b'(' | b'{' | b')' | b'}'))
        .any(|word| {
            if word.is_empty() {
                return false;
            }
            // cmdRecursiveDelete's verb, before any `/`.
            let before_slash = &word[..memchr::memchr(b'/', word).unwrap_or(word.len())];
            if is(before_slash, &["rmdir", "rd", "del", "erase"]) {
                return true;
            }
            // psTreeDelete's verb: after the last backslash before a line
            // terminator (only U+2028 and U+2029 are left inside a word).
            let line = match memchr::memchr(0xE2, word) {
                None => word,
                Some(_) => {
                    let ends = [memchr::memmem::find(word, "\u{2028}".as_bytes()), memchr::memmem::find(word, "\u{2029}".as_bytes())];
                    &word[..ends.into_iter().flatten().min().unwrap_or(word.len())]
                }
            };
            let verb = memchr::memrchr(b'\\', line).map_or(line, |at| &word[at + 1..]);
            if is(verb, &["remove-item", "ri", "rmdir", "rd", "del", "erase", "rm"]) {
                return true;
            }
            // A shell some_command looks into, with or without `.exe`.
            ["cmd", "powershell", "pwsh"].iter().any(|name| {
                lower_is_bytes(word, name)
                    || (word.len() == name.len() + 4 && lower_is_bytes(&word[..name.len()], name) && lower_is_bytes(&word[name.len()..], ".exe"))
            })
        })
}

fn lower_is_bytes(word: &[u8], name: &str) -> bool {
    word.eq_ignore_ascii_case(name.as_bytes())
}

/// Whether `word.to_lowercase() == name`, for a lowercase ASCII `name`
/// without `k`, without allocating. Only ASCII letters lowercase to ASCII
/// letters, except U+212A KELVIN SIGN to `k`, so for such a name the two
/// agree.
fn lower_is(word: &str, name: &str) -> bool {
    debug_assert!(name.bytes().all(|b| b.is_ascii() && !b.is_ascii_uppercase() && b != b'k'));
    word.eq_ignore_ascii_case(name)
}

/// someCommand, with MAX_SHELL_NESTING = 4.
fn some_command(text: &str, shell: Shell, rule: &dyn Fn(&[String], Shell) -> bool, depth: usize) -> bool {
    for words in split_commands(text) {
        let first = words[0].as_str();
        // `to_lowercase` with any `.exe` stripped, then compared.
        let head = |name: &str| {
            lower_is(first, name)
                || (first.len() == name.len() + 4
                    && first.get(..name.len()).is_some_and(|stem| lower_is(stem, name))
                    && first.get(name.len()..).is_some_and(|ext| lower_is(ext, ".exe")))
        };
        let cmd = head("cmd");
        let inner = if cmd {
            words.iter().skip(1).position(|w| w.eq_ignore_ascii_case("/c") || w.eq_ignore_ascii_case("/k"))
        } else if head("powershell") || head("pwsh") {
            words.iter().skip(1).position(|w| ps_command_flag(w))
        } else {
            None
        };
        if let Some(found) = inner {
            let inner = found + 1;
            if depth >= 4 {
                return true;
            }
            let inner_shell = if cmd { Shell::Any } else { Shell::PowerShell };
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
    fn first(w: &str) -> &str {
        w.split('/').next().unwrap_or("")
    }
    let Some(at) = words.iter().position(|w| verbs.iter().any(|verb| lower_is(first(w), verb))) else { return false };
    let glued = &words[at][words[at].split('/').next().unwrap_or("").len()..];
    std::iter::once(glued)
        .chain(words[at + 1..].iter().map(String::as_str))
        .any(|w| w.starts_with('/') && w.split('/').any(|sw| sw == "s" || sw == "S"))
}

/// psTreeDelete.
fn ps_tree_delete(words: &[String], shell: Shell) -> bool {
    // `/^.*\\/`: through the last backslash before any line terminator.
    let first = &words[0];
    let line = first.find(is_line_terminator).unwrap_or(first.len());
    let verb = match first[..line].rfind('\\') {
        Some(at) => &first[at + 1..],
        None => first.as_str(),
    };
    if !["remove-item", "ri", "rmdir", "rd", "del", "erase", "rm"].iter().any(|name| lower_is(verb, name)) {
        return false;
    }
    let args = &words[1..];
    if !args.iter().any(|w| ps_parameter(w, "r")) {
        return false;
    }
    !lower_is(verb, "rm") || shell == Shell::PowerShell || args.iter().any(|w| ps_parameter(w, "fo"))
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

    #[napi(object)]
    pub struct HintProbe {
        pub probe: String,
        pub previous_length: f64,
    }

    /// The scan of one detector. `next` writes [start, end, sepEnd, flags]
    /// into `out` and returns the kind (0 done, 1 row).
    #[napi]
    pub struct NativeLineScanner {
        inner: LineScan,
    }

    #[napi]
    impl NativeLineScanner {
        #[napi(constructor, catch_unwind)]
        pub fn new(gate_hints: Vec<String>, pattern_hints: Vec<Vec<String>>, hint_finals: Vec<String>) -> Result<Self, ErrorCode> {
            Ok(Self { inner: LineScan::new(&gate_hints, &pattern_hints, &hint_finals)? })
        }

        /// The read into the hint tail and/or the rows (`mode`); returns the flags.
        #[napi(catch_unwind)]
        pub fn push(&mut self, data: JsString, prior: f64, mode: u32) -> Result<u32, ErrorCode> {
            let data = read_string(&data)?;
            Ok(self.inner.push(&data, units(prior)?, mode)?)
        }

        #[napi(catch_unwind)]
        pub fn drop(&mut self, dropped: f64) -> Result<(), ErrorCode> {
            Ok(self.inner.drop_front(units(dropped)?)?)
        }

        /// The last pushed read's hint text and where its new part starts.
        #[napi(catch_unwind)]
        pub fn hint_probe(&self) -> HintProbe {
            let (probe, previous) = self.inner.hint_probe();
            HintProbe { probe: probe.to_owned(), previous_length: previous as f64 }
        }

        #[napi(catch_unwind)]
        pub fn reset_hints(&mut self) {
            self.inner.reset_hints();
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
        LineScan::new(&gate, &patterns, &[]).unwrap()
    }

    fn rows(s: &mut LineScan, data: &str, frame: bool, mask: u32, all: bool) -> Vec<(u32, usize, usize, usize, u32)> {
        let prior = s.pending_units();
        s.push(data, prior, PUSH_ROWS).unwrap();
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
    fn a_scanner_reads_only_its_own_hints() {
        // The matchers are shared by hint set: a scanner made after another
        // set was built still matches the hints it was given, and only those.
        for (hint, other) in [("alpha", "gamma"), ("gamma", "alpha"), ("alpha", "gamma")] {
            let mut s = scan(&[hint], &[&[other]]);
            let got = rows(&mut s, &format!("{other}\n{hint}\n"), false, 0, false);
            assert_eq!(got, vec![(1, 6, 11, 12, SKIPPED_NONBLANK), (0, 12, 12, 12, 0)], "gate {hint}");
            let got = rows(&mut s, &format!("{hint}\n{other}\n"), false, 1, false);
            assert_eq!(got, vec![(1, 0, 5, 6, 0), (1, 6, 11, 12, 0), (0, 12, 12, 12, 0)], "gate {hint}, pattern {other}");
        }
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
        s.push("é😀x", 0, PUSH_ROWS).unwrap();
        assert_eq!(s.pending_units(), 4);
        // Cutting inside the surrogate pair leaves one unit standing for its low half.
        s.push("y", 4, PUSH_ROWS).unwrap();
        s.drop_front(2).unwrap();
        assert_eq!(s.pending_units(), 3);
        assert_eq!(s.pending, "\u{FFFD}xy");
        assert_eq!(s.push("z", 7, PUSH_ROWS).unwrap(), ROWS_OUT_OF_STEP, "a wrong prior length takes nothing");
        assert_eq!(s.pending_units(), 3);
    }

    #[test]
    fn a_read_left_unfinished_is_read_again_from_the_start() {
        let mut s = scan(&[], &[]);
        s.push("a\nb\n", 0, PUSH_ROWS).unwrap();
        assert_eq!(s.next(false, 0, true).unwrap().kind, KIND_ROW);
        // The detector's loop stopped there (a callback threw); its buffer is the whole read.
        s.push("c\n", 4, PUSH_ROWS).unwrap();
        let first = s.next(false, 0, true).unwrap();
        assert_eq!((first.kind, first.start, first.end), (KIND_ROW, 0, 1));
    }

    #[test]
    fn gives_back_the_room_of_a_large_read() {
        let mut s = scan(&[], &[]);
        let big = "x".repeat(1 << 20);
        s.push(&big, 0, PUSH_ROWS).unwrap();
        s.drop_front((1 << 20) - 100).unwrap();
        assert_eq!(s.next(false, 0, false).unwrap().kind, KIND_DONE);
        assert!(s.pending.capacity() <= SHRINK_ABOVE, "{}", s.pending.capacity());
        assert_eq!(s.pending_units(), 100);
    }

    fn hints(finals: &[&str]) -> LineScan {
        let finals: Vec<String> = finals.iter().map(|s| s.to_string()).collect();
        LineScan::new(&[], &[], &finals).unwrap()
    }

    #[test]
    fn keeps_the_hint_tail_as_the_detector_does() {
        let mut s = hints(&["proceed?"]);
        // The title's OSC spans three reads: held open, then stripped whole.
        assert_eq!(s.push("ab\x1b]0;ti", 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.hint_probe(), ("ab\x1b]0;ti", 0));
        assert_eq!(s.push("tle\x1b[1m", 0, PUSH_HINTS).unwrap(), 0);
        // The open OSC reads as the text it strips to (the CSI in it goes),
        // and counts next time as that text, nine units.
        assert_eq!(s.hint_probe(), ("ab\x1b]0;title", 2));
        assert_eq!(s.push("\x07Do you want to proceed?", 0, PUSH_HINTS).unwrap(), HINT);
        assert_eq!(s.hint_probe(), ("abDo you want to proceed?", 2 + 9));
        // An unfinished CSI is held and not counted.
        assert_eq!(s.push("x\x1b[?2", 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.hint_probe().1, 25);
        assert_eq!(s.push("5hy", 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.hint_probe(), ("abDo you want to proceed?xy", 26));
        s.reset_hints();
        assert_eq!(s.push("z", 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.hint_probe(), ("z", 0));
    }

    #[test]
    fn finds_a_final_piece_that_began_before_the_new_text() {
        let mut s = hints(&["proceed?"]);
        assert_eq!(s.push("Do you want to proc", 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.push("eed?", 0, PUSH_HINTS).unwrap(), HINT);
        // Far behind the new text, it is old news.
        s.push(&"x".repeat(40), 0, PUSH_HINTS).unwrap();
        assert_eq!(s.push("y", 0, PUSH_HINTS).unwrap(), 0);
    }

    #[test]
    fn reads_a_final_through_the_gaps_a_hint_may_hold() {
        let mut s = hints(&["Allowtooluse", "3.Don"]);
        // Cursor moves strip to nothing, spaces and a frame rule are gaps.
        assert_eq!(s.push("Allow \u{2502} tool\x1b[5Gus", 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.push("e", 0, PUSH_HINTS).unwrap(), HINT);
        // Prose with the same last word is no hint.
        assert_eq!(s.push(" because we use it", 0, PUSH_HINTS).unwrap(), 0);
        // A long run of gaps before the new text is passed over, not counted.
        assert_eq!(s.push(&format!("3.{}", " ".repeat(500)), 0, PUSH_HINTS).unwrap(), 0);
        assert_eq!(s.push("Don", 0, PUSH_HINTS).unwrap(), HINT);
    }

    #[test]
    fn holds_the_tail_and_a_long_open_escape_to_4096_units() {
        let mut s = hints(&[]);
        s.push(&"é".repeat(5000), 0, PUSH_HINTS).unwrap();
        assert_eq!(s.hint_tail_units, HINT_TAIL);
        assert_eq!(s.hint_tail.chars().count(), HINT_TAIL);
        s.reset_hints();
        s.push("\x1b]1337;File=", 0, PUSH_HINTS).unwrap();
        s.push(&"QUJD".repeat(1024), 0, PUSH_HINTS).unwrap();
        // Past 4096 units its start is read as text: what is held is the rest,
        // no OSC any more, so the next read settles it.
        assert_eq!(utf16_len(s.hint_open.as_bytes()), HINT_TAIL);
        for _ in 0..50 {
            s.push(&"QUJD".repeat(1024), 0, PUSH_HINTS).unwrap();
        }
        assert_eq!(s.hint_open, "");
        assert_eq!(s.hint_tail_units, HINT_TAIL);
        // A cut inside a surrogate pair keeps one unit on each side.
        s.reset_hints();
        s.push(&format!("\x1b]0;{}z", "😀".repeat(3000)), 0, PUSH_HINTS).unwrap();
        assert_eq!(utf16_len(s.hint_open.as_bytes()), HINT_TAIL);
        assert!(s.hint_open.starts_with('\u{FFFD}'));
        assert!(s.probe.contains("\u{FFFD}\u{FFFD}"));
    }

    #[test]
    fn cuts_a_long_open_escape_before_a_csi_the_cut_would_split() {
        let mut s = hints(&[]);
        // The cut 4096 units from the end lands inside `ESC[31m`.
        let data = format!("\x1b]0;{}Allow\x1b[31mtool use{}", "x".repeat(50), "y".repeat(4085));
        s.push(&data, 0, PUSH_HINTS).unwrap();
        assert!(s.probe.contains("Allowtool use"), "the CSI is stripped whole");
        assert!(s.hint_open.starts_with("\x1b[31m"));
        assert_eq!(utf16_len(s.hint_open.as_bytes()), HINT_TAIL + 2);
    }

    #[test]
    fn reads_a_gate_in_each_piece_a_cursor_move_splits_a_row_into() {
        // Stripped whole, the OSC (ended by ST, which the strip does not
        // know) runs on to the BEL and takes the banner with it.
        let row = "\x1b]8;;https://example.test\x1b\\\x1b[HGr\x1b[31mok 4.6 is here\x07";
        let mut s = scan(&["grok"], &[]);
        let got = rows(&mut s, &format!("{row}\n"), false, 0, false);
        assert_eq!(got[0].0, 1, "the row is read");
        let mut s = scan(&["grok"], &[]);
        let got = rows(&mut s, row, false, 0, false);
        assert_eq!(got.last().unwrap().4 & TAIL_GATE, TAIL_GATE, "the unfinished row is read");
        // An OSC and cursor moves with no gate in any piece: not read.
        let mut s = scan(&["grok"], &[]);
        let got = rows(&mut s, "\x1b]8;;u\x1b\\\x1b[Hplain\x1b[5;1Htext\x07\n", false, 0, false);
        assert_eq!(got[0].0, KIND_DONE);
        assert_eq!(cup_end(b"\x1b[12;34H", 0), Some(8));
        assert_eq!(cup_end(b"\x1b[f", 0), Some(3));
        assert_eq!(cup_end(b"\x1b[12345H", 0), None);
        assert_eq!(cup_end(b"\x1b[1;2;3H", 0), None);
    }

    /// The command rules as three separate someCommand calls, with no
    /// prefilter: what `Critical::matches` answered before it asked them
    /// in one split.
    fn critical_matches_three_walks(text: &str) -> bool {
        let critical = Critical::shared();
        if critical.regexes.is_match(text) {
            return true;
        }
        if !text.contains(|c: char| c == '/' || is_dash(c)) {
            return false;
        }
        let old_ps = |words: &[String], shell: Shell| {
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
            args.iter().any(|w| ps_parameter(w, "r")) && (verb != "rm" || shell == Shell::PowerShell || args.iter().any(|w| ps_parameter(w, "fo")))
        };
        let old_cmd = |words: &[String], verbs: &[&str]| {
            let first = |w: &String| w.split('/').next().unwrap_or("").to_lowercase();
            let Some(at) = words.iter().position(|w| verbs.contains(&first(w).as_str())) else { return false };
            let glued = &words[at][words[at].split('/').next().unwrap_or("").len()..];
            std::iter::once(glued)
                .chain(words[at + 1..].iter().map(String::as_str))
                .any(|w| w.starts_with('/') && w.split('/').any(|sw| sw.to_lowercase() == "s"))
        };
        old_some_command(text, Shell::Any, &|w, _| old_cmd(w, &["rmdir", "rd"]), 0)
            || old_some_command(text, Shell::Any, &|w, _| old_cmd(w, &["del", "erase"]), 0)
            || old_some_command(text, Shell::Any, &old_ps, 0)
    }

    fn old_some_command(text: &str, shell: Shell, rule: &dyn Fn(&[String], Shell) -> bool, depth: usize) -> bool {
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
                if depth >= 4 {
                    return true;
                }
                let inner_shell = if head == "cmd" { Shell::Any } else { Shell::PowerShell };
                if old_some_command(&words[found + 2..].join(" "), inner_shell, rule, depth + 1) {
                    return true;
                }
            } else if rule(&words, shell) {
                return true;
            }
        }
        false
    }

    #[test]
    fn critical_answers_as_three_walks_did() {
        const TOKENS: &[&str] = &[
            "rd", "RD", "Rd", "rmdir", "del", "DEL", "erase", "ri", "rm", "Remove-Item", "cmd", "CMD.EXE", "cmd.exe",
            "powershell", "PowerShell.exe", "pwsh", "pwsh.EXE", "/s", "/S", "/c", "/k", "/q", "/s/q", "-r", "-R",
            "-Recurse", "-fo", "-Force", "-c", "-Command", "-co", "x", "src/a.ts", "\"rd\"", "'/s'", "`r`d", "r\"d\"",
            ";", "|", "&&", "(", ")", "{", "}", "C:\\bin\\rd", "C:\\x\\Remove-Item", "rd\u{2028}x", "a\u{2029}\\rm",
            "\u{2013}r", "\u{2014}Recurse", "\t", "\u{212A}", "\u{17F}", "\u{130}", "del/s", "rmdir/S/Q", "rd.exe",
            "cmdx", "xrd", "ok", "(12ms)", "[build]", "...", "\r", "\n", "`", "\"", "'",
        ];
        let mut seed: u64 = 0x5eed;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((seed >> 33) as usize) % n
        };
        for _ in 0..200_000 {
            let mut text = String::new();
            for _ in 0..1 + next(9) {
                text.push_str(TOKENS[next(TOKENS.len())]);
                if next(4) != 0 {
                    text.push(' ');
                }
            }
            assert_eq!(critical_matches(&text), critical_matches_three_walks(&text), "{text:?}");
        }
    }

    #[test]
    fn critical_matches_what_the_patterns_match() {
        for yes in [
            "git push --force origin main",
            "GIT PUSH -f",
            "git push origin main -f",
            "git push -uf origin main",
            "aws s3 sync build/ s3://b --delete",
            "aws --profile x s3 rm s3://b --recursive",
            "gsutil -m rm -r gs://b/old",
            "rclone purge r:old",
            "git branch -D old",
            "mkfs.ext4 /dev/sdb1",
            "dd if=x.iso of=/dev/sdb bs=4M",
            "cat x.img > /dev/nvme0n1",
            "git reset --hard HEAD~1",
            "git clean -d -f",
            "git clean -f",
            "git clean -fdx",
            "git clean -xdf",
            "git clean --force -d",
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
            "git clean -xd",
            "C:\\Windows\\System32\\rmdir /s x",
            "deleted from the list",
            "git push -force-with-lease",
            "git branch -d old",
            "git push -u origin main",
            "aws s3 sync build/ s3://b",
            "aws s3 rm s3://b/one",
            "gsutil rm gs://b/one",
            "rclone copy a r:b",
            "dd if=a.img of=b.img",
            "echo x > /dev/null",
            "",
        ] {
            assert!(!critical_matches(no), "{no}");
        }
    }
}

