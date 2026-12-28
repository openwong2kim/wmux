#pragma once
// What a test app understood, one line each, in the file named by its first argument:
//   L x y  D x y  R x y   left, double and right click, in client coordinates
//   C c    W delta        a typed character, the wheel
//   S      B      O       Ctrl+S, a button or clickable Static, an owner-drawn button
#include <windows.h>
#include <windowsx.h>
#include <share.h>
#include <stdarg.h>
#include <stdio.h>

static wchar_t g_log[MAX_PATH];

static void Log(const char* format, ...) {
  FILE* file = _wfsopen(g_log, L"ab", _SH_DENYNO);
  if (!file) return;
  va_list args;
  va_start(args, format);
  vfprintf(file, format, args);
  va_end(args);
  fputc('\n', file);
  fclose(file);
}
