### Fixed

- **A terminal behind a page keeps following its output when you come back
  to a smaller window.** If the window got shorter while a terminal sat
  behind Fleet or another page, it could come back a few lines above the
  bottom, show the jump-to-bottom button and stop following new output. It
  now returns at the bottom and keeps up; a terminal you had scrolled up stays
  where you left it.
