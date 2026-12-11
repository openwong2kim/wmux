### Changed

- **Terminals you can't see stop drawing until you come back.** A terminal
  behind Fleet, Bots, Git, Settings or another page, or in a background
  workspace or tab, now holds its output and catches up the moment you return,
  ending on the same screen it would have shown. Its cursor no longer blinks
  while it is out of sight. Before, terminals under a page kept parsing every
  byte of output for a screen nobody saw. Fleet's preview of such a pane shows
  its latest output rather than the screen it had when you left it.
