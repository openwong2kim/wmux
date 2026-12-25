#!/bin/sh
# The AppImage's start program (forge.config.ts, MakerAppImage `bin`).
#
# Chromium needs its sandbox, and an AppImage cannot carry the setuid helper the
# .deb installs, so it needs an unprivileged user namespace. Where the system
# refuses one (Ubuntu 24.04 and newer do), the program ends at once, with its
# reason on a stderr nobody sees. Say it instead. Never turn the sandbox off
# from here: wmux's browser opens any web page.

here=$(dirname "$(readlink -f "$0")")
start() { exec "$here/wmux" "$@"; }

# Run as Node, or without the sandbox by the person's own choice: as it is.
[ -n "$ELECTRON_RUN_AS_NODE" ] && start "$@"
for arg in "$@"; do
  [ "$arg" = --no-sandbox ] && start "$@"
done

say() {
  printf '%s\n' "$1" >&2
  if [ -n "$DISPLAY$WAYLAND_DISPLAY" ]; then
    # 0 and 1: read, by its button or by closing the window.
    if command -v zenity >/dev/null 2>&1; then
      zenity --error --no-markup --width=520 --title=wmux --text="$1" >/dev/null 2>&1
      [ $? -le 1 ] && exit 1
    fi
    if command -v kdialog >/dev/null 2>&1; then
      kdialog --title wmux --error "$1" >/dev/null 2>&1
      [ $? -le 1 ] && exit 1
    fi
    if command -v xmessage >/dev/null 2>&1; then
      xmessage -center "$1" >/dev/null 2>&1
      [ $? -le 1 ] && exit 1
    fi
    command -v notify-send >/dev/null 2>&1 && notify-send --urgency=critical wmux "$1" >/dev/null 2>&1
  fi
  exit 1
}

if [ "$(id -u)" = 0 ]; then
  say 'wmux does not start as root, because Chromium'"'"'s sandbox does not work there.

Start it as your own user.'
fi

# An unpacked copy whose helper was given its rights needs no namespace.
[ -u "$here/chrome-sandbox" ] && [ "$(stat -c %u "$here/chrome-sandbox" 2>/dev/null)" = 0 ] && start "$@"

# Tried for real, with the namespaces Chromium asks for: the setting alone does
# not say whether this program may. From a copy, because a system can allow
# /usr/bin/unshare by its path what it refuses everybody else. Only unshare's
# own failure (1) is a no; when it cannot be asked, start and see.
if probe=$(mktemp -d 2>/dev/null); then
  cp "$(command -v unshare)" "$probe/ask" 2>/dev/null
  "$probe/ask" --user --map-root-user --pid --net --fork true >/dev/null 2>&1
  answer=$?
  rm -f "$probe/ask"
  rmdir "$probe"
  if [ "$answer" = 1 ]; then
    say 'wmux cannot start: this system does not let an AppImage use Chromium'"'"'s sandbox. Ubuntu 24.04 and newer do this.

Install the .deb instead. It sets the sandbox up:
https://github.com/openwong2kim/wmux/releases/latest

If you accept running without the sandbox, which protects you from the web pages wmux opens, start this file with --no-sandbox.'
  fi
fi

start "$@"
