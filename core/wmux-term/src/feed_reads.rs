//! The ANSI snapshot's feed reads a plain CSI (SGR, EL, CUP, a cursor move)
//! once to classify it: its length and whether it diverges come from one
//! pass, and nothing the feed runs or tracks itself reads it again.

use crate::native_serialize::SEQUENCE_READS;
use crate::parity_support::fed;

/// Reads made while feeding `chunks`, which must not be refused.
fn reads(chunks: &[&str]) -> usize {
    SEQUENCE_READS.with(|reads| reads.set(0));
    let fed = fed(40, 5, 100, chunks);
    assert!(!fed.divergent, "{chunks:?}");
    SEQUENCE_READS.with(|reads| reads.get())
}

#[test]
fn a_plain_csi_is_read_once() {
    // 11 plain sequences.
    let redraw = "\x1b[H\x1b[2K\x1b[1;32mAgent\x1b[0m \x1b[38;5;196mx\x1b[48;2;1;2;3my\
                  \x1b[3;5f\x1b[2A\x1b[2C\x1b[4d\x1b[m\r\n";
    assert_eq!(reads(&[redraw]), 11);
}

#[test]
fn a_plain_csi_split_across_feeds_is_read_whole_once_more() {
    // Cut off, it is read for the pass and then for its length, held, and
    // read once whole with its next bytes; the second SGR once.
    assert_eq!(reads(&["a\x1b[1;3", "2mb\x1b[0m"]), 2 + 1 + 1);
}
