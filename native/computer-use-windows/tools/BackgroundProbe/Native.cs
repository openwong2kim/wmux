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
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(nint handle);

    public record struct Point(int X, int Y);
    public record struct Bounds(int Left, int Top, int Right, int Bottom);

    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct Input
    {
        [FieldOffset(0)] public uint Type;
        [FieldOffset(10)] public ushort Scan;
        [FieldOffset(12)] public uint Flags;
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
