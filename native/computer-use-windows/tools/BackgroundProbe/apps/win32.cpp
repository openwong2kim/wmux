// A plain Win32 window that draws itself. "message" takes the position and the
// button from the message; "cursor" asks GetCursorPos and GetAsyncKeyState, as
// some programs do, and so acts on the real mouse.
#include "log.h"

static bool g_cursor;

static POINT At(HWND window, LPARAM l) {
  POINT p = {GET_X_LPARAM(l), GET_Y_LPARAM(l)};
  if (g_cursor) {
    GetCursorPos(&p);
    ScreenToClient(window, &p);
  }
  return p;
}

static bool Held(int key) { return ((g_cursor ? GetAsyncKeyState(key) : GetKeyState(key)) & 0x8000) != 0; }

static LRESULT CALLBACK Proc(HWND window, UINT message, WPARAM w, LPARAM l) {
  POINT p = At(window, l);
  switch (message) {
    case WM_LBUTTONDOWN:
      if (!g_cursor || Held(VK_LBUTTON)) Log("L %d %d", p.x, p.y);
      return 0;
    case WM_LBUTTONDBLCLK: Log("D %d %d", p.x, p.y); return 0;
    case WM_RBUTTONDOWN:
      if (!g_cursor || Held(VK_RBUTTON)) Log("R %d %d", p.x, p.y);
      return 0;
    case WM_MOUSEWHEEL: Log("W %d", GET_WHEEL_DELTA_WPARAM(w)); return 0;
    case WM_CHAR:
      if (w >= 32) Log("C %c", (char)w);
      return 0;
    case WM_KEYDOWN:
      if (w == 'S' && Held(VK_CONTROL)) Log("S");
      return 0;
    case WM_DESTROY: PostQuitMessage(0); return 0;
  }
  return DefWindowProcW(window, message, w, l);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
  lstrcpynW(g_log, __wargv[1], MAX_PATH);
  g_cursor = !lstrcmpW(__wargv[2], L"cursor");
  WNDCLASSW c = {};
  c.style = CS_DBLCLKS;
  c.lpfnWndProc = Proc;
  c.hInstance = instance;
  c.lpszClassName = L"ProbeOwnDrawing";
  c.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
  c.hCursor = LoadCursor(nullptr, IDC_ARROW);
  RegisterClassW(&c);
  CreateWindowW(c.lpszClassName, g_cursor ? L"PROBE win32-cursor" : L"PROBE win32-message", WS_OVERLAPPEDWINDOW | WS_VISIBLE, 60, 60, 600, 450, nullptr, nullptr, instance, nullptr);
  MSG m;
  while (GetMessageW(&m, nullptr, 0, 0)) {
    TranslateMessage(&m);
    DispatchMessageW(&m);
  }
  return 0;
}
