using Windows.Win32;
using Windows.Win32.Foundation;
using WmuxComputerUse.Core;

namespace WmuxComputerUse;

/// <summary>
/// Agents may use the front while the person is away (`awayMs`), and may leave
/// a window of theirs there, such as an open dialog. This remembers the window
/// the person left, and gives it the front back at their first input: between
/// two actions from a timer, in the middle of one as soon as that has stopped
/// (GiveBack.RequireAway). After that FrontKeeper watches, as under `neverFront`.
/// </summary>
/// <remarks>Nothing may call this while it holds the lock of Input or GiveBack: Back takes both.</remarks>
internal static class AwayFront
{
    private const int PollMs = 50;

    private static readonly object Lock = new();
    private static readonly List<ControlTarget> Agents = [];
    private static FrontKeeper.Seen? person;
    private static Timer? timer;
    private static int awayMs;
    private static bool acting;

    /// <summary>An action asked for it once: from then on the helper stays, so that somebody is there when the person comes back.</summary>
    public static volatile bool Used;

    /// <summary>Before an action while the person is away.</summary>
    public static void Begin(ControlTarget target, int ms)
    {
        lock (Lock)
        {
            if (timer == null)
            {
                Agents.Clear();
                person = FrontKeeper.See(Win.Root(PInvoke.GetForegroundWindow()));
                timer = new Timer(_ => Tick(), null, PollMs, Timeout.Infinite);
            }
            if (!Agents.Exists(a => a.Window == target.Window && a.Pid == target.Pid)) Agents.Add(target);
            awayMs = ms;
            acting = true;
        }
    }

    /// <summary>After it.</summary>
    public static void End()
    {
        lock (Lock) acting = false;
    }

    private static void Tick()
    {
        try
        {
            lock (Lock)
            {
                if (timer == null) return;
                // Behind the lock screen no window can be put in front yet.
                if (!acting && InputDesktop.IsDefault() && !GiveBack.PersonAway(awayMs)) Back();
                timer?.Change(PollMs, Timeout.Infinite);
            }
        }
        catch (Exception e)
        {
            Wire.Log($"away: look failed ({e.GetType().Name})");
        }
    }

    /// <summary>
    /// The person is back, or agents stop working like this: ends the watch
    /// and takes an agent's program out of the front. Returns what to say, or null.
    /// </summary>
    public static string? Back(bool leaving = false)
    {
        lock (Lock)
        {
            if (timer == null) return null;
            if (!leaving && !InputDesktop.IsDefault())
            {
                // Behind the lock screen no window can be put in front yet: Tick does it later.
                acting = false;
                return null;
            }
            timer.Dispose();
            timer = null;
            acting = false;
            var said = Return(leaving);
            if (leaving) return said;
            // A program may take the front once more, a moment later.
            foreach (var agent in Agents)
            {
                if (!PInvoke.IsWindow(agent.Window)) continue;
                FrontKeeper.Begin(agent.Window, agent.Pid);
                FrontKeeper.End(sent: true);
            }
            return said;
        }
    }

    private static string? Return(bool leaving)
    {
        if (person is not { } theirs || !FrontKeeper.CanTake(theirs)) return null;
        var front = Win.Root(PInvoke.GetForegroundWindow());
        if (front == HWND.Null ? !InputDesktop.IsDefault() : Win.InTargetWindow(front, theirs.Handle, theirs.Pid) || !Agents.Exists(a => a.Pid == Win.EffectivePid(front))) return null;
        PInvoke.SetForegroundWindow(theirs.Handle);
        // Windows refuses the change to a process that did not send the last
        // input, which was the person's: the no-op key pair, as in GiveBack.
        if (!FrontKeeper.Arrived(theirs.Handle))
        {
            if (!Input.SendNoOpKeyPair(leaving: leaving)) return ForegroundReturn.Describe(ReturnDecision.ReturnRefused);
            PInvoke.SetForegroundWindow(theirs.Handle);
            if (!FrontKeeper.Arrived(theirs.Handle)) return ForegroundReturn.Describe(ReturnDecision.ReturnRefused);
        }
        return "The user came back, and the window they had in front has the front again.";
    }
}
