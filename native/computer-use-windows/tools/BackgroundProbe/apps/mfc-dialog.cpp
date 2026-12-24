// An MFC program that is one dialog (class #32770) and handles the mouse
// itself, with a clickable Static and an owner-drawn button.
#include <afxwin.h>
#include "log.h"

class Dialog : public CDialog {
  CStatic label;
  CButton button;

 public:
  BOOL Make() {
    alignas(4) static WORD memory[32] = {};  // a DLGTEMPLATE with no menu, class, title or controls
    auto shape = (DLGTEMPLATE*)memory;
    shape->style = WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE;
    shape->cx = 200;
    shape->cy = 100;
    if (!CreateIndirect(shape, nullptr)) return FALSE;
    SetWindowText(L"PROBE mfc-dialog");
    MoveWindow(90, 90, 600, 450);
    return label.Create(L"Label", WS_CHILD | WS_VISIBLE | SS_NOTIFY, CRect(10, 10, 110, 50), this, 100) &&
           button.Create(L"Own", WS_CHILD | WS_VISIBLE | BS_OWNERDRAW, CRect(150, 10, 250, 50), this, 101);
  }
  afx_msg void OnDrawItem(int, LPDRAWITEMSTRUCT item) { FillRect(item->hDC, &item->rcItem, (HBRUSH)(COLOR_HIGHLIGHT + 1)); }
  afx_msg void OnLButtonDown(UINT, CPoint p) { SetCapture(); Log("L %d %d", p.x, p.y); }
  afx_msg void OnLButtonUp(UINT, CPoint) { ReleaseCapture(); }
  afx_msg void OnLButtonDblClk(UINT, CPoint p) { Log("D %d %d", p.x, p.y); }
  afx_msg void OnRButtonDown(UINT, CPoint p) { Log("R %d %d", p.x, p.y); }
  afx_msg BOOL OnMouseWheel(UINT, short delta, CPoint) { Log("W %d", delta); return TRUE; }
  afx_msg void OnChar(UINT c, UINT, UINT) { if (c >= 32) Log("C %c", (char)c); }
  afx_msg void OnKeyDown(UINT key, UINT, UINT) { if (key == 'S' && GetKeyState(VK_CONTROL) < 0) Log("S"); }
  afx_msg void OnLabel() { Log("B"); }
  afx_msg void OnButton() { Log("O"); }
  DECLARE_MESSAGE_MAP()
};

BEGIN_MESSAGE_MAP(Dialog, CDialog)
  ON_WM_LBUTTONDOWN()
  ON_WM_LBUTTONUP()
  ON_WM_LBUTTONDBLCLK()
  ON_WM_RBUTTONDOWN()
  ON_WM_MOUSEWHEEL()
  ON_WM_CHAR()
  ON_WM_KEYDOWN()
  ON_WM_DRAWITEM()
  ON_STN_CLICKED(100, &Dialog::OnLabel)
  ON_BN_CLICKED(101, &Dialog::OnButton)
END_MESSAGE_MAP()

class App : public CWinApp {
  BOOL InitInstance() override {
    lstrcpynW(g_log, __wargv[1], MAX_PATH);
    auto window = new Dialog;
    m_pMainWnd = window;
    return window->Make();
  }
} theApp;
