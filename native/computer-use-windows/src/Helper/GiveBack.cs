using System.Text.Json.Nodes;
using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.UI.Input.KeyboardAndMouse;
using Windows.Win32.UI.WindowsAndMessaging;
using WmuxComputerUse.Core;

namespace WmuxComputerUse;

/// <summary>
/// Gives the foreground back after an input action moved it to the target
/// (Core ForegroundReturn; docs/computer-use-windows.md, Giving the front
/// back). Server wraps each input method in Begin/End, so every path that can
/// move the foreground is covered: SendInput, UIA pattern calls, UIA SetFocus
/// and SetForegroundWindow. The foreground window is compared, not the Z
/// order: WinForms activates a covered window without raising it, and the
/// user's next keys would go there.
///
/// The user's own input is told from ours by GetLastInputInfo against the
/// tick of our last injected event (NoteOwnInput): SendInput moves that tick,
/// and so does a UIA pattern call, which injects a VK 0xB9 key pair.
/// </summary>
internal static unsafe class GiveBack
{
    private static readonly object Lock = new();

    // Our own input, told from the user's (Core OwnInputLedger).
    private static readonly OwnInputLedger Own = new();

    // Keys went to a Chromium window: when the front may go back.
    private static long keysSettleUntil;

    // `awayMs` of the running action, if it may use real input: it stops once the person is back.
    private static int requiredAway;

    // The action delivered posted input (Input.PostMessages).
    private static bool actionPosted;

    // The one pending re-check; a new request or a stop cancels it.
    private static int generation;
    private static Timer? recheck;

    private static uint Now => (uint)Environment.TickCount;

    private static uint LastInput()
    {
        return BackgroundInput.LastInputTick();
    }


    /// <summary>
    /// Right before (a UIA call) or right after (SendInput) the helper injects
    /// input. `call`: a UIA pattern or SetFocus call, which may inject a key
    /// pair while it runs; CallDone closes it. `lastBefore`: GetLastInputInfo
    /// read right before SendInput, since the batch's own events are stamped
    /// while it runs and would otherwise read as the user's.
    /// </summary>
    public static void NoteOwnInput(bool call, uint? lastBefore = null)
    {
        if (call) RequireAway();
        lock (Lock) Own.Note(call, Now, lastBefore ?? LastInput());
    }

    /// <summary>The person has not used the keyboard or the mouse for `ms`; the helper's own input does not count.</summary>
    public static bool PersonAway(int ms)
    {
        lock (Lock) return Own.PersonIdle(LastInput(), Now) is { } idle && idle >= ms;
    }

    /// <summary>
    /// Before real input, and before anything that brings a window forward:
    /// throws once the person is back, if the action may only go on without them.
    /// </summary>
    public static void RequireAway()
    {
        int ms;
        lock (Lock) ms = requiredAway;
        if (ms == 0) return;
        // Between batches a few milliseconds apart GetLastInputInfo shows only our own.
        if (Input.PersonActs())
        {
            lock (Lock) Own.PersonSeen(Now);
        }
        if (!PersonAway(ms))
        {
            throw new HelperError("front_not_allowed", "the user came back to the computer, and lets agents bring windows to the front only when away, so the step was stopped. Part of it may have arrived: look at the app before going on");
        }
    }

    /// <summary>
    /// Posted messages reached the target (Input.PostMessages). Posted input
    /// is not the helper's own input: it moves neither GetLastInputInfo nor
    /// the foreground right, and the target handles it on its own thread with
    /// no round trip, so End watches the front after the reply instead.
    /// </summary>
    public static void NotePosted()
    {
        lock (Lock) actionPosted = true;
    }

    /// <summary>The UIA call just noted certainly did not run (Input.UncountSemantic).</summary>
    public static void CallNotRun()
    {
        lock (Lock) Own.UndoCall();
    }

    /// <summary>
    /// Keys (pressKey, hotkey) went to the target. Chromium hands them to a
    /// renderer process, which handles them after SendInput and after the
    /// browser window answers WM_NULL; a window that loses the front first
    /// drops them. There is no Win32 signal for the renderer being done, so
    /// the give-back waits ForegroundReturn.ChromiumKeySettleMs (measured;
    /// docs/computer-use-windows.md, Keys after a click).
    /// </summary>
    public static void KeysSent(HWND window)
    {
        if (!Win.ClassName(window).StartsWith("Chrome_WidgetWin", StringComparison.Ordinal)) return;
        lock (Lock) keysSettleUntil = Environment.TickCount64 + ForegroundReturn.ChromiumKeySettleMs;
    }


    /// <summary>
    /// A UIA call returned: its key pair has arrived, and input after the
    /// slack is the user's again. Input during the call reads as ours.
    /// </summary>
    public static void CallDone()
    {
        lock (Lock) Own.CallDone(Now);
    }

    /// <summary>What Begin read before the action; End decides from it.</summary>
    public sealed class Scope
    {
        public bool Active;
        public HWND Previous;
        public uint PreviousPid;
        public string PreviousClass = "";
        public HWND Target;
        public uint TargetPid;
        public bool KeepFront;
        public bool Refuse;
        /// <summary>The user never lends the front: FrontKeeper looks after it instead.</summary>
        public bool Kept;
        /// <summary>The person is away, for at least this long; 0: not asked.</summary>
        public int AwayMs;
        /// <summary>The user began to type or to move the mouse while the helper waited for the target: not to work in it.</summary>
        public bool UserCame;
        public uint Since;
        public HashSet<HWND> TargetWindowsBefore = [];
        public System.Drawing.Point? CursorBefore;
    }

    /// <summary>
    /// Before an input method: cancels a pending re-check, and under `allow`
    /// waits up to a second while the user is typing or moving the mouse
    /// (then user_input_active, nothing sent). Never throws for anything
    /// else: a request it cannot read is the action's own error to report.
    /// </summary>
    public static Scope Begin(Params p, bool refuseForeground)
    {
        CancelRecheck();
        lock (Lock) requiredAway = 0;
        var scope = new Scope();
        ControlTarget target;
        try
        {
            target = ControlTarget.From(p);
        }
        catch (HelperError)
        {
            return scope;
        }
        int awayMs = Math.Max(0, p.Int("awayMs") ?? 0);
        if (awayMs == 0 || !PersonAway(awayMs)) AwayFront.Back();
        if (awayMs > 0)
        {
            AwayFront.Used = true;
            if (PersonAway(awayMs))
            {
                scope.AwayMs = awayMs;
                AwayFront.Begin(target, awayMs);
            }
            else if (!refuseForeground) throw new HelperError("front_not_allowed", "the user is at the computer, and lets agents bring windows to the front only when away; nothing was sent");
            // With the person there it works as if they never lend the front.
            else p.Raw["neverFront"] = true;
        }
        // Nobody to wait for: RequireAway stops the action at their first input.
        if (!refuseForeground && awayMs == 0) WaitForUser();
        Input.ForgetPointerEnd();
        if (scope.AwayMs > 0 && !refuseForeground) Input.WatchPerson();
        lock (Lock)
        {
            requiredAway = refuseForeground ? 0 : scope.AwayMs;
            keysSettleUntil = 0;
            actionPosted = false;
            scope.Since = LastInput();
            Own.BeginAction(scope.Since);
        }
        if (refuseForeground && Flag(p, "neverFront"))
        {
            scope.Kept = true;
            FrontKeeper.Begin(target.Window, target.Pid);
            return scope;
        }
        FrontKeeper.Stop();
        scope.Previous = Win.Root(PInvoke.GetForegroundWindow());
        scope.Target = target.Window;
        scope.TargetPid = target.Pid;
        // The user already had the target in front: nothing to give back.
        if (scope.Previous == HWND.Null || Win.InTargetWindow(scope.Previous, target.Window, target.Pid)) return scope;
        scope.PreviousPid = Win.OwnerPid(scope.Previous);
        scope.PreviousClass = Win.ClassName(scope.Previous);
        scope.KeepFront = Flag(p, "keepFront");
        scope.Refuse = refuseForeground;
        if (PInvoke.GetCursorPos(out var cursor)) scope.CursorBefore = cursor;
        uint thread = PInvoke.GetWindowThreadProcessId(target.Window);
        foreach (var h in Win.TopLevelWindows())
        {
            if (CountsAsWindow(h, target.Pid, thread)) scope.TargetWindowsBefore.Add(h);
        }
        scope.Active = true;
        return scope;
    }

    private static bool Flag(Params p, string name) =>
        p.Raw.TryGetPropertyValue(name, out var n) && n is JsonValue v && v.TryGetValue<bool>(out var b) && b;

    /// <summary>
    /// The pre-wait: while the user's own input is younger than a second,
    /// wait in 50 ms slices, at most a second in all, then go on or answer
    /// user_input_active. Keys are never queued: nothing has been sent yet.
    /// </summary>
    private static void WaitForUser()
    {
        int waited = 0;
        while (true)
        {
            Input.ThrowIfStopping();
            uint? age;
            lock (Lock)
            {
                uint now = Now, last = LastInput();
                age = last == 0 || !ForegroundReturn.UserInputAfter(last, unchecked(now - (uint)ForegroundReturn.QuietMs), Own.OwnUntil(now))
                    ? null
                    : unchecked(now - last);
            }
            switch (ForegroundReturn.PreWait(age, waited))
            {
                case PreWaitStep.Proceed:
                    return;
                case PreWaitStep.Busy:
                    throw new HelperError("user_input_active", "the user is typing or moving the mouse, so nothing was sent; try again shortly");
            }
            Sta.Sleep(50);
            waited += 50;
        }
    }

    /// <summary>
    /// After an input method, whether it succeeded or threw: gives the front
    /// back if the action moved it to the target and nothing says to keep it
    /// there. Returns the sentence for the result's note or the error's
    /// message, or null when the foreground did not move. The one re-check
    /// runs later on a timer, so the reply is not held for it.
    /// </summary>
    public static string? End(Scope scope)
    {
        // The action is over (it may have thrown inside a UIA call).
        CallDone();
        lock (Lock) requiredAway = 0;
        if (scope.AwayMs > 0)
        {
            AwayFront.End();
            if (!PersonAway(scope.AwayMs)) return AwayFront.Back();
        }
        if (scope.Kept)
        {
            bool anything;
            lock (Lock) anything = Own.ActionSent || actionPosted;
            return FrontKeeper.End(anything);
        }
        if (!scope.Active) return null;
        bool sent, posted;
        long settle;
        lock (Lock)
        {
            sent = Own.ActionSent;
            posted = actionPosted;
            settle = keysSettleUntil - Environment.TickCount64;
        }
        if (settle > 0) Sta.Sleep((int)settle);
        // For the watch after posted input: read before the foreground is, so
        // input up to it came while the target was not yet in front.
        uint replyReading = LastInput();
        if (sent && !scope.Refuse)
        {
            // Let the target handle our input first: a click or a UIA call can
            // activate it on its own thread a moment after the call returns.
            WaitUntilHandled(scope);
        }
        var decision = Decide(scope);
        if (decision == ReturnDecision.Return && !ReturnFront(scope))
        {
            decision = ReturnDecision.ReturnRefused;
            // The target took the front by itself (posted input: the helper
            // sent nothing, so Windows refuses it the foreground change).
            // Once, and only while no user input arrived since the action
            // began (Decide checks it again): send the no-op key pair UIA
            // sends for the same reason, then try once more.
            if (Decide(scope) == ReturnDecision.Return && Input.SendNoOpKeyPair())
            {
                Wire.Log("foreground: refused; retrying after the no-op key pair");
                if (Decide(scope) == ReturnDecision.Return && ReturnFront(scope)) decision = ReturnDecision.Return;
            }
        }
        // An activation later than the round trip still gets the one re-check.
        else if (decision == ReturnDecision.NotNeeded && sent && !scope.Refuse) ScheduleRecheck(scope);
        // Posted input has no round trip: the target may take the front after the reply.
        else if (ForegroundReturn.WatchAfterPosted(decision, sent, posted)) WatchPosted(scope, replyReading);
        if (decision != ReturnDecision.NotNeeded)
        {
            Wire.Log($"foreground: {decision}");
        }
        if (scope.UserCame && decision == ReturnDecision.Return) return ForegroundReturn.UserCame;
        return ForegroundReturn.Describe(decision, PInvoke.GetForegroundWindow() == HWND.Null);
    }

    /// <summary>
    /// Waits until the target has handled the action's input (Core
    /// ForegroundReturn.RoundTrips). After a click or a wheel turn, the user
    /// typing or moving the mouse ends it: that was meant for their window, so
    /// the front goes back at once (`UserCame`). Not after keys: any still on
    /// their way would go to the user's window then.
    /// </summary>
    private static void WaitUntilHandled(Scope scope)
    {
        int events = Input.LastPointerEvents, needed = ForegroundReturn.RoundTrips(events), trips = 0;
        long start = Environment.TickCount64, tripsDone = 0;
        bool arrived = events == 0, late = false, before = false;
        bool User()
        {
            lock (Lock) return Own.UserInputSince(scope.Since, LastInput(), Now);
        }
        while (true)
        {
            long now = Environment.TickCount64, waited = now - start;
            if (!arrived)
            {
                // The system hands a batch on by itself, sometimes only after
                // SendInput returned; until then its input is not the user's.
                bool seen = Input.ButtonsArrived();
                arrived = seen || waited >= ForegroundReturn.InputHandledTimeoutMs;
                if (!arrived)
                {
                    late = true;
                    Sta.Sleep(1);
                    continue;
                }
                // Only for a click that was seen: else what came meanwhile may be the user's.
                if (late && seen) lock (Lock) Own.Arrived(Now);
                // Input from before the wait keeps its meaning: they may have switched windows.
                before = User();
            }
            else if (events > 0 && !before && User())
            {
                scope.UserCame = true;
                return;
            }
            if (ForegroundReturn.Handled(events, trips, HasCapture(scope.Target), waited, now - tripsDone)) return;
            nuint ignored;
            if (PInvoke.SendMessageTimeout(scope.Target, 0 /* WM_NULL */, 0, 0, SEND_MESSAGE_TIMEOUT_FLAGS.SMTO_ABORTIFHUNG,
                ForegroundReturn.TripMs, &ignored) != 0)
            {
                if (++trips == needed) tripsDone = Environment.TickCount64;
            }
            else if (!PInvoke.IsWindow(scope.Target) || PInvoke.IsHungAppWindow(scope.Target)) return;
            if (trips >= needed) Sta.Sleep(1);
        }
    }

    /// <summary>A window of the target's thread has the mouse, as most take it from the press to the release. Not a menu, which keeps it.</summary>
    private static bool HasCapture(HWND window)
    {
        uint thread = PInvoke.GetWindowThreadProcessId(window);
        var info = new GUITHREADINFO { cbSize = (uint)sizeof(GUITHREADINFO) };
        return thread != 0 && PInvoke.GetGUIThreadInfo(thread, &info) && info.hwndCapture != HWND.Null
            && (info.flags & (GUITHREADINFO_FLAGS.GUI_INMENUMODE | GUITHREADINFO_FLAGS.GUI_POPUPMENUMODE)) == 0;
    }

    /// <summary>
    /// `userReading`: count the user's input only after this GetLastInputInfo
    /// reading (the watch after posted input); without it, since Begin.
    /// `ignoreUser`: not at all, for the give-back right after UserCame.
    /// </summary>
    private static ReturnDecision Decide(ControlTarget target, Scope scope, HWND foreground, uint? userReading = null, bool ignoreUser = false)
    {
        bool previousInTarget = Win.InTargetWindow(scope.Previous, target.Window, target.Pid);
        bool foregroundInTarget = foreground != HWND.Null && Win.InTargetWindow(foreground, target.Window, target.Pid);
        // The common case, before the window enumeration and the token query.
        if (previousInTarget || !(foregroundInTarget || foreground == HWND.Null)) return ReturnDecision.NotNeeded;
        uint now = Now;
        bool userInput;
        lock (Lock)
        {
            userInput = !ignoreUser && (userReading is { } seen
                ? Own.UserInputAfterReading(seen, LastInput(), now)
                : Own.UserInputSince(scope.Since, LastInput(), now));
        }
        bool newWindow = false;
        uint thread = PInvoke.GetWindowThreadProcessId(target.Window);
        foreach (var h in Win.TopLevelWindows())
        {
            if (CountsAsWindow(h, target.Pid, thread) && !scope.TargetWindowsBefore.Contains(h))
            {
                newWindow = true;
                break;
            }
        }
        return ForegroundReturn.Decide(new ReturnState(
            PreviousInTarget: previousInTarget,
            ForegroundInTarget: foregroundInTarget,
            ForegroundNone: foreground == HWND.Null,
            KeepFront: scope.KeepFront,
            UserInput: userInput,
            InputHeld: Input.AnyHeld,
            MenuMode: InMenuMode(target.Window),
            NewTargetWindow: newWindow,
            PreviousAlive: PreviousIsSame(scope),
            PreviousMinimized: PInvoke.IsIconic(scope.Previous),
            PreviousElevated: Integrity.IsAboveSelf(Win.OwnerPid(scope.Previous))));
    }

    /// <summary>
    /// A visible top-level window of the target process that can take the
    /// front. A tooltip, a hover card or a click-through overlay
    /// (WS_EX_NOACTIVATE, WS_EX_TRANSPARENT) is not "a window the action
    /// opened"; a dropdown list or a popup menu is. Only windows of the
    /// target's GUI thread count (a UWP frame's thread is its frame host's).
    /// </summary>
    private static bool CountsAsWindow(HWND h, uint pid, uint thread)
    {
        if (!PInvoke.IsWindowVisible(h) || (Win.OwnerPid(h) != pid && Win.EffectivePid(h) != pid)) return false;
        if (thread != 0 && PInvoke.GetWindowThreadProcessId(h) != thread) return false;
        var ex = (WINDOW_EX_STYLE)(uint)PInvoke.GetWindowLongPtr(h, WINDOW_LONG_PTR_INDEX.GWL_EXSTYLE);
        return (ex & (WINDOW_EX_STYLE.WS_EX_NOACTIVATE | WINDOW_EX_STYLE.WS_EX_TRANSPARENT)) == 0 && Win.ClassName(h) != "tooltips_class32";
    }

    /// <summary>The previous window is still the window Begin saw: its handle was not reused.</summary>
    private static bool PreviousIsSame(Scope scope) =>
        PInvoke.IsWindow(scope.Previous) && Win.OwnerPid(scope.Previous) == scope.PreviousPid && Win.ClassName(scope.Previous) == scope.PreviousClass;

    /// <summary>
    /// SetForegroundWindow's return is not proof: the foreground is read
    /// back, once more a clock tick later if it has not settled yet.
    /// </summary>
    private static bool PreviousInFront(Scope scope)
    {
        if (Win.Root(PInvoke.GetForegroundWindow()) == scope.Previous) return true;
        Sta.Sleep(16);
        return Win.Root(PInvoke.GetForegroundWindow()) == scope.Previous;
    }

    private static ReturnDecision Decide(Scope scope) =>
        Decide(new ControlTarget(scope.TargetPid, scope.Target), scope, Win.Root(PInvoke.GetForegroundWindow()), ignoreUser: scope.UserCame);

    /// <summary>The target's GUI thread is tracking a menu or a popup menu.</summary>
    private static bool InMenuMode(HWND window)
    {
        uint thread = PInvoke.GetWindowThreadProcessId(window);
        var info = new GUITHREADINFO { cbSize = (uint)sizeof(GUITHREADINFO) };
        if (thread == 0 || !PInvoke.GetGUIThreadInfo(thread, &info)) return false;
        return (info.flags & (GUITHREADINFO_FLAGS.GUI_INMENUMODE | GUITHREADINFO_FLAGS.GUI_POPUPMENUMODE)) != 0;
    }

    /// <summary>
    /// SetForegroundWindow to the previous window, the cursor back if it is
    /// still where our input left it, then one re-check on a timer.
    /// </summary>
    private static bool ReturnFront(Scope scope)
    {
        // What the user does from here on is theirs again, also a click into
        // the target: read before the front goes back, as they can be quick.
        uint? userReading = scope.UserCame ? LastInput() : null;
        // Refused when the helper sent no input of its own (posted input) and
        // the target came forward by itself: say so instead of claiming it.
        // A handle that now names another window is never raised.
        if (!PreviousIsSame(scope) || !PInvoke.SetForegroundWindow(scope.Previous) || !PreviousInFront(scope)) return false;
        var leftAt = Input.LastPointerEnd;
        if (scope.CursorBefore is { } before && leftAt is { } at && PInvoke.GetCursorPos(out var now)
            && Math.Abs(now.X - at.X) <= 1 && Math.Abs(now.Y - at.Y) <= 1 && (now.X != before.X || now.Y != before.Y))
        {
            PInvoke.SetCursorPos(before.X, before.Y);
        }
        ScheduleRecheck(scope, userReading: userReading);
        return true;
    }

    /// <summary>
    /// Once, ForegroundReturn.RecheckMs later: if the target took the front
    /// back by itself (Chrome activates after a click) and nothing else says
    /// otherwise, give it back once more. Silent; never loops. A new request
    /// or a stop cancels it.
    /// </summary>
    private static void ScheduleRecheck(Scope scope, int? onlyIf = null, uint? userReading = null)
    {
        lock (Lock)
        {
            // From a watch tick: not once a new request or the stop key cancelled the watch.
            if (onlyIf is { } watch && watch != generation) return;
            int mine = ++generation;
            recheck?.Dispose();
            recheck = new Timer(_ =>
            {
                // Input's lock is never taken under this one (Input.Post takes this one under its own).
                if (Input.Stopping) return;
                lock (Lock)
                {
                    if (mine != generation) return;
                }
                try
                {
                    var foreground = Win.Root(PInvoke.GetForegroundWindow());
                    var decision = Decide(new ControlTarget(scope.TargetPid, scope.Target), scope, foreground, userReading);
                    if (Input.Stopping) return;
                    lock (Lock)
                    {
                        if (mine != generation) return;
                        if (decision == ReturnDecision.Return && PreviousIsSame(scope)) PInvoke.SetForegroundWindow(scope.Previous);
                    }
                    if (decision == ReturnDecision.Return) Wire.Log("foreground: returned again after the target took it back");
                }
                catch (Exception e)
                {
                    Wire.Log($"foreground: re-check failed ({e.GetType().Name})");
                }
            }, null, ForegroundReturn.RecheckMs, Timeout.Infinite);
        }
    }

    /// <summary>
    /// After an action that only posted input: reads the foreground every
    /// ForegroundReturn.PostedWatchPollMs for ForegroundReturn.PostedWatchMs
    /// after the reply. If the target takes the front in that time and the
    /// checks pass, the front goes back once, as after real input, then the
    /// one re-check. Never on the reply path; it shares the re-check's slot,
    /// so a new request, the stop key or shutdown cancels it.
    /// </summary>
    private static void WatchPosted(Scope scope, uint replyReading)
    {
        var watch = new Watching(scope, Environment.TickCount64, replyReading);
        lock (Lock)
        {
            watch.Mine = ++generation;
            recheck?.Dispose();
            recheck = new Timer(_ => WatchTick(watch), null, ForegroundReturn.PostedWatchPollMs, Timeout.Infinite);
        }
    }

    /// <summary>
    /// One watch after posted input. `UserReading`: GetLastInputInfo read
    /// right before the last read that still saw the user's window in front;
    /// the user's input up to it did not move the front to the target, so
    /// only a later tick counts.
    /// </summary>
    private sealed class Watching(Scope scope, long start, uint userReading)
    {
        public readonly Scope Scope = scope;
        public readonly long Start = start;
        public uint UserReading = userReading;
        public int Mine;
    }

    private static bool Current(Watching watch)
    {
        // Input's lock is never taken under this one (Input.Post takes this one under its own).
        if (Input.Stopping) return false;
        lock (Lock) return watch.Mine == generation;
    }

    private static void WatchTick(Watching watch)
    {
        var scope = watch.Scope;
        if (!Current(watch)) return;
        try
        {
            // Read before the foreground: input up to it came while the user's window was in front.
            uint reading = LastInput();
            var foreground = Win.Root(PInvoke.GetForegroundWindow());
            bool inTarget = foreground != HWND.Null && Win.InTargetWindow(foreground, scope.Target, scope.TargetPid);
            // The user's window, or a window it owns (a suggestion list, a dialog of its own).
            bool previousInFront = foreground != HWND.Null && !inTarget && Win.InTargetWindow(foreground, scope.Previous, scope.PreviousPid);
            if (previousInFront) watch.UserReading = reading;
            var decision = inTarget ? Decide(new ControlTarget(scope.TargetPid, scope.Target), scope, foreground, watch.UserReading) : ReturnDecision.NotNeeded;
            var step = ForegroundReturn.Watch((int)(Environment.TickCount64 - watch.Start), previousInFront, foreground == HWND.Null, inTarget, decision);
            if (step == WatchStep.Keep)
            {
                lock (Lock)
                {
                    if (watch.Mine == generation) recheck?.Change(ForegroundReturn.PostedWatchPollMs, Timeout.Infinite);
                }
                return;
            }
            if (step == WatchStep.Stop) return;
            bool back = GiveBackOnce(watch);
            // As in End: Windows refuses the change when the helper sent no
            // input of its own; once, and only while this watch is still the
            // current one and the checks still pass, the no-op key pair, then
            // once more.
            if (!back && Current(watch) && StillReturn(watch) && Input.SendNoOpKeyPair(watch.Mine) && StillReturn(watch))
            {
                back = GiveBackOnce(watch);
            }
            if (!Current(watch)) return;
            Wire.Log(back
                ? "foreground: returned after the target took it late"
                : "foreground: the target took it late and Windows refused to give it back");
            if (back) ScheduleRecheck(scope, onlyIf: watch.Mine, userReading: watch.UserReading);
        }
        catch (Exception e)
        {
            Wire.Log($"foreground: late check failed ({e.GetType().Name})");
        }
    }

    /// <summary>The checks still say to give the front back (user input, menus, a new window...).</summary>
    private static bool StillReturn(Watching watch)
    {
        var scope = watch.Scope;
        return Decide(new ControlTarget(scope.TargetPid, scope.Target), scope, Win.Root(PInvoke.GetForegroundWindow()), watch.UserReading) == ReturnDecision.Return;
    }

    /// <summary>
    /// Runs `send` under this lock only while watch `mine` is still the
    /// current one (Input.SendNoOpKeyPair, under Input's lock: that order is
    /// the allowed one), so a new request's Begin cannot cancel it midway.
    /// </summary>
    public static bool IfWatchCurrent(int mine, Func<bool> send)
    {
        lock (Lock) return mine == generation && send();
    }

    /// <summary>
    /// SetForegroundWindow to the previous window while this watch is still
    /// the current one, read back after a clock tick if it has not settled.
    /// </summary>
    private static bool GiveBackOnce(Watching watch)
    {
        var scope = watch.Scope;
        if (Input.Stopping) return false;
        lock (Lock)
        {
            if (watch.Mine != generation || !PreviousIsSame(scope) || !PInvoke.SetForegroundWindow(scope.Previous)) return false;
        }
        if (Win.Root(PInvoke.GetForegroundWindow()) == scope.Previous) return true;
        Thread.Sleep(16);
        return Win.Root(PInvoke.GetForegroundWindow()) == scope.Previous;
    }

    /// <summary>Cancels the pending re-check (a new request, or the stop key).</summary>
    public static void CancelRecheck()
    {
        lock (Lock)
        {
            generation++;
            recheck?.Dispose();
            recheck = null;
        }
    }
}
