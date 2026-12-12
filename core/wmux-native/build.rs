// The pane reaper's window reads (pane_stop_win.rs, shared with the terminal
// core) are this binary's only user32 calls. Delay-load it, so a hook run,
// spawned once per agent event, does not load user32 and connect to the
// window station on every start.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/DELAYLOAD:user32.dll");
        println!("cargo:rustc-link-arg-bins=delayimp.lib");
    }
}
