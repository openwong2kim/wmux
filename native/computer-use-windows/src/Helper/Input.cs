// Synthetic input through SendInput, and the record of what is held.
//
// Every batch is ONE SendInput call that carries its own up events (modifiers
// down, key down/up, modifiers up; move, button down/up), so between calls
// nothing the helper pressed stays down, and no other input interleaves with
// a batch. Keys and buttons are still recorded (in memory and in the per-pid
// file of HeldStore.cs) before the call:
//   - if SendInput inserts only part of a batch, exactly what that prefix
//     left down (Core Batch.HeldAfter, Unicode units included) goes up at
//     once, main key first, then modifiers in reverse; the record is cleared
//     only when those ups were inserted, and the batch reports an error
//     either way so main can schedule a releaseInput;
//   - a helper killed outright (TerminateProcess runs no handler) leaves a
//     record that the next helper releases before its first control request.
//
// The safety checks run twice per batch: the slow ones (UIA focus, password
// field) just before Post, and the fast Win32 ones (input desktop,
// foreground window, keyboard focus, or the window under the point) inside
// Post, under the lock, immediately before SendInput.
//
// Shutdown goes through one gate (Shutdown.Run): posting stops first, under
// the lock every SendInput takes, and only then is held input released.
//
// Background input (PostMessages) takes the same lock and stop flag. Posted
// messages press nothing system-wide, so they are not recorded as held.

using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.UI.Input.KeyboardAndMouse;
using Windows.Win32.UI.WindowsAndMessaging;
using WmuxComputerUse.Core;

namespace WmuxComputerUse;

/// <summary>Where pointer batches put the cursor back (Input.Wheel); null until the first batch reads it.</summary>
internal sealed class CursorReturn
{
    public (double X, double Y)? At { get; set; }
}

internal static unsafe class Input
{
    private const int WheelDelta = 120;

    /// <summary>Guards the held record, the stop flag and every SendInput.</summary>
    private static readonly object Lock = new();
    private static readonly HashSet<ushort> HeldKeys = [];
    private static readonly Dictionary<int, (double X, double Y)> HeldButtons = [];
    private static bool stopping;
    private static long sent;
    /// <summary>Whether what dead helpers recorded has been released (checked before every control request).</summary>
    private static bool orphansReleased;

    // MARK: Event builders

    private static INPUT Key(ushort vk, bool up)
    {
        var input = new INPUT { type = INPUT_TYPE.INPUT_KEYBOARD };
        input.ki.wVk = (VIRTUAL_KEY)vk;
        input.ki.wScan = (ushort)(PInvoke.MapVirtualKey(vk, MAP_VIRTUAL_KEY_TYPE.MAPVK_VK_TO_VSC) & 0xFF);
        var flags = Keys.IsExtended(vk) ? KEYBD_EVENT_FLAGS.KEYEVENTF_EXTENDEDKEY : 0;
        if (up) flags |= KEYBD_EVENT_FLAGS.KEYEVENTF_KEYUP;
        input.ki.dwFlags = flags;
        return input;
    }

    /// <summary>
    /// VK 0xB9 is unassigned: no app or layout maps it to a character or a
    /// command. UIA injects this pair before it moves the foreground, since
    /// a process that sent the last input may call SetForegroundWindow.
    /// </summary>
    public const ushort NoOpKey = 0xB9;

    /// <summary>
    /// Sends the no-op key pair (GiveBack: once, to give the front back after
    /// a target took it by itself). It is the helper's own input. Returns
    /// whether both events went in; nothing is sent while stopping.
    /// </summary>
    /// <remarks>
    /// `watch`: from GiveBack's watch after posted input, sent only while that
    /// watch is still the current one, checked and sent under GiveBack's lock
    /// so a new request cannot begin in between. `leaving`: shutdown gives the
    /// front back after everything else has stopped.
    /// </remarks>
    public static bool SendNoOpKeyPair(int? watch = null, bool leaving = false)
    {
        lock (Lock)
        {
            if (stopping && !leaving) return false;
            return watch is { } w ? GiveBack.IfWatchCurrent(w, SendNoOpKeyPairLocked) : SendNoOpKeyPairLocked();
        }
    }

    // Under Lock.
    private static bool SendNoOpKeyPairLocked()
    {
        var inputs = new[] { Key(NoOpKey, up: false), Key(NoOpKey, up: true) };
        uint lastBefore = BackgroundInput.LastInputTick();
        uint n = PInvoke.SendInput(inputs, sizeof(INPUT));
        if (n > 0) GiveBack.NoteOwnInput(call: false, lastBefore);
        if (n == 1)
        {
            // The down went in alone: lift it, so nothing stays pressed.
            PInvoke.SendInput(new[] { Key(NoOpKey, up: true) }, sizeof(INPUT));
        }
        return n == 2;
    }

    private static INPUT Unicode(char unit, bool up)
    {
        var input = new INPUT { type = INPUT_TYPE.INPUT_KEYBOARD };
        input.ki.wVk = 0;
        input.ki.wScan = unit;
        input.ki.dwFlags = KEYBD_EVENT_FLAGS.KEYEVENTF_UNICODE | (up ? KEYBD_EVENT_FLAGS.KEYEVENTF_KEYUP : 0);
        return input;
    }

    private static INPUT Mouse(double x, double y, MOUSE_EVENT_FLAGS flags, int data = 0)
    {
        int left = PInvoke.GetSystemMetrics(SYSTEM_METRICS_INDEX.SM_XVIRTUALSCREEN);
        int top = PInvoke.GetSystemMetrics(SYSTEM_METRICS_INDEX.SM_YVIRTUALSCREEN);
        int width = PInvoke.GetSystemMetrics(SYSTEM_METRICS_INDEX.SM_CXVIRTUALSCREEN);
        int height = PInvoke.GetSystemMetrics(SYSTEM_METRICS_INDEX.SM_CYVIRTUALSCREEN);
        var input = new INPUT { type = INPUT_TYPE.INPUT_MOUSE };
        input.mi.dx = Geometry.NormalizeVirtualDesk(x, left, width);
        input.mi.dy = Geometry.NormalizeVirtualDesk(y, top, height);
        input.mi.mouseData = unchecked((uint)data);
        input.mi.dwFlags = flags | MOUSE_EVENT_FLAGS.MOUSEEVENTF_MOVE | MOUSE_EVENT_FLAGS.MOUSEEVENTF_ABSOLUTE | MOUSE_EVENT_FLAGS.MOUSEEVENTF_VIRTUALDESK;
        return input;
    }

    private static MOUSE_EVENT_FLAGS ButtonFlag(int button, bool up) => (button, up) switch
    {
        (0, false) => MOUSE_EVENT_FLAGS.MOUSEEVENTF_LEFTDOWN,
        (0, true) => MOUSE_EVENT_FLAGS.MOUSEEVENTF_LEFTUP,
        (1, false) => MOUSE_EVENT_FLAGS.MOUSEEVENTF_RIGHTDOWN,
        (1, true) => MOUSE_EVENT_FLAGS.MOUSEEVENTF_RIGHTUP,
        (_, false) => MOUSE_EVENT_FLAGS.MOUSEEVENTF_MIDDLEDOWN,
        _ => MOUSE_EVENT_FLAGS.MOUSEEVENTF_MIDDLEUP,
    };

    private static INPUT ToInput(InputEvent e) => e.Kind switch
    {
        InputKind.Key => Key(e.Code, e.Up),
        InputKind.Unicode => Unicode((char)e.Code, e.Up),
        InputKind.Button => Mouse(e.X, e.Y, ButtonFlag(e.Code, e.Up)),
        _ => Mouse(e.X, e.Y, 0),
    };

    /// <summary>A batch: the INPUTs to send and, in parallel, what each one presses or lifts.</summary>
    private sealed class BatchBuilder
    {
        public List<InputEvent> Events { get; } = [];
        public List<INPUT> Inputs { get; } = [];

        public BatchBuilder Add(InputEvent e)
        {
            Events.Add(e);
            Inputs.Add(ToInput(e));
            return this;
        }

        /// <summary>An event that presses nothing (a move or a wheel notch).</summary>
        public BatchBuilder AddRaw(INPUT input, double x, double y)
        {
            Events.Add(InputEvent.Move(x, y));
            Inputs.Add(input);
            return this;
        }
    }

    // MARK: What may have reached an app

    /// <summary>
    /// How many input events, posted messages and UIA pattern calls may have
    /// reached an app so far. Server compares it around a control request:
    /// unchanged means nothing was sent (protocol ActionDisposition
    /// `not_delivered`). Raising or focusing a window is not counted.
    /// </summary>
    public static long Sent
    {
        get
        {
            lock (Lock) return sent;
        }
    }

    /// <summary>Counts a UIA pattern call, right before it is made (a call that throws may still have run).</summary>
    public static void CountSemantic()
    {
        // The call may inject a key pair (VK 0xB9) that moves GetLastInputInfo.
        // First, as it throws when the person is back, and then nothing was sent.
        GiveBack.NoteOwnInput(call: true);
        lock (Lock) sent++;
    }

    /// <summary>A key or mouse button this helper pressed is still down.</summary>
    public static bool AnyHeld
    {
        get
        {
            lock (Lock) return HeldKeys.Count > 0 || HeldButtons.Count > 0;
        }
    }

    /// <summary>The helper is shutting down.</summary>
    public static bool Stopping
    {
        get
        {
            lock (Lock) return stopping;
        }
    }

    private static System.Drawing.Point? lastPointerEnd;

    /// <summary>Where this action's last pointer batch left the cursor (null: none sent since ForgetPointerEnd).</summary>
    public static System.Drawing.Point? LastPointerEnd
    {
        get
        {
            lock (Lock) return lastPointerEnd;
        }
    }

    /// <summary>The size of this action's last batch, if it moved the pointer or pressed a button; otherwise 0.</summary>
    public static int LastPointerEvents
    {
        get
        {
            lock (Lock) return lastPointerEvents;
        }
    }

    private static int lastPointerEvents;

    // Whether the last batch pressed a button, and whether that was seen since.
    private static bool pressedButton, sawPress;
    private static bool pressedTwice;

    /// <summary>
    /// The button of the last batch went down and is up again, as the system
    /// has it: SendInput may return before. True for a batch without a button.
    /// Left and right both count, as they can be swapped.
    /// </summary>
    public static bool ButtonsArrived()
    {
        lock (Lock)
        {
            if (!pressedButton) return true;
            bool down = false;
            foreach (int vk in (ReadOnlySpan<int>)[0x01, 0x02, 0x04])
            {
                int state = PInvoke.GetAsyncKeyState(vk);
                sawPress |= state != 0;
                down |= (state & 0x8000) != 0;
            }
            // Between two clicks of one batch it looks the same: then no input for a clock tick as well.
            return sawPress && !down && (!pressedTwice || unchecked((uint)Environment.TickCount - BackgroundInput.LastInputTick()) > ForegroundReturn.OwnInputSlackMs);
        }
    }

    public static void ForgetPointerEnd()
    {
        lock (Lock)
        {
            lastPointerEnd = null;
            lastPointerEvents = 0;
        }
    }

    /// <summary>
    /// Before an action that may go on only while the person is away: what
    /// PersonActs compares with. Not before others: reading a key clears its
    /// "pressed since", which FrontKeeper still needs.
    /// </summary>
    public static void WatchPerson()
    {
        lock (Lock)
        {
            strayCursor = null;
            Array.Clear(ownKeys);
            ownPoints.Clear();
            for (int vk = 1; vk < downBefore.Length; vk++) downBefore[vk] = PInvoke.GetAsyncKeyState(vk) < 0;
            cursorBefore = PInvoke.GetCursorPos(out var at) ? at : null;
        }
    }

    // Since the action began: the keys and buttons it pressed, those that were
    // down before it (a stuck key says nothing), and where the cursor was.
    private static readonly bool[] ownKeys = new bool[255];
    private static readonly bool[] downBefore = new bool[255];
    private static System.Drawing.Point? cursorBefore;
    private static readonly HashSet<System.Drawing.Point> ownPoints = [];
    private static System.Drawing.Point? strayCursor;

    // Keys that go down together: a side and its neutral code, and the two
    // mouse buttons, which can be swapped.
    private static readonly int[][] KeyFamilies = [[0x10, 0xA0, 0xA1], [0x11, 0xA2, 0xA3], [0x12, 0xA4, 0xA5], [0x01, 0x02]];

    // Under Lock, before the batch goes out.
    private static void NoteOwn(IEnumerable<InputEvent> events)
    {
        foreach (var e in events)
        {
            if (e.Kind is InputKind.Button or InputKind.Other) ownPoints.Add(new((int)Math.Round(e.X), (int)Math.Round(e.Y)));
            if (e.Kind is InputKind.Other or InputKind.Unicode) continue;
            int vk = e.Kind == InputKind.Key ? e.Code : e.Code switch { 0 => 0x01, 1 => 0x02, _ => 0x04 };
            foreach (int one in KeyFamilies.FirstOrDefault(f => f.Contains(vk)) ?? [vk]) if (one < ownKeys.Length) ownKeys[one] = true;
        }
    }

    /// <summary>
    /// Between two batches: a key or button is down that the action did not
    /// press, or the cursor moves: it is neither where it was nor where the
    /// action put it, twice at different places. Once can be a program, which
    /// sets it on the button of a dialog.
    /// </summary>
    public static bool PersonActs()
    {
        lock (Lock)
        {
            for (int vk = 1; vk < ownKeys.Length; vk++)
            {
                if (vk is not (NoOpKey or 0xE7 /* VK_PACKET, typed text */) && !ownKeys[vk] && !downBefore[vk] && PInvoke.GetAsyncKeyState(vk) < 0) return true;
            }
            if (cursorBefore is not { } before || !PInvoke.GetCursorPos(out var now)) return false;
            bool Near(System.Drawing.Point p) => Math.Abs(now.X - p.X) <= 1 && Math.Abs(now.Y - p.Y) <= 1;
            if (Near(before) || ownPoints.Any(Near)) return false;
            bool moves = strayCursor is { } stray && !Near(stray);
            strayCursor = now;
            return moves;
        }
    }

    /// <summary>Takes back CountSemantic for a call that certainly did not run (not supported, disabled).</summary>
    public static void UncountSemantic()
    {
        lock (Lock) sent--;
        // It injected nothing either: the user's input meanwhile is theirs.
        GiveBack.CallNotRun();
    }

    // MARK: Posting (everything goes through Post)

    /// <summary>Throws once shutdown has begun: no new input, semantic actions included.</summary>
    public static void ThrowIfStopping()
    {
        lock (Lock)
        {
            if (stopping) throw new HelperError("internal", "the helper is shutting down; nothing was sent");
        }
    }

    /// <summary>
    /// Sends one batch. `events` describe the presses in it (moves and wheel
    /// notches are `Other`), `inputs` are the matching INPUTs. `preflight`
    /// runs under the lock right before SendInput and throws to send nothing.
    /// `back`: the batch ends with a move back to that position, read here
    /// right after the preflight if it is not known yet; if it cannot be read
    /// (no access to the input desktop), nothing is sent.
    /// </summary>
    private static void Post(BatchBuilder batch, Action preflight, CursorReturn? back = null)
    {
        lock (Lock)
        {
            if (stopping) throw new HelperError("internal", "the helper is shutting down; nothing was sent");
            GiveBack.RequireAway();
            preflight();
            if (back != null)
            {
                if (back.At == null)
                {
                    if (!PInvoke.GetCursorPos(out var cursor))
                    {
                        throw new HelperError("window_not_focused", "could not read the cursor position (a secure desktop may be up); nothing was sent");
                    }
                    back.At = (cursor.X, cursor.Y);
                }
                var (bx, by) = back.At.Value;
                batch.AddRaw(Mouse(bx, by, 0), bx, by);
            }
            var events = batch.Events;
            var inputs = batch.Inputs.ToArray();
            var recorded = events.Where(e => !e.Up && e.Kind is InputKind.Key or InputKind.Button).ToList();
            foreach (var e in recorded) Record(e);
            NoteOwn(events);
            if (recorded.Count > 0) Persist();

            pressedButton = events.Any(e => e.Kind == InputKind.Button);
            pressedTwice = events.Count(e => e.Kind == InputKind.Button && !e.Up) > 1;
            // Reading them forgets earlier presses.
            if (pressedButton) foreach (int vk in (ReadOnlySpan<int>)[0x01, 0x02, 0x04]) PInvoke.GetAsyncKeyState(vk);
            sawPress = false;
            // Read before SendInput: the batch's own events are stamped while it runs.
            uint lastBefore = BackgroundInput.LastInputTick();
            uint sent = PInvoke.SendInput(inputs, sizeof(INPUT));
            Input.sent += sent;
            if (sent > 0)
            {
                GiveBack.NoteOwnInput(call: false, lastBefore);
                var pointer = events.Take((int)sent).LastOrDefault(e => e.Kind is InputKind.Other or InputKind.Button);
                if (pointer.Kind is InputKind.Other or InputKind.Button)
                {
                    lastPointerEnd = new System.Drawing.Point((int)Math.Round(pointer.X), (int)Math.Round(pointer.Y));
                    lastPointerEvents = (int)sent;
                }
            }
            if (sent == inputs.Length)
            {
                foreach (var e in recorded) Forget(e);
                if (recorded.Count > 0) Persist();
                return;
            }

            // Part of the batch went in: lift exactly what that prefix left down.
            var held = Batch.HeldAfter(events, (int)sent);
            var ups = Batch.ReleaseSequence(held);
            bool released = ups.Count == 0 || PInvoke.SendInput(ups.Select(ToInput).ToArray(), sizeof(INPUT)) == ups.Count;
            foreach (var e in recorded)
            {
                // Keep the record of anything still possibly down until an up is confirmed.
                if (released || !held.Any(h => h.Kind == e.Kind && h.Code == e.Code)) Forget(e);
            }
            Persist();
            // The move back is the batch's last event, so it is among what was cut off.
            var cursorNote = back != null ? " The cursor may have been left at the point." : "";
            if (released)
            {
                throw new HelperError("internal", $"Windows accepted only {sent} of {inputs.Length} input events (another app may have blocked input); what went down was released.{cursorNote} Check the app state before retrying");
            }
            throw new HelperError("internal", $"Windows accepted only {sent} of {inputs.Length} input events and refused the releases; keys or buttons may still be held.{cursorNote}");
        }
    }

    private static void Record(InputEvent e)
    {
        if (e.Kind == InputKind.Key) HeldKeys.Add(e.Code);
        else if (e.Kind == InputKind.Button) HeldButtons[e.Code] = (e.X, e.Y);
    }

    private static void Forget(InputEvent e)
    {
        if (e.Kind == InputKind.Key) HeldKeys.Remove(e.Code);
        else if (e.Kind == InputKind.Button) HeldButtons.Remove(e.Code);
    }

    private static void Persist() =>
        HeldStore.Write([.. HeldKeys], HeldButtons.Select(kv => new HeldButton(kv.Key, kv.Value.X, kv.Value.Y)).ToList());

    /// <summary>
    /// Background input: PostMessage each message to `receiver`, in order,
    /// under the same lock and stop flag as SendInput. Returns how many were
    /// posted; 0 means nothing was (the caller may still send it another
    /// way). A failure after the first throws: some of the input went in, so
    /// it must not be sent again. Posted messages change no keyboard or
    /// button state anywhere, so nothing here is recorded as held; if a key
    /// or button went down without its up, the up (and for a button
    /// WM_CANCELMODE) is posted to the same window once more.
    ///
    /// Before every message the receiver must still be the window resolved
    /// earlier: a live handle owned by `pid` on thread `tid` (between the
    /// resolve and the post there are slow cross-process UIA reads, and a
    /// handle can be reused). A change before the first message posts
    /// nothing; a change later stops the sequence (Core
    /// Background.PostSequence).
    /// </summary>
    public static int PostMessages(HWND receiver, uint pid, uint tid, IReadOnlyList<PostedMessage> messages)
    {
        lock (Lock)
        {
            if (stopping) throw new HelperError("internal", "the helper is shutting down; nothing was sent");
            var run = Core.Background.PostSequence(messages,
                () => PInvoke.IsWindow(receiver) && SameOwner(receiver, pid, tid),
                m =>
                {
                    if (!PInvoke.PostMessage(receiver, m.Msg, new WPARAM(m.WParam), new LPARAM(m.LParam))) return false;
                    sent++;
                    return true;
                });
            if (run.Posted > 0) GiveBack.NotePosted();
            return run.End switch
            {
                PostEnd.Done => run.Posted,
                PostEnd.NothingPosted => 0,
                PostEnd.ReceiverChanged => throw new HelperError("internal", $"the target window closed or was replaced after {run.Posted} of {messages.Count} posted messages; the rest was not sent. Check the app state before retrying"),
                _ => throw new HelperError("internal", $"Windows took only {run.Posted} of {messages.Count} posted messages (the app's message queue may be full, or its window closed); the rest was not sent. Check the app state before retrying"),
            };
        }
    }

    private static bool SameOwner(HWND hwnd, uint pid, uint tid)
    {
        uint thread = PInvoke.GetWindowThreadProcessId(hwnd, out var owner);
        return thread != 0 && thread == tid && owner == pid;
    }

    public static void StopPosting()
    {
        lock (Lock) stopping = true;
    }

    // MARK: Batches

    /// <summary>`mods` down in protocol order, the key down and up, `mods` up in reverse — one batch.</summary>
    public static void Tap(KeySpec key, IReadOnlyList<ModifierKey> mods, Action preflight)
    {
        var b = new BatchBuilder();
        foreach (var m in mods) b.Add(InputEvent.KeyDown(m.Vk));
        b.Add(InputEvent.KeyDown(key.Vk)).Add(InputEvent.KeyUp(key.Vk));
        for (int i = mods.Count - 1; i >= 0; i--) b.Add(InputEvent.KeyUp(mods[i].Vk));
        Post(b, preflight);
    }

    /// <summary>One run of text as KEYEVENTF_UNICODE down/up pairs; never the clipboard.</summary>
    public static void TypeText(string text, Action preflight)
    {
        var b = new BatchBuilder();
        foreach (var unit in text) b.Add(InputEvent.UnitDown(unit)).Add(InputEvent.UnitUp(unit));
        Post(b, preflight);
    }

    /// <summary>Move, then `count` clicks with `mods` held around them, at a screen pixel — one batch.</summary>
    public static void Click(double x, double y, int button, int count, IReadOnlyList<ModifierKey> mods, Action preflight)
    {
        var b = new BatchBuilder().AddRaw(Mouse(x, y, 0), x, y);
        foreach (var m in mods) b.Add(InputEvent.KeyDown(m.Vk));
        for (int n = 0; n < count; n++) b.Add(InputEvent.ButtonDown(button, x, y)).Add(InputEvent.ButtonUp(button, x, y));
        for (int i = mods.Count - 1; i >= 0; i--) b.Add(InputEvent.KeyUp(mods[i].Vk));
        Post(b, preflight);
    }

    /// <summary>
    /// One wheel notch at a screen pixel (WHEEL_DELTA, about three lines).
    /// A real wheel event goes to the window under the cursor, so the batch
    /// moves the cursor to the point, turns the wheel, and moves it back to
    /// `back` (read under the lock before the first notch, then kept for
    /// the rest: SendInput does not wait for the system to handle a batch, so
    /// a later read could see the previous notch's move to the point). All
    /// three are one SendInput call, so the system handles them in order
    /// with no other input in between: the notch lands at the point and the
    /// user's pointer ends where it started.
    /// </summary>
    public static void Wheel(double x, double y, int dx, int dy, Action preflight, CursorReturn back)
    {
        var b = new BatchBuilder().AddRaw(Mouse(x, y, 0), x, y);
        if (dy != 0) b.AddRaw(Mouse(x, y, MOUSE_EVENT_FLAGS.MOUSEEVENTF_WHEEL, dy * WheelDelta), x, y);
        if (dx != 0) b.AddRaw(Mouse(x, y, MOUSE_EVENT_FLAGS.MOUSEEVENTF_HWHEEL, dx * WheelDelta), x, y);
        Post(b, preflight, back);
    }

    // MARK: Release

    /// <summary>
    /// releaseInput `{keys?, modifiers?, buttons?}`: what this helper tracked,
    /// what dead helpers recorded, plus what main lists from the request that
    /// was cut off. With no fields at all: the modifiers and mouse buttons
    /// that are down — never ordinary keys, because a stray key-up
    /// lands in whatever window is in front and pages act on key-up.
    /// </summary>
    public static bool ReleaseInput(Params p)
    {
        var keys = new HashSet<ushort>();
        foreach (var name in p.Strings("keys") ?? [])
        {
            var spec = Keys.Lookup(name) ?? throw new HelperError("invalid_argument", $"\"{(name.Length > 20 ? name[..20] : name)}\" is not a canonical key name");
            keys.Add(spec.Vk);
        }
        var mods = Keys.OrderedModifiers(p.Strings("modifiers") ?? [])
            ?? throw new HelperError("invalid_argument", "modifiers must be ctrl, alt, shift or meta");
        foreach (var m in mods) keys.Add(m.Vk);
        var buttons = new List<int>();
        foreach (var name in p.Strings("buttons") ?? [])
        {
            buttons.Add(name switch
            {
                "left" => 0,
                "right" => 1,
                "middle" => 2,
                _ => throw new HelperError("invalid_argument", "buttons must be left, right or middle"),
            });
        }
        bool listed = p.Has("keys") || p.Has("modifiers") || p.Has("buttons");
        if (!listed)
        {
            foreach (var m in Keys.Modifiers)
            {
                if ((PInvoke.GetAsyncKeyState(m.Vk) & 0x8000) != 0) keys.Add(m.Vk);
            }
            // Only buttons that are down: on Windows a stray right-button up
            // makes DefWindowProc open the context menu under the cursor.
            // Left and right are both checked for each, because with swapped
            // buttons the async state names the physical one.
            bool left = Down(0x01), right = Down(0x02);
            if (left || right) buttons.AddRange([0, 1]);
            if (Down(0x04)) buttons.Add(2);
        }
        return ReleaseAll(keys, buttons);
    }

    private static bool Down(int vk) => (PInvoke.GetAsyncKeyState(vk) & 0x8000) != 0;

    /// <summary>
    /// Releases what this helper holds, what dead helpers recorded, and the
    /// extras (extra buttons go up at the cursor): ordinary keys first, then
    /// meta, shift, alt, ctrl, then buttons where they went down. Returns true
    /// only when every up event was inserted; otherwise the records (in
    /// memory and on disk) stay, so the next release tries again. `releasing`
    /// is the shutdown path, the one caller allowed to post after
    /// StopPosting.
    /// </summary>
    public static bool ReleaseAll(IEnumerable<ushort>? extraKeys = null, IEnumerable<int>? extraButtons = null, bool releasing = false)
    {
        lock (Lock)
        {
            if (stopping && !releasing) return false;
            var keys = new HashSet<ushort>(HeldKeys);
            if (extraKeys != null) keys.UnionWith(extraKeys);
            var buttons = new Dictionary<int, (double X, double Y)>(HeldButtons);
            var orphaned = HeldStore.ReadOrphaned();
            foreach (var (_, state) in orphaned)
            {
                keys.UnionWith(state.Keys);
                foreach (var b in state.Buttons) buttons.TryAdd(b.Button, (b.X, b.Y));
            }
            if (extraButtons != null)
            {
                PInvoke.GetCursorPos(out var cursor);
                foreach (var b in extraButtons) buttons.TryAdd(b, (cursor.X, cursor.Y));
            }

            var pressed = Batch.AsPressed(keys, buttons.Select(kv => new HeldButton(kv.Key, kv.Value.X, kv.Value.Y)));
            var ups = Batch.ReleaseSequence(pressed);
            bool ok = ups.Count == 0 || PInvoke.SendInput(ups.Select(ToInput).ToArray(), sizeof(INPUT)) == ups.Count;
            if (!ok) return false;

            HeldKeys.Clear();
            HeldButtons.Clear();
            foreach (var (path, _) in orphaned) HeldStore.Remove(path);
            HeldStore.RemoveOwn();
            orphansReleased = true;
            return true;
        }
    }

    /// <summary>
    /// Before the first control request (and every one after, until it
    /// works): release what a dead helper recorded. A helper that cannot
    /// sends no new input.
    /// </summary>
    public static void EnsureOrphansReleased()
    {
        lock (Lock)
        {
            if (orphansReleased) return;
        }
        if (!ReleaseAll())
        {
            throw new HelperError("internal", "keys or buttons a previous helper left down could not be released, so no input is sent. Retry once; if it fails again, tell the user");
        }
    }
}
