# wmux portable-pty changes

Source: crates.io portable-pty 0.9.0, MIT license (LICENSE.md). Upstream:
https://github.com/wezterm/wezterm/tree/main/pty

Only the library sources and normalized manifest are vendored. Example targets
are omitted because the examples are not shipped here.

Windows changes:

- Load the selected ConPTY DLL by absolute path, with dependency lookup restricted
  to its directory and System32. Resolve bundled `Conpty*` exports or inbox exports
  per instance; keep its library loaded until the HPCON is closed.
- Clear the inherited "ignore Ctrl+C" flag before creating the child, as node-pty
  does. The daemon is started in a new process group, which sets it.
- Match node-pty's default creation flags; expose optional clear/release functions.
- Create the child suspended, assign it to a kill-on-close Job Object, then resume.
  Termination affects the owned Windows process tree. Correct TerminateJobObject's
  success/error handling. WSL Linux descendants still require runtime qualification.
- Add a default no-op `MasterPty::clear` method, overridden by ConPTY.
- Give out the handles a running ConPTY pane needs to go on in another process, and
  build a pane from copies of them (`ConPtyMasterPty::with_handles`/`adopt`,
  `WinChild::adopt`). Bundled conpty.dll only: the in-box one has no pack call.

Unix changes:

- Mark inherited descriptors close-on-exec instead of closing them in `pre_exec`.
  This preserves Rust Command's spawn-error pipe and avoids Chromium's inherited
  FD-ownership checks when loaded inside Electron. Linux uses `close_range` with
  `CLOSE_RANGE_CLOEXEC`, falling back to per-descriptor `fcntl` where unavailable.
  Other Unix targets use the per-descriptor path. Successful exec still closes
  all non-stdio inherited descriptors.

- `unix::adopt_master` goes on with a master that stayed open across an exec.

The wmux N-API adapter supplies bounded queues and dedicated read/write/wait
threads separately.
