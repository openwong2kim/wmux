// CoverWatch <logPath> <commandPath>
//
// CI-only measurement tool for measure-background-click.mjs. Shows a plain
// window ("wmux cover") that covers the target window, and logs to
// <logPath>, one line each, with milliseconds since start:
//
//   hwnd <hex>                 this window's handle, once
//   fg <ms> <hex> <pid>        every foreground window change (sampled each ms)
//   cur <ms> <x> <y>           every cursor position change (sampled each ms)
//   above <ms> <hex>:<pid> ... every change of the visible top-level windows
//                              above this one in z-order (sampled each ms):
//                              a menu or popup that shows over the cover
//   ack <seq> <detail>         a command was applied
//
// Commands come from <commandPath>, rewritten whole by the caller as
// "<seq> <verb> [args]" (it is read when its seq grows):
//
//   cover <x> <y> <w> <h>      move and size the window (physical pixels)
//   front                      take the foreground: an injected no-op key
//                              (VK 0xB9, as UIA does) and SetForegroundWindow
//   park <x> <y>               SetCursorPos
//   esc                        an injected Escape press, to whatever has the
//                              front (closes a menu that a click opened)
//   dismiss <pid> <hex>        Escape posted to every other visible top-level
//                              window of <pid> (a menu), and WM_CANCELMODE to
//                              the window <hex> (the page)
//   quit
//
// The process is DPI aware (PerMonitorV2), so all units are physical pixels,
// the helper's own unit.

using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

internal static unsafe class Program
{
    [DllImport("user32.dll")] private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(nint hwnd);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(nint value);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] private static extern uint SendInput(uint n, INPUT* inputs, int size);
    [DllImport("user32.dll")] private static extern nint GetWindow(nint hwnd, uint cmd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint hwnd);
    [DllImport("user32.dll")] private static extern bool PostMessage(nint hwnd, uint msg, nuint wParam, nint lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc proc, nint lParam);
    private delegate bool EnumProc(nint hwnd, nint lParam);
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);

    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public nint dwExtraInfo; }

    // INPUT with the union sized for MOUSEINPUT (the largest member).
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; }

    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static StreamWriter log = null!;
    private static readonly object LogLock = new();

    private static void Log(string line)
    {
        lock (LogLock)
        {
            log.WriteLine(line);
            log.Flush();
        }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        if (args.Length < 2) return;
        SetProcessDpiAwarenessContext(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        timeBeginPeriod(1);
        log = new StreamWriter(new FileStream(args[0], FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
        string commandPath = args[1];

        ApplicationConfiguration.Initialize();
        var form = new Form
        {
            Text = "wmux cover",
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            Location = new Point(0, 0),
            Size = new Size(200, 200),
            BackColor = Color.DimGray,
            ShowInTaskbar = true,
        };
        form.Shown += (_, _) =>
        {
            Log($"hwnd {form.Handle:x}");
            new Thread(() => Sample(form.Handle)) { IsBackground = true, Priority = ThreadPriority.AboveNormal }.Start();
            var timer = new System.Windows.Forms.Timer { Interval = 10 };
            long seen = 0;
            timer.Tick += (_, _) =>
            {
                string text;
                try
                {
                    text = File.ReadAllText(commandPath).Trim();
                }
                catch (IOException)
                {
                    return;
                }
                var parts = text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length < 2 || !long.TryParse(parts[0], out var seq) || seq <= seen) return;
                seen = seq;
                Log($"ack {seq} {Apply(form, parts)}");
                if (parts[1] == "quit") Application.Exit();
            };
            timer.Start();
        };
        Application.Run(form);
    }

    private static string Apply(Form form, string[] parts)
    {
        int Arg(int i) => int.Parse(parts[i]);
        switch (parts[1])
        {
            case "cover":
                // HWND_TOP, SWP_SHOWWINDOW | SWP_NOACTIVATE
                SetWindowPos(form.Handle, 0, Arg(2), Arg(3), Arg(4), Arg(5), 0x0040 | 0x0010);
                return "covered";
            case "front":
            {
                var keys = stackalloc INPUT[2];
                keys[0] = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0xB9 } };
                keys[1] = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0xB9, dwFlags = 2 } };
                SendInput(2, keys, sizeof(INPUT));
                bool ok = SetForegroundWindow(form.Handle);
                Thread.Sleep(30);
                return GetForegroundWindow() == form.Handle ? "front" : $"not-front set={ok}";
            }
            case "park":
                SetCursorPos(Arg(2), Arg(3));
                return "parked";
            case "dismiss":
            {
                uint pid = uint.Parse(parts[2]);
                nint page = (nint)long.Parse(parts[3], System.Globalization.NumberStyles.HexNumber);
                int n = 0;
                EnumWindows((w, _) =>
                {
                    GetWindowThreadProcessId(w, out var wpid);
                    if (wpid == pid && w != page && IsWindowVisible(w))
                    {
                        PostMessage(w, 0x0100 /* WM_KEYDOWN */, 0x1B, 0x00010001);
                        PostMessage(w, 0x0101 /* WM_KEYUP */, 0x1B, unchecked((nint)0xC0010001));
                        n++;
                    }
                    return true;
                }, 0);
                PostMessage(page, 0x001F /* WM_CANCELMODE */, 0, 0);
                return $"dismissed {n}";
            }
            case "esc":
            {
                var keys = stackalloc INPUT[2];
                keys[0] = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0x1B } };
                keys[1] = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = 0x1B, dwFlags = 2 } };
                SendInput(2, keys, sizeof(INPUT));
                return "escaped";
            }
            default:
                return "bye";
        }
    }

    private static void Sample(nint self)
    {
        string lastAbove = "";
        nint lastFg = -1;
        int lastX = int.MinValue, lastY = int.MinValue;
        while (true)
        {
            var fg = GetForegroundWindow();
            if (fg != lastFg)
            {
                lastFg = fg;
                GetWindowThreadProcessId(fg, out var pid);
                Log($"fg {Clock.ElapsedMilliseconds} {fg:x} {pid}");
            }
            if (GetCursorPos(out var p) && (p.X != lastX || p.Y != lastY))
            {
                lastX = p.X;
                lastY = p.Y;
                Log($"cur {Clock.ElapsedMilliseconds} {p.X} {p.Y}");
            }
            var above = new StringBuilder();
            int n = 0;
            for (nint w = GetWindow(self, 3 /* GW_HWNDPREV */); w != 0 && n < 64; w = GetWindow(w, 3), n++)
            {
                if (!IsWindowVisible(w)) continue;
                GetWindowThreadProcessId(w, out var wpid);
                above.Append(' ').Append(w.ToString("x")).Append(':').Append(wpid);
            }
            var aboveText = above.ToString();
            if (aboveText != lastAbove)
            {
                lastAbove = aboveText;
                Log($"above {Clock.ElapsedMilliseconds}{aboveText}");
            }
            Thread.Sleep(1);
        }
    }
}
