# wmux compatibility fork

Source: the published `vte` 0.15.0 crate from crates.io (git
3b3da71c34cc1256c7e20981cf03f8eb95e08ffc of https://github.com/alacritty/vte).
The Apache-2.0 and MIT licenses and upstream README are retained. Only the
library source and normalized Cargo manifest are included; the omitted upstream
example target was removed from the manifest.

`core/wmux-term` and `vendor/alacritty_terminal` both take this copy as a path
dependency, so every build of the native core parses with it, alacritty_terminal's
standalone test build included.

Local changes:

- `src/lib.rs` `ground_dispatch` hands each run of printable ASCII
  (`0x20..=0x7e`) to a new `Perform::print_ascii_run` whole. Controls, DEL
  and every other character still go one at a time to `execute` or `print`.
  The default `print_ascii_run` calls `print` for each character, so a
  `Perform` that does not implement it sees what it saw before.
- `src/ansi.rs` adds `Handler::input_ascii_run`, which by default calls
  `input` for each character. `Performer::print_ascii_run` passes the run to
  it and keeps the run's last character for REP, as `print` does.
  Added 2026-12-05.
- `src/lib.rs` `advance_partial_utf8`: a feed that completes a character
  split across feeds and then ends inside another multibyte character
  consumed every valid byte it had copied after the first character, so
  those bytes (a BS, say) never ran. It now consumes only the first
  character's remaining bytes, as the path for a complete buffer does, and
  the rest is parsed again. wmux-term's `ascii_run_parity` checks that a
  split feed leaves the same screen as the whole feed. Added 2026-12-05.
