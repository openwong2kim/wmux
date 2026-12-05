# wmux compatibility fork

Source: the published `vte` 0.15.0 crate from crates.io (git
3b3da71c34cc1256c7e20981cf03f8eb95e08ffc of https://github.com/alacritty/vte).
The Apache-2.0 and MIT licenses and upstream README are retained. Only the
library source and normalized Cargo manifest are included; the omitted upstream
example target was removed from the manifest.

`core/wmux-term` and `vendor/alacritty_terminal` both take this copy as a path
dependency, so every build of the native core parses with it, alacritty_terminal's
standalone test build included.
