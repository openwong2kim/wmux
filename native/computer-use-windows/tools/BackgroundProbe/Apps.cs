using System.Text;
using System.Text.Json;

namespace BackgroundProbe;

/// <summary>The WinForms test apps and the person.</summary>
internal static class Apps
{
    /// <summary>What the person typed, and what arrived in their window.</summary>
    public sealed record Report(string Typed, string Arrived);

    private static Action<string> Logger(string file) => line =>
    {
        using var writer = new StreamWriter(new FileStream(file, FileMode.Append, FileAccess.Write, FileShare.ReadWrite));
        writer.Write(line + "\n");
    };

    /// <summary>
    /// As WinFormsOwn, but it needs `releaseMs` before it handles a release, or
    /// answers sent messages for `pressMs` while it handles the press, as a COM
    /// call does. WinForms asks at the release whether its window is still at
    /// the point, and raises no Click if not. U: at the release the pointer was still where the click went,
    /// V: it was somewhere else.
    /// </summary>
    public static void WinFormsSlow(string name, string log, int releaseMs, int pressMs)
    {
        var say = Logger(log);
        var form = new SlowForm(releaseMs) { Text = $"PROBE {name}", StartPosition = FormStartPosition.Manual, Bounds = new(120, 120, 600, 450) };
        form.MouseDown += (_, e) => { say($"L {e.X} {e.Y}"); Native.AnswerSentMessages(pressMs); };
        form.MouseClick += (_, e) => say($"K {e.X} {e.Y}");
        form.MouseUp += (_, e) =>
        {
            var at = form.PointToClient(Cursor.Position);
            say(Math.Abs(at.X - e.X) <= 1 && Math.Abs(at.Y - e.Y) <= 1 ? "U" : "V");
        };
        Application.Run(form);
    }

    private sealed class SlowForm(int releaseMs) : Form
    {
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0x202 /* WM_LBUTTONUP */) Thread.Sleep(releaseMs);
            base.WndProc(ref m);
        }
    }

    /// <summary>A form that draws itself. K: WinForms' own Click event, which it raises only when its window is really at the point.</summary>
    public static void WinFormsOwn(string log)
    {
        var say = Logger(log);
        var form = new Form { Text = "PROBE winforms-own", StartPosition = FormStartPosition.Manual, Bounds = new(120, 120, 600, 450) };
        form.MouseDown += (_, e) => say($"{(e.Button == MouseButtons.Right ? "R" : "L")} {e.X} {e.Y}");
        form.MouseClick += (_, e) => say($"K {e.X} {e.Y}");
        form.MouseDoubleClick += (_, e) => say($"D {e.X} {e.Y}");
        form.MouseWheel += (_, e) => say($"W {e.Delta}");
        form.KeyPress += (_, e) => { if (e.KeyChar >= 32) say($"C {e.KeyChar}"); };
        form.KeyDown += (_, e) => { if (e.Control && e.KeyCode == Keys.S) say(e.Modifiers == Keys.Control ? "S" : $"S with {e.Modifiers}"); };
        Application.Run(form);
    }

    /// <summary>A form with a button and a text box. E: the text after every change.</summary>
    public static void WinFormsText(string log)
    {
        var say = Logger(log);
        var form = new Form { Text = "PROBE winforms-text", StartPosition = FormStartPosition.Manual, Bounds = new(130, 130, 500, 300), KeyPreview = true };
        var button = new Button { Text = "First", Bounds = new(20, 20, 100, 30) };
        var box = new TextBox { AccessibleName = "Name", Bounds = new(20, 60, 300, 30) };
        button.Click += (_, _) => say("F");
        box.TextChanged += (_, _) => say($"E {box.Text}");
        form.KeyDown += (_, e) => { if (e.Control && e.KeyCode == Keys.S) say(e.Modifiers == Keys.Control ? "S" : $"S with {e.Modifiers}"); };
        form.Controls.AddRange([button, box]);
        Application.Run(form);
    }

    /// <summary>
    /// A form whose buttons take the front a moment after the press. T: it had
    /// the front, N: Windows refused. M: the menu closed.
    /// </summary>
    public static void WinFormsFront(string log)
    {
        var say = Logger(log);
        var form = new Form { Text = "PROBE winforms-front", StartPosition = FormStartPosition.Manual, Bounds = new(140, 140, 500, 300) };
        void Add(string text, int left, int afterMs, Action act, int top = 20)
        {
            var button = new Button { Text = text, Bounds = new(left, top, 100, 30) };
            button.Click += (_, _) =>
            {
                var timer = new System.Windows.Forms.Timer { Interval = afterMs };
                timer.Tick += (_, _) => { timer.Dispose(); act(); };
                timer.Start();
            };
            form.Controls.Add(button);
        }
        void Take(Form window) => say(Wait.Until(() => Native.TakeFront(window.Handle), 1_000) ? "T" : "N");
        Add("Raise", 20, 100, () => Take(form));
        void Dialog(bool owned)
        {
            var dialog = new Form { Text = "PROBE dialog", StartPosition = FormStartPosition.Manual, Bounds = new(200, 260, 300, 150) };
            if (owned) dialog.Show(form);
            else dialog.Show();
            Take(dialog);
        }
        Add("Dialog", 130, 1000, () => Dialog(true));
        Add("Late", 350, 2500, () => Dialog(true));
        Add("Loose", 20, 100, () => Dialog(false), 60);
        // At once, and again with a dialog.
        Add("Twice", 130, 100, () =>
        {
            Take(form);
            var timer = new System.Windows.Forms.Timer { Interval = 1200 };
            timer.Tick += (_, _) => { timer.Dispose(); Dialog(true); };
            timer.Start();
        }, 60);
        Add("Menu", 240, 100, () =>
        {
            Take(form);
            Native.Menu(form.Handle, 250, 250);
            say("M");
        });
        // A second window of this program, for the person.
        form.Shown += (_, _) => new Form { Text = "PROBE second", StartPosition = FormStartPosition.Manual, Bounds = new(660, 460, 300, 200) }.Show();
        Application.Run(form);
    }

    /// <summary>Types into its own window with real input until `stop` exists; `away`: only has the window; `ctrl`: also presses Ctrl or Shift now and then.</summary>
    public static void Person(string report, string stop, bool beside, bool away, bool ctrl)
    {
        var form = new Form { Text = "PERSON", StartPosition = FormStartPosition.Manual };
        if (beside) form.Bounds = new(730, 60, 280, 500);
        else form.WindowState = FormWindowState.Maximized;
        var box = new TextBox { Multiline = true, Dock = DockStyle.Fill, MaxLength = 0 };
        form.Controls.Add(box);
        form.Shown += (_, _) =>
        {
            form.Activate();
            box.Focus();
            var me = form.Handle;
            new Thread(() =>
            {
                var typed = new StringBuilder();
                // Nothing is typed before this window has the front.
                Wait.Until(() => Native.GetForegroundWindow() == me, 10_000);
                while (!File.Exists(stop))
                {
                    if (away) { Thread.Sleep(40); continue; }
                    if (ctrl && typed.Length % 20 == 9) Native.PressCtrl();
                    if (ctrl && typed.Length % 20 == 19) Native.PressShift();
                    char c = (char)('a' + typed.Length % 26);
                    Native.Type(c);
                    typed.Append(c);
                    Thread.Sleep(40);
                }
                string arrived = "";
                Wait.Until(() => (arrived = form.Invoke(() => box.Text)).Length >= typed.Length, 5_000);
                File.WriteAllText(report + ".tmp", JsonSerializer.Serialize(new Report(typed.ToString(), arrived)));
                File.Move(report + ".tmp", report);
                form.Invoke(form.Close);
            }) { IsBackground = true }.Start();
        };
        Application.Run(form);
    }
}

/// <summary>
/// Looks at the front window and the pointer every millisecond, so that not
/// even a short theft that is given back goes unnoticed.
/// </summary>
internal sealed class Watch : IDisposable
{
    private readonly Thread thread;
    private volatile bool stop;

    /// <summary>The step under way, for the report.</summary>
    public volatile string Step = "before the first step";
    public List<string> Seen { get; } = [];

    public Watch(nint person)
    {
        Native.GetCursorPos(out var pointer);
        thread = new Thread(() =>
        {
            Native.timeBeginPeriod(1);
            var last = person;
            while (!stop)
            {
                var front = Native.GetForegroundWindow();
                if (front != last && front != person) Seen.Add($"during \"{Step}\" the front went to {Native.Class(front)} \"{Native.Title(front)}\"");
                last = front;
                Native.GetCursorPos(out var now);
                if (now != pointer) Seen.Add($"during \"{Step}\" the pointer moved from {pointer} to {now}");
                pointer = now;
                Thread.Sleep(1);
            }
            Native.timeEndPeriod(1);
        }) { IsBackground = true, Priority = ThreadPriority.Highest };
        thread.Start();
    }

    /// <summary>Ends the watch; `Seen` is complete then.</summary>
    public void Dispose()
    {
        stop = true;
        thread.Join();
    }
}

internal static class Wait
{
    /// <summary>For something that is over within a few milliseconds.</summary>
    public static bool Fast(Func<bool> done, int ms)
    {
        for (long end = Environment.TickCount64 + ms; Environment.TickCount64 < end; Thread.Sleep(1)) if (done()) return true;
        return false;
    }

    public static bool Until(Func<bool> done, int ms)
    {
        for (long end = Environment.TickCount64 + ms; ; Thread.Sleep(25))
        {
            if (done()) return true;
            if (Environment.TickCount64 >= end) return false;
        }
    }
}
