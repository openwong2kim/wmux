using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace BackgroundProbe;

internal static unsafe class Native
{
    private delegate bool EnumProc(nint window, nint param);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc proc, nint param);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(nint window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(nint window, StringBuilder text, int size);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(nint window, out uint pid);
    [DllImport("user32.dll")] public static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool PostMessageW(nint window, uint message, nint w, nint l);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(nint window, ref Point point);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(nint window, ref Point point);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(nint window, out Bounds bounds);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern nint WindowFromPoint(Point point);
    [DllImport("user32.dll")] public static extern nint GetAncestor(nint window, uint flags);
    [DllImport("user32.dll")] public static extern nint ChildWindowFromPointEx(nint parent, Point point, uint flags);
    [DllImport("user32.dll")] public static extern uint GetDoubleClickTime();
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input* input, int size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string? app, StringBuilder command, nint pa, nint ta, bool inherit, uint flags, nint env, string? folder, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(nint window);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint thread, uint to, bool attach);
    [DllImport("user32.dll")] private static extern nint CreatePopupMenu();
    [DllImport("user32.dll")] private static extern bool DestroyMenu(nint menu);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool AppendMenuW(nint menu, uint flags, nuint id, string text);
    [DllImport("user32.dll")] private static extern bool TrackPopupMenu(nint menu, uint flags, int x, int y, int reserved, nint window, nint rect);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(nint handle);

    public record struct Point(int X, int Y);
    public record struct Bounds(int Left, int Top, int Right, int Bottom);

    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct Input
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(8)] public ushort Vk;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
        [FieldOffset(8)] public int Dx;
        [FieldOffset(12)] public int Dy;
        [FieldOffset(20)] public uint MouseFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public nint Reserved, Desktop, Title;
        public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short Show, Reserved2Size;
        public nint Reserved2, In, Out, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public nint Process, Thread;
        public int Pid, Tid;
    }

    /// <summary>The visible top-level windows, topmost first.</summary>
    public static List<nint> Windows()
    {
        var all = new List<nint>();
        EnumWindows((window, _) => { if (IsWindowVisible(window)) all.Add(window); return true; }, 0);
        return all;
    }

    public static nint Find(string title) => Windows().FirstOrDefault(w => Title(w) == title);
    public static string Title(nint window) { var s = new StringBuilder(500); GetWindowTextW(window, s, 500); return s.ToString(); }
    public static string Class(nint window) { var s = new StringBuilder(200); GetClassNameW(window, s, 200); return s.ToString(); }

    /// <summary>Starts a program with no handles of ours, so it cannot keep the caller's output open.</summary>
    public static void Start(string command)
    {
        var startup = new StartupInfo { Size = sizeof(StartupInfo) };
        if (!CreateProcessW(null, new StringBuilder(command), 0, 0, false, 0, 0, null, ref startup, out var info)) throw new Win32Exception(Marshal.GetLastWin32Error(), command);
        CloseHandle(info.Process);
        CloseHandle(info.Thread);
    }

    /// <summary>
    /// Alt with F24, which no program uses: a press that can switch windows, as
    /// in Alt+Tab, without switching any. Alt alone would open the window menu.
    /// </summary>
    public static void PressAlt() => Chord(LeftAlt, 0x87);

    /// <summary>The same with Ctrl, as in Ctrl+N.</summary>
    public static void PressCtrl() => Chord(0xA2, 0x87);

    /// <summary>The same with Shift, as for a capital letter.</summary>
    public static void PressShift() => Chord(0xA0, 0x87);

    /// <summary>A real Alt+Tab, to the window that had the front before this one.</summary>
    public static void AltTab() => Chord(LeftAlt, 0x09);

    /// <summary>The real mouse moves for a third of a second.</summary>
    public static void MoveMouse()
    {
        for (int i = 0; i < 20; i++)
        {
            var input = new Input { Type = 0, Dx = 6, Dy = 6, MouseFlags = 1 /* MOUSEEVENTF_MOVE */ };
            SendInput(1, &input, sizeof(Input));
            Thread.Sleep(15);
        }
    }

    private const ushort LeftAlt = 0xA4;

    private static void Chord(ushort modifier, ushort key)
    {
        const uint keyboard = 1, up = 2;
        foreach (var (vk, flags) in new[] { (modifier, 0u), (key, 0u), (key, up), (modifier, up) })
        {
            var input = new Input { Type = keyboard, Vk = vk, Flags = flags };
            SendInput(1, &input, sizeof(Input));
            Thread.Sleep(15);
        }
    }

    /// <summary>Takes the front although Windows would refuse it: as part of the input of the window that has it.</summary>
    public static bool TakeFront(nint window)
    {
        uint me = GetCurrentThreadId(), front = GetWindowThreadProcessId(GetForegroundWindow(), out _);
        bool attached = front != 0 && front != me && AttachThreadInput(me, front, true);
        SetForegroundWindow(window);
        if (attached) AttachThreadInput(me, front, false);
        return GetForegroundWindow() == window;
    }

    [DllImport("user32.dll")] private static extern bool PeekMessageW(out Message message, nint window, uint first, uint last, uint remove);
    [StructLayout(LayoutKind.Sequential)] private struct Message { public nint Window; public uint Id; public nint W, L; public uint Time; public Point At; public uint Private; }

    /// <summary>Handles only messages other threads send, for so long; the queue waits.</summary>
    public static void AnswerSentMessages(int ms)
    {
        const uint sentOnly = 0x40u << 16; // PM_QS_SENDMESSAGE, PM_NOREMOVE
        for (long end = Environment.TickCount64 + ms; Environment.TickCount64 < end; Thread.Sleep(1)) PeekMessageW(out _, 0, 0, 0, sentOnly);
    }

    /// <summary>A real popup menu; returns when it is closed.</summary>
    public static void Menu(nint window, int x, int y)
    {
        nint menu = CreatePopupMenu();
        AppendMenuW(menu, 0, 1, "Item");
        TrackPopupMenu(menu, 0, x, y, 0, window, 0);
        DestroyMenu(menu);
    }

    /// <summary>One character of real input, as a person types it.</summary>
    public static void Type(char c)
    {
        const uint keyboard = 1, unicode = 4, up = 2;
        var down = new Input { Type = keyboard, Scan = c, Flags = unicode };
        SendInput(1, &down, sizeof(Input));
        var release = down with { Flags = unicode | up };
        SendInput(1, &release, sizeof(Input));
    }
}
