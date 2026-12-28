using Windows.Win32;
using Windows.Win32.Foundation;
using WmuxComputerUse.Core;

namespace WmuxComputerUse;

/// <summary>
/// Under `neverFront`: keeps the person in the window they are in while agents
/// work (Core FrontGuard has the rules). One watch for all actions: a new one
/// joins it, so it never ends the watch over the one before. It looks from a
/// timer, dates the person's presses as they happen, and gives the front back
/// between actions and at the end of one, never in the middle.
/// </summary>
internal static unsafe class FrontKeeper
{
    public enum Outcome { Nothing, Returned, Refused, Followed }

    /// <summary>`App`: the program inside, where the window belongs to a frame host.</summary>
    public readonly record struct Seen(HWND Handle, uint Pid, uint App, string Class);

    /// <summary>A window an agent works in. `Until`: 0 before its first action sent anything.</summary>
    private sealed class Worked(HWND window, uint pid)
    {
        public readonly HWND Window = window;
        public readonly uint Pid = pid;
        public long Until;
        public int Returns;
    }

    private static readonly object Lock = new();
    private static readonly List<Worked> Agents = [];
    private static FrontGuard guard = new();
    private static Timer? timer;
    private static Worked? acting;
    // The person's window, and another window of that program they are in now.
    private static Seen? person, other;
    // The windows there were when the watch began, and those the person was in since.
    private static readonly HashSet<HWND> known = [];
    // When the person last did something that can open a window of their program.
    private static long openedAt;
    private static int noneReturns;
    // Counts the actions, so that a retry never reaches into the next one.
    private static int turn;
    // Left, right, middle: the button was down at the last look.
    private static readonly int[] Buttons = [0x01, 0x02, 0x04];
    private static readonly bool[] held = new bool[3];

    /// <summary>Before an input action on `window`.</summary>
    public static void Begin(HWND window, uint pid)
    {
        // A program that came forward since the last look must not pass for the person's.
        Look();
        lock (Lock)
        {
            turn++;
            if (timer == null)
            {
                guard = new FrontGuard();
                other = null;
                person = See(Win.Root(PInvoke.GetForegroundWindow()));
                known.Clear();
                foreach (var w in Win.TopLevelWindows()) if (Win.IsShown(w)) known.Add(w);
                noneReturns = 0;
                Pressed(); // forgets what was pressed before
                openedAt = Environment.TickCount64 - FrontGuard.OpensMs - 1;
                timer = new Timer(_ => Tick(), null, FrontGuard.PollMs, Timeout.Infinite);
            }
            acting = Agents.Find(a => a.Window == window && a.Pid == pid);
            if (acting == null) Agents.Add(acting = new Worked(window, pid));
        }
    }

    /// <summary>After it. `sent`: input was posted or an accessibility call ran. Returns what to say, or null.</summary>
    public static string? End(bool sent)
    {
        lock (Lock)
        {
            if (acting is { } done)
            {
                if (sent)
                {
                    done.Until = Environment.TickCount64 + FrontGuard.WatchMs;
                    done.Returns = 0;
                }
                else if (done.Until == 0) Agents.Remove(done);
            }
            acting = null;
        }
        return Look() switch
        {
            Outcome.Returned => "The target came to the front, and the user's window got it back, as they never lend it. A menu, palette or flyout in the target may have closed; a dialog is still open behind.",
            Outcome.Refused => ForegroundReturn.Describe(ReturnDecision.ReturnRefused),
            Outcome.Followed => "The user switched to another window meanwhile.",
            _ => null,
        };
    }

    /// <summary>The stop key, shutdown, or an action that may take the front.</summary>
    public static void Stop()
    {
        lock (Lock)
        {
            timer?.Dispose();
            timer = null;
            turn++;
            acting = null;
            Agents.Clear();
        }
    }

    private static void Tick()
    {
        try
        {
            Look();
        }
        catch (Exception e)
        {
            Wire.Log($"front: look failed ({e.GetType().Name})");
        }
        lock (Lock)
        {
            if (timer == null) return;
            long now = Environment.TickCount64;
            Agents.RemoveAll(a => a != acting && a.Until < now);
            if (Agents.Count == 0) Stop();
            else timer.Change(FrontGuard.PollMs, Timeout.Infinite);
        }
    }

    private static Outcome Look()
    {
        HWND back;
        int mine;
        lock (Lock)
        {
            var step = Ask(out var kind, out var agent);
            if (step == FrontStep.Follow) return Outcome.Followed;
            if (step == FrontStep.Nothing || acting != null || Theirs() is not { } window) return Outcome.Nothing;
            if (kind == FrontKind.None ? ++noneReturns > FrontGuard.MaxReturns : agent == null || ++agent.Returns > FrontGuard.MaxReturns) return Outcome.Nothing;
            back = window;
            mine = turn;
            PInvoke.SetForegroundWindow(back);
        }
        if (Arrived(back)) return Outcome.Returned;
        // Windows refuses the change to a process that sent no input: the no-op
        // key pair, as in GiveBack. Never under Lock (Input.Post holds its own
        // while it takes others). Asked again each time: the person may have
        // gone elsewhere meanwhile, or the next action begun.
        if (!Still(mine) || !Input.SendNoOpKeyPair()) return Outcome.Nothing;
        lock (Lock)
        {
            if (!Still(mine)) return Outcome.Nothing;
            PInvoke.SetForegroundWindow(back);
        }
        if (Arrived(back)) return Outcome.Returned;
        Wire.Log("front: Windows refused to give it back");
        return Outcome.Refused;
    }

    /// <summary>The front is still to be given back, in the same turn.</summary>
    private static bool Still(int mine)
    {
        lock (Lock) return mine == turn && acting == null && Ask(out _, out _) == FrontStep.GiveBack;
    }

    /// <summary>Under Lock: one look at the front and the person's presses; follows the person.</summary>
    private static FrontStep Ask(out FrontKind kind, out Worked? agent)
    {
        kind = FrontKind.None;
        agent = null;
        if (timer == null || Input.Stopping) return FrontStep.Nothing;
        var front = Win.Root(PInvoke.GetForegroundWindow());
        bool press = Pressed();
        kind = Classify(front, out agent);
        // The lock screen and a UAC prompt leave no window in front either.
        if (kind == FrontKind.None && !InputDesktop.IsDefault()) return FrontStep.Nothing;
        if (kind != FrontKind.None) noneReturns = 0;
        var step = guard.Look(kind, press, Environment.TickCount64);
        if (kind == FrontKind.Persons) other = person is { } p && p.Handle == front ? null : See(front);
        if (step == FrontStep.Follow)
        {
            person = See(front);
            other = null;
        }
        if (kind == FrontKind.Persons || step == FrontStep.Follow) known.Add(front);
        return step;
    }

    /// <summary>The window is in front, or gets there within a few clock ticks.</summary>
    public static bool Arrived(HWND window)
    {
        for (int i = 0; ; i++)
        {
            if (Win.Root(PInvoke.GetForegroundWindow()) == window)
            {
                Wire.Log("front: given back");
                return true;
            }
            if (i == 3) return false;
            Thread.Sleep(10);
        }
    }

    private static FrontKind Classify(HWND front, out Worked? agent)
    {
        agent = null;
        if (front == HWND.Null) return FrontKind.None;
        uint app = Win.EffectivePid(front);
        var window = Agents.Find(a => Win.InTargetWindow(front, a.Window, a.Pid));
        var process = Agents.Find(a => a.Pid == app);
        agent = window ?? process;
        bool personsProcess = person is { } q && q.App == app;
        // Both are in one program: a window that opened meanwhile is the
        // agent's, unless the person just did something that can open one.
        bool opened = personsProcess && process != null && !known.Contains(front)
            && !FrontGuard.Opened(Environment.TickCount64 - openedAt);
        return FrontGuard.Classify(
            none: false,
            switcher: FrontGuard.IsSwitcher(Win.ClassName(front)),
            personsWindow: person is { } p && Win.InTargetWindow(front, p.Handle, p.Pid),
            agentsWindow: window != null || opened,
            personsProcess: personsProcess,
            agentsProcess: process != null);
    }

    private const int LeftAlt = 0xA4, LeftWindows = 0x5B, RightWindows = 0x5C, Control = 0x11;
    private static int switchKeySeen, modifierUses;

    /// <summary>Goes up whenever a read finds a modifier of the real keyboard down, or pressed since the read before.</summary>
    public static int ModifierUses => Volatile.Read(ref modifierUses);

    /// <summary>
    /// Whether a modifier of the real keyboard is down, for other parts of the
    /// helper: a read clears "pressed since the last read", which Pressed
    /// needs as well, so what each of them finds is kept for the other.
    /// </summary>
    public static bool ModifierDown(int vk)
    {
        int state = PInvoke.GetAsyncKeyState(vk);
        if (state != 0) Interlocked.Increment(ref modifierUses);
        if (state != 0 && vk == Control) Volatile.Write(ref openedAt, Environment.TickCount64);
        if (state != 0 && vk is (LeftAlt or LeftWindows or RightWindows)) Volatile.Write(ref switchKeySeen, 1);
        return (state & 0x8000) != 0;
    }

    /// <summary>
    /// The person pressed something that can switch windows since the last
    /// look. Not the right Alt: it types characters on many layouts. A mouse
    /// button counts when it goes down, where it goes down: while it is held, a
    /// window can open under the pointer.
    /// </summary>
    private static bool Pressed()
    {
        static bool Down(int vk)
        {
            if (PInvoke.GetAsyncKeyState(vk) == 0) return false;
            Interlocked.Increment(ref modifierUses);
            return true;
        }
        // No short circuit: each read clears its key.
        bool keys = Down(LeftAlt) | Down(LeftWindows) | Down(RightWindows) | (Interlocked.Exchange(ref switchKeySeen, 0) != 0);
        bool mouse = false;
        for (int i = 0; i < Buttons.Length; i++)
        {
            int state = PInvoke.GetAsyncKeyState(Buttons[i]);
            bool down = (state & 0x8000) != 0;
            // The low bit: pressed since the last read, also when it is up again.
            mouse |= (state & 1) != 0 || (down && !held[i]);
            held[i] = down;
        }
        // Ctrl+N, or a click on "New window" in their own program.
        if (Down(Control) || mouse) openedAt = Environment.TickCount64;
        if (keys || !mouse || !PInvoke.GetCursorPos(out var at)) return keys;
        return Classify(Win.Root(PInvoke.WindowFromPoint(at)), out _) != FrontKind.Persons;
    }

    public static Seen? See(HWND window) => window == HWND.Null ? null : new Seen(window, Win.OwnerPid(window), Win.EffectivePid(window), Win.ClassName(window));

    /// <summary>The window to give the front back to, if it can take it.</summary>
    private static HWND? Theirs()
    {
        foreach (var seen in new[] { other, person })
        {
            if (seen is { } s && CanTake(s)) return s.Handle;
        }
        return null;
    }

    /// <summary>It is still that window (a handle can name another one by now), and it can have the front.</summary>
    public static bool CanTake(Seen s) =>
        PInvoke.IsWindow(s.Handle) && Win.OwnerPid(s.Handle) == s.Pid && Win.ClassName(s.Handle) == s.Class && Win.IsShown(s.Handle)
        && !PInvoke.IsIconic(s.Handle) && !Integrity.IsAboveSelf(s.Pid);
}
