### Changed

- **Fleet View on Windows reads per-pane memory without starting PowerShell.**
  The per-pane memory chips used to start a PowerShell query every few seconds
  while Fleet View was open, which took over half a second each time. They now
  read the same numbers directly, so Fleet View is faster and lighter on the
  machine. (#PLACEHOLDER)
