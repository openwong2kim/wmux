// Background input on Windows: PostMessage to one child window of the target,
// so the user's cursor, foreground window and focused control stay as they
// were (docs/computer-use-windows.md, "Background input").
//
// This file gathers what Core Background.Plan decides on (the target window's
// state, the window that would receive the messages), posts through
// Input.PostMessages, reads the effect back and probes for our own side
// effects. A refusal posts nothing, and the action then sends the same input
// as real input (the foreground path in Actions.cs). What the action itself
// asks for (Background.ActionRefusal) is decided before any window state is
// read, so a chord or a horizontal scroll costs no cross-process call.
//
// The receiver of a click is the child a real click at the point would hit:
// from the target window down, the topmost child in z-order that is visible,
// enabled, not WS_EX_TRANSPARENT, contains the point and does not answer
// WM_NCHITTEST with HTTRANSPARENT. It is looked up inside the target window
// whoever covers that point on screen: covering windows are what background
// input is for. A popup or menu of the target process over the point (in any
// z-order), or a point on a frame or scroll bar, goes the real way.

using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.Graphics.Gdi;
using Windows.Win32.System.Com;
using Windows.Win32.System.Variant;
using Windows.Win32.UI.Accessibility;
using Windows.Win32.UI.HiDpi;
using Windows.Win32.UI.Input.KeyboardAndMouse;
using Windows.Win32.UI.Shell;
using Windows.Win32.UI.WindowsAndMessaging;
using WmuxComputerUse.Core;

namespace WmuxComputerUse;

internal static unsafe class BackgroundInput
{
    /// <summary>How long after posting the cursor and foreground are compared with before (the app handles the messages asynchronously).</summary>
    private const int SettleMs = 60;
    /// <summary>How long the field may take to report keyboard focus after the posted click.</summary>
    private const int FocusWaitMs = 300;
    /// <summary>WM_NCHITTEST budget per window on the way to the receiver.</summary>
    private const uint HitTestTimeoutMs = 100;
    /// <summary>Cursor within this many pixels of the target point counts as "at the point".</summary>
    private const int CursorTolerance = 2;
    /// <summary>Children read per window on the way to the receiver; a window with more is refused.</summary>
    private const int MaxChildren = 512;
    private const int EditControlType = 50004;
    private const int HasKeyboardFocusProperty = 30008;
    private const uint WmNcHitTest = 0x0084;
    private const uint EmGetFirstVisibleLine = 0x00CE;
    private const uint EmGetLineCount = 0x00BA;
    /// <summary>How long the control may take to show the posted wheel's scroll.</summary>
    private const int WheelSettleMs = 300;
    private const nint HtTransparent = -1;

    private static readonly Guid ClsidVirtualDesktopManager = new(0xAA509086, 0x5CA9, 0x4C25, 0x8F, 0x95, 0x58, 0x9D, 0x3C, 0x07, 0xB4, 0x8A);
    private static IVirtualDesktopManager* desktops;
    private static bool desktopsUnavailable;
    private static IUIAutomationCondition* hasFocusCondition;
    private static IUIAutomationCondition* isPasswordCondition;
    private const uint WmNull = 0x0000;

    /// <summary>A window that would receive posted messages, and the point in its client coordinates.</summary>
    /// <remarks>`Pid` and `Tid` own the window at resolve time; every post re-checks them (Input.PostMessages).</remarks>
    private readonly record struct Target(HWND Hwnd, Receiver Info, int ClientX, int ClientY, uint Pid, uint Tid);

    /// <summary>
    /// The window that took the last posted click in a target window. A
    /// thread in the background reports no focused window, so keys for a
    /// window that draws its own content go to the one the agent clicked.
    /// </summary>
    private static readonly Dictionary<nint, (HWND Receiver, long At)> LastClicked = [];
    private const long LastClickedMs = 120_000;

    private static int PostClick(ControlTarget target, Target to, IReadOnlyList<PostedMessage> messages)
    {
        // Gone first: a post that throws leaves no older click behind.
        ForgetClick(target);
        int n = Post(to, messages);
        if (LastClicked.Count > 64) LastClicked.Clear();
        if (n > 0) LastClicked[(nint)target.Window.Value] = (to.Hwnd, Environment.TickCount64);
        return n;
    }

    /// <summary>
    /// `count` clicks at the receiver's point. `apart`: with a pause before
    /// each further one, for a toolkit that finds double clicks by its own
    /// clock (Qt took two in the same millisecond for two single ones). Each
    /// down is posted together with its up.
    /// </summary>
    private static int PostClicks(ControlTarget target, Target to, int button, int count, bool apart)
    {
        var all = Background.Click(to.ClientX, to.ClientY, button, count);
        if (!apart || count == 1) return PostClick(target, to, all);
        // A move, then a down and an up per click.
        int posted = PostClick(target, to, all.GetRange(0, 3));
        for (int i = 3; posted > 0 && i < all.Count; i += 2)
        {
            Sta.Sleep(ClickGapMs);
            int n;
            try
            {
                n = Post(to, all.GetRange(i, 2));
            }
            catch (HelperError)
            {
                ForgetClick(target);
                throw;
            }
            if (n == 0) ForgetClick(target);
            if (n == 0) throw new HelperError("internal", $"Windows stopped taking posted messages after {(i - 1) / 2} of {count} clicks. Check the app state before retrying");
            posted += n;
        }
        return posted;
    }

    private const int ClickGapMs = 30;

    /// <summary>
    /// Real input or an accessibility call goes to the target: its focus may
    /// be elsewhere afterwards, so the last posted click says nothing now.
    /// </summary>
    public static void ForgetClick(ControlTarget target) => LastClicked.Remove((nint)target.Window.Value);

    private const string TriedNote = "sent in the background to a kind of window wmux does not know. Take a screenshot now: if nothing happened, or something else did, this app reads the real mouse or keyboard, so do not use tryBackground in it again";
    private const string ShortcutNote = "a shortcut sent in the background; an app that was busy may have typed its letter instead, so check the app state";
    private const string ClickNote = "clicked without moving the pointer; if nothing happened, or something else did, this program reads the real mouse, so do not click in it in the background again";

    /// <summary>What to check, where the helper cannot: nothing in these windows can be read back.</summary>
    private static BackgroundOutcome WithNote(BackgroundOutcome outcome, BackgroundRequest request, Target? to)
    {
        if (outcome.FallBack || to is not { } t) return outcome;
        return outcome with
        {
            Note = Background.Tries(request, t.Info.ClassName) ? TriedNote
                : request.Modifiers > 0 ? ShortcutNote
                : request.Action == InputAction.Click && Background.DrawsItself(t.Info.ClassName) ? ClickNote : null,
        };
    }

    // MARK: Actions

    /// <summary>
    /// A click with no modifiers, posted: a single left click, or a right
    /// click or a double or triple left click to a Chromium or Electron
    /// window (Background.ClickNeedsChromium); anything else is refused
    /// before posting.
    /// </summary>
    public static BackgroundOutcome Click(ControlTarget target, double x, double y, int button, int count, int modifiers, BackgroundAllowance allow)
    {
        var request = new BackgroundRequest(InputAction.Click, button, count, modifiers, TryUnknown: allow.Unknown, Toolkits: allow.Toolkits);
        var early = Background.ActionRefusal(request);
        if (early != BackgroundRefusal.None) return BackgroundOutcome.Refused(early);
        var window = WindowState(target);
        Target? at = Background.WindowRefusal(window) == BackgroundRefusal.None ? AtPoint(target, x, y, secrecy: false) : null;
        var plan = Background.Plan(window, request, at?.Info);
        return WithNote(Run(plan, target, (x, y),
            click: () => PostClicks(target, at!.Value, button, count, apart: Background.DrawsItself(at.Value.Info.ClassName) || Background.Tries(request, at.Value.Info.ClassName)),
            keys: null, readBack: () => false), request, at);
    }

    /// <summary>
    /// `notches` of the vertical wheel posted as WM_MOUSEWHEEL to the window
    /// a click at the point would hit, a multiline Edit or RichEdit
    /// control or a window that scrolls its own drawing, with the same receiver checks as a posted click. Verified
    /// when the control's first visible line moved the way the wheel turned
    /// and its line count stayed. A horizontal wheel, any other window, and a
    /// control that does not say where it is scrolled to are refused before
    /// posting.
    /// </summary>
    public static BackgroundOutcome Scroll(ControlTarget target, double x, double y, int notches, bool up, bool horizontal, BackgroundAllowance allow)
    {
        var request = new BackgroundRequest(InputAction.Scroll, Horizontal: horizontal, TryUnknown: allow.Unknown, Toolkits: allow.Toolkits);
        var early = Background.ActionRefusal(request);
        if (early != BackgroundRefusal.None) return BackgroundOutcome.Refused(early);
        var window = WindowState(target);
        Target? at = Background.WindowRefusal(window) == BackgroundRefusal.None ? AtPoint(target, x, y, secrecy: false) : null;
        // Only a control that takes the wheel is asked where it is scrolled to.
        var before = new ScrollPosition(null, null);
        // A window that scrolls its own drawing has no position to read.
        bool positioned = at is { } a && Background.AcceptsPostedWheel(a.Info.ClassName, request.Toolkits) && !Background.TakesChords(request, a.Info.ClassName);
        if (at is { } found && positioned)
        {
            bool multiline = WindowStyle(found.Hwnd) is { } style && (style & Background.EsMultiline) != 0;
            if (multiline) before = Position(found.Hwnd);
            at = found with { Info = found.Info with { Multiline = multiline, ScrollUnread = multiline && (before.FirstLine == null || before.LineCount == null) } };
        }
        var plan = Background.Plan(window, request, at?.Info);
        if (plan.Refused) return Run(plan, target, null, null, null, () => false);
        var to = at!.Value;
        var screen = (X: (int)Math.Round(x), Y: (int)Math.Round(y));
        return WithNote(Run(plan, target, (x, y),
            click: () => Post(to, Background.Wheel(screen.X, screen.Y, notches, up)),
            keys: null,
            readBack: () => positioned && Poll.Until(() => Background.WheelScrolled(before, Position(to.Hwnd), up),
                WheelSettleMs, () => Environment.TickCount64, Sta.Sleep)), request, at);
    }

    /// <summary>EM_GETFIRSTVISIBLELINE and EM_GETLINECOUNT of an Edit or RichEdit control; null where it did not answer in time.</summary>
    private static ScrollPosition Position(HWND hwnd) => new(Ask(hwnd, EmGetFirstVisibleLine), Ask(hwnd, EmGetLineCount));

    private static int? Ask(HWND hwnd, uint message)
    {
        nuint answer;
        if (PInvoke.SendMessageTimeout(hwnd, message, 0, 0, SEND_MESSAGE_TIMEOUT_FLAGS.SMTO_ABORTIFHUNG, HitTestTimeoutMs, &answer) == 0) return null;
        return (int)answer;
    }

    private static int Post(Target to, IReadOnlyList<PostedMessage> messages) => Input.PostMessages(to.Hwnd, to.Pid, to.Tid, messages);

    /// <summary>
    /// Text posted as WM_CHAR (a trailing newline as an Enter press). With a
    /// field (`type` with an index) the field is clicked first at
    /// `fieldPoint`, must then report keyboard focus, and the keys go to the
    /// window under the click; verified by the field's value. Without one
    /// the keys go to the target thread's focused control, which must be a
    /// plain text control whose focused element is not a password field.
    /// Text with a Tab or another control character is never posted (one
    /// focus check could not cover where the rest lands).
    /// </summary>
    public static BackgroundOutcome Type(ControlTarget target, string text, IUIAutomationElement* field, int[]? fieldRuntimeId, int index, (double X, double Y)? fieldPoint, BackgroundAllowance allow)
    {
        var request = new BackgroundRequest(InputAction.Type, HasField: field != null, Text: text, TryUnknown: allow.Unknown, Toolkits: allow.Toolkits);
        var early = Background.ActionRefusal(request);
        if (early != BackgroundRefusal.None) return BackgroundOutcome.Refused(early);
        var window = WindowState(target);
        Target? receiver = null;
        if (Background.WindowRefusal(window) == BackgroundRefusal.None)
        {
            receiver = field != null
                ? fieldPoint is { } fp ? AtPoint(target, fp.X, fp.Y, secrecy: true) : null
                : Focused(target, request);
        }
        var plan = Background.Plan(window, request, receiver?.Info);
        if (!plan.Refused && field != null && Background.ClickGivesFocus(request, receiver!.Value.Info.ClassName) && !TakesFocus(field)) plan = BackgroundPlan.Refuse(BackgroundRefusal.FieldNotFocusable);
        // The click puts the caret at the middle of the field; a WinForms text
        // box gets its own selection back before the keys.
        bool textBox = !plan.Refused && field != null && Background.IsWinFormsTextBox(receiver!.Value.Info.ClassName);
        var selection = textBox ? Actions.ReadEditSelection(receiver!.Value.Hwnd) : null;
        if (textBox && selection == null) plan = BackgroundPlan.Refuse(BackgroundRefusal.SelectionUnread);
        if (plan.Refused) return Run(plan, target, null, null, null, () => false);

        var to = receiver!.Value;
        // A window that draws its own content has no value of its own to read.
        bool draws = Background.TakesChords(request, to.Info.ClassName);
        Func<string?> value = field != null ? () => ElementValue(field) : draws ? () => null : () => WindowValue(to.Hwnd);
        var before = value();
        // A field drawn by its window has no selection to read, so End goes
        // first where it has text.
        bool toEnd = field != null && draws && !string.IsNullOrEmpty(before);
        var chunks = Chunks.Unicode(text);
        int total = chunks.Sum(c => c.GraphemeCount);
        var runtimeId = fieldRuntimeId ?? [];
        // A plain Edit's focus is also read from its own thread: UIA reports
        // it only while the window is in front.
        bool plainEdit = Background.IsPlainEdit(to.Info.ClassName);
        Func<bool?> fieldFocus = () => Background.FieldFocused(FieldHasFocus(field, runtimeId), to.Info.ClassName, (nint)ThreadFocus(to.Tid).Value, (nint)to.Hwnd.Value);
        string? last = null;
        var outcome = Run(plan, target, plan.ClickFirst ? fieldPoint : null,
            click: () => PostClick(target, to, Background.Click(to.ClientX, to.ClientY)),
            keys: () =>
            {
                int posted = 0, typed = 0;
                if (selection is { } kept && !Actions.KeepEditSelection(to.Hwnd, kept))
                {
                    throw new HelperError("action_not_supported", $"the click on element {index} was posted, but its caret could not be put back where it was, so nothing was typed. Call getAppState before retrying");
                }
                if (toEnd)
                {
                    // Taken before the text is posted: Qt looks for the
                    // character of a key down in its queue, and took the
                    // first letter for the one of End.
                    if ((posted = Post(to, KeyMessages("End"))) == 0) return 0;
                    if (!Taken(to, 2, null)) throw new HelperError("internal", "the app stopped answering before the text was typed. Check the app state before retrying");
                    Sta.Sleep(SettleMs);
                }
                foreach (var chunk in chunks)
                {
                    var messages = chunk.Text != null ? Background.Text(chunk.Text) : KeyMessages(chunk.Key!);
                    int n;
                    try
                    {
                        n = Post(to, messages);
                    }
                    catch (HelperError e)
                    {
                        throw new HelperError(e.Code, $"{e.Message} (after {typed} of {total} characters; the rest was not typed)");
                    }
                    if (n == 0)
                    {
                        if (posted == 0) return 0;
                        throw new HelperError("internal", $"Windows stopped taking posted messages after {typed} of {total} characters; the rest was not typed. Check the app state before retrying");
                    }
                    posted += n;
                    typed += chunk.GraphemeCount;
                }
                return posted;
            },
            readBack: () =>
            {
                var read = Verify.SettleInserted(value, before, text, total < 64 ? 300 : 1000, () => Environment.TickCount64, Sta.Sleep);
                last = read.Last;
                return read.Verified;
            },
            focusBefore: field != null ? () => fieldFocus() == true : null,
            fieldAfterClick: field != null && fieldPoint is { } clicked ? focusBefore => FieldAfterClick(field, fieldFocus, clicked, focusBefore, Background.ClickGivesFocus(request, to.Info.ClassName)) : null,
            receiverStill: field == null ? () => KeyWindow(target, request) == to.Hwnd : null,
            clickedReceiverFocused: field != null && plainEdit ? () => ThreadFocus(to.Tid) == to.Hwnd : null);
        outcome = WithNote(outcome, request, to);
        return outcome.Stop switch
        {
            BackgroundStop.FocusUnconfirmed => throw new HelperError("action_not_supported",
                $"the click on element {index} was posted, but the field did not report keyboard focus, so nothing was typed. Call getAppState before retrying"),
            BackgroundStop.FieldMoved => throw new HelperError("action_not_supported",
                $"the click on element {index} was posted, but the field moved away from the clicked point, so nothing was typed. Call getAppState before retrying"),
            BackgroundStop.KeysNotPosted => throw new HelperError("internal",
                $"the click on element {index} was posted, but Windows did not take the keys, so nothing was typed. Call getAppState before retrying"),
            // Typed text that did not verify: what the field holds now, so a
            // reordered or misplaced insert can be seen without a new read.
            _ when outcome.Disposition == Disposition.DeliveredUnverified && !outcome.SideEffect =>
                outcome with { Observed = Verify.Observed(before, last, field != null ? Uia.IsSecretElement(field) : to.Info.Secret || WindowIsSecret(to.Hwnd)) },
            _ => outcome,
        };
    }

    /// <summary>`repeat` presses of a named key (or a hotkey with no modifiers) into the target thread's focused text control.</summary>
    /// <remarks>
    /// A shortcut goes only to a window class it was measured with
    /// (Background.TakesChords) and never as bare messages, which would type
    /// its letter: SharedKeys holds the modifiers in the target thread's own
    /// key state meanwhile.
    /// </remarks>
    public static BackgroundOutcome Key(ControlTarget target, string key, int repeat, IReadOnlyList<ModifierKey> modifiers, string action, BackgroundAllowance allow)
    {
        var request = new BackgroundRequest(action == "hotkey" ? InputAction.Hotkey : InputAction.PressKey, Modifiers: modifiers.Count, TryUnknown: allow.Unknown, Toolkits: allow.Toolkits,
            CtrlShiftOnly: modifiers.All(m => m.Name is "ctrl" or "shift"));
        var early = Background.ActionRefusal(request);
        if (early != BackgroundRefusal.None) return BackgroundOutcome.Refused(early);
        var window = WindowState(target);
        var receiver = Background.WindowRefusal(window) == BackgroundRefusal.None ? Focused(target, request) : null;
        var plan = Background.Plan(window, request, receiver?.Info);
        if (!plan.Refused && modifiers.Count > 0)
        {
            uint front = PInvoke.GetWindowThreadProcessId(PInvoke.GetForegroundWindow());
            if (SharesQueue(front, receiver!.Value.Tid)) plan = BackgroundPlan.Refuse(BackgroundRefusal.ChordInFront);
            else if (!Answers(receiver.Value.Hwnd, ChordAnswerMs)) plan = BackgroundPlan.Refuse(BackgroundRefusal.ChordNotAnswering);
        }
        return WithNote(Run(plan, target, null, null,
            keys: () =>
            {
                if (modifiers.Count > 0) return PostChord(receiver!.Value, key, modifiers, () => KeyWindow(target, request) == receiver!.Value.Hwnd);
                var press = KeyMessages(key);
                var messages = new List<PostedMessage>(press.Count * repeat);
                for (int n = 0; n < repeat; n++) messages.AddRange(press);
                return Post(receiver!.Value, messages);
            },
            readBack: () => false,
            receiverStill: () => KeyWindow(target, request) == receiver!.Value.Hwnd), request, receiver);
    }

    /// <summary>How long the target may take to answer before a shortcut is posted, and in all to take it.</summary>
    private const uint ChordAnswerMs = 300;
    private const long ChordTakenMs = 2000;
    /// <summary>The least time the modifiers stay held once the target has taken the keys from its queue.</summary>
    private const int ChordHoldMs = 80;

    private static bool Answers(HWND hwnd, uint ms)
    {
        nuint answer;
        return PInvoke.SendMessageTimeout(hwnd, WmNull, 0, 0, SEND_MESSAGE_TIMEOUT_FLAGS.SMTO_ABORTIFHUNG, ms, &answer) != 0;
    }

    /// <summary>
    /// Waits, for ChordTakenMs at most, until the target has very likely read
    /// `count` posted messages. A sent message is answered when the target
    /// next asks for a message, ahead of the posted ones: one round for each
    /// of them, and one more. An app that saves without asking for messages
    /// answers late; one that closed the window took them. False when it did
    /// not answer that often, or `stop` said so.
    /// </summary>
    private static bool Taken(Target to, int count, Func<bool>? stop)
    {
        long until = Environment.TickCount64 + ChordTakenMs;
        for (int rounds = 0; rounds <= count;)
        {
            if (Environment.TickCount64 >= until) return false;
            if (Answers(to.Hwnd, ChordAnswerMs)) rounds++;
            else if (!PInvoke.IsWindow(to.Hwnd)) return true;
            if (stop != null && stop()) return false;
        }
        return true;
    }

    /// <summary>Whether two threads have the same focused and active window, which threads with a shared input queue do.</summary>
    private static bool SharesQueue(uint a, uint b)
    {
        if (a == 0 || a == b) return true;
        var one = new GUITHREADINFO { cbSize = (uint)sizeof(GUITHREADINFO) };
        var two = new GUITHREADINFO { cbSize = (uint)sizeof(GUITHREADINFO) };
        if (!PInvoke.GetGUIThreadInfo(a, &one) || !PInvoke.GetGUIThreadInfo(b, &two)) return true;
        return one.hwndActive != HWND.Null && one.hwndActive == two.hwndActive;
    }

    /// <summary>
    /// Posts a shortcut while its modifiers are down in the target thread's
    /// key state (that thread's only: the person's keyboard is another
    /// queue, checked by SharesQueue). The state is put back and the threads
    /// are detached whatever happens. A target that stops answering midway
    /// may take the key without the modifiers, so that is an error.
    ///
    /// Windows brings that key state up to date only when the target handles a
    /// key: a Ctrl the person pressed elsewhere before (Ctrl+C) undoes the hold
    /// then, and the key would type its letter (one shortcut in five). An empty
    /// message does not do it. So the target gets the modifiers first, which do
    /// nothing alone, and the hold is made again until it lasts; while the
    /// person has a modifier down it cannot. One they add (Shift, Alt) would
    /// make it another shortcut, so the others have to be up.
    /// </summary>
    private static int PostChord(Target to, string key, IReadOnlyList<ModifierKey> modifiers, Func<bool> receiverStill)
    {
        uint me = PInvoke.GetCurrentThreadId();
        if (!PInvoke.AttachThreadInput(me, to.Tid, true)) return 0;
        try
        {
            byte* held = stackalloc byte[256];
            byte* now = stackalloc byte[256];
            if (!PInvoke.GetKeyboardState(held)) return 0;
            foreach (int vk in ModifierVks) held[vk] = 0;
            var messages = new List<PostedMessage>();
            foreach (var m in modifiers)
            {
                // Both the plain key and its left one: apps read either.
                held[ModifierVk(m)] = held[LeftVk(m)] = 0x80;
                messages.Add(ModifierMessages(m)[0]);
            }
            messages.AddRange(KeyMessages(key));
            for (int i = modifiers.Count - 1; i >= 0; i--) messages.Add(ModifierMessages(modifiers[i])[1]);
            // The modifiers alone, down (0) or up (1). Not counted as input: they do nothing.
            bool Try(int upOrDown)
            {
                foreach (var m in modifiers)
                {
                    var message = ModifierMessages(m)[upOrDown];
                    if (!PInvoke.PostMessage(to.Hwnd, message.Msg, new WPARAM(message.WParam), new LPARAM(message.LParam))) return false;
                }
                return true;
            }
            // The person coming to this app ends the hold at once.
            bool Theirs() => PInvoke.GetWindowThreadProcessId(PInvoke.GetForegroundWindow()) == to.Tid;
            bool taken = false, undone = false;
            int posted = 0;
            try
            {
                bool lasts = false, person = false;
                int uses = 0;
                for (long until = Environment.TickCount64 + ChordAnswerMs; !lasts && !Theirs() && Environment.TickCount64 < until;)
                {
                    person = PersonHoldsModifier();
                    if (person)
                    {
                        Thread.Sleep(5);
                        continue;
                    }
                    uses = FrontKeeper.ModifierUses;
                    if (!PInvoke.SetKeyboardState(held)) return 0;
                    if (!Try(0) || !Taken(to, modifiers.Count, Theirs)) break;
                    // Also one pressed and let go meanwhile: the next key the target handles would show it.
                    person = PersonHoldsModifier() || FrontKeeper.ModifierUses != uses;
                    lasts = Held(modifiers) && !person;
                }
                if (!lasts || Theirs() || !receiverStill())
                {
                    Try(1);
                    if (person && !Theirs()) throw new HelperError("user_input_active", "the user is holding Shift, Ctrl, Alt or the Windows key, so nothing was sent; try again shortly");
                    return 0;
                }
                posted = Post(to, messages);
                bool theirs = false;
                taken = posted > 0 && Taken(to, messages.Count, () => theirs = Theirs());
                // The key state of a window that is gone says nothing any more.
                undone = PersonHoldsModifier() || FrontKeeper.ModifierUses != uses || (!Held(modifiers) && PInvoke.IsWindow(to.Hwnd));
                if (!theirs) Thread.Sleep(ChordHoldMs);
            }
            finally
            {
                // Only what was changed. What the person holds in another window is
                // not this app's: it would take the next click for a Shift+click.
                if (!PInvoke.GetKeyboardState(now)) now = held;
                bool here = Theirs();
                foreach (int vk in ModifierVks) now[vk] = here && FrontKeeper.ModifierDown(vk) ? (byte)0x80 : (byte)0;
                PInvoke.SetKeyboardState(now);
            }
            if (posted > 0 && undone)
            {
                throw new HelperError("internal", "the user pressed a modifier key at the same moment, so the app may have typed the letter or run another shortcut instead. Check the app state before retrying");
            }
            if (posted > 0 && !taken)
            {
                throw new HelperError("internal", "the app stopped answering while it got the shortcut, so it may have typed the letter instead. Check the app state before retrying");
            }
            return posted;
        }
        finally
        {
            PInvoke.AttachThreadInput(me, to.Tid, false);
        }
    }

    /// <summary>Shift, Ctrl and Alt, each also as its left and right key, and the two Windows keys.</summary>
    private static readonly int[] ModifierVks = [0x10, 0xA0, 0xA1, 0x11, 0xA2, 0xA3, 0x12, 0xA4, 0xA5, 0x5B, 0x5C];

    /// <summary>These modifiers, and no others, are down in the key state this thread shares with the target.</summary>
    private static bool Held(IReadOnlyList<ModifierKey> modifiers)
    {
        byte* state = stackalloc byte[256];
        if (!PInvoke.GetKeyboardState(state)) return false;
        foreach (var m in modifiers)
        {
            if ((state[ModifierVk(m)] & state[LeftVk(m)] & 0x80) == 0) return false;
            // Seen: what is left has to be up. The right key of the same kind changes nothing.
            state[ModifierVk(m)] = state[LeftVk(m)] = state[LeftVk(m) + 1] = 0;
        }
        foreach (int vk in ModifierVks) if ((state[vk] & 0x80) != 0) return false;
        return true;
    }

    /// <summary>A modifier of the real keyboard is down: Windows would add it to the hold, and its release would undo it.</summary>
    private static bool PersonHoldsModifier()
    {
        bool down = false;
        foreach (int vk in ModifierVks) down |= FrontKeeper.ModifierDown(vk);
        return down;
    }

    private static ushort LeftVk(ModifierKey m) => m.Name == "ctrl" ? (ushort)0xA2 : (ushort)0xA0;

    private static ushort ModifierVk(ModifierKey m) => m.Name == "ctrl" ? (ushort)0x11 : (ushort)0x10;

    private static List<PostedMessage> ModifierMessages(ModifierKey m) =>
        Background.Key(ModifierVk(m), PInvoke.MapVirtualKey(ModifierVk(m), Windows.Win32.UI.Input.KeyboardAndMouse.MAP_VIRTUAL_KEY_TYPE.MAPVK_VK_TO_VSC) & 0xFF, false);

    private static List<PostedMessage> KeyMessages(string name)
    {
        var spec = Keys.Lookup(name) ?? throw new HelperError("invalid_argument", $"\"{(name.Length > 20 ? name[..20] : name)}\" is not a canonical key name");
        uint scan = PInvoke.MapVirtualKey(spec.Vk, Windows.Win32.UI.Input.KeyboardAndMouse.MAP_VIRTUAL_KEY_TYPE.MAPVK_VK_TO_VSC) & 0xFF;
        return Background.Key(spec.Vk, scan, Keys.IsExtended(spec.Vk));
    }

    /// <summary>
    /// Refuse (left to the caller: real input or needs_foreground), or run
    /// the steps in Core's order and probe for our side effects. `focusBefore`
    /// and `fieldAfterClick` are for a field; `receiverStill` for keys
    /// without a click.
    /// </summary>
    private static BackgroundOutcome Run(BackgroundPlan plan, ControlTarget target, (double X, double Y)? point,
        Func<int>? click, Func<int>? keys, Func<bool> readBack,
        Func<bool>? focusBefore = null, Func<bool, FieldCheck>? fieldAfterClick = null, Func<bool>? receiverStill = null,
        Func<bool>? clickedReceiverFocused = null)
    {
        // A refusal is logged by the caller (Actions.AfterBackground), which
        // knows whether real input or needs_foreground follows.
        if (plan.Refused) return BackgroundOutcome.Refused(plan.Refusal);
        // Never act while the lock screen or a secure desktop is up (an error, not a fallback).
        InputDesktop.Require();
        bool cursorBefore = CursorAt(point);
        var foregroundBefore = PInvoke.GetForegroundWindow();
        uint inputBefore = LastInputTick();
        long postedAt = 0;
        Func<int>? Stamped(Func<int>? post) => post == null ? null : () =>
        {
            int n = post();
            postedAt = Environment.TickCount64;
            return n;
        };
        var steps = new BackgroundSteps(Stamped(click), fieldAfterClick, Stamped(keys), readBack, () =>
        {
            long wait = SettleMs - (Environment.TickCount64 - postedAt);
            if (wait > 0) Sta.Sleep((int)wait);
            var foreground = PInvoke.GetForegroundWindow();
            return new SideEffectProbe(cursorBefore, CursorAt(point), (nint)foregroundBefore.Value, (nint)foreground.Value,
                foreground != HWND.Null && InTargetProcess(foreground, target),
                UserInput: LastInputTick() != inputBefore);
        })
        {
            FocusBeforeClick = focusBefore,
            ReceiverStill = receiverStill,
            ClickedReceiverFocused = clickedReceiverFocused,
        };
        return Background.Execute(plan, steps);
    }

    // MARK: Window state

    private static TargetWindowState WindowState(ControlTarget target) => new(
        Iconic: PInvoke.IsIconic(target.Window),
        Visible: Win.IsShown(target.Window),
        OnCurrentDesktop: OnCurrentDesktop(target.Window),
        Elevated: Integrity.IsAboveSelf(target.Pid));

    /// <summary>IVirtualDesktopManager's answer, or null when it cannot be asked (then it is no reason to refuse).</summary>
    private static bool? OnCurrentDesktop(HWND hwnd)
    {
        if (desktops == null && !desktopsUnavailable)
        {
            var clsid = ClsidVirtualDesktopManager;
            var iid = IVirtualDesktopManager.IID_Guid;
            void* ppv;
            var hr = PInvoke.CoCreateInstance(&clsid, null, CLSCTX.CLSCTX_ALL, &iid, &ppv);
            if (hr.Failed)
            {
                desktopsUnavailable = true;
                return null;
            }
            desktops = (IVirtualDesktopManager*)ppv;
        }
        if (desktops == null) return null;
        try
        {
            BOOL on;
            desktops->IsWindowOnCurrentVirtualDesktop(hwnd, &on);
            return on;
        }
        catch (Exception e) when (e is not HelperError)
        {
            return null;
        }
    }

    /// <summary>
    /// GetLastInputInfo's tick: it moves with the user's real input (and
    /// SendInput), never with posted messages. 0 when it cannot be read.
    /// </summary>
    public static uint LastInputTick()
    {
        var info = new LASTINPUTINFO { cbSize = (uint)sizeof(LASTINPUTINFO) };
        return PInvoke.GetLastInputInfo(ref info) ? info.dwTime : 0;
    }

    /// <summary>The window belongs to the target process (a UWP frame counts by its app's pid).</summary>
    private static bool InTargetProcess(HWND hwnd, ControlTarget target) =>
        Win.OwnerPid(hwnd) == target.Pid || Win.EffectivePid(Win.Root(hwnd)) == target.Pid;

    private static bool CursorAt((double X, double Y)? point)
    {
        if (point is not { } p || !PInvoke.GetCursorPos(out var cursor)) return false;
        return Math.Abs(cursor.X - p.X) <= CursorTolerance && Math.Abs(cursor.Y - p.Y) <= CursorTolerance;
    }

    // MARK: Receivers

    private static bool RectContains(HWND hwnd, System.Drawing.Point p) =>
        PInvoke.GetWindowRect(hwnd, out var r) && p.X >= r.left && p.X < r.right && p.Y >= r.top && p.Y < r.bottom;

    private static HitTest NcHitTest(HWND hwnd, System.Drawing.Point screen)
    {
        nuint result;
        if (PInvoke.SendMessageTimeout(hwnd, WmNcHitTest, 0, Background.PointLParam(screen.X, screen.Y),
            SEND_MESSAGE_TIMEOUT_FLAGS.SMTO_ABORTIFHUNG, HitTestTimeoutMs, &result) == 0)
        {
            return HitTest.Failed;
        }
        return (nint)result == HtTransparent ? HitTest.Transparent : HitTest.Hit;
    }

    /// <summary>
    /// The child a real click at a screen pixel would hit inside the target
    /// window (Core Background.HitChild at each level), and the pixel in its
    /// client coordinates. Null when the point is outside the window.
    /// `secrecy`: also read whether the receiver's UIA element is a password
    /// field (keys will follow).
    /// </summary>
    private static Target? AtPoint(ControlTarget target, double x, double y, bool secrecy)
    {
        var screen = new System.Drawing.Point((int)Math.Round(x), (int)Math.Round(y));
        if (!RectContains(target.Window, screen)) return null;
        // A window that reads coordinates in another DPI would also answer the
        // hit tests below in it: refuse before walking.
        uint monitorDpi = MonitorDpiAt(screen);
        uint rootDpi = PInvoke.GetDpiForWindow(target.Window);
        if (!Background.DpiMatches(rootDpi, monitorDpi))
        {
            return Resolved(target.Window, new Receiver(Win.ClassName(target.Window), true, WindowDpi: rootDpi, MonitorDpi: monitorDpi), 0, 0);
        }
        var current = target.Window;
        for (int depth = 0; depth < 32; depth++)
        {
            var handles = new List<HWND>();
            var children = new List<ChildWindow>();
            bool truncated = false;
            for (var c = PInvoke.GetWindow(current, GET_WINDOW_CMD.GW_CHILD); c != HWND.Null; c = PInvoke.GetWindow(c, GET_WINDOW_CMD.GW_HWNDNEXT))
            {
                if (handles.Count == MaxChildren)
                {
                    truncated = true;
                    break;
                }
                var exStyle = (WINDOW_EX_STYLE)(uint)PInvoke.GetWindowLongPtr(c, WINDOW_LONG_PTR_INDEX.GWL_EXSTYLE);
                handles.Add(c);
                children.Add(new ChildWindow(PInvoke.IsWindowVisible(c), PInvoke.IsWindowEnabled(c),
                    (exStyle & WINDOW_EX_STYLE.WS_EX_TRANSPARENT) != 0, RectContains(c, screen)));
            }
            // The child a real click hits may be past the cut: post nowhere.
            if (truncated) return Resolved(current, new Receiver(Win.ClassName(current), false, ChildrenTruncated: true), 0, 0);
            var pick = Background.HitChild(children, i => NcHitTest(handles[i], screen));
            if (pick is null) return Resolved(current, new Receiver(Win.ClassName(current), false, HitTestFailed: true), 0, 0);
            if (pick < 0) break;
            current = handles[pick.Value];
        }
        var client = screen;
        if (!PInvoke.ScreenToClient(current, ref client)) return null;
        bool inClient = PInvoke.GetClientRect(current, out var rect)
            && client.X >= rect.left && client.X < rect.right && client.Y >= rect.top && client.Y < rect.bottom;
        var className = Win.ClassName(current);
        var info = new Receiver(
            ClassName: className,
            InTargetProcess: Win.OwnerPid(current) == target.Pid,
            InClientArea: inClient,
            PopupAtPoint: TargetPopupAt(target, screen),
            Secret: secrecy && (Background.IsPlainEdit(className)
                ? Background.EditSecret(WindowIsSecret(current), WindowStyle(current))
                : WindowIsSecret(current)),
            WindowDpi: PInvoke.GetDpiForWindow(current),
            MonitorDpi: monitorDpi,
            Uncovered: PInvoke.WindowFromPoint(screen) == current);
        return Resolved(current, info, client.X, client.Y);
    }

    /// <summary>A receiver with the process and thread that own it now, re-checked before every post.</summary>
    private static Target Resolved(HWND hwnd, Receiver info, int clientX, int clientY)
    {
        uint tid = PInvoke.GetWindowThreadProcessId(hwnd, out var pid);
        return new Target(hwnd, info, clientX, clientY, pid, tid);
    }

    /// <summary>The effective DPI of the monitor at a screen pixel; 0 when it cannot be read.</summary>
    private static uint MonitorDpiAt(System.Drawing.Point screen)
    {
        var monitor = PInvoke.MonitorFromPoint(screen, MONITOR_FROM_FLAGS.MONITOR_DEFAULTTONEAREST);
        if (monitor.IsNull) return 0;
        return PInvoke.GetDpiForMonitor(monitor, MONITOR_DPI_TYPE.MDT_EFFECTIVE_DPI, out var dpiX, out _).Succeeded ? dpiX : 0;
    }

    /// <summary>
    /// A popup or menu of the target process lies over the point, in any
    /// z-order (another app may cover it, so WindowFromPoint would miss it):
    /// the click is meant for it, and it gets real input.
    /// </summary>
    private static bool TargetPopupAt(ControlTarget target, System.Drawing.Point screen)
    {
        foreach (var hwnd in Win.TopLevelWindows())
        {
            if (hwnd == target.Window || Win.OwnerPid(hwnd) != target.Pid) continue;
            var exStyle = (WINDOW_EX_STYLE)(uint)PInvoke.GetWindowLongPtr(hwnd, WINDOW_LONG_PTR_INDEX.GWL_EXSTYLE);
            var window = new TopLevelWindow(
                IsTarget: false,
                Visible: Win.IsShown(hwnd),
                ContainsPoint: RectContains(hwnd, screen),
                IsMenu: Win.ClassName(hwnd) == "#32768",
                OwnedByTarget: OwnedBy(hwnd, target.Window),
                ToolWindow: (exStyle & WINDOW_EX_STYLE.WS_EX_TOOLWINDOW) != 0);
            if (Background.BlocksPoint(window)) return true;
        }
        return false;
    }

    private static bool OwnedBy(HWND hwnd, HWND owner) => Ownership.Owns((nint)owner.Value, (nint)hwnd.Value, Win.OwnerOf);

    /// <summary>
    /// The target thread's focused window (GetGUIThreadInfo), when it lies
    /// inside the target window. A thread that is not in front may have none.
    /// Its secrecy is that of the element with keyboard focus inside it (a
    /// windowless password field in a Document host counts), unreadable
    /// counting as secret.
    /// </summary>
    private static Target? Focused(ControlTarget target, BackgroundRequest request)
    {
        var focus = KeyWindow(target, request);
        if (focus == HWND.Null)
        {
            // So that the refusal can name tryBackground, with which keys go to the window itself (KeyWindow).
            var own = Win.ClassName(target.Window);
            return Background.Unmeasured(own) == BackgroundRefusal.UnknownFramework && !Background.AcceptsPostedInput(own, toolkits: true)
                ? Resolved(target.Window, new Receiver(own, true), 0, 0) : null;
        }
        bool inside = Win.Root(focus) == target.Window && Win.OwnerPid(focus) == target.Pid;
        var className = Win.ClassName(focus);
        if (inside && Background.TakesChords(request, className))
        {
            return Resolved(focus, new Receiver(className, inside, Secret: DrawnFieldIsSecret(focus)), 0, 0);
        }
        // Only a window posted keys may go to is worth the cross-process reads.
        if (!inside || !Background.AcceptsPostedInput(className, request.Toolkits) || Background.IsChromiumWidget(className))
        {
            return Resolved(focus, new Receiver(className, inside), 0, 0);
        }
        var (text, secret) = TextAndFocusSecrecy(focus, className);
        return Resolved(focus, new Receiver(className, inside, TextControl: text, Secret: secret), 0, 0);
    }

    /// <summary>The target thread's focused window right now (GetGUIThreadInfo), or null.</summary>
    private static HWND FocusWindow(ControlTarget target) => ThreadFocus(PInvoke.GetWindowThreadProcessId(target.Window));

    /// <summary>
    /// Where keys without an index go: the thread's focused window. A thread
    /// in the background mostly has none; then the window that took the
    /// agent's last posted click, or a target that is one window as a whole,
    /// and only for windows that draw their own content.
    /// </summary>
    private static HWND KeyWindow(ControlTarget target, BackgroundRequest request)
    {
        var focus = FocusWindow(target);
        if (focus != HWND.Null) return focus;
        if (LastClicked.TryGetValue((nint)target.Window.Value, out var last) && Environment.TickCount64 - last.At < LastClickedMs
            && PInvoke.IsWindow(last.Receiver) && Win.Root(last.Receiver) == target.Window && Background.TakesChords(request, Win.ClassName(last.Receiver)))
        {
            return last.Receiver;
        }
        var own = Win.ClassName(target.Window);
        // A form handles its menu's shortcuts itself.
        if (request.Modifiers > 0 && Background.IsWinFormsWindow(own) && Background.TakesChords(request, own)) return target.Window;
        return Background.IsSingleWindow(request, own) || Background.Tries(request, own) ? target.Window : HWND.Null;
    }

    /// <summary>A thread's focused window right now (GetGUIThreadInfo), or null.</summary>
    private static HWND ThreadFocus(uint thread)
    {
        var info = new GUITHREADINFO { cbSize = (uint)sizeof(GUITHREADINFO) };
        if (thread == 0 || !PInvoke.GetGUIThreadInfo(thread, &info)) return HWND.Null;
        return info.hwndFocus;
    }

    /// <summary>A window's GWL_STYLE, or null when it cannot be read (a live window always has some style bits).</summary>
    private static uint? WindowStyle(HWND hwnd)
    {
        var style = (uint)PInvoke.GetWindowLongPtr(hwnd, WINDOW_LONG_PTR_INDEX.GWL_STYLE);
        return style == 0 ? null : style;
    }

    /// <summary>
    /// Whether a window's own UIA element is an Edit or Document, and whether
    /// the element with keyboard focus inside it (the window's element or a
    /// descendant) is a password field. No focused element found, or any
    /// read failing, counts as secret. A window that is not a text control
    /// is refused anyway, so its tree is not searched (that walk can cover a
    /// whole large window). A plain Edit is the thread's focused window here,
    /// has no windowless children, and UIA does not report its focus in the
    /// background, so its own element and its ES_PASSWORD style decide.
    /// </summary>
    private static (bool Text, bool Secret) TextAndFocusSecrecy(HWND hwnd, string className)
    {
        IUIAutomationElement* el = null;
        IUIAutomationElement* focused = null;
        try
        {
            el = Uia.Automation->ElementFromHandle(hwnd);
            if (el == null) return (false, true);
            int type = (int)el->CurrentControlType;
            bool text = type is EditControlType or Uia.DocumentControlType;
            if (!text) return (false, true);
            if (Background.IsPlainEdit(className)) return (text, Background.EditSecret(Uia.IsSecretElement(el), WindowStyle(hwnd)));
            if (el->CurrentHasKeyboardFocus)
            {
                return (text, Uia.IsSecretElement(el));
            }
            focused = el->FindFirst(TreeScope.TreeScope_Descendants, HasFocusCondition);
            return (text, focused == null || Uia.IsSecretElement(focused));
        }
        catch (Exception e) when (e is not HelperError)
        {
            return (false, true);
        }
        finally
        {
            if (focused != null) focused->Release();
            if (el != null) el->Release();
        }
    }

    /// <summary>
    /// The same question for a window that draws its own fields: the element
    /// with keyboard focus is a password field, or, since these report no
    /// focus in the background, the window has a password field at all.
    /// Unreadable counts as secret.
    /// </summary>
    private static bool DrawnFieldIsSecret(HWND hwnd)
    {
        IUIAutomationElement* el = null;
        IUIAutomationElement* found = null;
        try
        {
            el = Uia.Automation->ElementFromHandle(hwnd);
            if (el == null || Uia.IsSecretElement(el)) return true;
            found = el->FindFirst(TreeScope.TreeScope_Descendants, HasFocusCondition);
            if (found != null) return Uia.IsSecretElement(found);
            found = el->FindFirst(TreeScope.TreeScope_Descendants, IsPasswordCondition);
            return found != null;
        }
        catch (Exception e) when (e is not HelperError)
        {
            return true;
        }
        finally
        {
            if (found != null) found->Release();
            if (el != null) el->Release();
        }
    }

    private static IUIAutomationCondition* HasFocusCondition => hasFocusCondition != null ? hasFocusCondition : hasFocusCondition = IsTrue(HasKeyboardFocusProperty);

    private static IUIAutomationCondition* IsPasswordCondition => isPasswordCondition != null ? isPasswordCondition : isPasswordCondition = IsTrue(Uia.IsPasswordProperty);

    private static IUIAutomationCondition* IsTrue(int property)
    {
        var v = new VARIANT();
        v.vt = VARENUM.VT_BOOL;
        v.boolVal = VARIANT_BOOL.VARIANT_TRUE;
        return Uia.Automation->CreatePropertyCondition((UIA_PROPERTY_ID)property, v);
    }

    /// <summary>The receiver's own UIA element is (or may be) a password field.</summary>
    private static bool WindowIsSecret(HWND hwnd)
    {
        IUIAutomationElement* el = null;
        try
        {
            el = Uia.Automation->ElementFromHandle(hwnd);
            return el == null || Uia.IsSecretElement(el);
        }
        catch (Exception e) when (e is not HelperError)
        {
            return true;
        }
        finally
        {
            if (el != null) el->Release();
        }
    }

    /// <summary>
    /// The field reports keyboard focus, either as the system's focused
    /// element (the foreground path's RuntimeId check) or through its own
    /// HasKeyboardFocus. Null when it cannot be read.
    /// </summary>
    private static bool? FieldHasFocus(IUIAutomationElement* field, int[] runtimeId)
    {
        if (runtimeId.Length > 0 && Uia.FocusedRuntimeId().AsSpan().SequenceEqual(runtimeId)) return true;
        try
        {
            return field->CurrentHasKeyboardFocus;
        }
        catch (Exception e) when (e is not HelperError)
        {
            return null;
        }
    }

    /// <summary>A field a click can focus. Unreadable counts as not.</summary>
    private static bool TakesFocus(IUIAutomationElement* field)
    {
        try
        {
            return field->CurrentIsEnabled && field->CurrentIsKeyboardFocusable;
        }
        catch (Exception e) when (e is not HelperError)
        {
            return false;
        }
    }

    /// <summary>
    /// After the posted click, before any key: the field reports focus
    /// (waiting up to FocusWaitMs for the app to handle the click) and its
    /// fresh frame still contains the clicked point. A field that already
    /// had focus before the click is read only after a settle, so its old
    /// focus is not taken for the click's.
    /// </summary>
    private static FieldCheck FieldAfterClick(IUIAutomationElement* field, Func<bool?> fieldFocus, (double X, double Y) point, bool focusBefore, bool clickIsEnough)
    {
        if (focusBefore) Sta.Sleep(SettleMs);
        long deadline = Environment.TickCount64 + FocusWaitMs;
        bool focused;
        while (true)
        {
            var now = fieldFocus();
            if (now is null && !clickIsEnough) return new FieldCheck(false, false);
            focused = now == true;
            if (focused || Environment.TickCount64 >= deadline) break;
            Sta.Sleep(15);
        }
        bool atPoint;
        try
        {
            var frame = Uia.ToRect(field->CurrentBoundingRectangle);
            atPoint = !frame.IsEmpty && point.X >= frame.X && point.X < frame.X + frame.Width && point.Y >= frame.Y && point.Y < frame.Y + frame.Height;
        }
        catch (Exception e) when (e is not HelperError)
        {
            atPoint = false;
        }
        return new FieldCheck(focused || clickIsEnough, atPoint);
    }

    // MARK: Read-back

    private static string? ElementValue(IUIAutomationElement* el)
    {
        try
        {
            return Uia.CurrentString(el, Uia.ValueValueProperty);
        }
        catch (Exception e) when (e is not HelperError)
        {
            return null;
        }
    }

    private static string? WindowValue(HWND hwnd)
    {
        IUIAutomationElement* el = null;
        try
        {
            el = Uia.Automation->ElementFromHandle(hwnd);
            return el == null ? null : Uia.CurrentString(el, Uia.ValueValueProperty);
        }
        catch (Exception e) when (e is not HelperError)
        {
            return null;
        }
        finally
        {
            if (el != null) el->Release();
        }
    }
}
