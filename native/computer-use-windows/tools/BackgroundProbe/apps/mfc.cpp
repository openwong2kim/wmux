// An MFC frame with a standard button and a view that draws itself.
#include <afxwin.h>
#include "log.h"

class View : public CWnd {
  afx_msg void OnLButtonDown(UINT, CPoint p) { SetFocus(); SetCapture(); Log("L %d %d", p.x, p.y); }
  afx_msg void OnLButtonUp(UINT, CPoint) { ReleaseCapture(); }
  afx_msg void OnLButtonDblClk(UINT, CPoint p) { Log("D %d %d", p.x, p.y); }
  afx_msg void OnRButtonDown(UINT, CPoint p) { Log("R %d %d", p.x, p.y); }
  afx_msg BOOL OnMouseWheel(UINT, short delta, CPoint) { Log("W %d", delta); return TRUE; }
  afx_msg void OnChar(UINT c, UINT, UINT) { if (c >= 32) Log("C %c", (char)c); }
  afx_msg void OnKeyDown(UINT key, UINT, UINT) { if (key == 'S' && GetKeyState(VK_CONTROL) < 0) Log("S"); }
  DECLARE_MESSAGE_MAP()
};

BEGIN_MESSAGE_MAP(View, CWnd)
  ON_WM_LBUTTONDOWN()
  ON_WM_LBUTTONUP()
  ON_WM_LBUTTONDBLCLK()
  ON_WM_RBUTTONDOWN()
  ON_WM_MOUSEWHEEL()
  ON_WM_CHAR()
  ON_WM_KEYDOWN()
END_MESSAGE_MAP()

class Frame : public CFrameWnd {
  CButton button;
  View view;

 public:
  BOOL Make() {
    return Create(nullptr, L"PROBE mfc", WS_OVERLAPPEDWINDOW | WS_VISIBLE, CRect(80, 80, 680, 530)) &&
           button.Create(L"Press", WS_CHILD | WS_VISIBLE, CRect(10, 10, 110, 50), this, 100) &&
           view.Create(AfxRegisterWndClass(CS_DBLCLKS, nullptr, (HBRUSH)(COLOR_WINDOW + 1)), L"", WS_CHILD | WS_VISIBLE | WS_BORDER, CRect(10, 70, 560, 390), this, 101);
  }
  afx_msg void OnButton() { Log("B"); }
  DECLARE_MESSAGE_MAP()
};

BEGIN_MESSAGE_MAP(Frame, CFrameWnd)
  ON_BN_CLICKED(100, &Frame::OnButton)
END_MESSAGE_MAP()

class App : public CWinApp {
  BOOL InitInstance() override {
    lstrcpynW(g_log, __wargv[1], MAX_PATH);
    auto window = new Frame;
    m_pMainWnd = window;
    return window->Make();
  }
} theApp;
