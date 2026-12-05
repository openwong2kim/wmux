//! The printable-ASCII run path (vendored vte `print_ascii_run`, vendored
//! alacritty_terminal `Term::input_ascii_run`) against the per-character
//! path it stands in for. Each case feeds bytes through the parser, which
//! hands every run of printable ASCII to the run path, and replays the same
//! characters into a second terminal one `input` at a time. The two must
//! match cell for cell, with the same cursor and the same ANSI snapshot.

use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Cell;
use alacritty_terminal::term::test::TermSize;
use alacritty_terminal::term::{Config, Term};
use alacritty_terminal::vte::ansi::{Handler, Processor};

/// One step of the per-character replay. `Text` goes to `input` a character
/// at a time; `Bytes` (controls and sequences, with no printable ASCII in
/// the ground state) goes through the replay's own parser.
#[derive(Clone, Copy)]
enum Step<'a> {
    Text(&'a str),
    Bytes(&'a str),
}
use Step::{Bytes, Text};

fn term(cols: usize, rows: usize) -> Term<VoidListener> {
    let config = Config {
        scrolling_history: 100,
        ..Config::default()
    };
    Term::new(config, &TermSize::new(cols, rows), VoidListener)
}

/// `chunks` fed in order through the parser: the run path.
fn by_runs(cols: usize, rows: usize, chunks: &[&[u8]]) -> Term<VoidListener> {
    let mut term = term(cols, rows);
    let mut parser: Processor = Processor::new();
    for chunk in chunks {
        parser.advance(&mut term, chunk);
    }
    term
}

/// `steps` with every printed character passed to `input` alone.
fn by_chars(cols: usize, rows: usize, steps: &[Step]) -> Term<VoidListener> {
    let mut term = term(cols, rows);
    let mut parser: Processor = Processor::new();
    for step in steps {
        match step {
            Text(text) => text.chars().for_each(|c| term.input(c)),
            Bytes(bytes) => parser.advance(&mut term, bytes.as_bytes()),
        }
    }
    term
}

fn assert_grids(case: &str, runs: &Grid<Cell>, chars: &Grid<Cell>) {
    assert_eq!(runs.history_size(), chars.history_size(), "{case}: history");
    for y in -(runs.history_size() as i32)..runs.screen_lines() as i32 {
        let (run_row, char_row) = (&runs[Line(y)], &chars[Line(y)]);
        for x in 0..runs.columns() {
            assert_eq!(run_row[Column(x)], char_row[Column(x)], "{case}: cell {y},{x}");
        }
        assert_eq!(run_row.empty_from(), char_row.empty_from(), "{case}: row {y} erased run");
        assert_eq!(run_row.hidden_cells(), char_row.hidden_cells(), "{case}: row {y} kept cells");
    }
    assert_eq!(runs.cursor, chars.cursor, "{case}: cursor");
    assert_eq!(runs.saved_cursor, chars.saved_cursor, "{case}: saved cursor");
}

fn assert_same(case: &str, runs: &Term<VoidListener>, chars: &Term<VoidListener>) {
    assert_eq!(runs.mode(), chars.mode(), "{case}: modes");
    assert_grids(case, runs.grid(), chars.grid());
    assert_grids(case, runs.inactive_grid(), chars.inactive_grid());
    assert_eq!(
        crate::native_serialize::serialize(runs, false, None),
        crate::native_serialize::serialize(chars, false, None),
        "{case}: snapshot"
    );
}

/// `chunks` through the run path match `steps` one character at a time.
fn check(case: &str, cols: usize, rows: usize, chunks: &[&str], steps: &[Step]) {
    let chunks: Vec<&[u8]> = chunks.iter().map(|chunk| chunk.as_bytes()).collect();
    assert_same(case, &by_runs(cols, rows, &chunks), &by_chars(cols, rows, steps));
}

#[test]
fn a_run_writes_as_input_does() {
    check("plain", 20, 3, &["hello, world ~!"], &[Text("hello, world ~!")]);
    check(
        "rendition and extras",
        20,
        3,
        &["\x1b[1;31mab\x1b[58;5;3m\x1b[4mcd\x1b]8;id=1;http://e.x\x1b\\link\x1b]8;;\x1b\\"],
        &[
            Bytes("\x1b[1;31m"),
            Text("ab"),
            Bytes("\x1b[58;5;3m\x1b[4m"),
            Text("cd"),
            Bytes("\x1b]8;id=1;http://e.x\x1b\\"),
            Text("link"),
            Bytes("\x1b]8;;\x1b\\"),
        ],
    );
    check(
        "controls between runs",
        20,
        3,
        &["ab\x7fcd\tef\x08g\r\nh"],
        &[Text("ab\x7fcd"), Bytes("\t"), Text("ef"), Bytes("\x08"), Text("g"), Bytes("\r\n"), Text("h")],
    );
}

#[test]
fn a_run_wraps_as_input_does() {
    let text = "0123456789abcdefghijklmnopqrstuvwxyz";
    check("wrap and scroll", 8, 3, &[text], &[Text(text)]);
    check(
        "no auto-wrap",
        8,
        3,
        &["\x1b[?7l0123456789abc"],
        &[Bytes("\x1b[?7l"), Text("0123456789abc")],
    );
    check("pending wrap across feeds", 8, 3, &["01234567", "89"], &[Text("0123456789")]);
    check(
        "wrap inside a scroll region",
        8,
        4,
        &["\x1b[2;3r\x1b[3;1H", text],
        &[Bytes("\x1b[2;3r\x1b[3;1H"), Text(text)],
    );
    check(
        "alternate screen",
        8,
        3,
        &["main\x1b[?1049h", text],
        &[Text("main"), Bytes("\x1b[?1049h"), Text(text)],
    );
}

#[test]
fn a_run_split_across_feeds_writes_as_one() {
    check("split", 20, 3, &["ab", "cd", "ef"], &[Text("abcdef")]);
}

#[test]
fn a_run_after_a_partial_utf8_sequence() {
    let chunks: [&[u8]; 2] = [b"ab\xc3", b"\xa9cd"];
    assert_same("2-byte", &by_runs(20, 3, &chunks), &by_chars(20, 3, &[Text("ab\u{e9}cd")]));
    let chunks: [&[u8]; 2] = [b"\xed\x95", b"\x9cxy"];
    assert_same("3-byte", &by_runs(20, 3, &chunks), &by_chars(20, 3, &[Text("\u{d55c}xy")]));
}

/// A feed that completes a split character and ends inside another one
/// still runs the bytes between them (here a BS), as the whole feed does.
#[test]
fn a_split_character_keeps_the_bytes_after_it() {
    let whole: [&[u8]; 1] = [b"ab\xc3\xa9\x08\xed\x95\x9cx"];
    let split: [&[u8]; 3] = [b"ab\xc3", b"\xa9\x08\xed\x95", b"\x9cx"];
    let whole = by_runs(20, 3, &whole);
    assert_eq!(crate::parity_support::screen(&whole)[0], "ab\u{d55c} x");
    assert_same("split after the first byte", &by_runs(20, 3, &split), &whole);
}

#[test]
fn rep_repeats_the_last_character_of_a_run() {
    check("REP", 20, 3, &["abc\x1b[3b"], &[Text("abcccc")]);
    check("REP after a wrap", 8, 3, &["abcdefgh\x1b[2b"], &[Text("abcdefghhh")]);
    check("REP in the next feed", 20, 3, &["xyz", "\x1b[2b"], &[Text("xyzzz")]);
}

#[test]
fn a_run_next_to_wide_glyphs() {
    let wide = "\u{d55c}\u{ae00}\u{d55c}\u{ae00}";
    check("wide after a run", 20, 3, &[&format!("ab{wide}cd")], &[Text(&format!("ab{wide}cd"))]);
    check(
        "a run over wide glyphs",
        20,
        3,
        &[&format!("{wide}\rabc")],
        &[Text(wide), Bytes("\r"), Text("abc")],
    );
    check(
        "a run from a spacer",
        20,
        3,
        &[&format!("{wide}\x1b[1;2Hxy")],
        &[Text(wide), Bytes("\x1b[1;2H"), Text("xy")],
    );
    check(
        "a run over a leading spacer",
        8,
        3,
        &["0123456\u{d55c}\x1b[1;7Hxy"],
        &[Text("0123456\u{d55c}"), Bytes("\x1b[1;7H"), Text("xy")],
    );
}

#[test]
fn a_run_in_insert_mode() {
    check(
        "insert",
        10,
        3,
        &["abcdef\x1b[1;3H\x1b[4hXY\x1b[4l"],
        &[Text("abcdef"), Bytes("\x1b[1;3H\x1b[4h"), Text("XY"), Bytes("\x1b[4l")],
    );
    check(
        "insert to the edge",
        6,
        3,
        &["abcdef\x1b[1;2H\x1b[4hWXYZ12"],
        &[Text("abcdef"), Bytes("\x1b[1;2H\x1b[4h"), Text("WXYZ12")],
    );
}

#[test]
fn a_combining_character_after_a_run() {
    check("combining", 20, 3, &["abc\u{301}de"], &[Text("abc\u{301}de")]);
    check("combining at the edge", 8, 3, &["abcdefgh\u{301}i"], &[Text("abcdefgh\u{301}i")]);
}

#[test]
fn a_run_under_dec_line_drawing() {
    check(
        "G0",
        20,
        3,
        &["\x1b(0lqqk_x\x1b(Bab"],
        &[Bytes("\x1b(0"), Text("lqqk_x"), Bytes("\x1b(B"), Text("ab")],
    );
    check(
        "G1 through SO and SI",
        20,
        3,
        &["\x1b)0ab\x0eqqq\x0fcd"],
        &[Bytes("\x1b)0"), Text("ab"), Bytes("\x0e"), Text("qqq"), Bytes("\x0f"), Text("cd")],
    );
    check(
        "SO restored by DECRC",
        20,
        3,
        &["\x1b)0\x0e\x1b7\x0fab\x1b8qq"],
        &[Bytes("\x1b)0\x0e\x1b7\x0f"), Text("ab"), Bytes("\x1b8"), Text("qq")],
    );
}

/// Random mixes of runs, wide characters and combining characters, motion,
/// erases, modes and charsets, fed in random chunks that can split a
/// character.
#[test]
fn random_mixes_match_input() {
    const STEPS: &[Step] = &[
        Text("a"),
        Text("hello "),
        Text("0123456789"),
        Text("~!@#"),
        Text("\u{d55c}"),
        Text("\u{e9}"),
        Text("\u{301}"),
        Text("\u{1f600}"),
        Bytes("\r"),
        Bytes("\n"),
        Bytes("\x08"),
        Bytes("\t"),
        Bytes("\x1b[4h"),
        Bytes("\x1b[4l"),
        Bytes("\x1b[?7l"),
        Bytes("\x1b[?7h"),
        Bytes("\x1b[1;5H"),
        Bytes("\x1b[3G"),
        Bytes("\x1b[31;44m"),
        Bytes("\x1b[0m"),
        Bytes("\x0e"),
        Bytes("\x0f"),
        Bytes("\x1b(0"),
        Bytes("\x1b(B"),
        Bytes("\x1b)0"),
        Bytes("\x1b[2K"),
        Bytes("\x1b[42m\x1b[K"),
        Bytes("\x1b[2P"),
        Bytes("\x1b[3@"),
        Bytes("\x1b7"),
        Bytes("\x1b8"),
        Bytes("\x1b[?1049h"),
        Bytes("\x1b[?1049l"),
    ];
    let mut seed = 0x2545_f491_4f6c_dd1d_u64;
    let mut next = |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % bound as u64) as usize
    };
    for case in 0..400 {
        let steps: Vec<Step> = (0..40).map(|_| STEPS[next(STEPS.len())]).collect();
        let bytes: Vec<u8> = steps
            .iter()
            .flat_map(|step| match step {
                Text(s) | Bytes(s) => s.bytes(),
            })
            .collect();
        let mut chunks: Vec<&[u8]> = Vec::new();
        let mut rest = &bytes[..];
        while !rest.is_empty() {
            let (chunk, tail) = rest.split_at(1 + next(rest.len().min(24)));
            chunks.push(chunk);
            rest = tail;
        }
        assert_same(&format!("mix {case}"), &by_runs(10, 4, &chunks), &by_chars(10, 4, &steps));
    }
}
