namespace WmuxComputerUse.Core;

/// <summary>What happens to the foreground after an input action moved it to the target.</summary>
public enum ReturnDecision
{
    /// <summary>The foreground did not move to the target (or was already in it): nothing to return.</summary>
    NotNeeded,
    /// <summary>Give the front back to the window that had it.</summary>
    Return,
    /// <summary>
    /// The front should have gone back, but Windows refused the change: the
    /// helper sent no input of its own (posted input), so it may not set the
    /// foreground. GiveBack retries once after the no-op key pair; this is
    /// what is left when that was refused too.
    /// </summary>
    ReturnRefused,
    /// <summary>The action asked to keep the target in front (`keepFront`).</summary>
    SkipKeepFront,
    /// <summary>The user's own input arrived after ours: the front is theirs to decide.</summary>
    SkipUserInput,
    /// <summary>A key or button the helper pressed is still down.</summary>
    SkipHeldInput,
    /// <summary>The target thread is in menu or popup-menu mode.</summary>
    SkipMenuMode,
    /// <summary>The action opened a window (a dialog, a dropdown, a popup menu).</summary>
    SkipNewWindow,
    /// <summary>The window that had the front is gone.</summary>
    SkipPreviousGone,
    /// <summary>The window that had the front is minimized.</summary>
    SkipPreviousMinimized,
    /// <summary>The window that had the front runs above the helper's integrity level.</summary>
    SkipPreviousElevated,
}

/// <summary>What the helper read after the action, for <see cref="ForegroundReturn.Decide"/>.</summary>
public readonly record struct ReturnState(
    bool PreviousInTarget,
    bool ForegroundInTarget,
    bool ForegroundNone,
    bool KeepFront,
    bool UserInput,
    bool InputHeld,
    bool MenuMode,
    bool NewTargetWindow,
    bool PreviousAlive,
    bool PreviousMinimized,
    bool PreviousElevated);

/// <summary>What one read of the foreground during the watch after posted input leads to.</summary>
public enum WatchStep
{
    /// <summary>Nothing moved yet: read again after <see cref="ForegroundReturn.PostedWatchPollMs"/>.</summary>
    Keep,
    /// <summary>The target took the front and the checks pass: give it back, once.</summary>
    GiveBack,
    /// <summary>The watch is over: the time is up, the front went elsewhere, or a reason keeps the target in front.</summary>
    Stop,
}

/// <summary>What to do before an action that may take the front, while the user may be typing.</summary>
public enum PreWaitStep
{
    Proceed,
    Wait,
    Busy,
}

/// <summary>
/// Giving the foreground back after real input (docs/computer-use-windows.md,
/// Giving the front back). Real input and most UIA pattern calls bring the
/// target window to the front; the window the user had in front gets it back
/// once the action is done, unless one of the skip reasons holds.
/// </summary>
public static class ForegroundReturn
{
    /// <summary>The user's input counts as active when it is younger than this.</summary>
    public const int QuietMs = 1000;

    /// <summary>The longest an action waits for the user to stop before answering user_input_active.</summary>
    public const int MaxPreWaitMs = 1000;

    /// <summary>The bound of the WM_NULL round trips that let the target handle our input before the front goes back.</summary>
    public const int InputHandledTimeoutMs = 200;

    /// <summary>The same after a click or a wheel turn, which the target may handle slowly.</summary>
    public const int PointerHandledTimeoutMs = 1000;

    /// <summary>
    /// After the round trips: how long to wait for a target that still has the
    /// mouse. One that answers messages in the middle of handling the press (a
    /// COM call does) answers all trips there. A dropdown keeps it for longer.
    /// </summary>
    public const int CaptureMs = 400;

    /// <summary>What the agent hears when the user's input ended the wait.</summary>
    public const string UserCame = "The user began to type or to move the mouse before the app had surely handled the input, so the window they had in front got the front back at once. Check whether the action took effect.";

    /// <summary>One round trip waits this long, so that the user's input is noticed in between.</summary>
    public const uint TripMs = 50;

    /// <summary>
    /// How many WM_NULL round trips show that the target has handled a batch of
    /// `pointerEvents`. The thread answers a sent message between two events of
    /// its queue, before the next event, so the first answer only says that it
    /// is done with the one before: the front and the pointer would be gone
    /// while it handles the button's release. Each trip covers one more event;
    /// two are spare.
    /// </summary>
    public static int RoundTrips(int pointerEvents) => pointerEvents == 0 ? 1 : pointerEvents + 2;

    /// <summary>
    /// The target has handled our input, as far as can be told after `trips`
    /// answers and `waitedMs`, or it takes too long. `sinceTripsMs`: since the
    /// last of the needed answers.
    /// </summary>
    public static bool Handled(int pointerEvents, int trips, bool hasCapture, long waitedMs, long sinceTripsMs)
    {
        if (waitedMs >= (pointerEvents == 0 ? InputHandledTimeoutMs : PointerHandledTimeoutMs)) return true;
        return trips >= RoundTrips(pointerEvents) && !(pointerEvents > 0 && hasCapture && sinceTripsMs < CaptureMs);
    }

    /// <summary>
    /// How long the front stays with a Chromium window after keys were sent to
    /// it (GiveBack.KeysSent): its renderer handles them after WM_NULL comes
    /// back. Measured on Chrome and Electron (docs/computer-use-windows.md).
    /// </summary>
    public const int ChromiumKeySettleMs = 150;

    /// <summary>When the one re-check runs after the front went back (the target may take it back after a click).</summary>
    public const int RecheckMs = 300;

    /// <summary>
    /// How long the foreground is watched after the reply to an action that
    /// only posted input (GiveBack). The target handles posted messages on
    /// its own thread, with no round trip to wait for, and may take the front
    /// after the reply: measured at about 105 ms after it on a window that
    /// activates itself when it handles a click. Kept bounded: nothing is
    /// watched past it.
    /// </summary>
    public const int PostedWatchMs = 500;

    /// <summary>How often the watch after posted input reads the foreground.</summary>
    public const int PostedWatchPollMs = 20;

    /// <summary>
    /// How long after our own SendInput (or a UIA call's return) a
    /// GetLastInputInfo tick still counts as ours. SendInput's events are
    /// stamped while it runs (traced: the tick read right after it equals the
    /// clock), so this only covers one 15.6 ms tick of the clock. Kept short:
    /// key presses a few tens of milliseconds apart must not hide the user's
    /// typing between them. Real input inside it reads as ours, which errs
    /// toward giving the front back; a batch stamped later than this reads as
    /// the user's, which errs toward leaving the target in front.
    /// </summary>
    public const int OwnInputSlackMs = 20;

    /// <summary>
    /// The order is the order of the reasons a result names: the first that
    /// holds wins. `ForegroundNone`: no window is in front after the action
    /// (a UIA call deactivated the user's window and the target did not
    /// activate); the user's window gets the front back then too, and
    /// keepFront has nothing to keep. The user's own input still wins: they
    /// may be switching windows themselves.
    /// </summary>
    public static ReturnDecision Decide(ReturnState s)
    {
        if (s.PreviousInTarget || !(s.ForegroundInTarget || s.ForegroundNone)) return ReturnDecision.NotNeeded;
        if (s.KeepFront && !s.ForegroundNone) return ReturnDecision.SkipKeepFront;
        if (s.UserInput) return ReturnDecision.SkipUserInput;
        if (s.InputHeld) return ReturnDecision.SkipHeldInput;
        if (s.MenuMode) return ReturnDecision.SkipMenuMode;
        if (s.NewTargetWindow) return ReturnDecision.SkipNewWindow;
        if (!s.PreviousAlive) return ReturnDecision.SkipPreviousGone;
        if (s.PreviousMinimized) return ReturnDecision.SkipPreviousMinimized;
        if (s.PreviousElevated) return ReturnDecision.SkipPreviousElevated;
        return ReturnDecision.Return;
    }

    /// <summary>
    /// Whether to watch the foreground after the reply: the action delivered
    /// posted input and sent no input of its own (real input gets the WM_NULL
    /// round trip and the one re-check instead), and the front had not moved
    /// to the target by the time of the reply.
    /// </summary>
    public static bool WatchAfterPosted(ReturnDecision atReply, bool sent, bool posted) =>
        posted && !sent && atReply == ReturnDecision.NotNeeded;

    /// <summary>
    /// One read of the foreground during the watch after posted input,
    /// `elapsedMs` after the reply. Nothing is given back once the time is
    /// up, however late the read ran. `decision` is <see cref="Decide"/> for
    /// this read and only counts while the target is in front: a reason to
    /// keep it there ends the watch. Until the time is up, the watch goes on
    /// while the user's app still has the front (`previousInFront`: the
    /// window that had it, or another window of its process), or while no
    /// window does (a switch in progress); any other window in front ends
    /// it, since the front is not the target's to give back then.
    /// </summary>
    public static WatchStep Watch(int elapsedMs, bool previousInFront, bool noneInFront, bool foregroundInTarget, ReturnDecision decision)
    {
        if (elapsedMs >= PostedWatchMs) return WatchStep.Stop;
        if (foregroundInTarget) return decision == ReturnDecision.Return ? WatchStep.GiveBack : WatchStep.Stop;
        return previousInFront || noneInFront ? WatchStep.Keep : WatchStep.Stop;
    }

    /// <summary>
    /// Before an action that may take the front: `userInputAgeMs` is how long
    /// ago the user's own input arrived (null: none since the helper's own
    /// input, or never read), `waitedMs` how long this action has waited.
    /// </summary>
    public static PreWaitStep PreWait(uint? userInputAgeMs, int waitedMs)
    {
        if (userInputAgeMs is not { } age || age >= QuietMs) return PreWaitStep.Proceed;
        return waitedMs >= MaxPreWaitMs ? PreWaitStep.Busy : PreWaitStep.Wait;
    }

    /// <summary>
    /// The last tick that still counts as our own input, or null before any.
    /// A UIA call injects its key pair at some point while it runs, so while
    /// the action that made it is still going (`callOpen`), every tick so far
    /// is ours; after our SendInput, or once that action ended, only the
    /// slack after `ownTick` is.
    /// </summary>
    public static uint? OwnUntil(uint? ownTick, bool callOpen, uint now) =>
        ownTick is not { } own ? null : callOpen ? now : unchecked(own + (uint)OwnInputSlackMs);

    /// <summary>`tick` is later than `than`, on the wrapping 32-bit millisecond clock of GetTickCount.</summary>
    public static bool Later(uint tick, uint than) => unchecked((int)(tick - than)) > 0;

    /// <summary>
    /// The user's input arrived after ours. `ownUntil` is the last tick that
    /// still counts as our own input (null: the helper sent nothing yet, so
    /// every tick after `since` is the user's).
    /// </summary>
    public static bool UserInputAfter(uint lastInput, uint since, uint? ownUntil) =>
        Later(lastInput, since) && (ownUntil is not { } own || Later(lastInput, own));

    /// <summary>
    /// The sentence a result's note or an error's message gets.
    /// `noWindowInFront`: the foreground was no window at all, so a sentence
    /// never claims the target is in front.
    /// </summary>
    public static string? Describe(ReturnDecision d, bool noWindowInFront = false)
    {
        var sentence = Sentence(d);
        if (!noWindowInFront || sentence == null) return sentence;
        if (d == ReturnDecision.ReturnRefused) return "No window is in front, and Windows refused to give the front back to the window that had it.";
        const string Left = "The target was left in front";
        return sentence.StartsWith(Left, StringComparison.Ordinal) ? "No window was given the front" + sentence[Left.Length..] : sentence;
    }

    private static string? Sentence(ReturnDecision d) => d switch
    {
        ReturnDecision.NotNeeded => null,
        ReturnDecision.Return => "The window that was in front before got the front back; anything in the target that closes when it loses focus (a menu, a palette, a flyout) may have closed. Pass keepFront: true to keep the target in front.",
        ReturnDecision.ReturnRefused => "The target came to the front and Windows refused to give the front back to the window that had it; the target is still in front.",
        ReturnDecision.SkipKeepFront => "The target was left in front (keepFront).",
        ReturnDecision.SkipUserInput => "The target was left in front: the user's own input arrived meanwhile.",
        ReturnDecision.SkipHeldInput => "The target was left in front: input is still held.",
        ReturnDecision.SkipMenuMode => "The target was left in front: it has a menu open.",
        ReturnDecision.SkipNewWindow => "The target was left in front: the action opened a window.",
        ReturnDecision.SkipPreviousGone => "The target was left in front: the window that was in front before is gone.",
        ReturnDecision.SkipPreviousMinimized => "The target was left in front: the window that was in front before is minimized.",
        ReturnDecision.SkipPreviousElevated => "The target was left in front: the window that was in front before runs as administrator, or its process could not be read.",
        _ => null,
    };
}
